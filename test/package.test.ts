/**
 * The published surface: what `import ... from "@nandithreddy/flight-recorder"`
 * gives you, and the promise that importing it does not drag in LangChain.
 * (The packed tarball itself is exercised by scripts/pack-smoke.ts in CI.)
 */

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import * as api from "../src/index.ts";
import { makeConfig } from "../src/core/ids.ts";
import { record } from "../src/replay/replay.ts";
import { createMockClient } from "../src/provider/mock.ts";
import { DEMO_QUESTION } from "../examples/demo-agent.ts";
import { lazyReactAnalyst, REACT_ANALYST_REF } from "../examples/register.ts";
import { reactAnalyst } from "../examples/react-analyst.ts";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

describe("public API", () => {
  it("exports what an adopter needs", () => {
    for (const name of [
      "registerAgent",
      "record",
      "replay",
      "createProductionRecorder",
      "createSampler",
      "createRedactor",
      "createMockClient",
      "createOllamaClient",
      "createGatewayClient",
      "SqliteTraceStore",
      "freeze",
      "SuiteStore",
      "runMatrix",
      "buildReport",
      "evaluateGate",
      "makeConfig",
    ]) {
      expect(api, name).toHaveProperty(name);
    }
  });

  it("keeps LangChain out of the main entry point", () => {
    const source = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/from\s+"[^"]*langchain/i);
    expect(Object.keys(api)).not.toContain("ModelClientChatBridge");
  });
});

describe("package.json", () => {
  it("ships the fr binary and both entry points from dist", () => {
    expect(pkg.bin).toEqual({ fr: "dist/src/cli.js" });
    expect(pkg.exports["."].default).toBe("./dist/src/index.js");
    expect(pkg.exports["./langchain"].default).toBe("./dist/src/provider/langchain-bridge.js");
    expect(pkg.private).toBeUndefined();
  });

  it("makes LangChain an optional peer, not a dependency", () => {
    for (const name of ["@langchain/core", "@langchain/langgraph"]) {
      expect(pkg.dependencies[name], name).toBeUndefined();
      expect(pkg.peerDependenciesMeta[name]).toEqual({ optional: true });
    }
  });
});

describe("lazy react-analyst", () => {
  it("registers under the real agent's name and version", () => {
    expect(REACT_ANALYST_REF).toEqual(reactAnalyst.ref);
    expect(lazyReactAnalyst.ref).toEqual(reactAnalyst.ref);
  });

  it("loads LangGraph on first run and answers exactly as the real agent does", async () => {
    const config = makeConfig({
      provider: "mock",
      model: "demo-model",
      promptVersion: "v1",
      toolset: ["search", "calculate"],
    });
    const run = (agent: typeof reactAnalyst) =>
      record({ agent, client: createMockClient({ quality: "good" }), config, input: DEMO_QUESTION });

    const [lazy, real] = await Promise.all([run(lazyReactAnalyst), run(reactAnalyst)]);
    expect(lazy.trace.error).toBeNull();
    expect(lazy.trace.output).toEqual(real.trace.output);
    expect(lazy.trace.spans.map((s) => s.name)).toEqual(real.trace.spans.map((s) => s.name));
  });
});
