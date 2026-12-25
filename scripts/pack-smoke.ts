/**
 * Installs the packed tarball into an empty project and uses it the way an
 * adopter would. Run by CI on every push; run locally with `npm run smoke:pack`.
 *
 * Unit tests import the sources, so they cannot catch a packaging mistake: a
 * file left out of `files`, an import that only resolves inside the repo, a
 * `.ts` path Node refuses to strip under node_modules, a type that does not
 * ship. This script only ever touches what `npm pack` produced.
 *
 * LangChain is deliberately NOT installed, which proves it is optional.
 */

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const repo = resolve(import.meta.dirname, "..");
const work = mkdtempSync(join(tmpdir(), "fr-pack-smoke-"));
const app = join(work, "app");
const keep = process.argv.includes("--keep");

let step = 0;
function check(label: string, ok: boolean, detail = ""): void {
  step += 1;
  if (!ok) {
    console.error(`✗ ${step}. ${label}${detail ? `\n${detail}` : ""}`);
    process.exit(1);
  }
  console.log(`✓ ${step}. ${label}`);
}

function run(cmd: string, args: string[], env: NodeJS.ProcessEnv = {}) {
  const result = spawnSync(cmd, args, {
    cwd: app,
    encoding: "utf8",
    env: { ...process.env, ...env, NODE_NO_WARNINGS: "1" },
  });
  return { code: result.status ?? 1, out: `${result.stdout}${result.stderr}` };
}

try {
  // 1. Pack exactly what would be published (prepack builds dist/).
  const packed = JSON.parse(
    execFileSync("npm", ["pack", "--json", "--pack-destination", work], {
      cwd: repo,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
    }),
  ) as { filename: string; files: { path: string }[] }[];
  const tarball = join(work, packed[0]!.filename);
  const shipped = packed[0]!.files.map((f) => f.path);
  check(`packed ${packed[0]!.filename} (${shipped.length} files)`, existsSync(tarball));
  check(
    "tarball ships compiled JS and types, not sources or tests",
    shipped.includes("dist/src/cli.js") &&
      shipped.includes("dist/src/index.d.ts") &&
      !shipped.some((p) => p.startsWith("src/") || p.startsWith("test/")),
    shipped.join("\n"),
  );

  // 2. A fresh project, as an adopter would have.
  execFileSync("mkdir", ["-p", app]);
  writeFileSync(join(app, "package.json"), JSON.stringify({ name: "adopter", private: true, type: "module" }));
  execFileSync("npm", ["install", "--no-audit", "--no-fund", "--loglevel=error", tarball], {
    cwd: app,
    stdio: "inherit",
  });
  const modules = readdirSync(join(app, "node_modules"));
  check("installs without LangChain", !modules.includes("@langchain"));

  // 3. The CLI starts and sees the bundled agents.
  const agents = run("npx", ["fr", "agents"]);
  check("`npx fr agents` runs", agents.code === 0 && agents.out.includes("metrics-analyst"), agents.out);

  const recorded = run("npx", ["fr", "record"]);
  check("`npx fr record` stores a trace", recorded.code === 0, recorded.out);

  // 4. The LangChain example fails with instructions, not a stack trace.
  const lc = run("npx", ["fr", "record", "--agent", "react-analyst"]);
  check(
    "react-analyst explains how to install the optional peer",
    lc.out.includes("npm install @langchain/core @langchain/langgraph"),
    lc.out,
  );

  // 5. The adopter's own agent, registered through FR_AGENTS.
  writeFileSync(
    join(app, "my-agent.mjs"),
    `import { registerAgent } from "@nandithreddy/flight-recorder";
export const echoAgent = {
  ref: { name: "echo-agent", version: "1.0.0" },
  async run(input, ctx) {
    const lookup = ctx.recorder.wrapTool("lookup", async (q) => ({ q, hit: true }));
    await lookup(String(input));
    return "echo: " + input;
  },
};
registerAgent(echoAgent);
`,
  );
  const own = run("npx", ["fr", "record", "--agent", "echo-agent", "--input", "hello"], {
    FR_AGENTS: "./my-agent.mjs",
  });
  check("FR_AGENTS registers the adopter's agent", own.code === 0, own.out);

  // 6. Production recording from application code, then read back by the CLI.
  writeFileSync(
    join(app, "server.mjs"),
    `import { createMockClient, createProductionRecorder } from "@nandithreddy/flight-recorder";
import { echoAgent } from "./my-agent.mjs";

const recorder = createProductionRecorder({ sampling: { rate: 1 }, tags: ["prod"] });
const answer = await recorder.run(echoAgent, "from production", {
  client: createMockClient(),
  config: { model: "demo-model", promptVersion: "v1" },
});
await recorder.close();
console.log(JSON.stringify({ answer, stats: recorder.stats() }));
`,
  );
  const prod = run("node", ["server.mjs"]);
  const parsed = prod.code === 0 ? JSON.parse(prod.out.trim().split("\n").at(-1)!) : null;
  check(
    "createProductionRecorder records a live run",
    parsed?.answer === "echo: from production" && parsed?.stats.persisted === 1,
    prod.out,
  );

  const listed = run("npx", ["fr", "ls"]);
  check(
    "`npx fr ls` shows the production trace",
    listed.code === 0 && listed.out.includes("echo-agent"),
    listed.out,
  );

  // 7. The types resolve for a TypeScript adopter.
  writeFileSync(
    join(app, "typed.ts"),
    `import { createProductionRecorder, type RecordableAgent } from "@nandithreddy/flight-recorder";
const agent: RecordableAgent<string, string> = {
  ref: { name: "typed", version: "1.0.0" },
  async run(input) { return input.toUpperCase(); },
};
const recorder = createProductionRecorder();
const out: Promise<string> = recorder.run(agent, "x", {
  client: { providerId: "none", generate: async () => { throw new Error("unused"); } },
  config: { model: "m" },
});
void out;
`,
  );
  writeFileSync(
    join(app, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        module: "nodenext",
        moduleResolution: "nodenext",
        target: "ES2023",
        strict: true,
        noEmit: true,
        skipLibCheck: true,
        types: [],
      },
      files: ["typed.ts"],
    }),
  );
  const tsc = run(join(repo, "node_modules", ".bin", "tsc"), ["-p", "tsconfig.json"]);
  check("type definitions resolve under strict TypeScript", tsc.code === 0, tsc.out);

  const size = execFileSync("du", ["-sh", join(app, "node_modules")], { encoding: "utf8" }).split("\t")[0];
  console.log(`\nAll ${step} checks passed. Installed footprint: ${size}.`);
} finally {
  if (keep) console.log(`kept ${work}`);
  else rmSync(work, { recursive: true, force: true });
}
