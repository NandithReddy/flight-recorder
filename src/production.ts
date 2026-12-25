/**
 * Production recording.
 *
 * `record()` is built for the harness: it awaits the store, returns the trace,
 * and folds an agent's exception into the trace instead of rethrowing it. That
 * is the right shape for a replay and the wrong one for a live request handler,
 * where three things matter more than the trace:
 *
 *   1. The caller gets exactly what the agent returned, or exactly the error
 *      the agent threw. Recording must be invisible to the code it observes.
 *   2. A recording failure (a full disk, a locked database, a value the
 *      redactor cannot walk) must never fail the request. It is reported to
 *      `onError` and the request carries on.
 *   3. The request does not wait for the write. Persisting is queued and
 *      bounded, so a slow store sheds traces rather than memory or latency.
 *
 * Which traces are kept is the sampler's decision (`createSampler`): sample
 * the happy path, keep every error and every flagged run. The traces land in
 * the same store the CLI reads, so `fr ls` and `fr freeze` work on them as-is:
 * a production incident becomes a regression case with one command.
 */

import { INVALID_SPAN_CONTEXT, trace as otelTrace, type Tracer } from "@opentelemetry/api";

import { makeConfig } from "./core/ids.ts";
import type { RunConfig, Trace } from "./core/types.ts";
import { createSampler, type Sampler, type SamplingDecision, type SamplingOptions } from "./recorder/sampling.ts";
import type { Redactor } from "./recorder/redact.ts";
import { Recorder } from "./recorder/recorder.ts";
import { record, type AgentContext, type RecordableAgent } from "./replay/replay.ts";
import type { ModelClient } from "./provider/types.ts";
import type { TraceStore } from "./store/types.ts";

/** Where a recording failure happened, for whoever reads `onError`. */
export type RecordingFailureStage = "capture" | "sample" | "persist" | "store-open";

export interface RecordingFailure {
  stage: RecordingFailureStage;
  agent: string;
  traceId: string | null;
}

export interface ProductionRecorderOptions {
  /**
   * Where kept traces go. Pass a store, or a factory that is called once, on
   * the first trace worth keeping, so an app that never records never opens a
   * database. Defaults to the SQLite store at `.flightrecorder/` (or
   * `FR_STORE`), the one the CLI reads.
   */
  store?: TraceStore | (() => TraceStore | Promise<TraceStore>);
  /** A sampler, or options for `createSampler`. Default: keep everything. */
  sampling?: Sampler | SamplingOptions;
  /** Applied to everything recorded; defaults to the standard credential rules. */
  redact?: Redactor;
  /** Tags added to every trace, e.g. `["prod", "eu-west-1"]`. */
  tags?: string[];
  /**
   * Turns recording off without touching call sites: the agent still runs,
   * nothing is captured. Defaults to true unless `FR_DISABLED=1` is set.
   */
  enabled?: boolean;
  /**
   * Persists queued beyond this many are dropped (and counted) rather than
   * buffered, so a stalled store cannot grow memory without bound. Default 1000.
   */
  maxPendingWrites?: number;
  /**
   * Called for every recording failure. Never called for the agent's own
   * errors — those go back to the caller untouched. Defaults to one
   * `console.warn` per failure stage, so a broken store is noticed without
   * flooding the log on every request.
   */
  onError?: (error: unknown, failure: RecordingFailure) => void;
  /** Called after every sampling decision, for metrics. Must not throw. */
  onDecision?: (decision: SamplingDecision, trace: Trace) => void;
}

/** What varies per call: the model and prompt the request actually used. */
export interface RunParams {
  client: ModelClient;
  /** A full config, or the fields to build one from. */
  config:
    | RunConfig
    | {
        model: string;
        provider?: string;
        promptVersion?: string;
        toolset?: string[];
        temperature?: number;
        seed?: number;
        extra?: Record<string, string | number | boolean>;
      };
  /** Per-call tags, e.g. `["flagged"]` when a user reported the answer. */
  tags?: string[];
}

export interface ProductionStats {
  /** Runs that went through `run`. */
  runs: number;
  /** Runs whose trace was captured. */
  captured: number;
  /** Traces the sampler kept and that were written. */
  persisted: number;
  /** Traces the sampler dropped. */
  sampledOut: number;
  /** Traces dropped because the write queue was full. */
  shed: number;
  /** Recording failures, all stages. */
  failed: number;
  /** Writes still in flight. */
  pending: number;
}

export interface ProductionRecorder {
  /**
   * Run the agent and record it. Resolves to the agent's output, or rejects
   * with the agent's own error — recording never changes either.
   */
  run<Input, Output>(
    agent: RecordableAgent<Input, Output>,
    input: Input,
    params: RunParams,
  ): Promise<Output>;
  /** Wait for every queued write. Call before a graceful shutdown. */
  flush(): Promise<void>;
  /** Flush, then close the store if this recorder opened it. */
  close(): Promise<void>;
  stats(): ProductionStats;
}

const DEFAULT_MAX_PENDING = 1000;

function toConfig(config: RunParams["config"], client: ModelClient): RunConfig {
  if ("id" in config && typeof config.id === "string") return config as RunConfig;
  return makeConfig({
    provider: config.provider ?? client.providerId,
    model: config.model,
    promptVersion: config.promptVersion ?? "default",
    toolset: config.toolset ?? [],
    ...(config.temperature !== undefined ? { temperature: config.temperature } : {}),
    ...(config.seed !== undefined ? { seed: config.seed } : {}),
    ...(config.extra !== undefined ? { extra: config.extra } : {}),
  });
}

function defaultOnError(): (error: unknown, failure: RecordingFailure) => void {
  const warned = new Set<RecordingFailureStage>();
  return (error, failure) => {
    if (warned.has(failure.stage)) return;
    warned.add(failure.stage);
    const message = error instanceof Error ? error.message : String(error);
    console.warn(
      `[flight-recorder] recording failed at ${failure.stage} (agent ${failure.agent}); ` +
        `the request was not affected. Further ${failure.stage} failures are silenced: ${message}`,
    );
  };
}

async function openDefaultStore(): Promise<TraceStore> {
  // Imported here, not at the top: node:sqlite is only needed once something
  // is actually kept, and an app passing its own store never loads it.
  const { SqliteTraceStore } = await import("./store/sqlite-store.ts");
  const { DEFAULT_ROOT } = await import("./store/fs-store.ts");
  return new SqliteTraceStore(process.env["FR_STORE"] ?? DEFAULT_ROOT);
}

export function createProductionRecorder(
  options: ProductionRecorderOptions = {},
): ProductionRecorder {
  const enabled = options.enabled ?? process.env["FR_DISABLED"] !== "1";
  const sampler: Sampler =
    typeof options.sampling === "function" ? options.sampling : createSampler(options.sampling ?? {});
  const maxPending = options.maxPendingWrites ?? DEFAULT_MAX_PENDING;
  const onError = options.onError ?? defaultOnError();
  const baseTags = options.tags ?? [];

  const counts = { runs: 0, captured: 0, persisted: 0, sampledOut: 0, shed: 0, failed: 0 };
  const pending = new Set<Promise<void>>();

  // The store is opened at most once; a failed open is remembered so a broken
  // database costs one error, not one per request.
  let storePromise: Promise<TraceStore | null> | null = null;
  let ownsStore = false;

  function report(error: unknown, failure: RecordingFailure): void {
    counts.failed += 1;
    try {
      onError(error, failure);
    } catch {
      // The error handler is the last line; if it throws there is nowhere left
      // to report to, and the request must still not see it.
    }
  }

  function getStore(agent: string): Promise<TraceStore | null> {
    storePromise ??= (async () => {
      try {
        const source = options.store;
        if (source === undefined) {
          ownsStore = true;
          return await openDefaultStore();
        }
        return typeof source === "function" ? await source() : source;
      } catch (error) {
        report(error, { stage: "store-open", agent, traceId: null });
        return null;
      }
    })();
    return storePromise;
  }

  function persist(trace: Trace): void {
    if (pending.size >= maxPending) {
      counts.shed += 1;
      return;
    }
    const write = (async () => {
      const store = await getStore(trace.agent.name);
      if (!store) return;
      try {
        await store.put(trace);
        counts.persisted += 1;
      } catch (error) {
        report(error, { stage: "persist", agent: trace.agent.name, traceId: trace.id });
      }
    })();
    pending.add(write);
    void write.finally(() => pending.delete(write));
  }

  function keep(trace: Trace): void {
    let decision: SamplingDecision;
    try {
      decision = sampler(trace);
      options.onDecision?.(decision, trace);
    } catch (error) {
      report(error, { stage: "sample", agent: trace.agent.name, traceId: trace.id });
      return;
    }
    if (decision.keep) persist(trace);
    else counts.sampledOut += 1;
  }

  return {
    async run<Input, Output>(
      agent: RecordableAgent<Input, Output>,
      input: Input,
      params: RunParams,
    ): Promise<Output> {
      counts.runs += 1;
      if (!enabled) {
        return agent.run(input, bareContext(agent, params));
      }

      // The agent runs inside `record`, which catches its errors into the
      // trace. These hold the real outcome so it can be handed back verbatim.
      let ran = false;
      let output: Output | undefined;
      let thrown: { error: unknown } | null = null;

      const observed: RecordableAgent<Input, Output> = {
        ref: agent.ref,
        async run(innerInput, ctx) {
          ran = true;
          try {
            output = await agent.run(innerInput, ctx);
            return output;
          } catch (error) {
            thrown = { error };
            throw error;
          }
        },
      };

      let trace: Trace | null = null;
      try {
        const config = toConfig(params.config, params.client);
        const result = await record({
          agent: observed as RecordableAgent,
          client: params.client,
          config,
          input,
          tags: [...baseTags, ...(params.tags ?? [])],
          ...(options.redact ? { redact: options.redact } : {}),
          // Sampling and persisting happen here, off the request path.
        });
        trace = result.trace;
      } catch (error) {
        report(error, { stage: "capture", agent: agent.ref.name, traceId: null });
      }

      if (trace) {
        counts.captured += 1;
        keep(trace);
      }

      if (thrown) throw (thrown as { error: unknown }).error;
      if (ran) return output as Output;

      // Capture failed before the agent got to run (a bad config, a recorder
      // that could not start). The request still deserves its answer.
      return agent.run(input, bareContext(agent, params));
    },

    async flush() {
      while (pending.size > 0) await Promise.allSettled([...pending]);
    },

    async close() {
      await this.flush();
      if (!ownsStore || !storePromise) return;
      const store = await storePromise;
      const closable = store as (TraceStore & { close?: () => void }) | null;
      try {
        closable?.close?.();
      } catch (error) {
        report(error, { stage: "persist", agent: "-", traceId: null });
      }
    },

    stats() {
      return { ...counts, pending: pending.size };
    },
  };
}

/** Emits nothing: every span it starts is a non-recording one. */
const silentTracer = {
  startSpan: () => otelTrace.wrapSpanContext(INVALID_SPAN_CONTEXT),
  startActiveSpan: (_name: string, ...rest: unknown[]) => {
    const fn = rest.at(-1) as (span: unknown) => unknown;
    return fn(otelTrace.wrapSpanContext(INVALID_SPAN_CONTEXT));
  },
} as unknown as Tracer;

/**
 * A context for running an agent with recording off.
 *
 * The agent's code calls `ctx.recorder.wrapTool` either way, so it needs a
 * real Recorder. This one emits no OpenTelemetry spans, skips redaction, is
 * never finished and never written: its spans die with the request.
 */
function bareContext(agent: RecordableAgent<any, any>, params: RunParams): AgentContext {
  const config = toConfig(params.config, params.client);
  return {
    recorder: new Recorder({
      agent: agent.ref,
      config,
      replayOf: null,
      tags: [],
      tracer: silentTracer,
      redact: (value) => value,
    }),
    client: params.client,
    model: config.model,
    promptVersion: config.promptVersion,
    temperature: config.temperature,
  };
}
