# Changelog

All notable changes to this project are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

## [0.1.0] — Unreleased

The first release as an installable package. Until now the harness could only
be run from a clone of this repository.

### Added

- **npm package `@nandithreddy/flight-recorder`.** Ships compiled JavaScript and
  type definitions, built with `tsc -p tsconfig.build.json` on `npm pack`.
  Install it, run `npx fr`, import the API.
- **Public API** (`src/index.ts`): agents and the registry, `record`/`replay`,
  the recorder, redaction and sampling, model clients (mock, Ollama, AI
  Gateway), stores, freezing, the matrix, reports and the gate.
- **`@nandithreddy/flight-recorder/langchain`** entry point for
  `ModelClientChatBridge`, so the main entry never loads LangChain.
- **Production recording: `createProductionRecorder`.** Records live agent runs
  from application code. The caller always gets the agent's own output or
  error; recording failures go to `onError` and never reach the request;
  writes are queued off the request path and shed past `maxPendingWrites`;
  sampling keeps errors, flagged runs and cost outliers. `stats()` exposes
  counters, `FR_DISABLED=1` switches it off.
- **`FR_STORE`** points the CLI (and the production recorder's default store)
  at a trace store other than `./.flightrecorder`.
- **`fr record` and `fr show` print a run's error.** A failed run used to show
  only `output null`.
- **Pack smoke test** (`npm run smoke:pack`, and a CI job): packs the tarball,
  installs it in an empty project without LangChain, and checks the CLI, a
  user agent loaded with `FR_AGENTS`, production recording read back by
  `fr ls`, and the type definitions under strict TypeScript.

### Changed

- **LangChain is an optional peer dependency.** The bundled `react-analyst`
  example is registered lazily and loads LangGraph on first run, with an
  install hint if it is missing. Install footprint: 105 MB → 44 MB.
- The agent registry is shared process-wide, so the CLI and an adopter's agent
  module agree on it even if a package manager resolves two copies.
- Dependency floors raised past published advisories (`zod` ^4.6.7, `vitest`
  ^4.1.12); `npm audit` reports 0 vulnerabilities.
- Docs: install instructions, production recording, package imports and
  `npx fr` in [docs/USING.md](docs/USING.md); the judge's limit there now cites
  the held-out κ = 0.429.
