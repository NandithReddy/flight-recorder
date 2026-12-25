/**
 * Production recording: the contract a live request handler relies on.
 *
 * The recorder may lose a trace. It may never change what the caller sees: not
 * the output, not the error, not the latency of a stalled store.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

import { makeConfig } from "../src/core/ids.ts";
import type { Trace } from "../src/core/types.ts";
import { createProductionRecorder, type RecordingFailure } from "../src/production.ts";
import { createMockClient } from "../src/provider/mock.ts";
import type { RecordableAgent } from "../src/replay/replay.ts";
import { SqliteTraceStore } from "../src/store/sqlite-store.ts";
import type { TraceStore } from "../src/store/types.ts";
import { freeze } from "../src/freeze/freezer.ts";
import { DEMO_QUESTION, demoAgent } from "../examples/demo-agent.ts";

const config = { model: "demo-model", promptVersion: "v1", toolset: ["search", "calculate"] };
const client = () => createMockClient({ quality: "good" });

class BoomError extends Error {
  override name = "BoomError";
}

const failingAgent: RecordableAgent<string, string> = {
  ref: { name: "failing", version: "1.0.0" },
  async run(_input, ctx) {
    await ctx.recorder.wrapTool("lookup", async () => "partial")({});
    throw new BoomError("upstream exploded");
  },
};

/** A store that records what it was given, and can be told to misbehave. */
function memoryStore(behaviour: { put?: () => Promise<never> } = {}) {
  const traces: Trace[] = [];
  const store: TraceStore = {
    async put(trace) {
      if (behaviour.put) return behaviour.put();
      traces.push(trace);
      return { id: trace.id, sha: trace.id, deduped: false };
    },
    async get(id) {
      return traces.find((t) => t.id === id) ?? null;
    },
    async list() {
      return [];
    },
    async stats() {
      return { traces: traces.length, blobs: 0, bytes: 0 };
    },
  };
  return { store, traces };
}

const stores: SqliteTraceStore[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  vi.restoreAllMocks();
});

describe("createProductionRecorder", () => {
  it("returns the agent's output and persists the trace off the request path", async () => {
    const { store, traces } = memoryStore();
    const recorder = createProductionRecorder({ store });

    const output = await recorder.run(demoAgent, DEMO_QUESTION, { client: client(), config });

    expect(typeof output).toBe("string");
    await recorder.flush();
    expect(traces).toHaveLength(1);
    expect(traces[0]!.output).toBe(output);
    expect(traces[0]!.spans.length).toBeGreaterThan(0);
    expect(recorder.stats()).toMatchObject({ runs: 1, captured: 1, persisted: 1, failed: 0, pending: 0 });
  });

  it("rethrows the agent's own error object, and still records the failed run", async () => {
    const { store, traces } = memoryStore();
    const recorder = createProductionRecorder({ store, sampling: { rate: 0 } });

    const caught = await recorder
      .run(failingAgent, "q", { client: client(), config })
      .catch((error: unknown) => error);

    expect(caught).toBeInstanceOf(BoomError);
    expect((caught as Error).message).toBe("upstream exploded");
    await recorder.flush();
    // rate 0 drops the happy path, but errors are always kept.
    expect(traces).toHaveLength(1);
    expect(traces[0]!.error).toEqual({ message: "upstream exploded", type: "BoomError" });
    expect(traces[0]!.spans.map((s) => s.name)).toEqual(["lookup"]);
  });

  it("never fails the request when the store throws", async () => {
    const failures: RecordingFailure[] = [];
    const { store } = memoryStore({ put: () => Promise.reject(new Error("disk full")) });
    const recorder = createProductionRecorder({
      store,
      onError: (_error, failure) => failures.push(failure),
    });

    const output = await recorder.run(demoAgent, DEMO_QUESTION, { client: client(), config });
    await recorder.flush();

    expect(typeof output).toBe("string");
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({ stage: "persist", agent: "metrics-analyst" });
    expect(recorder.stats()).toMatchObject({ persisted: 0, failed: 1 });
  });

  it("opens a store once, and a failed open costs one error rather than one per request", async () => {
    const factory = vi.fn(() => {
      throw new Error("permission denied");
    });
    const onError = vi.fn();
    const recorder = createProductionRecorder({ store: factory, onError });

    for (let i = 0; i < 3; i++) {
      await recorder.run(demoAgent, DEMO_QUESTION, { client: client(), config });
    }
    await recorder.flush();

    expect(factory).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]![1]).toMatchObject({ stage: "store-open" });
  });

  it("does not open a store until something is worth keeping", async () => {
    const factory = vi.fn(() => memoryStore().store);
    const recorder = createProductionRecorder({ store: factory, sampling: { rate: 0 } });

    await recorder.run(demoAgent, DEMO_QUESTION, { client: client(), config });
    await recorder.flush();

    expect(factory).not.toHaveBeenCalled();
    expect(recorder.stats()).toMatchObject({ captured: 1, sampledOut: 1, persisted: 0 });
  });

  it("keeps flagged runs whatever the rate, and adds base and per-call tags", async () => {
    const { store, traces } = memoryStore();
    const decisions: string[] = [];
    const recorder = createProductionRecorder({
      store,
      sampling: { rate: 0 },
      tags: ["prod"],
      onDecision: (decision) => decisions.push(decision.reason),
    });

    await recorder.run(demoAgent, DEMO_QUESTION, { client: client(), config });
    await recorder.run(demoAgent, DEMO_QUESTION, { client: client(), config, tags: ["flagged"] });
    await recorder.flush();

    expect(decisions).toEqual(["sampled-out", "tagged"]);
    expect(traces).toHaveLength(1);
    expect(traces[0]!.tags).toEqual(["prod", "flagged"]);
  });

  it("sheds writes instead of buffering without bound when the store stalls", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { store, traces } = memoryStore();
    const slowStore: TraceStore = {
      ...store,
      put: async (trace) => {
        await gate;
        return store.put(trace);
      },
    };
    const recorder = createProductionRecorder({ store: slowStore, maxPendingWrites: 2 });

    for (let i = 0; i < 5; i++) {
      await recorder.run(demoAgent, DEMO_QUESTION, { client: client(), config });
    }
    expect(recorder.stats()).toMatchObject({ pending: 2, shed: 3 });

    release();
    await recorder.flush();
    expect(traces).toHaveLength(2);
    expect(recorder.stats().pending).toBe(0);
  });

  it("survives a sampler and an error handler that both throw", async () => {
    const recorder = createProductionRecorder({
      store: memoryStore().store,
      sampling: () => {
        throw new Error("bad sampler");
      },
      onError: () => {
        throw new Error("bad handler");
      },
    });

    const output = await recorder.run(demoAgent, DEMO_QUESTION, { client: client(), config });
    expect(typeof output).toBe("string");
    expect(recorder.stats().failed).toBe(1);
  });

  it("warns once per failure stage by default, not once per request", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { store } = memoryStore({ put: () => Promise.reject(new Error("disk full")) });
    const recorder = createProductionRecorder({ store });

    for (let i = 0; i < 4; i++) {
      await recorder.run(demoAgent, DEMO_QUESTION, { client: client(), config });
    }
    await recorder.flush();

    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).toContain("recording failed at persist");
    expect(recorder.stats().failed).toBe(4);
  });

  it("runs the agent and records nothing when disabled", async () => {
    const factory = vi.fn(() => memoryStore().store);
    const recorder = createProductionRecorder({ store: factory, enabled: false });

    const output = await recorder.run(demoAgent, DEMO_QUESTION, { client: client(), config });
    await expect(
      recorder.run(failingAgent, "q", { client: client(), config }),
    ).rejects.toBeInstanceOf(BoomError);

    expect(typeof output).toBe("string");
    expect(factory).not.toHaveBeenCalled();
    expect(recorder.stats()).toMatchObject({ runs: 2, captured: 0 });
  });

  it("redacts credentials before they reach the store", async () => {
    const { store, traces } = memoryStore();
    const recorder = createProductionRecorder({ store });
    const echo: RecordableAgent<{ question: string; api_key: string }, string> = {
      ref: { name: "echo", version: "1.0.0" },
      async run(input) {
        return `asked: ${input.question}`;
      },
    };

    await recorder.run(
      echo,
      { question: "use sk-ant-abcdefghijklmnop please", api_key: "hunter2hunter2" },
      { client: client(), config },
    );
    await recorder.flush();

    const stored = JSON.stringify(traces[0]!.input);
    expect(stored).not.toContain("sk-ant-abcdefghijklmnop");
    expect(stored).not.toContain("hunter2hunter2");
  });

  it("builds the config from the call, and accepts a prebuilt one unchanged", async () => {
    const { store, traces } = memoryStore();
    const recorder = createProductionRecorder({ store });
    const prebuilt = makeConfig({
      provider: "mock",
      model: "demo-model",
      promptVersion: "v1",
      toolset: ["search", "calculate"],
    });

    await recorder.run(demoAgent, DEMO_QUESTION, { client: client(), config: { model: "demo-model" } });
    await recorder.run(demoAgent, DEMO_QUESTION, { client: client(), config: prebuilt });
    await recorder.flush();

    expect(traces[0]!.config).toMatchObject({ provider: "mock:good", model: "demo-model", promptVersion: "default" });
    expect(traces[0]!.config.id).toMatch(/\S/);
    expect(traces[1]!.config).toEqual(prebuilt);
  });

  it("writes traces the CLI can read and freeze into a case", async () => {
    const sqlite = new SqliteTraceStore(":memory:");
    stores.push(sqlite);
    const recorder = createProductionRecorder({ store: sqlite });

    await recorder.run(demoAgent, DEMO_QUESTION, { client: client(), config });
    await recorder.flush();

    const [summary] = await sqlite.list();
    expect(summary?.agent.name).toBe("metrics-analyst");
    const trace = await sqlite.get(summary!.id);
    const { testCase } = freeze({ trace: trace!, tags: ["prod-incident"] });
    expect(testCase.sourceTraceId).toBe(trace!.id);
    expect(testCase.assertions.length).toBeGreaterThan(0);
  });
});
