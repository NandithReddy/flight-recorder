/**
 * Registers the bundled example agents.
 *
 * Imported for its side effect by the CLI and by tests. Phase 7 adds the
 * open-source agent here — pointing the harness at something real is a
 * registration, not a rewrite.
 *
 * The LangGraph agent is registered lazily. LangChain is an optional peer
 * dependency of the published package: someone who installs it to record their
 * own agent should not have to download ~60 MB of a framework they never call,
 * and `fr` must start without it. So the registry holds a thin agent carrying
 * the real one's name and version, and the module that imports LangChain is
 * loaded on the first run.
 */

import { registerAgent } from "../src/replay/registry.ts";
import type { RecordableAgent } from "../src/replay/replay.ts";
import { demoAgent } from "./demo-agent.ts";
import { nestedAgent } from "./nested-agent.ts";

/** Must match `reactAnalyst.ref` — pinned by a test. */
export const REACT_ANALYST_REF = { name: "react-analyst", version: "1.0.0" } as const;

export const lazyReactAnalyst: RecordableAgent<string, string> = {
  ref: { ...REACT_ANALYST_REF },
  async run(question, ctx) {
    let mod: typeof import("./react-analyst.ts");
    try {
      mod = await import("./react-analyst.ts");
    } catch (error) {
      const code = (error as { code?: string } | null)?.code;
      if (code === "ERR_MODULE_NOT_FOUND") {
        throw new Error(
          'The "react-analyst" example runs on LangGraph, an optional dependency. ' +
            "Install it with: npm install @langchain/core @langchain/langgraph",
          { cause: error },
        );
      }
      throw error;
    }
    return mod.reactAnalyst.run(question, ctx);
  },
};

registerAgent(demoAgent);
registerAgent(nestedAgent);
registerAgent(lazyReactAnalyst);
