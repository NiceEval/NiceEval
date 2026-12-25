// niceeval 公开导出(import { … } from "niceeval")。
// Agent/Adapter 相关见 "niceeval/adapter";Sandbox 相关见 "niceeval/sandbox"。

export {
  defineEval,
  defineScoreEval,
  defineDataset,
  defineScoreDataset,
  defineEvalGroup,
  defineConfig,
  defineExperiment,
} from "./define.ts";
export {
  experimentDisplayName,
  type ExperimentDisplayName,
  type ExperimentOutputFieldsV1,
  type ExperimentPresentationError,
  type ExperimentPresentationInput,
} from "./experiment/presentation.ts";
export { defineAdapter, defineAdapterContract } from "./adapter.ts";
export {
  createNiceEvalCredentials,
  resolveEnvCredential,
  resolveEnvMap,
  type NiceEvalCredentialsHandle,
  type ResolveEnvCredentialOptions,
  type ResolveEnvMapOptions,
} from "./credentials/index.ts";
export { defineState, type StateBinding, type StateDefinition, type StateInput } from "./state/definition.ts";
export { defineUser } from "./simulated-user/definition.ts";
export type {
  ContinueUserOptions,
  DriveOptions,
  SendOptions,
  UserDefinition,
  UserHandle,
  UserOptions,
} from "./simulated-user/definition.ts";
export type {
  JudgeAnchor,
  JudgeAnchorScale,
  JudgeAnchorsInput,
  JudgeCriterion,
  JudgeDefinition,
  JudgeOptions,
  AnchorJudgeOptions,
  ChecklistJudgeOptions,
} from "./assertions/judge.ts";
export type {
  ManagedScoreMatchOptions,
  ScoreMatch,
  ScoreMatchAnchor,
  ScoreMatchContext,
  ScoreMatchLlmFailure,
  ScoreMatchResult,
} from "./assertions/match.ts";
export type { AssertionEntryId } from "./assertions/identity.ts";
export {
  type ScoreMatchAudit,
  type ImageScoreMatchAudit,
  type ScoreMatchAuditImageContent,
  type ScoreMatchAuditEnvelope,
  type ScoreMatchAuditReadResult,
} from "./assertions/score-match-audit.ts";

export type {
  AgentSendWindowIdentity,
  AgentWorkspaceDiffEndpoint,
  AgentWorkspaceDiffHunks,
  AgentWorkspaceDiffPolicy,
  AgentWorkspaceDiff,
  AgentWorkspaceDiffWindow,
  AgentWorkspaceDiffWindowChange,
} from "./assertions/workspace-diff.ts";
export type {
  WorkspaceAccessAction,
  WorkspaceAccessAssertionEvidence,
  WorkspaceAccessCollection,
  WorkspaceAccessCollectionMode,
  WorkspaceAccessMatch,
  WorkspaceAccessOperation,
  WorkspaceAccessOperationId,
  WorkspaceAccessOutcome,
  WorkspaceAccessPartialLimitation,
  WorkspaceAccessPlan,
  WorkspaceAccessRequirement,
  WorkspaceAccessUnavailableReason,
  WorkspacePathSelector,
  WorkspaceRelativePath,
  WorkspaceRenameEndpointMatch,
} from "./workspace-access/types.ts";
export type {
  JudgeAgentSessionOptions,
  AssertionCheck,
  AssertionRequire,
  RequireAssertionHandle,
  ScoreFunction,
  PolymorphicBooleanAssertionHandle,
  PolymorphicMeasurementAssertionHandle,
  PostRunBooleanAssertionHandle,
} from "./assertions/api.ts";

// 执行失败分类:抛出点糖衣类(声明死因波及多远)+ 结构守卫。判据、分类链与止损语义见
// docs/feature/error-classification/README.md;`niceeval/adapter` 复导出同一份词表类型。
export { ExperimentFatalError, EvalFatalError, failureClassOf } from "./shared/failure-class.ts";

// 类型(eval 作者会用到;跑哪个 agent / 用哪个 sandbox 见对应子路径)
export type {
  StreamEvent,
  ToolName,
  JsonValue,
  FlagValue,
  ExperimentFlags,
  JsonMatch,
  Usage,
  Turn,
  EvidenceCoverageStatus,
  EvidenceCoverageEntry,
  EvidenceCoverage,
  TurnEvidenceCoverage,
  TurnInput,
  InputFile,
  AnswerValue,
  InputResponse,
  RespondAnswer,
  TurnHandle,
  SessionHandle,
  TestContext,
  ScoreTestContext,
  Verdict,
  EvalAuthorFields,
  EvalInput,
  ScoreEvalInput,
  DatasetInput,
  DatasetDefinition,
  EvalDefinition,
  AnyEvalDefinition,
  EvalGroupMember,
  EvalGroupInput,
  EvalGroupDefinition,
  EvaluationKind,
  EvalDescriptor,
  ExperimentAuthorFields,
  SharedStateConfig,
  SandboxBeforeCache,
  SandboxCacheConfig,
  ExperimentInput,
  ExperimentDefinition,
  ExperimentHook,
  ExperimentHookContext,
  Config,
  LocalizedText,
  Reporter,
  ReporterEvent,
  EvalResult,
  AcceptedDifference,
  AcceptedResult,
  RetryAttemptRecord,
  InvocationSummary,
  InvocationShape,
  DiagnosticRecord,
  ExperimentRunInfo,
  SandboxRunInfo,
  ScriptResult,
  CommandResult,
  BackgroundCommand,
  BackgroundCommandOperations,
  InputRequest,
  InputRequestFilter,
  ObservabilitySummary,
  TraceSpan,
  SpanKind,
  DerivedFacts,
  FailureClass,
  FailureScope,
  AttemptFailureInfo,
  ExternalCause,
  ExternalCauseFact,
  ExternalCauseLink,
  ExternalCauseScalar,
} from "./types.ts";
export type {
  Adapter,
  AdapterAssertionsFactory,
  AdapterAssertionsFactoryContext,
  AdapterCleanupContext,
  AttemptCancellation,
  AttemptSignal,
  AdapterContract,
  AdapterCreateContext,
  AdapterDefinition,
  AdapterEvalDefinition,
  AdapterEvalInput,
  AdapterIdentity,
  AdapterImplementation,
  AdapterImplementationInput,
  AdapterRuntimeDefinition,
  AdapterScoreEvalInput,
  EvalContext,
  ReservedAdapterContextKey,
} from "./adapter.ts";
export type { ParsedTranscript } from "./o11y/parsers/index.ts";

export type {
  JudgePresetOptions,
  FactualityMaterial,
  FaithfulnessMaterial,
  InstructionFollowingMaterial,
  PairwisePreferenceMaterial,
} from "./assertions/judge-presets.ts";
export type { JudgeProvider, JudgeSelection } from "./judge/index.ts";
export { MigrationRequiredError, type MigrationOccurrence, type ErrorSource } from "./error-assistance/index.ts";
export type { AdapterUsageInput, AdapterUsageSeal } from "./adapter-usage.ts";
export type { AdapterAttachmentInput, AdapterAttachmentReceipt } from "./adapter-attachments.ts";
export type {
  ExecutionDisplayBlock,
  ExecutionTraceActor,
  ExecutionTraceArchive,
  ExecutionTraceCollection,
  ExecutionTraceEvent,
  ExecutionTraceEvidence,
  ExecutionTraceOutcome,
  ExecutionTraceInput,
  ExecutionTraceLimitation,
  ExecutionTraceLink,
  ExecutionTraceReceipt,
  ExecutionTraceScope,
  ExecutionTraceScopeMembership,
  ExecutionTraceSource,
  ExecutionTraceStreamCutReason,
  ExecutionTraceStreamInput,
  ExecutionTraceStreamItem,
  ExecutionTraceStreamReceipt,
  ExecutionTraceTime,
  TraceJson,
} from "./adapter-execution-trace.ts";

export type {
  MaterialMatch,
  ContextBooleanMatch,
  ContextScoreMatch,
  MatchContext,
  ReadonlyMaterial,
  MatchFact,
  MaterialCollection,
  MaterialItem,
  MaterialCaptureBudget,
  FactCaptureBudget,
} from "./assertions/context-match.ts";

export type { AttemptUsageSnapshot, AdapterAttemptUsageSnapshot } from "./o11y/adapter-usage-projection.ts";

export type { EvalUsage, EvalCacheRead } from "./o11y/eval-usage.ts";

export type { AgentMatchContext } from "./context/assert-first.ts";

export type { ModelRoleSelection, ResolvedModelRole, ResolvedModelRoles } from "./model-roles.ts";
export { defineModelRoles } from "./model-roles.ts";

export type { CacheReadReport, CacheReadSummary } from "./o11y/cache-read.ts";

export type { TestCleanupContext } from "./sandbox/commands.ts";
