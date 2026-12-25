/**
 * Public API of @nandithreddy/flight-recorder.
 *
 * Everything a user needs to make an agent recordable, record it in
 * production, and drive the harness from code. The CLI (`fr`) is built on the
 * same exports. LangChain support lives at `@nandithreddy/flight-recorder/langchain`
 * so that importing this entry never loads LangChain.
 */

// Core data model -----------------------------------------------------------
export {
  SCHEMA_VERSION,
  type AgentRef,
  type Assertion,
  type AssertionKind,
  type Attempt,
  type ReplayMode,
  type RunConfig,
  type RunError,
  type Span,
  type SpanKind,
  type Suite,
  type TestCase,
  type Trace,
  type TraceSummary,
  type TraceTotals,
  type Usage,
} from "./core/types.ts";
export { configId, makeConfig } from "./core/ids.ts";

// Making an agent recordable ------------------------------------------------
export { clearAgents, getAgent, listAgents, registerAgent } from "./replay/registry.ts";
export {
  record,
  replay,
  type AgentContext,
  type RecordableAgent,
  type RecordResult,
  type ReplayResult,
  type RunOptions,
} from "./replay/replay.ts";
export {
  Recorder,
  unwrapClient,
  type RecorderOptions,
  type SpanHandle,
  type SpanScope,
  type ToolInterceptor,
} from "./recorder/recorder.ts";
export {
  createRedactor,
  defaultRedactor,
  DEFAULT_RULES,
  DEFAULT_SENSITIVE_KEYS,
  REDACTED,
  type RedactionRule,
  type Redactor,
  type RedactorOptions,
} from "./recorder/redact.ts";
export {
  bucketOf,
  createSampler,
  keepEverything,
  type Sampler,
  type SamplingDecision,
  type SamplingOptions,
} from "./recorder/sampling.ts";

// Recording live traffic ----------------------------------------------------
export {
  createProductionRecorder,
  type ProductionRecorder,
  type ProductionRecorderOptions,
  type ProductionStats,
  type RecordingFailure,
  type RecordingFailureStage,
  type RunParams,
} from "./production.ts";

// Model clients -------------------------------------------------------------
export type {
  FinishReason,
  GenerateRequest,
  GenerateResponse,
  Message,
  ModelClient,
  Role,
  ToolCall,
  ToolSpec,
} from "./provider/types.ts";
export { createMockClient, type MockClientOptions, type MockQuality } from "./provider/mock.ts";
export {
  createOllamaClient,
  DEFAULT_OLLAMA_HOST,
  isOllamaRunning,
  listOllamaModels,
  OllamaUnavailableError,
  type OllamaClientOptions,
} from "./provider/ollama.ts";
export {
  createGatewayClient,
  hasGatewayCredential,
  MissingGatewayCredentialError,
  type GatewayClientOptions,
} from "./provider/ai-gateway.ts";
export { costOf, priceFor, PRICES, type ModelPrice } from "./provider/pricing.ts";

// Storage -------------------------------------------------------------------
export type { TraceStore } from "./store/types.ts";
export { SqliteTraceStore, type SqliteStoreOptions } from "./store/sqlite-store.ts";
export { DEFAULT_ROOT, FsTraceStore } from "./store/fs-store.ts";
export { exportSuiteTraces, importTraceBundle, checkSuiteRunnable } from "./store/portable.ts";

// Freezing, replaying, gating -----------------------------------------------
export { freeze, InvalidProposalError, type FreezeOptions, type FreezeResult } from "./freeze/freezer.ts";
export { DEFAULT_SUITE_DIR, SuiteStore, type SuiteFile } from "./freeze/suite.ts";
export { evaluateAll, evaluateAssertion, type AssertionResult } from "./freeze/assertions.ts";
export { runMatrix, type MatrixCell, type MatrixOptions, type MatrixResult } from "./replay/matrix.ts";
export { buildReport, headline, type BuildReportOptions, type ReportData } from "./report/build.ts";
export { renderReportHtml } from "./report/html.ts";
export {
  evaluateGate,
  formatGate,
  type GateFinding,
  type GateResult,
  type GateThresholds,
} from "./gate/gate.ts";
export { createJudge, type Judge, type JudgeOptions } from "./score/judge.ts";
