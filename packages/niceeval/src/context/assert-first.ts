import { registerAttemptSensitiveValues, type RedactEvidenceText } from "../sandbox/redaction.ts";
import { createNiceEvalCredentials, type NiceEvalCredentialsHandle } from "../credentials/index.ts";
import type { TestCleanupContext } from "../sandbox/commands.ts";
import { bindConversationMaterial, projectConversation } from "../assertions/conversation-material.ts";
import { AttemptNotesCollector } from "./notes.ts";
import { bindSimulatedUser, isBoundUserHandle, type SimulatedUserConversation } from "../simulated-user/binding.ts";
import type { PriorJudgeResults } from "../assertions/prior-judge-results.ts";
import {
  SimulatedUserError,
  type DriveOptions,
  type SendOptions,
  type UserDefinition,
  type UserHandle,
  type UserOptions,
} from "../simulated-user/definition.ts";
import type { SimulatedUserActivity } from "../simulated-user/audit.ts";
import { createSimulatedUserConversation } from "../simulated-user/runtime.ts";
import { compareCanonicalDecimal } from "../o11y/adapter-usage-projection.ts";
import { canonicalDecimalFromNumber } from "../record/family/adapter-usage/pricing.ts";
import { ownMaterialCollection, toolOccurrenceMaterial } from "../assertions/material.ts";
import {
  defineMaterialMatch,
  type MaterialCollection,
  type MaterialMatch,
  type ContextualMatch,
} from "../assertions/context-match.ts";
import { projectAgentEvalUsage, type EvalUsage } from "../o11y/eval-usage.ts";
import {
  registerMaterialQA,
  bindAssertionContext,
  createScopedAssertionCheck,
  createScopedAssertionRequire,
} from "../assertions/runtime.ts";
import type { ExperimentFlags } from "../shared/types.ts";
import {
  evaluateWorkspaceAccessAssertion,
  formatWorkspaceAccessMatchSummary,
  validateWorkspaceAccessMatch,
  type WorkspaceAccessAssertionPolarity,
  type WorkspaceAccessCollection,
  type WorkspaceAccessMatch,
  type WorkspaceAccessRequirement,
} from "../workspace-access/index.ts";
/**
 * The active Eval context. Assertion authoring deliberately enters through
 * `AssertionsRuntime`; this module never constructs an intermediate Fact or
 * starts a private runtime.
 */

import { readFile } from "node:fs/promises";
import { basename, extname } from "node:path";

import { Effect, Exit } from "effect";

import {
  assertAssertionSubject,
  bindScopedJudgeAgentTarget,
  trackAuthorDrive,
  captureAssertionSnapshot,
  createAssertionsRuntime,
  postRunBooleanAssertionHandle,
} from "../assertions/runtime.ts";
import { forwardJudgeAgentTarget } from "../assertions/agent-judge-definition.ts";
import type {
  AssertionCriterion,
  AssertionMaterial,
  AssertionSnapshotObject,
  AssertionSubject,
  AssertionsRuntime,
  BooleanAssertionHandle,
  BooleanAssertionEvaluation,
  ScoreFunction,
  MatcherSourceLocator,
  MatcherSourceSnapshot,
  MeasurementAssertionHandle,
  PostRunBooleanAssertionHandle,
} from "../assertions/api.ts";
import type { MatcherSourceRow } from "../assertions/matcher-artifact.ts";
import {
  matchedAssertionEvaluation,
  mismatchedAssertionEvaluation,
  unavailableAssertionEvaluation,
} from "../assertions/api.ts";
import { createMatchDiagnostic } from "../assertions/match.ts";
import {
  agentWorkspaceDiffChangesForPath,
  agentWorkspaceDiffPathsMatch,
  evaluateWorkspaceDiffNotIn,
  evaluateWorkspaceDiffIn,
  agentSendWindowId,
  sendWindowForTurn,
  type AgentWorkspaceDiffEndpoint,
  type PostRunWorkspaceDiffState,
  type WorkspaceDiffNotInOptions,
} from "../assertions/workspace-diff.ts";
import { assertCanonicalWorkspaceRelativePath, validateExpectedTouchedPaths } from "../assertions/diff.ts";
import {
  collectionMatchRegistration,
  freezeManagedEventOccurrences,
  freezeManagedToolCalls,
} from "../assertions/collection.ts";
import {
  atMost,
  assertManagedEventMatch,
  assertManagedToolMatch,
  evaluateBooleanMatch,
  eventMatch,
  inOrder,
  collectionMatchSpecOf,
  isManagedCollectionMatch,
  isManagedEventMatch,
  isManagedToolMatch,
  satisfies,
  managedScoreMatchOf,
  makeAssertionCompactionEvent,
  makeAssertionContextInjectedEvent,
  makeAssertionErrorEvent,
  makeAssertionInputRequestedEvent,
  makeAssertionMessageEvent,
  makeAssertionSkillEvent,
  makeAssertionSubagentEvent,
  makeAssertionToolEvent,
  toolMatch,
  type BooleanMatch,
  type EventMatch,
  type EventOccurrenceMatch,
  type EventOccurrenceView,
  type ManagedEventOccurrences,
  type ManagedToolCalls,
  type ToolMatch,
  type ToolMatchOptions,
  type ToolOccurrenceMatch,
} from "../assertions/match.ts";
import {
  defineGrade,
  defineJudge,
  type AnchorGradeOptions,
  type ChecklistGradeOptions,
  type GradeChecklist,
  type GradeOptions,
  type JudgeOptions,
} from "../assertions/judge.ts";
import {
  buildO11ySummary,
  deriveRunFacts,
  deriveScopedLogicalToolOccurrences,
  projectObservedSourceEvents,
  type ObservedEventLedgerRow,
  type ObservedToolOccurrenceLedgerRow,
} from "../o11y/derive.ts";
import {
  observedSnapshotForTurn,
  type ObservedEvaluationSegment,
  type ObservedTurnSnapshot,
} from "../o11y/observed.ts";
import { UNCLASSIFIED_TOOL_ACTIONS_REASON } from "../o11y/command-projection.ts";
import { captureLoc, type SourceRegistry } from "../source-loc.ts";
import { lastAssistantText, RunSession, SessionManager, type SealedSessionFacts, type SessionDeps } from "./session.ts";
import { EvalSkipped } from "./control-flow.ts";
import { isExactTurn } from "./turn-snapshot.ts";
import {
  InteractionValueUnsupported,
  type InteractionParams,
  type InteractionResult,
} from "../record/family/interaction-log/definition.ts";
import { AUTHOR_SURFACE, observeFactReads } from "../runner/interaction-log/author-surface.ts";
import { simulatedUserModelDigest } from "../runner/interaction-log/capture.ts";
import type { InteractionPort } from "../runner/interaction-log/recorder.ts";
import {
  interactionDigest,
  recordSandboxInteractions,
  type AuthorSandboxOperations,
} from "../runner/interaction-log/sandbox.ts";
import type { ConcurrencySlot } from "./send-retry.ts";
import type { AnswerValue, InputResponse } from "../agents/types.ts";
import { matchesJson } from "../shared/json-match.ts";
import type {
  Agent,
  BackgroundCommandOperations,
  InputFile,
  InputRequest,
  InputRequestFilter,
  JsonValue,
  PriceOverride,
  ResolvedJudgeConfig,
  Sandbox,
  SandboxOperations,
  SandboxTransferOperations,
  StreamEvent,
  Turn,
} from "../types.ts";
import type {
  LogicalToolOccurrence,
  LogicalToolOccurrenceScopeTurn,
  OrphanToolOperationFinish,
} from "../o11y/types.ts";

export interface AssertFirstLateResult {
  diff: PostRunWorkspaceDiffState;
  scripts: globalThis.Record<string, import("../types.ts").ScriptResult>;
  workspaceAccess: WorkspaceAccessCollection | undefined;
}

export interface AssertFirstContextState {
  simulatedUserFailure: SimulatedUserError | undefined;
  readonly closeSimulatedUsers: () => Promise<void>;
  readonly notes: AttemptNotesCollector;
  readonly assertions: AssertionsRuntime<"pass" | "score">;
  readonly skipReason: string | undefined;
  readonly manager: SessionManager;
  readonly late: AssertFirstLateResult;
}

export interface AssertFirstCoreContextState {
  readonly notes: AttemptNotesCollector;
  readonly assertions: AssertionsRuntime<"pass" | "score">;
  skipReason: string | undefined;
}

interface AttemptSensitiveValuesDeps {
  readonly sensitiveValues?: Set<string> | undefined;
  readonly credentials?: NiceEvalCredentialsHandle | undefined;
  readonly redactEvidenceText?: RedactEvidenceText | undefined;
}

export interface AssertFirstCoreContextDeps extends AttemptSensitiveValuesDeps {
  readonly interactions: { readonly recorder: InteractionPort };
  readonly priorJudgeResults?: PriorJudgeResults | undefined;
  readonly onCleanup: AssertFirstCoreTestContext["onCleanup"];
  readonly judgePromptCache?: import("../judge/prompt-cache.ts").JudgePromptCache | undefined;
  readonly judgeTiming?: import("../runner/timing.ts").TimingRecorder | undefined;
  readonly judgeUsage?: import("../o11y/judge-usage.ts").JudgeCalls | undefined;
  readonly readUsage?: (() => EvalUsage) | undefined;
  readonly elapsedMs?: (() => number) | undefined;
  readonly model?: string | undefined;
  readonly reasoningEffort?: string | undefined;
  readonly flags: ExperimentFlags;
  readonly signal: AbortSignal;
  readonly log: (message: string) => void;
  readonly feedback?: import("../types.ts").ScopedFeedback | undefined;
  readonly judge: ResolvedJudgeConfig | undefined;
  readonly executeStop: import("../assertions/api.ts").AssertionStopExecutor;
  readonly evaluationKind: RuntimeKind;
}

export type AssertFirstCoreTestContext<Kind extends RuntimeKind = RuntimeKind> = {
  /** 登记当前 Attempt 后续封存证据需要隐藏的原文。每个值至少 8 个字符，实际发送内容保持原样。 */
  sensitiveValues(...values: readonly string[]): void;
  /** Record display data without affecting Assertions, Verdict or score. */
  note(
    label: string,
    value: import("../shared/types.ts").JsonValue | import("../assertions/quantity.ts").Quantity,
  ): void;
  onCleanup(fn: (context: TestCleanupContext) => void | PromiseLike<void>): void;
  readonly usage: EvalUsage;
  readonly elapsedMs: import("../assertions/match.ts").NumericMaterial;
  maxTokens(max: number): BooleanAssertionHandle<Kind, number>;
  maxCost(usd: number | string): BooleanAssertionHandle<Kind, string>;
  readonly evaluationKind: Kind;
  readonly signal: AbortSignal;
  readonly model: string | undefined;
  readonly reasoningEffort: string | undefined;
  readonly flags: ExperimentFlags;
  progress(update: import("../types.ts").ProgressUpdate): void;
  diagnostic(input: import("../types.ts").DiagnosticInput): void;
  log(message: string): void;
  skip(reason: string): never;
  group<Value>(title: string, body: () => Value | PromiseLike<Value>): Promise<Awaited<Value>>;
  check: import("../assertions/api.ts").AssertionCheck<Kind>;
  require: import("../assertions/api.ts").AssertionRequire;
  judge: JudgeFunction<Kind>;
  grade: GradeFunction<Kind>;
} & (Kind extends "score" ? { readonly score: ScoreFunction } : {});

/** The Runner-facing dependencies retain the current SessionManager boundary. */
export interface AssertFirstContextDeps extends AttemptSensitiveValuesDeps {
  readonly onCleanup: AssertFirstCoreTestContext["onCleanup"];
  readonly judgePromptCache?: import("../judge/prompt-cache.ts").JudgePromptCache | undefined;
  readonly judgeTiming?: import("../runner/timing.ts").TimingRecorder | undefined;
  readonly captureSimulatedUser?: ((activity: SimulatedUserActivity) => Promise<void>) | undefined;
  readonly deadlineAt?: number | undefined;
  readonly judgeUsage?: import("../o11y/judge-usage.ts").JudgeCalls | undefined;
  readonly agent: Agent;
  readonly agentApp?: object | undefined;
  readonly sandbox: Sandbox;
  /** Records what the author exchanges with the Agent and the Sandbox, for grading again without either. */
  readonly interactions: { readonly recorder: InteractionPort; readonly baseDir: string };
  /** Present when the recorded execution answers instead of the Agent, the Sandbox and the simulated user's model. */
  readonly replay?:
    | { readonly session: SealedSessionFacts; readonly createConversation: () => SimulatedUserConversation }
    | undefined;
  readonly priorJudgeResults?: PriorJudgeResults | undefined;
  /** Optional Agent-scoped Sandbox (for example wrapped by an Attempt-local workspace access collector). */
  readonly agentSandbox?: Sandbox | undefined;
  readonly workspaceAccessRequirement?: WorkspaceAccessRequirement | undefined;
  readonly evalId?: string | undefined;
  readonly attempt?: import("../types.ts").AgentContext["attempt"] | undefined;
  readonly evalGroup?: import("../types.ts").AgentContext["evalGroup"] | undefined;
  readonly model?: string | undefined;
  /** defineConfig({ pricing }) 的价目表,只供 maxCost 的 estimatedCostUSD 估算(estimateCost);与 observed usage.costUSD 无关。 */
  readonly pricing?: globalThis.Record<string, PriceOverride> | undefined;
  readonly reasoningEffort?: string | undefined;
  readonly flags: ExperimentFlags;
  readonly experimentId?: string | undefined;
  readonly signal: AbortSignal;
  readonly log: (message: string) => void;
  readonly telemetry?: import("../types.ts").Telemetry | undefined;
  readonly otel?: import("../o11y/otlp/turn-otel.ts").AgentOtelChannel | undefined;
  readonly pullTelemetry?: boolean | undefined;
  readonly feedback?: import("../types.ts").ScopedFeedback | undefined;
  readonly onSendActive?: ((active: boolean) => void) | undefined;
  readonly ledgerHooks?: import("./session.ts").SessionDeps["ledgerHooks"] | undefined;
  readonly elapsedMs?: (() => number) | undefined;
  readonly timingNow?: import("./session.ts").SessionDeps["timingNow"] | undefined;
  readonly onTurn?: import("./session.ts").SessionDeps["onTurn"] | undefined;
  readonly concurrencySlot?: ConcurrencySlot | undefined;
  /** Attempt-owned source snapshot registry; never inferred from an Effect fiber. */
  readonly sourceRegistry?: SourceRegistry | undefined;
  readonly resources: import("../types.ts").AttemptResourceRegistry;
  /** Shared ordering with Assertion runtime source facts and Session user events. */
  readonly nextSourceOrder?: (() => number) | undefined;
  readonly judge: ResolvedJudgeConfig | undefined;
  /** The Attempt-scoped bridge is the sole Promise facade for author sends. */
  readonly requestEffect: NonNullable<SessionDeps["requestEffect"]>;
  /** Ordinary immediate Assertion stop barriers stay in the Attempt Effect Scope. */
  readonly executeStop: import("../assertions/api.ts").AssertionStopExecutor;
  readonly evaluationKind: "pass" | "score";
}

type RuntimeKind = "pass" | "score";
type AssertFirstRespondAnswer = { readonly request: InputRequest } & AnswerValue;

/** Rejects a second answer passed in the options position, which would otherwise be dropped silently. */
function assertRespondOptions(options: unknown, extra: readonly unknown[]): void {
  const valid =
    options === undefined ||
    (typeof options === "object" && options !== null && Object.keys(options).every((key) => key === "allowFailed"));
  if (!valid || extra.length > 0) {
    throw new TypeError(
      "respond() accepts (answer, options?) or ([answer, ...], options?). Pass several answers as one array.",
    );
  }
}

interface AgentHistoryFrame {
  cut: MatcherSourceSnapshot | undefined;
  read: (cut: MatcherSourceSnapshot) => MaterialCollection<Readonly<Record<string, unknown>>>;
}

/** Resolves `evidence` in one receiver's scope to the items the Judge must cite. */
function agentEvidenceSelector<S extends AssertionScope>(evidence: unknown, frame: AgentHistoryFrame): ContextualMatch {
  if (evidence === "history")
    return defineMaterialMatch<AgentMatchContext<S>, Readonly<Record<string, unknown>>>({
      name: "agent-history",
      read: () =>
        frame.cut === undefined
          ? { state: "unavailable", reason: "agent-history-receiver-closed" }
          : frame.read(frame.cut),
      match: satisfies("all-history-items", (_value: Readonly<Record<string, unknown>>) => true),
    }) as ContextualMatch;
  if (isManagedToolMatch(evidence))
    return defineMaterialMatch<AgentMatchContext<S>>({
      name: "agent-tool-history",
      read: (ctx) => ctx.toolCalls as ManagedToolCalls<S>,
      match: evidence,
    }) as ContextualMatch;
  if (isManagedEventMatch(evidence))
    return defineMaterialMatch<AgentMatchContext<S>>({
      name: "agent-event-history",
      read: (ctx) => ctx.eventOccurrences as ManagedEventOccurrences<S>,
      match: evidence,
    }) as ContextualMatch;
  return evidence as ContextualMatch;
}

/** Returns undefined unless the call is `judge(rubric, { evidence, ... })`. */
function judgeWithEvidence<Kind extends RuntimeKind>(
  check: object,
  args: readonly unknown[],
  select: (evidence: unknown) => ContextualMatch,
): MeasurementAssertionHandle<Kind> | undefined {
  const [rubric, options] = args;
  if (args.length !== 2 || typeof options !== "object" || options === null || !Object.hasOwn(options, "evidence"))
    return undefined;
  const { evidence, ...limits } = options as Readonly<Record<string, unknown>>;
  if ("context" in limits) throw new TypeError("judge() accepts either evidence or context, not both");
  if ("includeTurns" in limits) throw new TypeError("judge() accepts either evidence or includeTurns, not both");
  return registerMaterialQA(check, select(evidence), rubric, limits) as MeasurementAssertionHandle<Kind>;
}

export interface FileChangedOptions {
  readonly status?: "added" | "modified" | "deleted" | undefined;
  readonly before?: BooleanMatch<string, string, "value"> | undefined;
  readonly after?: BooleanMatch<string, string, "value"> | undefined;
}

/** The only agent-attributed post-run diff surface exposed to Eval authors. */
export interface AssertFirstSandbox<Kind extends RuntimeKind>
  extends SandboxOperations,
    SandboxTransferOperations,
    BackgroundCommandOperations {
  changedPaths(paths: readonly string[]): PostRunBooleanAssertionHandle<Kind, void>;
  changedOnlyWithin(paths: readonly [string, ...string[]]): PostRunBooleanAssertionHandle<Kind, void>;
  /** 保护列出的文件或目录，任何 agent 归因变化落入范围都不满足；至少提供一项且不支持 glob。 */
  unchangedWithin(paths: readonly [string, ...string[]]): PostRunBooleanAssertionHandle<Kind, void>;
  noChanges(): PostRunBooleanAssertionHandle<Kind, void>;
  fileChanged(path: string, options?: FileChangedOptions): PostRunBooleanAssertionHandle<Kind, void>;
  fileDeleted(path: string): PostRunBooleanAssertionHandle<Kind, void>;
  /** Match changed paths or selected changed lines. With content: "none", only paths are searched. */
  inDiff(pattern: RegExp, options?: WorkspaceDiffNotInOptions): PostRunBooleanAssertionHandle<Kind, void>;
  /** Exclude patterns from changed paths and selected lines. content: "none" searches only paths. */
  notInDiff(pattern: RegExp, options?: WorkspaceDiffNotInOptions): PostRunBooleanAssertionHandle<Kind, void>;
  /** Post-run Assertion: at least one attributed Agent operation matched `match`. Requires `workspaceAccess` on Eval. */
  accessedWorkspace(match: WorkspaceAccessMatch): PostRunBooleanAssertionHandle<Kind, void>;
  /** Post-run Assertion: no attributed Agent operation matched `match`. Requires `workspaceAccess` on Eval. */
  didNotAccessWorkspace(match: WorkspaceAccessMatch): PostRunBooleanAssertionHandle<Kind, void>;
}

/** Agent-attributed diff Assertions limited to the send window that produced one Turn; no Sandbox operations. */
export type AssertFirstTurnSandbox<Kind extends RuntimeKind> = Pick<
  AssertFirstSandbox<Kind>,
  | "changedPaths"
  | "changedOnlyWithin"
  | "unchangedWithin"
  | "noChanges"
  | "fileChanged"
  | "fileDeleted"
  | "inDiff"
  | "notInDiff"
>;

export interface AssertFirstTurnHandle<Kind extends RuntimeKind> {
  readonly input: string;
  /** Diff Assertions over this Turn's send window only; same semantics as `t.sandbox`. */
  readonly sandbox: AssertFirstTurnSandbox<Kind>;
  readonly events: readonly StreamEvent[];
  readonly inputRequests: readonly InputRequest[];
  readonly toolCalls: ManagedToolCalls<"turn">;
  readonly eventOccurrences: ManagedEventOccurrences<"turn">;
  readonly status: "completed" | "failed" | "waiting";
  readonly evaluationKind: Kind;
  readonly reply: string;
  readonly data: JsonValue | undefined;
  readonly usage: EvalUsage;
  check: import("../assertions/api.ts").AssertionCheck<Kind, AgentMatchContext<"turn">>;
  require: import("../assertions/api.ts").AssertionRequire<AgentMatchContext<"turn">>;
  judge: ScopedJudgeFunction<Kind, AgentMatchContext<"turn">>;
  grade: ScopedGradeFunction<Kind>;
  succeeded(): BooleanAssertionHandle<Kind, void>;
  calledTool(match: ToolMatch | ToolOccurrenceMatch): BooleanAssertionHandle<Kind, void>;
  calledTool(name: string, options?: ToolMatchOptions): BooleanAssertionHandle<Kind, void>;
  calledTool(options: ToolMatchOptions): BooleanAssertionHandle<Kind, void>;
  notCalledTool(match: ToolMatch): BooleanAssertionHandle<Kind, void>;
  notCalledTool(name: string, options?: ToolMatchOptions): BooleanAssertionHandle<Kind, void>;
  notCalledTool(options: ToolMatchOptions): BooleanAssertionHandle<Kind, void>;
  toolOrder(matches: readonly [ToolMatch, ToolMatch, ...ToolMatch[]]): BooleanAssertionHandle<Kind, void>;
  usedNoTools(): BooleanAssertionHandle<Kind, void>;
  noFailedActions(): BooleanAssertionHandle<Kind, void>;
  event(match: EventMatch | EventOccurrenceMatch): BooleanAssertionHandle<Kind, void>;
  notEvent(match: EventMatch): BooleanAssertionHandle<Kind, void>;
  eventOrder(matches: readonly [EventMatch, EventMatch, ...EventMatch[]]): BooleanAssertionHandle<Kind, void>;
  loadedSkill(skill?: string | BooleanMatch<string, string, "value">): BooleanAssertionHandle<Kind, void>;
  notLoadedSkill(skill?: string | BooleanMatch<string, string, "value">): BooleanAssertionHandle<Kind, void>;
  readonly elapsedMs: import("../assertions/match.ts").NumericMaterial;
  maxTokens(max: number): BooleanAssertionHandle<Kind, number>;
  maxCost(usd: number | string): BooleanAssertionHandle<Kind, string>;
}

export interface AssertFirstSessionHandle<Kind extends RuntimeKind> {
  user(definition: UserDefinition): UserHandle<Kind>;
  user(instructions: string, options?: UserOptions): UserHandle<Kind>;
  send(
    input: string | { readonly text: string; readonly files?: readonly InputFile[] },
    options?: SendOptions<Kind>,
  ): Promise<AssertFirstTurnHandle<Kind>>;
  sendFile(path: string, text?: string, options?: DriveOptions): Promise<AssertFirstTurnHandle<Kind>>;
  requireInputRequest(filter?: InputRequestFilter): InputRequest;
  respond(
    answers: string | AssertFirstRespondAnswer | readonly AssertFirstRespondAnswer[],
    options?: DriveOptions,
  ): Promise<AssertFirstTurnHandle<Kind>>;
  respondAll(optionId: string, options?: DriveOptions): Promise<AssertFirstTurnHandle<Kind>>;
  readonly evaluationKind: Kind;
  readonly reply: string;
  readonly sessionId: string | undefined;
  readonly events: readonly StreamEvent[];
  readonly turns: readonly AssertFirstTurnHandle<Kind>[];
  readonly usage: EvalUsage;
  readonly toolCalls: ManagedToolCalls<"session">;
  readonly eventOccurrences: ManagedEventOccurrences<"session">;
  check: import("../assertions/api.ts").AssertionCheck<Kind, AgentMatchContext<"session">>;
  require: import("../assertions/api.ts").AssertionRequire<AgentMatchContext<"session">>;
  judge: ScopedJudgeFunction<Kind, AgentMatchContext<"session">>;
  grade: ScopedGradeFunction<Kind>;
  succeeded(): BooleanAssertionHandle<Kind, void>;
  calledTool(match: ToolMatch | ToolOccurrenceMatch): BooleanAssertionHandle<Kind, void>;
  calledTool(name: string, options?: ToolMatchOptions): BooleanAssertionHandle<Kind, void>;
  calledTool(options: ToolMatchOptions): BooleanAssertionHandle<Kind, void>;
  notCalledTool(match: ToolMatch): BooleanAssertionHandle<Kind, void>;
  notCalledTool(name: string, options?: ToolMatchOptions): BooleanAssertionHandle<Kind, void>;
  notCalledTool(options: ToolMatchOptions): BooleanAssertionHandle<Kind, void>;
  toolOrder(matches: readonly [ToolMatch, ToolMatch, ...ToolMatch[]]): BooleanAssertionHandle<Kind, void>;
  usedNoTools(): BooleanAssertionHandle<Kind, void>;
  noFailedActions(): BooleanAssertionHandle<Kind, void>;
  event(match: EventMatch | EventOccurrenceMatch): BooleanAssertionHandle<Kind, void>;
  notEvent(match: EventMatch): BooleanAssertionHandle<Kind, void>;
  eventOrder(matches: readonly [EventMatch, EventMatch, ...EventMatch[]]): BooleanAssertionHandle<Kind, void>;
  loadedSkill(skill?: string | BooleanMatch<string, string, "value">): BooleanAssertionHandle<Kind, void>;
  notLoadedSkill(skill?: string | BooleanMatch<string, string, "value">): BooleanAssertionHandle<Kind, void>;
  readonly elapsedMs: import("../assertions/match.ts").NumericMaterial;
  maxTokens(max: number): BooleanAssertionHandle<Kind, number>;
  maxCost(usd: number | string): BooleanAssertionHandle<Kind, string>;
}

export type JudgeRubricOptions = Omit<JudgeOptions, "rubric">;
export type GradeRubricOptions = Omit<GradeOptions, "rubric">;

type IncludeTurnsOptions<Options> = Options & {
  readonly includeTurns?: boolean | undefined;
};
export type ScopedExplicitJudgeRubricOptions = IncludeTurnsOptions<JudgeRubricOptions>;
export type ScopedExplicitGradeRubricOptions = IncludeTurnsOptions<GradeRubricOptions>;
export type ScopedExplicitChecklistGradeOptions = IncludeTurnsOptions<ChecklistGradeOptions>;
export type ScopedExplicitAnchorGradeOptions = IncludeTurnsOptions<AnchorGradeOptions>;

type ScopedOptions<Options> = Options & {
  readonly context?: import("../judge/image.ts").JudgeMaterial | undefined;
  readonly includeTurns?: true | undefined;
};
export type ScopedJudgeRubricOptions = ScopedOptions<JudgeRubricOptions>;
export type ScopedGradeRubricOptions = ScopedOptions<GradeRubricOptions>;
export type ScopedChecklistGradeOptions = ScopedOptions<ChecklistGradeOptions>;
export type ScopedAnchorGradeOptions = ScopedOptions<AnchorGradeOptions>;

/** Judges only the selected items: every one must be readable, and the answer cites them. */
export type JudgeEvidenceOptions<Evidence> = JudgeRubricOptions & { readonly evidence: Evidence };

/** Decides whether material satisfies a rubric: 1 or 0. Register a ready-made definition with check(). */
export interface JudgeFunction<Kind extends RuntimeKind, Context = unknown> {
  (value: AssertionSubject<unknown>, rubric: string, options?: JudgeRubricOptions): MeasurementAssertionHandle<Kind>;
  <T>(rubric: string, options: JudgeEvidenceOptions<MaterialMatch<Context, T>>): MeasurementAssertionHandle<Kind>;
}

/** Scores material from 0 to 1 by rubric, checklist or anchors. Register a ready-made definition with check(). */
export interface GradeFunction<Kind extends RuntimeKind> {
  (value: AssertionSubject<unknown>, rubric: string, options?: GradeRubricOptions): MeasurementAssertionHandle<Kind>;
  (value: AssertionSubject<unknown>, options: AnchorGradeOptions): MeasurementAssertionHandle<Kind>;
  (
    value: AssertionSubject<unknown>,
    criteria: GradeChecklist,
    options?: ChecklistGradeOptions,
  ): MeasurementAssertionHandle<Kind>;
}

/** Without explicit material, judges the conversation of its receiver: this Turn, this Session, or the main Session for `t`. */
export interface ScopedJudgeFunction<Kind extends RuntimeKind, Context = unknown> extends JudgeFunction<Kind, Context> {
  (
    value: AssertionSubject<unknown>,
    rubric: string,
    options?: ScopedExplicitJudgeRubricOptions,
  ): MeasurementAssertionHandle<Kind>;
  (rubric: string, options?: ScopedJudgeRubricOptions): MeasurementAssertionHandle<Kind>;
  (rubric: string, options: JudgeEvidenceOptions<"history" | ToolMatch | EventMatch>): MeasurementAssertionHandle<Kind>;
}

/** Without explicit material, scores the conversation of its receiver: this Turn, this Session, or the main Session for `t`. */
export interface ScopedGradeFunction<Kind extends RuntimeKind> extends GradeFunction<Kind> {
  (
    value: AssertionSubject<unknown>,
    rubric: string,
    options?: ScopedExplicitGradeRubricOptions,
  ): MeasurementAssertionHandle<Kind>;
  (value: AssertionSubject<unknown>, options: ScopedExplicitAnchorGradeOptions): MeasurementAssertionHandle<Kind>;
  (
    value: AssertionSubject<unknown>,
    criteria: GradeChecklist,
    options?: ScopedExplicitChecklistGradeOptions,
  ): MeasurementAssertionHandle<Kind>;
  (rubric: string, options?: ScopedGradeRubricOptions): MeasurementAssertionHandle<Kind>;
  (options: ScopedAnchorGradeOptions): MeasurementAssertionHandle<Kind>;
  (criteria: GradeChecklist, options?: ScopedChecklistGradeOptions): MeasurementAssertionHandle<Kind>;
}

/**
 * `t` drives the main Session: its reply, events, turns and ID, and the conversation that `judge` and `grade` read by default.
 * Its scoped assertions, `evidence` selections and usage cover every Session of the Attempt.
 */
export type AssertFirstTestContext<Kind extends RuntimeKind> = {
  /** The last assistant reply of the main Session. */
  readonly reply: string;
  readonly sessionId: string | undefined;
  /** The events of the main Session so far. */
  readonly events: readonly StreamEvent[];
  /** The completed Turns of the main Session so far. */
  readonly turns: readonly AssertFirstTurnHandle<Kind>[];
  user(definition: UserDefinition): UserHandle<Kind>;
  user(instructions: string, options?: UserOptions): UserHandle<Kind>;
  /** 登记当前 Attempt 后续封存证据需要隐藏的原文。每个值至少 8 个字符，实际发送内容保持原样。 */
  sensitiveValues(...values: readonly string[]): void;
  /** 保存 JSON 值或 Quantity 供结果展示，不登记 Assertion，也不影响 Verdict、score 或 coverage。 */
  note: AssertFirstCoreTestContext<Kind>["note"];
  /** 登记评估结束并完成判定后执行的收尾回调。回调逆序执行，失败时追加诊断。 */
  onCleanup: AssertFirstCoreTestContext<Kind>["onCleanup"];
  readonly evaluationKind: Kind;
  send(
    input: string | { readonly text: string; readonly files?: readonly InputFile[] | undefined },
    options?: SendOptions<Kind>,
  ): Promise<AssertFirstTurnHandle<Kind>>;
  sendFile(path: string, text?: string, options?: DriveOptions): Promise<AssertFirstTurnHandle<Kind>>;
  requireInputRequest(filter?: InputRequestFilter): InputRequest;
  respond(
    answers: string | AssertFirstRespondAnswer | readonly AssertFirstRespondAnswer[],
    options?: DriveOptions,
  ): Promise<AssertFirstTurnHandle<Kind>>;
  respondAll(optionId: string, options?: DriveOptions): Promise<AssertFirstTurnHandle<Kind>>;
  readonly eventOccurrences: ManagedEventOccurrences<"attempt">;
  newSession(): AssertFirstSessionHandle<Kind>;
  readonly signal: AbortSignal;
  readonly model: string | undefined;
  readonly reasoningEffort: string | undefined;
  readonly flags: ExperimentFlags;
  progress(update: import("../types.ts").ProgressUpdate): void;
  diagnostic(input: import("../types.ts").DiagnosticInput): void;
  log(message: string): void;
  skip(reason: string): never;
  group<Value>(title: string, body: () => Value | PromiseLike<Value>): Promise<Awaited<Value>>;
  check: import("../assertions/api.ts").AssertionCheck<Kind, AgentMatchContext<"attempt">>;
  require: import("../assertions/api.ts").AssertionRequire<AgentMatchContext<"attempt">>;
  judge: ScopedJudgeFunction<Kind, AgentMatchContext<"attempt">>;
  grade: ScopedGradeFunction<Kind>;
  readonly toolCalls: ManagedToolCalls<"attempt">;
  readonly sandbox: AssertFirstSandbox<Kind>;
  readonly observability: import("../o11y/types.ts").ObservabilitySummary;
  readonly usage: EvalUsage;
  succeeded(): BooleanAssertionHandle<Kind, void>;
  calledTool(match: ToolMatch | ToolOccurrenceMatch): BooleanAssertionHandle<Kind, void>;
  calledTool(name: string, options?: ToolMatchOptions): BooleanAssertionHandle<Kind, void>;
  calledTool(options: ToolMatchOptions): BooleanAssertionHandle<Kind, void>;
  notCalledTool(match: ToolMatch): BooleanAssertionHandle<Kind, void>;
  notCalledTool(name: string, options?: ToolMatchOptions): BooleanAssertionHandle<Kind, void>;
  notCalledTool(options: ToolMatchOptions): BooleanAssertionHandle<Kind, void>;
  toolOrder(matches: readonly [ToolMatch, ToolMatch, ...ToolMatch[]]): BooleanAssertionHandle<Kind, void>;
  eventOrder(matches: readonly [EventMatch, EventMatch, ...EventMatch[]]): BooleanAssertionHandle<Kind, void>;
  usedNoTools(): BooleanAssertionHandle<Kind, void>;
  noFailedActions(): BooleanAssertionHandle<Kind, void>;
  event(match: EventMatch | EventOccurrenceMatch): BooleanAssertionHandle<Kind, void>;
  notEvent(match: EventMatch): BooleanAssertionHandle<Kind, void>;
  loadedSkill(skill?: string | BooleanMatch<string, string, "value">): BooleanAssertionHandle<Kind, void>;
  notLoadedSkill(skill?: string | BooleanMatch<string, string, "value">): BooleanAssertionHandle<Kind, void>;
  readonly elapsedMs: import("../assertions/match.ts").NumericMaterial;
  maxTokens(max: number): BooleanAssertionHandle<Kind, number>;
  maxCost(usd: number | string): BooleanAssertionHandle<Kind, string>;
} & (Kind extends "score" ? { readonly score: ScoreFunction } : {});

/** Supplies readonly Agent facts for the current turn, session or Attempt; managed collections cannot be mixed across receivers or Attempts. */
export interface AgentMatchContext<Scope extends "turn" | "session" | "attempt" = "attempt"> {
  readonly scope: Scope;
  readonly toolCalls: ManagedToolCalls<Scope>;
  readonly eventOccurrences: ManagedEventOccurrences<Scope>;
  readonly usage: EvalUsage;
}
type AssertionScope = "turn" | "session" | "attempt";
type ScopeStatus = "completed" | "failed" | "waiting" | "not-started";
type ScopeCoverage = import("../assertions/coverage.ts").ResolvedEvidenceCoverage;

function scopeCriterion(
  scope: AssertionScope,
  assertion: "succeeded" | "no-failed-actions" = "succeeded",
): AssertionCriterion {
  return {
    kind: "scope-status" as const,
    scope,
    assertion,
  };
}

function scopeCoverageState(
  coverage: ScopeCoverage,
  channel: "actions" | "status",
): "complete" | "partial" | "unavailable" {
  return coverage[channel].status;
}

function succeededHandle<Kind extends RuntimeKind>(input: {
  readonly runtime: AssertionsRuntime<Kind>;
  readonly scope: AssertionScope;
  readonly status: ScopeStatus;
  readonly coverage: ScopeCoverage;
  readonly snapshot: unknown;
}): BooleanAssertionHandle<Kind, void> {
  const captured = captureAssertionSnapshot({
    scope: input.scope,
    assertion: "succeeded",
    status: input.status,
    coverage: input.coverage.status.status,
    snapshot: input.snapshot,
  });
  return input.runtime.registerBoolean<void>({
    criterion: scopeCriterion(input.scope),
    subject: captured.material,
    coverage: captured.coverage,
    limitations: captured.limitations,
    evaluate: () =>
      Effect.sync(function succeededResult() {
        if (input.status === "not-started") return mismatchedVoid();
        if (scopeCoverageState(input.coverage, "status") !== "complete") {
          return unavailableDiffResult();
        }
        if (input.status === "completed") return matchedVoid();
        return mismatchedVoid();
      }),
    terminalCriterion: () => scopeCriterion(input.scope),
    terminalEvidence: () => [],
    terminalReceipt: () => undefined,
    evidence: [],
    interruptedMatcherArtifact: undefined,
  });
}

interface MatcherScopeTurn {
  readonly observed: ObservedTurnSnapshot;
  readonly events: readonly StreamEvent[];
  readonly outcome: "completed" | "failed" | "waiting";
}

type ProjectedMatcherCandidate<Candidate> =
  | { readonly state: "available"; readonly value: Candidate }
  | { readonly state: "unavailable"; readonly reason: string };

interface MatcherSourceProjection {
  readonly state: "available" | "invalid";
  readonly events: readonly ObservedEventLedgerRow[];
  readonly toolOccurrences: readonly ObservedToolOccurrenceLedgerRow[];
  readonly occurrenceCandidates: ReadonlyMap<string, LogicalToolOccurrence>;
  readonly orphanFinishes: readonly OrphanToolOperationFinish[];
}

type ResolveObservedEvaluation = (snapshot: ObservedTurnSnapshot) => ObservedEvaluationSegment | undefined;

interface ToolScopeSnapshot {
  readonly occurrences: readonly LogicalToolOccurrence[];
  readonly rows: readonly MatcherSourceRow<ProjectedMatcherCandidate<LogicalToolOccurrence>>[];
  readonly orphanFinishes: readonly OrphanToolOperationFinish[];
  readonly sourceSnapshot: MatcherSourceSnapshot;
  readonly coverage: ScopeCoverage;
  readonly snapshot: unknown;
}

interface ToolScopeProjectionCache {
  readonly cutKey: string;
  readonly value: ToolScopeSnapshot;
}

function toolScopeCutKey(sourceSnapshot: MatcherSourceSnapshot, snapshot: unknown): string {
  const encoded = JSON.stringify([sourceSnapshot, snapshot]);
  if (encoded === undefined) {
    throw new Error("Tool scope cut must be JSON-serializable");
  }
  return encoded;
}

function unavailableSourceSnapshot(snapshot: MatcherSourceSnapshot): MatcherSourceSnapshot {
  return { ...snapshot, collectionAtCut: "unavailable" as const };
}

function projectMatcherSources(
  turns: readonly MatcherScopeTurn[],
  resolveEvaluation: ResolveObservedEvaluation,
): MatcherSourceProjection {
  const evaluation = turns.map((turn) => resolveEvaluation(turn.observed));
  if (evaluation.some((segment) => segment === undefined)) {
    return {
      state: "invalid" as const,
      events: [],
      toolOccurrences: [],
      occurrenceCandidates: new Map<string, LogicalToolOccurrence>(),
      orphanFinishes: [],
    };
  }
  const segments = evaluation as readonly ObservedEvaluationSegment[];
  const projected = projectObservedSourceEvents(segments);
  const logicalTurns: readonly LogicalToolOccurrenceScopeTurn[] = segments.map((segment, index) => ({
    session: segment.sessionId,
    turn: segment.turnId,
    turnOrdinal: index + 1,
    events: segment.events,
    outcome: turns[index]!.outcome,
  }));
  const logical = deriveScopedLogicalToolOccurrences(logicalTurns);
  if (projected.state === "invalid") {
    return {
      state: "invalid" as const,
      events: [],
      toolOccurrences: [],
      occurrenceCandidates: new Map<string, LogicalToolOccurrence>(),
      orphanFinishes: logical.orphanFinishes,
    };
  }

  const occurrenceCandidates = new Map<string, LogicalToolOccurrence>();
  for (const occurrence of logical.occurrences) {
    const segment = segments[occurrence.start.turnOrdinal - 1];
    const start = segment?.items[occurrence.start.eventOrdinal];
    if (segment === undefined || start?.kind !== "tool-start") continue;
    occurrenceCandidates.set(start.toolOccurrenceId, {
      ...occurrence,
      id: start.toolOccurrenceId,
      session: segment.sessionId,
      turn: segment.turnId,
    });
  }
  return {
    state: "available" as const,
    events: projected.events,
    toolOccurrences: projected.toolOccurrences,
    occurrenceCandidates,
    orphanFinishes: logical.orphanFinishes,
  };
}

function exactToolLocator(toolOccurrenceId: string): MatcherSourceLocator {
  return {
    kind: "tool-occurrence" as const,
    toolOccurrenceId,
    relation: { state: "exact" as const },
  };
}

function projectToolScope(input: {
  readonly turns: readonly MatcherScopeTurn[];
  readonly sourceSnapshot: MatcherSourceSnapshot;
  readonly homeTurnId?: string;
  readonly coverage: ScopeCoverage;
  readonly snapshot: unknown;
  readonly resolveEvaluation: ResolveObservedEvaluation;
}): ToolScopeSnapshot {
  const projection = projectMatcherSources(input.turns, input.resolveEvaluation);
  const sourceSnapshot =
    projection.state === "invalid" ? unavailableSourceSnapshot(input.sourceSnapshot) : input.sourceSnapshot;
  const sourceRows =
    input.homeTurnId === undefined
      ? projection.toolOccurrences
      : projection.toolOccurrences.filter((row) => row.homeTurnId === input.homeTurnId);
  const rows = sourceRows.map((row) => {
    const candidate = projection.occurrenceCandidates.get(row.toolOccurrenceId);
    return {
      locator: exactToolLocator(row.toolOccurrenceId),
      sessionId: row.sessionId,
      sessionSequence: row.startSessionSequence,
      candidate:
        candidate === undefined
          ? {
              state: "unavailable" as const,
              reason: "source-occurrence-material-unavailable",
            }
          : { state: "available" as const, value: candidate },
    };
  });
  return {
    occurrences: rows.flatMap((row) => (row.candidate.state === "available" ? [row.candidate.value] : [])),
    rows,
    orphanFinishes: projection.orphanFinishes,
    sourceSnapshot,
    coverage: input.coverage,
    snapshot: input.snapshot,
  };
}

function isToolMatchOptionsShorthand(value: unknown): value is ToolMatchOptions {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  if (isManagedToolMatch(value) || isManagedCollectionMatch(value)) return false;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  const keys = Object.keys(value);
  return keys.length > 0 && keys.every((k) => k === "input" || k === "output" || k === "status");
}

function resolveToolTarget(
  target: ToolMatch | ToolMatchOptions | string,
  options: ToolMatchOptions | undefined,
  label: "calledTool" | "notCalledTool",
): ToolMatch {
  if (typeof target === "string") return options === undefined ? toolMatch(target) : toolMatch(target, options);
  if (options !== undefined) throw new TypeError(`${label}(match) accepts only one argument`);
  if (isToolMatchOptionsShorthand(target)) return toolMatch(target);
  return assertManagedToolMatch(target, `${label}() match`);
}

function toolScopeCoverageReason(snapshot: ToolScopeSnapshot): string | undefined {
  const actions = snapshot.coverage.actions;
  // Missing command/not-command classification limits commandMatch(), not the
  // completeness of the already captured tool occurrence set. Tool name/input/
  // lifecycle counts remain decidable; commandMatch itself retains unavailable
  // evidence when an occurrence has no command projection.
  if (actions.status !== "complete" && actions.reason !== UNCLASSIFIED_TOOL_ACTIONS_REASON) {
    return `scope-actions-${actions.status}:${actions.reason}`;
  }
  if (snapshot.orphanFinishes.length > 0) {
    return `orphan-tool-finish:${snapshot.orphanFinishes.length}`;
  }
  return undefined;
}

function registerCollectionCheck<Kind extends RuntimeKind, Subject>(
  runtime: AssertionsRuntime<Kind>,
  subject: Subject,
  match: unknown,
): BooleanAssertionHandle<Kind, void> {
  return (runtime.t.check as unknown as (subject: Subject, match: unknown) => BooleanAssertionHandle<Kind, void>)(
    subject,
    match,
  );
}

function calledToolHandle<Kind extends RuntimeKind>(input: {
  readonly runtime: AssertionsRuntime<Kind>;
  readonly subject: ManagedToolCalls;
  readonly target: ToolMatch | ToolOccurrenceMatch | ToolMatchOptions | string;
  readonly options?: ToolMatchOptions | undefined;
}): BooleanAssertionHandle<Kind, void> {
  if (typeof input.target === "string") {
    return registerCollectionCheck(
      input.runtime,
      input.subject,
      input.options === undefined ? toolMatch(input.target) : toolMatch(input.target, input.options),
    );
  }
  if (input.options !== undefined) {
    throw new TypeError("calledTool(match) accepts only one argument");
  }
  if (isToolMatchOptionsShorthand(input.target)) {
    return registerCollectionCheck(input.runtime, input.subject, toolMatch(input.target));
  }
  if (!isManagedCollectionMatch(input.target)) {
    return registerCollectionCheck(
      input.runtime,
      input.subject,
      assertManagedToolMatch(input.target, "calledTool() match"),
    );
  }
  const spec = collectionMatchSpecOf(input.target);
  if (spec.kind !== "occurrence" || spec.domain !== "tool") {
    throw new TypeError("calledTool() accepts only a ToolMatch or positive ToolOccurrenceMatch");
  }
  if ((spec.quantifier.kind === "exact" || spec.quantifier.kind === "at-least") && spec.quantifier.count === 0) {
    throw new TypeError("calledTool() requires a positive occurrence; exactly(0) and atLeast(0) are invalid");
  }
  if (spec.quantifier.kind === "at-most" || spec.quantifier.kind === "less-than" || spec.quantifier.kind === "absent") {
    throw new TypeError("calledTool() does not accept an upper-bound occurrence Match");
  }
  return registerCollectionCheck(input.runtime, input.subject, input.target);
}

function notCalledToolHandle<Kind extends RuntimeKind>(input: {
  readonly runtime: AssertionsRuntime<Kind>;
  readonly subject: ManagedToolCalls;
  readonly target: ToolMatch | ToolMatchOptions | string;
  readonly options?: ToolMatchOptions | undefined;
}): BooleanAssertionHandle<Kind, void> {
  return registerCollectionCheck(
    input.runtime,
    input.subject,
    resolveToolTarget(input.target, input.options, "notCalledTool").exactly(0),
  );
}

function matchedVoid(diagnostic?: import("../assertions/match.ts").MatchDiagnostic): BooleanAssertionEvaluation<void> {
  return matchedAssertionEvaluation(undefined, diagnostic);
}

function mismatchedVoid(
  diagnostic?: import("../assertions/match.ts").MatchDiagnostic,
): BooleanAssertionEvaluation<void> {
  return mismatchedAssertionEvaluation(diagnostic);
}

function unavailableVoid(): BooleanAssertionEvaluation<void> {
  return unavailableAssertionEvaluation("evidence-unavailable");
}

function scopedBooleanHandle<Kind extends RuntimeKind>(input: {
  readonly runtime: AssertionsRuntime<Kind>;
  readonly criterion: AssertionCriterion;
  readonly snapshot: unknown;
  readonly interruptedMatcherArtifact?: import("../assertions/api.ts").MatcherQueryArtifact;
  readonly evaluate: () => Effect.Effect<BooleanAssertionEvaluation<void>, unknown, never>;
}): BooleanAssertionHandle<Kind, void> {
  const captured = captureAssertionSnapshot(input.snapshot);
  return input.runtime.registerBoolean<void>({
    criterion: input.criterion,
    subject: captured.material,
    coverage: captured.coverage,
    limitations: captured.limitations,
    interruptedMatcherArtifact: input.interruptedMatcherArtifact,
    evaluate: input.evaluate,
    terminalEvidence: () => [],
    terminalCriterion: () => input.criterion,
    terminalReceipt: () => undefined,
    evidence: [],
  });
}

function hasCompleteCoverage(coverage: ScopeCoverage, channel: "actions" | "events" | "usage"): boolean {
  return coverage[channel].status === "complete";
}

function assertNonNegativeFinite(value: unknown, label: string): asserts value is number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new TypeError(`${label} must be a finite non-negative number`);
  }
}

function usedNoToolsHandle<Kind extends RuntimeKind>(input: {
  readonly runtime: AssertionsRuntime<Kind>;
  readonly subject: ManagedToolCalls;
}): BooleanAssertionHandle<Kind, void> {
  return registerCollectionCheck(input.runtime, input.subject, toolMatch({}).exactly(0));
}

function noFailedActionsHandle<Kind extends RuntimeKind>(input: {
  readonly runtime: AssertionsRuntime<Kind>;
  readonly scope: AssertionScope;
  readonly events: readonly StreamEvent[];
  readonly coverage: ScopeCoverage;
  readonly snapshot: unknown;
}): BooleanAssertionHandle<Kind, void> {
  return scopedBooleanHandle({
    runtime: input.runtime,
    criterion: scopeCriterion(input.scope, "no-failed-actions"),
    snapshot: {
      scope: input.scope,
      assertion: "no-failed-actions",
      eventCount: input.events.length,
      coverage: input.coverage.actions,
      snapshot: input.snapshot,
    },
    evaluate: () =>
      Effect.sync(() => {
        const facts = deriveRunFacts(input.events);
        const failed =
          facts.toolCalls.some((call) => call.status === "failed") ||
          facts.subagentCalls.some((call) => call.status === "failed");
        if (failed) return mismatchedVoid();
        return hasCompleteCoverage(input.coverage, "actions") ? matchedVoid() : unavailableVoid();
      }),
  });
}

function toolOrderHandle<Kind extends RuntimeKind>(input: {
  readonly runtime: AssertionsRuntime<Kind>;
  readonly subject: ManagedToolCalls<"turn"> | ManagedToolCalls<"session">;
  readonly matches: readonly [ToolMatch, ToolMatch, ...ToolMatch[]];
}): BooleanAssertionHandle<Kind, void> {
  return registerCollectionCheck(input.runtime, input.subject, inOrder(input.matches));
}

function managedToolCalls(scope: AssertionScope, snapshot: ToolScopeSnapshot, check: object): ManagedToolCalls {
  const incompleteReason = toolScopeCoverageReason(snapshot);
  const collection = freezeManagedToolCalls({
    scope,
    sourceSnapshot: snapshot.sourceSnapshot,
    rows: snapshot.rows,
    ...(incompleteReason === undefined ? {} : { incompleteReason }),
    actionsCoverage: snapshot.coverage.actions,
    orphanFinishCount: snapshot.orphanFinishes.length,
    snapshot: snapshot.snapshot,
  });
  ownMaterialCollection(check, collection);
  return collection;
}

function managedEventOccurrences(
  scope: AssertionScope,
  snapshot: EventScopeSnapshot,
  check: object,
): ManagedEventOccurrences {
  const collection = freezeManagedEventOccurrences({
    scope,
    sourceSnapshot: snapshot.sourceSnapshot,
    rows: snapshot.rows,
    coverage: snapshot.coverage.events,
    snapshot: snapshot.snapshot,
    unassociatedOperation: snapshot.unassociatedOperation,
  });
  ownMaterialCollection(check, collection);
  return collection;
}

function eventHandle<Kind extends RuntimeKind>(input: {
  readonly runtime: AssertionsRuntime<Kind>;
  readonly subject: ManagedEventOccurrences;
  readonly match: EventMatch | EventOccurrenceMatch;
}): BooleanAssertionHandle<Kind, void> {
  if (!isManagedCollectionMatch(input.match)) {
    return registerCollectionCheck(input.runtime, input.subject, assertManagedEventMatch(input.match, "event() match"));
  }
  const spec = collectionMatchSpecOf(input.match);
  if (spec.kind !== "occurrence" || spec.domain !== "event") {
    throw new TypeError("event() accepts only an EventMatch or positive EventOccurrenceMatch");
  }
  if ((spec.quantifier.kind === "exact" || spec.quantifier.kind === "at-least") && spec.quantifier.count === 0) {
    throw new TypeError("event() requires a positive occurrence; exactly(0) and atLeast(0) are invalid");
  }
  if (spec.quantifier.kind === "at-most" || spec.quantifier.kind === "less-than" || spec.quantifier.kind === "absent") {
    throw new TypeError("event() does not accept an upper-bound occurrence Match");
  }
  return registerCollectionCheck(input.runtime, input.subject, input.match);
}

function notEventOccurrenceHandle<Kind extends RuntimeKind>(input: {
  readonly runtime: AssertionsRuntime<Kind>;
  readonly subject: ManagedEventOccurrences;
  readonly match: EventMatch;
}): BooleanAssertionHandle<Kind, void> {
  return registerCollectionCheck(
    input.runtime,
    input.subject,
    assertManagedEventMatch(input.match, "notEvent() match").exactly(0),
  );
}

function skillLoadMatch(skill: string | BooleanMatch<string, string, "value"> | undefined): EventMatch {
  return skill === undefined ? eventMatch("skill.loaded") : eventMatch("skill.loaded", { skill });
}

function loadedSkillHandle<Kind extends RuntimeKind>(input: {
  readonly runtime: AssertionsRuntime<Kind>;
  readonly subject: ManagedEventOccurrences;
  readonly skill?: string | BooleanMatch<string, string, "value"> | undefined;
}): BooleanAssertionHandle<Kind, void> {
  return registerCollectionCheck(input.runtime, input.subject, skillLoadMatch(input.skill));
}

function notLoadedSkillHandle<Kind extends RuntimeKind>(input: {
  readonly runtime: AssertionsRuntime<Kind>;
  readonly subject: ManagedEventOccurrences;
  readonly skill?: string | BooleanMatch<string, string, "value"> | undefined;
}): BooleanAssertionHandle<Kind, void> {
  return registerCollectionCheck(input.runtime, input.subject, skillLoadMatch(input.skill).exactly(0));
}

interface EventScopeSnapshot {
  readonly events: readonly EventOccurrenceView[];
  readonly rows: readonly MatcherSourceRow<{ readonly state: "available"; readonly value: EventOccurrenceView }>[];
  readonly unassociatedOperation: boolean;
  readonly sourceSnapshot: MatcherSourceSnapshot;
  readonly coverage: ScopeCoverage;
  readonly snapshot: unknown;
}

function eventLocator(row: ObservedEventLedgerRow): MatcherSourceLocator {
  if (row.event.kind === "tool-start") {
    return {
      kind: "event" as const,
      eventId: row.eventId,
      toolOccurrenceId: row.event.toolOccurrenceId,
      relation: { state: "exact" as const },
    };
  }
  if (row.event.kind === "tool-finish") {
    return row.event.occurrence.state === "exact"
      ? {
          kind: "event" as const,
          eventId: row.eventId,
          toolOccurrenceId: row.event.occurrence.toolOccurrenceId,
          relation: { state: "exact" as const },
        }
      : {
          kind: "event" as const,
          eventId: row.eventId,
          relation: {
            state: "unavailable" as const,
            reason: "ambiguous" as const,
          },
        };
  }
  return {
    kind: "event" as const,
    eventId: row.eventId,
    relation: { state: "exact" as const },
  };
}

function projectEventScope(input: {
  readonly turns: readonly MatcherScopeTurn[];
  readonly sourceSnapshot: MatcherSourceSnapshot;
  readonly coverage: ScopeCoverage;
  readonly snapshot: unknown;
  readonly resolveEvaluation: ResolveObservedEvaluation;
}): EventScopeSnapshot {
  const projection = projectMatcherSources(input.turns, input.resolveEvaluation);
  const baseSourceSnapshot =
    projection.state === "invalid" ? unavailableSourceSnapshot(input.sourceSnapshot) : input.sourceSnapshot;
  const turnIndex = new Map(input.turns.map((turn, index) => [turn.observed.turnId, index]));
  const eventOrdinals = new Map<string, Map<string, number>>();
  const evaluationSegments = new Map<string, ObservedEvaluationSegment>();
  for (const turn of input.turns) {
    const segment = input.resolveEvaluation(turn.observed);
    if (segment !== undefined) {
      evaluationSegments.set(turn.observed.turnId, segment);
      eventOrdinals.set(turn.observed.turnId, new Map(segment.items.map((event, index) => [event.eventId, index])));
    }
  }
  const toolNames = new Map(
    projection.events.flatMap((row) =>
      row.event.kind === "tool-start" ? [[row.event.toolOccurrenceId, row.event.tool] as const] : [],
    ),
  );
  const openSubagentNames = new Map<string, Map<string, string>>();
  const rows: MatcherSourceRow<{ readonly state: "available"; readonly value: EventOccurrenceView }>[] = [];
  let omittedProjection = false;
  let incompleteRelation = false;
  for (const row of projection.events) {
    if (
      row.event.kind === "thinking-summary" ||
      (row.event.kind === "input-request" && row.event.state !== "requested")
    ) {
      continue;
    }
    const turnOrdinal = turnIndex.get(row.turnId);
    const sourceTurnPresent = turnOrdinal !== undefined && input.turns[turnOrdinal] !== undefined;
    const eventOrdinal = eventOrdinals.get(row.turnId)?.get(row.eventId) ?? -1;
    const rawEvent =
      sourceTurnPresent && eventOrdinal >= 0 ? evaluationSegments.get(row.turnId)?.events[eventOrdinal] : undefined;
    let publicView: EventOccurrenceView | undefined;
    let resolvedSkill: string | undefined;
    let resolvedContext: { readonly text: string; readonly source?: string | undefined } | undefined;
    let resolvedCompaction: { readonly reason?: string | undefined } | undefined;
    let resolvedSubagent: { readonly name: string; readonly state: "started" | "completed" | "failed" } | undefined;
    let resolvedInputRequest:
      | { readonly prompt?: string | undefined; readonly action?: string | undefined }
      | undefined;
    let resolvedError: { readonly message: string } | undefined;
    if (row.event.kind === "message") {
      publicView = Object.freeze({ type: "message" as const, role: row.event.role, text: row.event.text });
    } else if (row.event.kind === "skill-load") {
      resolvedSkill = rawEvent?.type === "skill.loaded" ? rawEvent.skill : row.event.code;
      publicView = Object.freeze({ type: "skill.loaded" as const, skill: resolvedSkill });
    } else if (row.event.kind === "context-injection") {
      const text = rawEvent?.type === "context.injected" ? rawEvent.text : row.event.summary;
      const source = rawEvent?.type === "context.injected" ? rawEvent.source : undefined;
      resolvedContext = { text, source };
      publicView = Object.freeze({
        type: "context.injected" as const,
        text,
        ...(source === undefined ? {} : { source }),
      });
    } else if (row.event.kind === "compaction") {
      const reason =
        rawEvent?.type === "compaction"
          ? rawEvent.reason
          : row.event.summary === "Context compacted."
            ? undefined
            : row.event.summary;
      resolvedCompaction = { reason };
      publicView = Object.freeze({
        type: "compaction" as const,
        ...(reason === undefined ? {} : { reason }),
      });
    } else if (row.event.kind === "subagent") {
      let sessionSubagents = openSubagentNames.get(row.sessionId);
      if (sessionSubagents === undefined) {
        sessionSubagents = new Map();
        openSubagentNames.set(row.sessionId, sessionSubagents);
      }
      let name: string;
      if (rawEvent?.type === "operation.started" && rawEvent.operation.kind === "subagent") {
        name = rawEvent.operation.name;
        sessionSubagents.set(rawEvent.operationId, rawEvent.operation.name);
      } else if (rawEvent?.type === "operation.finished" && rawEvent.kind === "subagent") {
        name = sessionSubagents.get(rawEvent.operationId) ?? row.event.label;
        sessionSubagents.delete(rawEvent.operationId);
      } else {
        name = row.event.label;
      }
      resolvedSubagent = { name, state: row.event.state };
      publicView = Object.freeze({
        type: "subagent" as const,
        name,
        state: row.event.state,
      });
    } else if (row.event.kind === "input-request") {
      const prompt =
        rawEvent?.type === "input.requested"
          ? (rawEvent.request.prompt ?? rawEvent.request.display)
          : row.event.promptSummary === "Input requested."
            ? undefined
            : row.event.promptSummary;
      const action = rawEvent?.type === "input.requested" ? rawEvent.request.action : undefined;
      resolvedInputRequest = { prompt, action };
      publicView = Object.freeze({
        type: "input.requested" as const,
        ...(prompt === undefined ? {} : { prompt }),
        ...(action === undefined ? {} : { action }),
      });
    } else if (row.event.kind === "conversation-error") {
      const message = rawEvent?.type === "error" ? rawEvent.message : row.event.summary;
      resolvedError = { message };
      publicView = Object.freeze({
        type: "error" as const,
        message,
      });
    } else if (row.event.kind === "tool-start") {
      publicView = Object.freeze({
        type: "operation.started" as const,
        tool: Object.freeze({ name: row.event.tool }),
      });
    } else if (
      row.event.kind === "tool-finish" &&
      row.event.occurrence.state === "exact" &&
      row.event.outcome !== "cancelled"
    ) {
      const name = toolNames.get(row.event.occurrence.toolOccurrenceId);
      if (name !== undefined) {
        publicView = Object.freeze({
          type: "operation.finished" as const,
          tool: Object.freeze({ name }),
          status: row.event.outcome,
        });
      }
    }
    if (publicView === undefined) {
      omittedProjection = true;
      continue;
    }

    let value: EventOccurrenceView = publicView;
    if (sourceTurnPresent && eventOrdinal >= 0 && row.event.kind === "message") {
      value = makeAssertionMessageEvent({
        eventId: row.eventId,
        turnOrdinal: (turnOrdinal ?? 0) + 1,
        eventOrdinal,
        role: row.event.role,
        text: row.event.text,
      });
    } else if (sourceTurnPresent && eventOrdinal >= 0 && row.event.kind === "skill-load") {
      value = makeAssertionSkillEvent({
        eventId: row.eventId,
        turnOrdinal: (turnOrdinal ?? 0) + 1,
        eventOrdinal,
        skill: resolvedSkill ?? row.event.code,
      });
    } else if (sourceTurnPresent && eventOrdinal >= 0 && row.event.kind === "context-injection" && resolvedContext) {
      value = makeAssertionContextInjectedEvent({
        eventId: row.eventId,
        turnOrdinal: (turnOrdinal ?? 0) + 1,
        eventOrdinal,
        text: resolvedContext.text,
        source: resolvedContext.source,
      });
    } else if (sourceTurnPresent && eventOrdinal >= 0 && row.event.kind === "compaction" && resolvedCompaction) {
      value = makeAssertionCompactionEvent({
        eventId: row.eventId,
        turnOrdinal: (turnOrdinal ?? 0) + 1,
        eventOrdinal,
        reason: resolvedCompaction.reason,
      });
    } else if (sourceTurnPresent && eventOrdinal >= 0 && row.event.kind === "subagent" && resolvedSubagent) {
      value = makeAssertionSubagentEvent({
        eventId: row.eventId,
        turnOrdinal: (turnOrdinal ?? 0) + 1,
        eventOrdinal,
        name: resolvedSubagent.name,
        state: resolvedSubagent.state,
      });
    } else if (sourceTurnPresent && eventOrdinal >= 0 && row.event.kind === "input-request" && resolvedInputRequest) {
      value = makeAssertionInputRequestedEvent({
        eventId: row.eventId,
        turnOrdinal: (turnOrdinal ?? 0) + 1,
        eventOrdinal,
        prompt: resolvedInputRequest.prompt,
        action: resolvedInputRequest.action,
      });
    } else if (sourceTurnPresent && eventOrdinal >= 0 && row.event.kind === "conversation-error" && resolvedError) {
      value = makeAssertionErrorEvent({
        eventId: row.eventId,
        turnOrdinal: (turnOrdinal ?? 0) + 1,
        eventOrdinal,
        message: resolvedError.message,
      });
    } else if (
      sourceTurnPresent &&
      eventOrdinal >= 0 &&
      (row.event.kind === "tool-start" || row.event.kind === "tool-finish")
    ) {
      function eventToolOccurrenceId() {
        if (row.event.kind === "tool-start") return row.event.toolOccurrenceId;
        if (row.event.kind === "tool-finish" && row.event.occurrence.state === "exact")
          return row.event.occurrence.toolOccurrenceId;
        return undefined;
      }
      const toolOccurrenceId = eventToolOccurrenceId();
      const occurrence =
        toolOccurrenceId === undefined ? undefined : projection.occurrenceCandidates.get(toolOccurrenceId);
      if (occurrence !== undefined) {
        value = makeAssertionToolEvent({
          eventId: row.eventId,
          toolOccurrenceId: toolOccurrenceId ?? occurrence.id,
          turnOrdinal: (turnOrdinal ?? 0) + 1,
          eventOrdinal,
          occurrence,
          ...(row.event.kind === "tool-start"
            ? { type: "operation.started" }
            : { type: "operation.finished", status: row.event.outcome }),
        });
      } else {
        incompleteRelation = true;
      }
    } else {
      incompleteRelation = true;
    }
    rows.push({
      locator: eventLocator(row),
      sessionId: row.sessionId,
      sessionSequence: row.sessionSequence,
      candidate: { state: "available" as const, value },
    });
  }
  const sourceSnapshot =
    omittedProjection && baseSourceSnapshot.collectionAtCut === "complete"
      ? { ...baseSourceSnapshot, collectionAtCut: "partial" as const }
      : baseSourceSnapshot;
  return {
    events: rows.map((row) => row.candidate.value),
    rows,
    unassociatedOperation: projection.state === "invalid" || omittedProjection || incompleteRelation,
    sourceSnapshot,
    coverage: input.coverage,
    snapshot: input.snapshot,
  };
}

const DIFF_REFERENCE_PREVIEW = "agent-attributed send-window endpoint deltas";

function changedPathsCriterion(paths: readonly string[]): AssertionCriterion {
  return {
    kind: "sandbox-result" as const,
    operation: "changed-paths" as const,
    paths,
  };
}

function noChangesCriterion(): AssertionCriterion {
  return {
    kind: "sandbox-result" as const,
    operation: "no-changes" as const,
  };
}

function fileChangedCriterion(path: string, options: Readonly<FileChangedOptions>): AssertionCriterion {
  return {
    kind: "sandbox-result" as const,
    operation: "file-changed" as const,
    path,
    status: options.status,
    before: options.before?.name,
    after: options.after?.name,
  };
}

function fileDeletedCriterion(path: string): AssertionCriterion {
  return {
    kind: "sandbox-result" as const,
    operation: "file-deleted" as const,
    path,
  };
}

function notInDiffCriterion(pattern: RegExp, options: Readonly<WorkspaceDiffNotInOptions>): AssertionCriterion {
  if (options.content === "none")
    return {
      kind: "sandbox-diff-paths" as const,
      operation: "not-in-diff" as const,
      pattern: pattern.source,
      flags: pattern.flags,
    };
  return {
    kind: "sandbox-result" as const,
    operation: "not-in-diff" as const,
    pattern: pattern.source,
    flags: pattern.flags,
    content: options.content ?? "both",
  };
}

function diffReferenceMaterial(): AssertionMaterial {
  return {
    kind: "record-attachment" as const,
    preview: DIFF_REFERENCE_PREVIEW,
  };
}

function assertDiffPath(path: unknown, operation: string): asserts path is string {
  assertCanonicalWorkspaceRelativePath(path, `${operation} path`);
}

function normalizeFileChangedOptions(value: FileChangedOptions | undefined): Readonly<FileChangedOptions> {
  if (value === undefined) return {};
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("fileChanged() options must be an object");
  }
  for (const key of Object.keys(value)) {
    if (key !== "status" && key !== "before" && key !== "after") {
      throw new TypeError(`fileChanged() options has unknown key ${JSON.stringify(key)}`);
    }
  }
  if (
    value.status !== undefined &&
    value.status !== "added" &&
    value.status !== "modified" &&
    value.status !== "deleted"
  ) {
    throw new TypeError("fileChanged() options.status must be added, modified, or deleted");
  }
  return { ...value };
}

function normalizeNotInDiffOptions(
  value: WorkspaceDiffNotInOptions | undefined,
  operation = "notInDiff()",
): Readonly<WorkspaceDiffNotInOptions> {
  if (value === undefined) return {};
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError(`${operation} options must be an object`);
  }
  for (const key of Object.keys(value)) {
    if (key !== "content") throw new TypeError(`${operation} options has unknown key ${JSON.stringify(key)}`);
  }
  if (
    value.content !== undefined &&
    value.content !== "added" &&
    value.content !== "removed" &&
    value.content !== "both" &&
    value.content !== "none"
  ) {
    throw new TypeError(`${operation} options.content must be added, removed, both, or none`);
  }
  return { ...value };
}

async function endpointMatches(
  endpoint: AgentWorkspaceDiffEndpoint,
  match: BooleanMatch<string, string, "value"> | undefined,
): Promise<"matched" | "mismatched" | "unavailable"> {
  if (match === undefined) return "matched";
  if (endpoint.state === "absent") return "mismatched";
  if (endpoint.state === "elided") return "unavailable";
  const result = await evaluateBooleanMatch(match, endpoint.text);
  return result.state;
}

function unavailableDiffResult(): BooleanAssertionEvaluation<void> {
  return unavailableAssertionEvaluation("source-unavailable");
}

/**
 * Wraps a raw Sandbox capability with post-run Assertion registration. The
 * wrapper has no generic diff value: every call immediately declares exactly
 * one Assertion whose closure reads the single Attempt-owned frozen document.
 */
function createAssertFirstSandbox<Kind extends RuntimeKind>(input: {
  readonly agent: Agent;
  readonly agentApp?: object | undefined;
  /** The recorded view: an operation missing from this type cannot reach the author. */
  readonly sandbox: AuthorSandboxOperations;
  readonly runtime: AssertionsRuntime<Kind>;
  readonly late: AssertFirstLateResult;
  readonly workspaceAccessRequirement?: WorkspaceAccessRequirement | undefined;
  /** Restricts every diff Assertion to one send window, e.g. `turn2`; undefined reads all windows. */
  readonly window?: string | undefined;
}): AssertFirstSandbox<Kind> {
  const scopedDiff = (): PostRunWorkspaceDiffState => {
    const diff = input.late.diff;
    if (diff.state !== "available" || input.window === undefined) return diff;
    const windows = diff.document.windows.filter((window) => agentSendWindowId(window.identity) === input.window);
    if (windows.length === 0) return { state: "unavailable", reason: "send-window-missing" };
    return { state: "available", document: { ...diff.document, windows } };
  };
  const requireCapability = (method?: "startCommand" | "startShell"): void => {
    if (input.agent.kind !== "sandbox") {
      throw new Error(
        method === undefined
          ? `Agent ${JSON.stringify(input.agent.name)} does not provide sandbox; agent-attributed workspace diff Assertions are unavailable.`
          : `Agent ${JSON.stringify(input.agent.name)} does not provide sandbox.${method}; use a Sandbox Agent or remove the call.`,
      );
    }
  };
  const scopedCriterion = (criterion: AssertionCriterion): AssertionCriterion =>
    input.window === undefined ? criterion : ({ ...criterion, window: input.window } as AssertionCriterion);
  const register = (
    criterion: AssertionCriterion,
    evaluate: () => Effect.Effect<BooleanAssertionEvaluation<void>, unknown, never>,
    terminalEvidence?: () => readonly AssertionMaterial[],
  ): PostRunBooleanAssertionHandle<Kind, void> =>
    postRunBooleanAssertionHandle(
      input.runtime.registerBoolean<void>({
        criterion: scopedCriterion(criterion),
        subject: diffReferenceMaterial(),
        terminalEvidence: terminalEvidence ?? (() => []),
        terminalCriterion: () => scopedCriterion(criterion),
        terminalReceipt: () => undefined,
        evidence: [],
        coverage: { state: "complete" },
        limitations: [],
        evaluate,
        interruptedMatcherArtifact: undefined,
      }),
      input.runtime.evaluationKind,
    );

  const changedPaths = (paths: readonly string[]): PostRunBooleanAssertionHandle<Kind, void> => {
    requireCapability();
    if (!Array.isArray(paths)) throw new TypeError("changedPaths() requires an array of paths");
    for (const path of paths) assertDiffPath(path, "changedPaths()");
    validateExpectedTouchedPaths(paths);
    const expected = [...paths];
    return register(changedPathsCriterion(expected), () =>
      Effect.sync(() => {
        const diff = scopedDiff();
        if (diff.state !== "available") return unavailableDiffResult();
        return agentWorkspaceDiffPathsMatch(diff.document, expected) ? matchedVoid() : mismatchedVoid();
      }),
    );
  };

  // @concord-code
  // @concord-implements docs/feature/sandbox/README.md
  const changedOnlyWithin = (paths: readonly [string, ...string[]]): PostRunBooleanAssertionHandle<Kind, void> => {
    requireCapability();
    if (!Array.isArray(paths) || paths.length === 0)
      throw new TypeError(
        "changedOnlyWithin() requires at least one allowed path; use noChanges() for zero allowed paths",
      );
    for (const path of paths) {
      assertDiffPath(path, "changedOnlyWithin()");
      if (/[*?]/u.test(path))
        throw new TypeError(
          "changedOnlyWithin() does not support glob patterns; use the directory name directly for a directory prefix",
        );
    }
    const allowed = [...new Set(paths)].sort();
    return register({ kind: "sandbox-change-scope", paths: allowed }, () =>
      Effect.sync(() => {
        const diff = scopedDiff();
        if (diff.state !== "available") return unavailableDiffResult();
        const outside = [
          ...new Set(diff.document.windows.flatMap((window) => window.changes.map((change) => change.path))),
        ]
          .filter((path) => !allowed.some((prefix) => path === prefix || path.startsWith(`${prefix}/`)))
          .sort();
        return outside.length === 0
          ? matchedVoid()
          : mismatchedVoid(
              createMatchDiagnostic(
                "outside-allowed-paths",
                "Agent changes exceeded the allowed paths",
                [],
                allowed.slice(0, 16).join(", "),
                outside.slice(0, 16).join(", "),
                outside.length <= 16 ? undefined : `Showing 16 of ${outside.length} paths outside the allowed scope`,
              ),
            );
      }),
    );
  };

  // @concord-code
  // @concord-implements docs/feature/sandbox/README.md
  const unchangedWithin = (paths: readonly [string, ...string[]]): PostRunBooleanAssertionHandle<Kind, void> => {
    requireCapability();
    if (!Array.isArray(paths) || paths.length === 0)
      throw new TypeError("unchangedWithin() requires at least one protected path");
    for (const path of paths) {
      assertDiffPath(path, "unchangedWithin()");
      if (/[*?]/u.test(path))
        throw new TypeError(
          "unchangedWithin() does not support glob patterns; use the directory name directly for a directory prefix",
        );
    }
    const protectedPaths = [...new Set(paths)].sort();
    return register({ kind: "sandbox-unchanged-within", paths: protectedPaths }, () =>
      Effect.sync(() => {
        const diff = scopedDiff();
        if (diff.state !== "available") return unavailableDiffResult();
        const protectedChanges = [
          ...new Set(diff.document.windows.flatMap((window) => window.changes.map((change) => change.path))),
        ]
          .filter((path) => protectedPaths.some((prefix) => path === prefix || path.startsWith(`${prefix}/`)))
          .sort();
        return protectedChanges.length === 0
          ? matchedVoid()
          : mismatchedVoid(
              createMatchDiagnostic(
                "protected-paths-changed",
                "Agent changed protected paths",
                [],
                protectedPaths.slice(0, 16).join(", "),
                protectedChanges.slice(0, 16).join(", "),
                protectedChanges.length <= 16
                  ? undefined
                  : `Showing 16 of ${protectedChanges.length} paths within the protected scope`,
              ),
            );
      }),
    );
  };

  const fileChanged = (path: string, rawOptions?: FileChangedOptions): PostRunBooleanAssertionHandle<Kind, void> => {
    requireCapability();
    assertDiffPath(path, "fileChanged()");
    const options = normalizeFileChangedOptions(rawOptions);
    return register(fileChangedCriterion(path, options), () =>
      Effect.tryPromise({
        try: async () => {
          const diff = scopedDiff();
          if (diff.state !== "available") return unavailableDiffResult();
          let unavailable = false;
          for (const candidate of agentWorkspaceDiffChangesForPath(diff.document, path)) {
            if (options.status !== undefined && candidate.status !== options.status) continue;
            const before = await endpointMatches(candidate.before, options.before);
            const after = await endpointMatches(candidate.after, options.after);
            if (before === "matched" && after === "matched") {
              return matchedVoid();
            }
            // Both endpoint constraints belong to this one WindowChange. A
            // cross-send restore therefore remains visible, while a same-send
            // restore never became a ledger endpoint delta in the first place.
            if (before === "mismatched" || after === "mismatched") continue;
            if (before === "unavailable" || after === "unavailable") unavailable = true;
          }
          return unavailable ? unavailableDiffResult() : mismatchedVoid();
        },
        catch: (error) => error,
      }),
    );
  };

  const notInDiff = (
    pattern: RegExp,
    rawOptions?: WorkspaceDiffNotInOptions,
  ): PostRunBooleanAssertionHandle<Kind, void> => {
    requireCapability();
    if (!(pattern instanceof RegExp)) throw new TypeError("notInDiff() pattern must be a RegExp");
    const options = normalizeNotInDiffOptions(rawOptions);
    return register(notInDiffCriterion(pattern, options), () =>
      Effect.sync(() => {
        const diff = scopedDiff();
        if (diff.state !== "available") return unavailableDiffResult();
        const result = evaluateWorkspaceDiffNotIn(diff.document, pattern, options);
        if (result.state === "matched") return matchedVoid();
        if (result.state === "mismatched") return mismatchedVoid();
        return unavailableDiffResult();
      }),
    );
  };

  const inDiff = (
    pattern: RegExp,
    rawOptions?: WorkspaceDiffNotInOptions,
  ): PostRunBooleanAssertionHandle<Kind, void> => {
    requireCapability();
    if (!(pattern instanceof RegExp)) throw new TypeError("inDiff() pattern must be a RegExp");
    const options = normalizeNotInDiffOptions(rawOptions, "inDiff()");
    const frozenPattern = new RegExp(pattern.source, pattern.flags);
    let evidence: readonly AssertionMaterial[] = [];
    const criterion: AssertionCriterion =
      options.content === "none"
        ? {
            kind: "sandbox-diff-paths",
            operation: "in-diff",
            pattern: frozenPattern.source,
            flags: frozenPattern.flags,
          }
        : {
            kind: "sandbox-in-diff",
            pattern: frozenPattern.source,
            flags: frozenPattern.flags,
            content: options.content ?? "both",
          };
    return register(
      criterion,
      () =>
        Effect.sync(() => {
          const diff = scopedDiff();
          if (diff.state !== "available") return unavailableDiffResult();
          const result = evaluateWorkspaceDiffIn(diff.document, frozenPattern, options);
          if (result.state === "unavailable") return unavailableDiffResult();
          if (result.state === "mismatched") return mismatchedVoid();
          evidence = [
            {
              kind: "snapshot" as const,
              value: { path: result.path, preview: result.preview },
            },
          ];
          return matchedVoid(
            createMatchDiagnostic(
              "diff-pattern-witness",
              "Pattern matched agent changes",
              [],
              frozenPattern.toString(),
              `${result.path}: ${result.preview}`,
            ),
          );
        }),
      () => evidence,
    );
  };

  const noChanges = (): PostRunBooleanAssertionHandle<Kind, void> => {
    requireCapability();
    return register(noChangesCriterion(), () =>
      Effect.sync(() => {
        const diff = scopedDiff();
        if (diff.state !== "available") return unavailableDiffResult();
        return agentWorkspaceDiffPathsMatch(diff.document, []) ? matchedVoid() : mismatchedVoid();
      }),
    );
  };
  const fileDeleted = (path: string): PostRunBooleanAssertionHandle<Kind, void> => {
    requireCapability();
    assertDiffPath(path, "fileDeleted()");
    return register(fileDeletedCriterion(path), () =>
      Effect.sync(() => {
        const diff = scopedDiff();
        if (diff.state !== "available") return unavailableDiffResult();
        return agentWorkspaceDiffChangesForPath(diff.document, path).some((change) => change.status === "deleted")
          ? matchedVoid()
          : mismatchedVoid();
      }),
    );
  };
  const registerWorkspaceAccess = (
    polarity: WorkspaceAccessAssertionPolarity,
    methodName: "accessedWorkspace" | "didNotAccessWorkspace",
    rawMatch: WorkspaceAccessMatch,
  ): PostRunBooleanAssertionHandle<Kind, void> => {
    requireCapability();
    const requirement = input.workspaceAccessRequirement;
    if (requirement === undefined) {
      throw new TypeError(
        `t.sandbox.${methodName}() requires workspaceAccess: { collection: "required" | "best-effort" } on the Eval definition.`,
      );
    }
    const match = validateWorkspaceAccessMatch(rawMatch, `t.sandbox.${methodName}()`);
    const summary = formatWorkspaceAccessMatchSummary(match);
    let evidence: readonly AssertionMaterial[] = [];
    const criterion: AssertionCriterion = {
      kind: "sandbox-workspace-access",
      polarity,
      collectionMode: requirement.collection,
      match,
      summary,
    };
    return register(
      criterion,
      () =>
        Effect.sync(() => {
          const collection = input.late.workspaceAccess;
          if (collection === undefined) {
            return unavailableAssertionEvaluation("evidence-unavailable");
          }
          const outcome = evaluateWorkspaceAccessAssertion(polarity, match, collection);
          evidence = [
            {
              kind: "snapshot" as const,
              value: outcome.evidence as unknown as AssertionSnapshotObject,
            },
          ];
          if (outcome.status === "unavailable") {
            return unavailableAssertionEvaluation("evidence-unavailable");
          }
          if (outcome.status === "matched") {
            return matchedVoid(
              outcome.evidence.witness === undefined
                ? undefined
                : createMatchDiagnostic(
                    "workspace-access-witness",
                    `Workspace access matched ${summary}`,
                    [],
                    summary,
                    outcome.evidence.witness.action === "rename"
                      ? `rename ${outcome.evidence.witness.from} -> ${outcome.evidence.witness.to} (${outcome.evidence.witness.outcome})`
                      : `${outcome.evidence.witness.action} ${outcome.evidence.witness.path} (${outcome.evidence.witness.outcome})`,
                  ),
            );
          }
          return mismatchedVoid(
            createMatchDiagnostic(
              "workspace-access-mismatch",
              outcome.evidence.witness === undefined
                ? `No attributed Agent workspace access matched ${summary}`
                : `Forbidden Agent workspace access matched ${summary}`,
              [],
              summary,
              outcome.evidence.witness === undefined
                ? undefined
                : outcome.evidence.witness.action === "rename"
                  ? `rename ${outcome.evidence.witness.from} -> ${outcome.evidence.witness.to} (${outcome.evidence.witness.outcome})`
                  : `${outcome.evidence.witness.action} ${outcome.evidence.witness.path} (${outcome.evidence.witness.outcome})`,
            ),
          );
        }),
      () => evidence,
    );
  };
  const accessedWorkspace = (match: WorkspaceAccessMatch): PostRunBooleanAssertionHandle<Kind, void> =>
    registerWorkspaceAccess("accessed", "accessedWorkspace", match);
  const didNotAccessWorkspace = (match: WorkspaceAccessMatch): PostRunBooleanAssertionHandle<Kind, void> =>
    registerWorkspaceAccess("did-not-access", "didNotAccessWorkspace", match);
  const view: AssertFirstSandbox<Kind> = {
    get workdir() {
      requireCapability();
      return input.sandbox.workdir;
    },
    runCommand: (cmd, args, options) => {
      requireCapability();
      return input.sandbox.runCommand(cmd, args, options);
    },
    runShell: (script, options) => {
      requireCapability();
      return input.sandbox.runShell(script, options);
    },
    runCommandOrThrow: (cmd, args, options) => {
      requireCapability();
      return input.sandbox.runCommandOrThrow(cmd, args, options);
    },
    runShellOrThrow: (script, options) => {
      requireCapability();
      return input.sandbox.runShellOrThrow(script, options);
    },
    async startCommand(cmd, args, options) {
      requireCapability("startCommand");
      return input.sandbox.startCommand(cmd, args, options);
    },
    async startShell(script, options) {
      requireCapability("startShell");
      return input.sandbox.startShell(script, options);
    },
    readText: (path) => {
      requireCapability();
      return input.sandbox.readText(path);
    },
    writeText: (path, content) => {
      requireCapability();
      return input.sandbox.writeText(path, content);
    },
    readBytes: (path) => {
      requireCapability();
      return input.sandbox.readBytes(path);
    },
    writeBytes: (path, content) => {
      requireCapability();
      return input.sandbox.writeBytes(path, content);
    },
    pathExists: (path) => {
      requireCapability();
      return input.sandbox.pathExists(path);
    },
    upload: (content, targetPath) => {
      requireCapability();
      return input.sandbox.upload(content, targetPath);
    },
    uploadFile: (source, targetPath) => {
      requireCapability();
      return input.sandbox.uploadFile(source, targetPath);
    },
    uploadDirectory: (sourceDir, targetDir, options) => {
      requireCapability();
      return input.sandbox.uploadDirectory(sourceDir, targetDir, options);
    },
    downloadFile: (sourcePath, target) => {
      requireCapability();
      return input.sandbox.downloadFile(sourcePath, target);
    },
    downloadDirectory: (sourceDir, targetDir, options) => {
      requireCapability();
      return input.sandbox.downloadDirectory(sourceDir, targetDir, options);
    },
    changedPaths,
    changedOnlyWithin,
    unchangedWithin,
    noChanges,
    fileChanged,
    fileDeleted,
    notInDiff,
    inDiff,
    accessedWorkspace,
    didNotAccessWorkspace,
  };
  Object.setPrototypeOf(view, null);
  return Object.freeze(view);
}

function freezeInputRequest(request: InputRequest): InputRequest {
  const freeze = <Value>(value: Value): Value => {
    if (value !== null && typeof value === "object") {
      for (const child of Object.values(value)) freeze(child);
      Object.freeze(value);
    }
    return value;
  };
  return freeze(structuredClone(request));
}

function requireInputRequest(session: RunSession, filter: InputRequestFilter | undefined): InputRequest {
  const matches = session.pendingInputRequests.filter((request) => {
    if (filter === undefined) return true;
    if (filter.id !== undefined && !matchesText(request.id ?? "", filter.id)) return false;
    if (filter.prompt !== undefined && !matchesText(request.prompt ?? "", filter.prompt)) return false;
    if (filter.display !== undefined && !matchesText(request.display ?? "", filter.display)) return false;
    if (filter.action !== undefined && !matchesText(request.action ?? "", filter.action)) return false;
    if (filter.input !== undefined && !matchesJson(request.input, filter.input)) return false;
    if (filter.optionIds !== undefined) {
      const options = new Set((request.options ?? []).map((option) => option.id));
      if (options.size !== filter.optionIds.length || !filter.optionIds.every((id) => options.has(id))) return false;
    }
    return true;
  });
  if (matches.length !== 1) {
    throw new Error(`Expected exactly one pending input request, found ${matches.length}`);
  }
  return matches[0]!;
}

function matchesText(actual: string, expected: string | RegExp): boolean {
  if (expected instanceof RegExp) {
    expected.lastIndex = 0;
    return expected.test(actual);
  }
  return actual === expected;
}

function requireRequestId(request: InputRequest): string {
  if (!request.id) throw new Error("Input request has no stable id");
  return request.id;
}

function validateOptionId(request: InputRequest, optionId: string): void {
  const ids = (request.options ?? []).map((option) => option.id);
  if (!ids.includes(optionId)) {
    throw new Error(`Option ${JSON.stringify(optionId)} is not available for this input request`);
  }
}

function resolveStringAnswer(session: RunSession, text: string): InputResponse {
  if (session.pendingInputRequests.length !== 1) {
    throw new Error(
      `A string response requires exactly one pending input request, found ${session.pendingInputRequests.length}`,
    );
  }
  const request = session.pendingInputRequests[0]!;
  const requestId = requireRequestId(request);
  return (request.options ?? []).some((option) => option.id === text)
    ? { requestId, optionId: text }
    : { requestId, text };
}

function buildRespondInput(
  session: RunSession,
  answers: readonly (string | AssertFirstRespondAnswer)[],
): { readonly text: string; readonly responses: readonly InputResponse[] } {
  const text: string[] = [];
  const responses: InputResponse[] = [];
  for (const answer of answers) {
    if (typeof answer === "string") {
      text.push(answer);
      responses.push(resolveStringAnswer(session, answer));
      continue;
    }
    const requestId = requireRequestId(answer.request);
    if ((answer.optionId === undefined) === (answer.text === undefined)) {
      throw new Error("A structured response needs exactly one of optionId or text");
    }
    if (answer.optionId !== undefined) {
      validateOptionId(answer.request, answer.optionId);
      text.push(answer.optionId);
      responses.push({ requestId, optionId: answer.optionId });
    } else {
      text.push(answer.text!);
      responses.push({ requestId, text: answer.text! });
    }
  }
  return { text: text.join("\n"), responses };
}

function mimeTypeFor(path: string): string {
  switch (extname(path).toLowerCase()) {
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".gif":
      return "image/gif";
    case ".webp":
      return "image/webp";
    default:
      return "application/octet-stream";
  }
}

function readInputFileEffect(path: string): Effect.Effect<InputFile, unknown> {
  return Effect.tryPromise({
    try: () => readFile(path),
    catch: (error) => error,
  }).pipe(
    Effect.map((bytes) => ({
      filename: basename(path),
      mimeType: mimeTypeFor(path),
      dataBase64: bytes.toString("base64"),
    })),
  );
}

/**
 * Builds the Adapter-neutral part of `t`. Agent contexts extend this exact
 * runtime instead of recreating Assertion, group, Judge, score, feedback, or
 * author-control semantics around a SessionManager.
 */
export function createAssertFirstCoreContext(deps: AssertFirstCoreContextDeps): {
  readonly context: AssertFirstCoreTestContext<RuntimeKind>;
  readonly state: AssertFirstCoreContextState;
} {
  const runtime: AssertionsRuntime<RuntimeKind> =
    deps.evaluationKind === "score"
      ? createAssertionsRuntime({
          evaluationKind: "score",
          executeStop: deps.executeStop,
          judge: deps.judge,
          signal: deps.signal,
          judgeUsage: deps.judgeUsage,
          judgePromptCache: deps.judgePromptCache,
          judgeTiming: deps.judgeTiming,
          redactEvidenceText: deps.redactEvidenceText,
          priorJudgeResults: deps.priorJudgeResults,
        })
      : createAssertionsRuntime({
          evaluationKind: "pass",
          executeStop: deps.executeStop,
          judge: deps.judge,
          signal: deps.signal,
          judgeUsage: deps.judgeUsage,
          judgePromptCache: deps.judgePromptCache,
          judgeTiming: deps.judgeTiming,
          redactEvidenceText: deps.redactEvidenceText,
          priorJudgeResults: deps.priorJudgeResults,
        });
  // Preserve the function identity: contextual Matches resolve their bound
  // receiver through this check, independently of JavaScript's call-site `this`.
  const check = runtime.t.check;
  const require = createScopedAssertionRequire(check);
  const isAnchorGradeOptions = (value: unknown): value is AnchorGradeOptions =>
    typeof value === "object" && value !== null && !Array.isArray(value) && "anchors" in value;
  const checkMaterial = runtime.t.check as (
    subject: unknown,
    match: unknown,
  ) => MeasurementAssertionHandle<RuntimeKind>;
  const assertInlineRubric = (label: "judge" | "grade", subject: unknown, rubric: unknown): void => {
    if (managedScoreMatchOf(subject) !== undefined || managedScoreMatchOf(rubric) !== undefined) {
      throw new TypeError(
        `${label}() writes its rubric inline. Register a ready-made Match with check(material, match).`,
      );
    }
  };
  const judge = ((subject: unknown, rubric: unknown, options?: unknown, ...extra: readonly unknown[]) => {
    if (extra.length > 0) throw new TypeError("judge() accepts (material, rubric, options?) or (rubric, { evidence })");
    runtime.assertAuthoringOpen();
    assertAssertionSubject(subject, "judge");
    assertInlineRubric("judge", subject, rubric);
    const selected =
      options === undefined
        ? judgeWithEvidence<RuntimeKind>(check, [subject, rubric], (evidence) => evidence as ContextualMatch)
        : undefined;
    if (selected !== undefined) return selected;
    if (typeof rubric !== "string") throw new TypeError("judge() rubric must be a string. Use grade() for a scale.");
    return checkMaterial(subject, defineJudge(rubric, options as Omit<JudgeOptions, "rubric"> | undefined));
  }) as JudgeFunction<RuntimeKind>;
  const grade = ((subject: unknown, scale: unknown, options?: unknown, ...extra: readonly unknown[]) => {
    if (extra.length > 0) throw new TypeError("grade() accepts (material, rubric | criteria | { anchors }, options?)");
    runtime.assertAuthoringOpen();
    assertAssertionSubject(subject, "grade");
    assertInlineRubric("grade", subject, scale);
    if (isAnchorGradeOptions(scale)) {
      if (options !== undefined) throw new TypeError("grade(material, { anchors, ... }) accepts two arguments");
      return checkMaterial(subject, defineGrade(scale));
    }
    if (Array.isArray(scale))
      return checkMaterial(
        subject,
        defineGrade(scale as unknown as GradeChecklist, options as ChecklistGradeOptions | undefined),
      );
    if (typeof scale !== "string") {
      throw new TypeError("grade() needs a rubric string, a criteria array or { anchors }");
    }
    return checkMaterial(subject, defineGrade(scale, options as Omit<GradeOptions, "rubric"> | undefined));
  }) as GradeFunction<RuntimeKind>;
  const state: AssertFirstCoreContextState = {
    assertions: runtime,
    notes: new AttemptNotesCollector(),
    skipReason: undefined,
  };
  const sensitiveValues = deps.sensitiveValues ?? new Set<string>();
  const readUsage = (): EvalUsage => {
    runtime.assertAuthoringOpen();
    return (
      deps.readUsage?.() ??
      projectAgentEvalUsage({
        contributions: [],
        scope: "attempt",
        pricing: undefined,
      })
    );
  };
  const elapsedMs = (): import("../assertions/match.ts").NumericMaterial => {
    runtime.assertAuthoringOpen();
    const value = deps.elapsedMs?.();
    // A replay cannot measure the original moment again.
    deps.interactions.recorder.begin("elapsedMs", () => ({})).complete(() => ({ ms: value ?? null }));
    const provenance = { source: "runtime", scope: "attempt", unit: "milliseconds", cut: "call-time" };
    return value === undefined || !Number.isFinite(value) || value < 0
      ? {
          state: "unavailable",
          reason: "runtime-timing-not-recorded",
          provenance,
          unit: undefined,
        }
      : {
          state: "exact",
          value,
          provenance,
          unit: undefined,
        };
  };
  const { maxTokens, maxCost } = usageBudgetMethods(runtime, readUsage);
  const base = {
    onCleanup: deps.onCleanup,
    note: (
      label: string,
      value: import("../shared/types.ts").JsonValue | import("../assertions/quantity.ts").Quantity,
    ): void => {
      runtime.assertAuthoringOpen();
      state.notes.add(label, value);
    },
    get usage() {
      return readUsage();
    },
    get elapsedMs() {
      return elapsedMs();
    },
    maxTokens,
    maxCost,
    evaluationKind: deps.evaluationKind,
    signal: deps.signal,
    model: deps.model,
    reasoningEffort: deps.reasoningEffort,
    flags: deps.flags,
    sensitiveValues: (...values: readonly string[]): void => {
      runtime.assertAuthoringOpen();
      registerAttemptSensitiveValues(sensitiveValues, values);
    },
    progress: (update: import("../types.ts").ProgressUpdate) => {
      if (deps.feedback !== undefined) {
        deps.feedback.progress(update);
      } else {
        deps.log(
          update.current === undefined || update.total === undefined
            ? update.message
            : `${update.message} (${update.current}/${update.total})`,
        );
      }
    },
    diagnostic: (input: import("../types.ts").DiagnosticInput) => deps.feedback?.diagnostic(input),
    log: deps.log,
    skip: (reason: string): never => {
      if (reason.trim() === "") throw new Error("skip() requires a non-empty reason");
      state.skipReason = reason;
      throw new EvalSkipped(reason);
    },
    group: runtime.t.group,
    check,
    require,
    judge,
    grade,
  };
  if (deps.evaluationKind === "score")
    Object.defineProperty(base, "score", { value: (runtime as AssertionsRuntime<"score">).t.score, enumerable: true });
  const context = Object.freeze(base);
  forwardJudgeAgentTarget(runtime.t, context);
  return {
    context: context as AssertFirstCoreTestContext<RuntimeKind>,
    state,
  };
}

function usageBudgetMethods<Kind extends RuntimeKind>(runtime: AssertionsRuntime<Kind>, readUsage: () => EvalUsage) {
  const maxTokens = (maximum: number, ...extra: readonly unknown[]): BooleanAssertionHandle<Kind, number> => {
    if (extra.length > 0) throw new TypeError("maxTokens() accepts exactly one maximum");
    assertNonNegativeFinite(maximum, "maxTokens() max");
    return runtime.t.check(readUsage().totalTokens, atMost(maximum)) as BooleanAssertionHandle<Kind, number>;
  };
  const maxCost = (maximum: number | string, ...extra: readonly unknown[]): BooleanAssertionHandle<Kind, string> => {
    if (extra.length > 0) throw new TypeError("maxCost() accepts exactly one maximum");
    const threshold = typeof maximum === "number" ? canonicalDecimalFromNumber(maximum) : maximum;
    if (threshold == null || !/^(?:0|[1-9]\d*)(?:\.\d*[1-9])?$/.test(threshold) || threshold.length > 128)
      throw new TypeError("maxCost() requires a nonnegative canonical USD amount");
    const usage = readUsage();
    const usd = usage.costs.values.find((cost) => cost.currency === "USD");
    const complete = usage.costs.state === "complete" && usage.costs.values.length === 1;
    const captured = captureAssertionSnapshot({
      source: usage.source,
      scope: usage.scope,
      cut: usage.cut,
      unit: "USD",
      threshold,
      amount: usd?.value ?? null,
      complete,
      costs: usage.costs,
    });
    return runtime.registerBoolean<string>({
      criterion: {
        kind: "value-match",
        subject: "explicit-value",
        matcher: { state: "declared", name: "max-cost-usd" },
      },
      subject: captured.material,
      coverage: captured.coverage,
      limitations: captured.limitations,
      evaluate: function evaluateMaxCost() {
        if (usd === undefined) return Effect.succeed(unavailableAssertionEvaluation("source-unavailable"));
        if (compareCanonicalDecimal(usd.value, threshold) > 0) return Effect.succeed(mismatchedAssertionEvaluation());
        if (complete) return Effect.succeed(matchedAssertionEvaluation(usd.value));
        return Effect.succeed(unavailableAssertionEvaluation("source-unavailable"));
      },
      terminalCriterion: () => ({
        kind: "value-match",
        subject: "explicit-value",
        matcher: { state: "declared", name: "max-cost-usd" },
      }),
      terminalReceipt: () => undefined,
      terminalEvidence: () => [],
      evidence: [],
      interruptedMatcherArtifact: undefined,
    });
  };
  return { maxTokens, maxCost };
}

/**
 * Creates the Context that Runner actually hands to `test(t)`. Its only
 * authoring state is the Attempt-local Assert-first runtime.
 */
export function createAssertFirstEvalContext(deps: AssertFirstContextDeps): {
  readonly context: AssertFirstTestContext<RuntimeKind>;
  readonly state: AssertFirstContextState;
} {
  const credentials = deps.credentials ?? createNiceEvalCredentials(deps.sensitiveValues);
  const manager = new SessionManager({
    sealed: deps.replay?.session,
    agent: deps.agent,
    agentApp: deps.agentApp,
    sandbox: deps.agentSandbox ?? deps.sandbox,
    evalId: deps.evalId,
    attempt: deps.attempt,
    evalGroup: deps.evalGroup,
    model: deps.model,
    reasoningEffort: deps.reasoningEffort,
    flags: deps.flags,
    experimentId: deps.experimentId,
    credentials,
    signal: deps.signal,
    requestEffect: deps.requestEffect,
    log: deps.log,
    telemetry: deps.telemetry,
    otel: deps.otel,
    pullTelemetry: deps.pullTelemetry,
    feedback: deps.feedback,
    onSendActive: deps.onSendActive,
    timingNow: deps.timingNow,
    onTurn: deps.onTurn,
    ledgerHooks: deps.ledgerHooks,
    concurrencySlot: deps.concurrencySlot,
    nextSourceOrder: deps.nextSourceOrder,
    sourceRegistry: deps.sourceRegistry,
    resources: deps.resources,
  });
  const readAttemptUsage = () =>
    projectAgentEvalUsage({
      contributions: manager.usageContributionsSnapshot(),
      scope: "attempt",
      pricing: deps.pricing,
    });
  const { recorder } = deps.interactions;
  // Only the author's view records. The Agent keeps its own reference to the same Sandbox.
  const authorSandbox = recordSandboxInteractions(deps.sandbox, recorder, {
    baseDir: deps.interactions.baseDir,
    signal: deps.signal,
    redact: deps.redactEvidenceText,
  });
  const core = createAssertFirstCoreContext({
    ...deps,
    readUsage: readAttemptUsage,
  });
  const runtime = core.state.assertions;
  const check = core.context.check;
  const judge = core.context.judge;
  const grade = core.context.grade;
  const extractOwnOption = (
    label: "judge" | "grade",
    options: Readonly<Record<string, unknown>>,
    key: "includeTurns" | "context",
  ): { readonly found: boolean; readonly value: unknown; readonly rest: Readonly<Record<string, unknown>> } => {
    if (!Object.hasOwn(options, key)) return { found: false, value: undefined, rest: options };
    const descriptor = Reflect.getOwnPropertyDescriptor(options, key);
    if (descriptor === undefined || !("value" in descriptor)) {
      throw new TypeError(`${label}() options.${key} must be a data property`);
    }
    const rest: Record<PropertyKey, unknown> = {};
    for (const ownKey of Reflect.ownKeys(options)) {
      if (ownKey === key) continue;
      const own = Reflect.getOwnPropertyDescriptor(options, ownKey);
      if (own !== undefined) Object.defineProperty(rest, ownKey, own);
    }
    return { found: true, value: descriptor.value, rest };
  };
  const extractIncludeTurns = (
    label: "judge" | "grade",
    options: Readonly<Record<string, unknown>>,
  ): { readonly includeTurns: boolean | undefined; readonly rest: Readonly<Record<string, unknown>> } => {
    const extracted = extractOwnOption(label, options, "includeTurns");
    if (!extracted.found) return { includeTurns: undefined, rest: options };
    if (extracted.value !== undefined && typeof extracted.value !== "boolean") {
      throw new TypeError(`${label}() options.includeTurns must be a boolean`);
    }
    return { includeTurns: extracted.value, rest: extracted.rest };
  };
  /** Adds the receiver's conversation as material when the author passes none or sets `includeTurns: true`. */
  const scopedMaterialArgs = (
    label: "judge" | "grade",
    args: readonly unknown[],
    readConversation: () => unknown,
  ): readonly unknown[] => {
    const [first, second, third] = args;
    const isOptions = (value: unknown): value is Readonly<Record<string, unknown>> =>
      typeof value === "object" && value !== null && !Array.isArray(value) && managedScoreMatchOf(value) === undefined;
    const isScale = (value: unknown) =>
      typeof value === "string" ||
      (label === "grade" && (Array.isArray(value) || (isOptions(value) && "anchors" in value)));
    // grade("rubric", { anchors, context }) is a rubric with options: only the scoped form accepts context.
    const isScopedAnchors = typeof first === "string" && isOptions(second) && "context" in second;
    const isExplicit = args.length > 2 || (args.length === 2 && isScale(second) && !isScopedAnchors);
    // judge() and grade() report a ready-made Match in either position.
    if (args.some((value) => managedScoreMatchOf(value) !== undefined)) return args;
    const attachTurns = (subject: unknown): unknown => {
      runtime.assertAuthoringOpen();
      assertAssertionSubject(subject, label);
      if (subject === undefined) throw new TypeError("Judge material cannot contain undefined");
      const conversation = readConversation();
      return subject === conversation ? conversation : { conversation, context: subject };
    };
    if (isExplicit) {
      if (args.length > 3) return args;
      // Anchor-only explicit form: grade(material, { anchors, includeTurns?, ... })
      if (label === "grade" && isOptions(second) && "anchors" in second) {
        if (args.length === 3 && third !== undefined) return args;
        const { includeTurns, rest } = extractIncludeTurns(label, second);
        if (includeTurns === undefined && rest === second) return args;
        const subject = includeTurns === true ? attachTurns(first) : first;
        return [subject, rest];
      }
      if (args.length === 3 && isOptions(third)) {
        const { includeTurns, rest } = extractIncludeTurns(label, third);
        if (includeTurns === undefined && rest === third) return args;
        const subject = includeTurns === true ? attachTurns(first) : first;
        return Reflect.ownKeys(rest).length === 0 ? [subject, second] : [subject, second, rest];
      }
      return args;
    }
    if (!isScale(first)) return [readConversation(), ...args];
    const options = isOptions(first) ? first : second;
    if (options !== undefined && !isOptions(options)) throw new TypeError(`${label}() options must be a plain object`);
    const { includeTurns, rest: withoutIncludeTurns } =
      options === undefined ? { includeTurns: undefined, rest: {} } : extractIncludeTurns(label, options);
    if (includeTurns === false) {
      throw new TypeError(
        `${label}() without explicit material always evaluates the conversation; includeTurns cannot be false`,
      );
    }
    const { value: context, rest } = extractOwnOption(label, withoutIncludeTurns, "context");
    const material = context === undefined ? readConversation() : { conversation: readConversation(), context };
    if (isOptions(first)) return [material, rest];
    return Reflect.ownKeys(rest).length === 0 ? [material, first] : [material, first, rest];
  };
  const createScopedJudge = <Kind extends RuntimeKind, S extends AssertionScope>(
    scopedCheck: object,
    frame: AgentHistoryFrame,
    readConversation: () => unknown,
  ): ScopedJudgeFunction<Kind, AgentMatchContext<S>> =>
    ((...args: readonly unknown[]) =>
      judgeWithEvidence<Kind>(scopedCheck, args, (evidence) => agentEvidenceSelector<S>(evidence, frame)) ??
      (judge as unknown as (...material: readonly unknown[]) => unknown)(
        ...scopedMaterialArgs("judge", args, readConversation),
      )) as ScopedJudgeFunction<Kind, AgentMatchContext<S>>;
  const createScopedGrade = <Kind extends RuntimeKind>(readConversation: () => unknown): ScopedGradeFunction<Kind> =>
    ((...args: readonly unknown[]) =>
      (grade as unknown as (...material: readonly unknown[]) => unknown)(
        ...scopedMaterialArgs("grade", args, readConversation),
      )) as ScopedGradeFunction<Kind>;
  const simulatedUserCleanups: Array<() => Promise<void>> = [];
  let simulatedUsersClosed = false;
  const closeSimulatedUsers = async () => {
    simulatedUsersClosed = true;
    deps.signal.removeEventListener("abort", abortSimulatedUsers);
    await Promise.all(simulatedUserCleanups.map((close) => close()));
  };
  const abortSimulatedUsers = () => {
    void closeSimulatedUsers().catch(() => undefined);
  };
  deps.signal.addEventListener("abort", abortSimulatedUsers, { once: true });
  const state: AssertFirstContextState = {
    simulatedUserFailure: undefined,
    closeSimulatedUsers,
    notes: core.state.notes,
    assertions: runtime,
    get skipReason() {
      return core.state.skipReason;
    },
    manager,
    late: { diff: { state: "pending" as const }, scripts: {}, workspaceAccess: undefined },
  };
  const resolveObservedEvaluation: ResolveObservedEvaluation = (snapshot) =>
    manager.observedEvaluationSegment(snapshot);

  interface TurnScopeSnapshot {
    readonly events: readonly StreamEvent[];
    readonly toolCalls: ManagedToolCalls<"turn">;
    readonly toolScope: ToolScopeSnapshot;
    readonly status: "completed" | "failed" | "waiting";
    readonly coverage: ScopeCoverage;
    readonly input: string;
    readonly output: string;
  }

  interface SessionScopeState {
    latestTurn: AssertFirstTurnHandle<RuntimeKind> | undefined;
    simulatedUserBusy: boolean;
    queuedDrives: number;
    readonly session: RunSession;
    readonly turns: MatcherScopeTurn[];
    readonly turnHandles: AssertFirstTurnHandle<RuntimeKind>[];
    started: boolean;
    inFlight: number;
    failed: boolean;
    toolScopeCache: ToolScopeProjectionCache | undefined;
  }

  const sessions: SessionScopeState[] = [];
  const turnOwners = new WeakMap<object, { readonly scope: SessionScopeState; readonly turnId: string }>();
  let attemptToolScopeCache: ToolScopeProjectionCache | undefined;
  const matcherSource = {
    family: "niceeval.agent-turns" as const,
  };
  const attemptScopeId =
    deps.attempt === undefined
      ? JSON.stringify(["niceeval.attempt-scope/1", manager.primary.sessionScopeId])
      : JSON.stringify(["niceeval.attempt-scope/1", deps.experimentId ?? null, deps.attempt.id, deps.attempt.index]);

  const collectionAtCut = (
    turns: readonly MatcherScopeTurn[],
    coverage: ScopeCoverage["actions" | "events"],
    allowUnclassifiedActions = false,
  ): "complete" | "partial" | "unavailable" => {
    if (coverage.status === "unavailable") return "unavailable";
    if (
      coverage.status === "partial" &&
      !(allowUnclassifiedActions && coverage.reason === UNCLASSIFIED_TOOL_ACTIONS_REASON)
    ) {
      return "partial";
    }
    return turns.every((turn) => resolveObservedEvaluation(turn.observed)?.collectionAtCut === "complete")
      ? "complete"
      : "unavailable";
  };

  const turnSourceSnapshot = (
    turn: MatcherScopeTurn,
    coverage: ScopeCoverage["actions" | "events"],
    allowUnclassifiedActions = false,
  ): Extract<MatcherSourceSnapshot, { readonly scope: "turn" }> => ({
    scope: "turn" as const,
    sessionId: turn.observed.sessionId,
    turnId: turn.observed.turnId,
    scopeId: turn.observed.turnId,
    throughSessionSequence: turn.observed.throughSessionSequence,
    source: matcherSource,
    collectionAtCut: collectionAtCut([turn], coverage, allowUnclassifiedActions),
  });

  const sessionSourceSnapshot = (
    scope: SessionScopeState,
    coverage: ScopeCoverage["actions" | "events"],
    allowUnclassifiedActions = false,
  ): Extract<MatcherSourceSnapshot, { readonly scope: "session" }> => {
    const observed = scope.session.observedSnapshot();
    return {
      scope: "session" as const,
      sessionId: observed.sessionId,
      scopeId: observed.sessionId,
      throughSessionSequence: observed.throughSessionSequence,
      source: matcherSource,
      collectionAtCut: collectionAtCut(observedMatcherTurns(observed.sessionId), coverage, allowUnclassifiedActions),
    };
  };

  const attemptSourceSnapshot = (
    turns: readonly MatcherScopeTurn[],
    coverage: ScopeCoverage["actions" | "events"],
    allowUnclassifiedActions = false,
  ): Extract<MatcherSourceSnapshot, { readonly scope: "attempt" }> => ({
    scope: "attempt" as const,
    scopeId: attemptScopeId,
    sessions: manager.observedAttemptCut().sessions,
    source: matcherSource,
    collectionAtCut: collectionAtCut(turns, coverage, allowUnclassifiedActions),
  });

  const coverageWhileInFlight = (coverage: ScopeCoverage): ScopeCoverage => ({
    ...coverage,
    actions: { status: "partial" as const, reason: "scope-still-running" },
    status: { status: "partial" as const, reason: "scope-still-running" },
  });

  const sessionCoverage = (scope: SessionScopeState): ScopeCoverage =>
    scope.inFlight === 0 ? scope.session.evidenceCoverage : coverageWhileInFlight(scope.session.evidenceCoverage);

  const sessionStatus = (scope: SessionScopeState): ScopeStatus => {
    if (!scope.started) return "not-started";
    if (scope.inFlight > 0) return "waiting";
    return scope.failed ? "failed" : scope.session.lastStatus;
  };

  const attemptCoverage = (): ScopeCoverage => {
    const active = sessions.filter((scope) => scope.started);
    if (active.length === 0) return manager.evidenceCoverage;
    if (active.some((scope) => scope.inFlight > 0)) return coverageWhileInFlight(manager.evidenceCoverage);
    return manager.evidenceCoverage;
  };

  const observedMatcherTurns = (sessionId?: string): readonly MatcherScopeTurn[] =>
    manager
      .observedSessionSnapshots()
      .filter((session) => sessionId === undefined || session.sessionId === sessionId)
      .flatMap((session) =>
        session.turns.map((observed) => ({
          observed,
          events: resolveObservedEvaluation(observed)?.events ?? [],
          outcome: manager.observedTurnState(observed)?.outcome ?? ("failed" as const),
        })),
      );

  const readDefaultHistory = (cut: MatcherSourceSnapshot): MaterialCollection<Readonly<Record<string, unknown>>> => {
    const ends =
      cut.scope === "attempt"
        ? new Map(cut.sessions.map((session) => [session.sessionId, session.throughSessionSequence]))
        : new Map([[cut.sessionId, cut.throughSessionSequence]]);
    const prefix = observedMatcherTurns().filter((turn) => {
      const end = ends.get(turn.observed.sessionId);
      return end !== undefined && turn.observed.throughSessionSequence <= end;
    });
    const selected = prefix.filter((turn) => cut.scope !== "turn" || turn.observed.turnId === cut.turnId);
    const projection = projectMatcherSources(prefix, resolveObservedEvaluation);
    let reason: string | undefined = manager.observedHistoryIncompleteReason();
    if (projection.state === "invalid") reason ??= "agent-history-invalid-relation";
    const active =
      cut.scope === "attempt"
        ? sessions.some((scope) => scope.inFlight > 0)
        : sessions.some((scope) => scope.session.observedSnapshot().sessionId === cut.sessionId && scope.inFlight > 0);
    if (active) reason ??= "scope-still-running";
    const items: { readonly id: string; readonly value: Readonly<Record<string, unknown>> }[] = [];
    for (const turn of selected) {
      const segment = resolveObservedEvaluation(turn.observed);
      if (segment === undefined) {
        reason ??= "agent-history-segment-unavailable";
        continue;
      }
      // Registered values hide persisted rows, while the Judge uses live
      // history. Retention limits and Adapter redaction still count as gaps.
      if (segment.historyLimited) reason ??= "agent-history-truncated";
      const coverage = manager.observedTurnState(turn.observed)?.coverage;
      for (const channel of ["events", "messages", "actions"] as const) {
        if (coverage?.[channel].status !== "complete")
          reason ??= coverage?.[channel].reason ?? `agent-history-${channel}-unavailable`;
      }
      segment.items.forEach((event, index) => {
        const raw = segment.events[index];
        if (raw === undefined) reason ??= "agent-history-event-unavailable";
        if ((raw?.truncated?.length ?? 0) > 0) reason ??= "agent-history-truncated";
        if (event.kind === "tool-finish" && event.occurrence.state !== "exact")
          reason ??= `agent-history-${event.occurrence.reason}`;
        function eventToolOccurrenceId() {
          if (event.kind === "tool-start") return event.toolOccurrenceId;
          if (event.kind === "tool-finish" && event.occurrence.state === "exact")
            return event.occurrence.toolOccurrenceId;
          return undefined;
        }
        const occurrenceId = eventToolOccurrenceId();
        const occurrence = occurrenceId === undefined ? undefined : projection.occurrenceCandidates.get(occurrenceId);
        const occurrenceMaterial = occurrence === undefined ? undefined : toolOccurrenceMaterial(occurrence);
        items.push(
          Object.freeze({
            id: event.eventId,
            value: Object.freeze({
              eventId: event.eventId,
              itemId: event.itemId,
              sessionId: segment.sessionId,
              turnId: segment.turnId,
              sessionSequence: event.sessionSequence,
              event: raw ?? event,
              observed: event,
              ...(occurrenceMaterial === undefined ? {} : { occurrence: occurrenceMaterial }),
              ordering: "first-session appearance, then sessionSequence; no cross-session causal order",
            }),
          }),
        );
      });
    }
    return reason === undefined
      ? Object.freeze({ state: "complete" as const, items: Object.freeze(items) })
      : Object.freeze({ state: "partial" as const, items: Object.freeze(items), reason });
  };

  const historyFrame = (): AgentHistoryFrame => ({ cut: undefined, read: readDefaultHistory });
  const latchHistoryCut = (frame: AgentHistoryFrame, cut: MatcherSourceSnapshot): MatcherSourceSnapshot => {
    frame.cut = cut;
    return cut;
  };
  const releaseHistoryFrame = (frame: AgentHistoryFrame): void => {
    frame.cut = undefined;
    frame.read = () => ({ state: "unavailable", reason: "agent-history-receiver-closed" });
  };

  const attemptStatus = (): ScopeStatus => {
    const active = sessions.filter((scope) => scope.started);
    if (active.length === 0) return "not-started";
    const statuses = active.map(sessionStatus);
    if (statuses.includes("waiting")) return "waiting";
    if (statuses.includes("failed")) return "failed";
    return "completed";
  };

  const sessionSnapshot = (scope: SessionScopeState) => ({
    sessionIndex: scope.session.index,
    turnCount: scope.session.turnCount,
    status: sessionStatus(scope),
    coverage: sessionCoverage(scope),
  });

  const attemptSnapshot = () => ({
    sessions: sessions.filter((scope) => scope.started).map((scope) => sessionSnapshot(scope)),
    status: attemptStatus(),
    coverage: attemptCoverage(),
  });

  const sessionToolScope = (scope: SessionScopeState): ToolScopeSnapshot => {
    const coverage = sessionCoverage(scope);
    const turns = observedMatcherTurns(scope.session.observedSnapshot().sessionId);
    const sourceSnapshot = sessionSourceSnapshot(scope, coverage.actions, true);
    const snapshot = {
      sessionIndex: scope.session.index,
      turnCount: scope.turns.length,
      status: sessionStatus(scope),
      coverage,
    };
    const cutKey = toolScopeCutKey(sourceSnapshot, snapshot);
    const cached = scope.toolScopeCache;
    if (cached !== undefined && cached.cutKey === cutKey) return cached.value;
    const value = projectToolScope({
      turns,
      sourceSnapshot,
      coverage,
      snapshot,
      resolveEvaluation: resolveObservedEvaluation,
    });
    scope.toolScopeCache = { cutKey, value };
    return value;
  };

  const attemptToolScope = (): ToolScopeSnapshot => {
    const active = sessions.filter((scope) => scope.started);
    const coverage = attemptCoverage();
    const turns = observedMatcherTurns();
    const sourceSnapshot = attemptSourceSnapshot(turns, coverage.actions, true);
    const snapshot = {
      sessions: active.map((scope) => ({
        sessionIndex: scope.session.index,
        turnCount: scope.turns.length,
        status: sessionStatus(scope),
        coverage: sessionCoverage(scope),
      })),
      status: attemptStatus(),
      coverage,
    };
    const cutKey = toolScopeCutKey(sourceSnapshot, snapshot);
    const cached = attemptToolScopeCache;
    if (cached !== undefined && cached.cutKey === cutKey) return cached.value;
    const value = projectToolScope({
      turns,
      sourceSnapshot,
      coverage,
      snapshot,
      resolveEvaluation: resolveObservedEvaluation,
    });
    attemptToolScopeCache = { cutKey, value };
    return value;
  };

  const sessionScopedEvents = (scope: SessionScopeState): readonly StreamEvent[] =>
    observedMatcherTurns(scope.session.observedSnapshot().sessionId).flatMap((turn) => turn.events);

  const sessionEventScope = (scope: SessionScopeState): EventScopeSnapshot => {
    const coverage = sessionCoverage(scope);
    return projectEventScope({
      turns: observedMatcherTurns(scope.session.observedSnapshot().sessionId),
      sourceSnapshot: sessionSourceSnapshot(scope, coverage.events),
      coverage,
      snapshot: sessionSnapshot(scope),
      resolveEvaluation: resolveObservedEvaluation,
    });
  };

  const attemptScopedEvents = (): readonly StreamEvent[] =>
    sessions
      .filter((scope) => scope.started)
      .flatMap((scope) =>
        observedMatcherTurns(scope.session.observedSnapshot().sessionId).flatMap((turn) => turn.events),
      );

  const attemptEventScope = (): EventScopeSnapshot => {
    const coverage = attemptCoverage();
    const turns = observedMatcherTurns();
    return projectEventScope({
      turns,
      sourceSnapshot: attemptSourceSnapshot(turns, coverage.events),
      coverage,
      snapshot: attemptSnapshot(),
      resolveEvaluation: resolveObservedEvaluation,
    });
  };

  // @concord-code
  // @concord-implements docs/feature/eval/README.md
  const conversationTurn = (turn: MatcherScopeTurn) => ({
    events: turn.events,
    reply: lastAssistantText(turn.events) ?? "",
    partial: ["events", "messages", "actions"].flatMap((channel) => {
      const coverage = manager.observedTurnState(turn.observed)?.coverage[channel as "events" | "messages" | "actions"];
      return coverage?.status === "complete" ? [] : [coverage?.reason ?? `${channel}-unavailable`];
    }),
  });

  const makeTurn = <Kind extends RuntimeKind>(
    scope: SessionScopeState,
    turn: Turn,
    input: string,
  ): AssertFirstTurnHandle<Kind> => {
    const events = [...turn.events];
    const scopedEvents = [{ type: "message" as const, role: "user" as const, text: input }, ...events];
    const coverage = manager.resolveTurnEvidenceCoverage(turn);
    const observed = observedSnapshotForTurn(turn);
    if (observed === undefined) {
      throw new Error("SessionManager returned a Turn without its sealed observed source snapshot");
    }
    const matcherTurn: MatcherScopeTurn = {
      observed,
      events: scopedEvents,
      outcome: turn.status,
    };
    scope.turns.push(matcherTurn);
    const scopeSnapshot = {
      sessionId: observed.sessionId,
      turnId: observed.turnId,
      throughSessionSequence: observed.throughSessionSequence,
      events: scopedEvents.length,
    };
    const toolScope = projectToolScope({
      turns: [matcherTurn],
      sourceSnapshot: turnSourceSnapshot(matcherTurn, coverage.actions, true),
      homeTurnId: observed.turnId,
      coverage,
      snapshot: scopeSnapshot,
      resolveEvaluation: resolveObservedEvaluation,
    });
    const eventScope = projectEventScope({
      turns: [matcherTurn],
      sourceSnapshot: turnSourceSnapshot(matcherTurn, coverage.events),
      coverage,
      snapshot: scopeSnapshot,
      resolveEvaluation: resolveObservedEvaluation,
    });
    const toolCalls = managedToolCalls("turn", toolScope, check) as ManagedToolCalls<"turn">;
    const eventOccurrences = managedEventOccurrences("turn", eventScope, check) as ManagedEventOccurrences<"turn">;
    const readTurnUsage = () => {
      runtime.assertAuthoringOpen();
      return projectAgentEvalUsage({
        contributions: manager.usageContributionsSnapshot().filter((call) => call.turnId === observed.turnId),
        scope: "turn",
        pricing: deps.pricing,
      });
    };
    const frame = historyFrame();
    const scopedCheck = createScopedAssertionCheck<Kind, AgentMatchContext<"turn">>(
      check,
      () =>
        Object.freeze({
          scope: "turn" as const,
          toolCalls,
          eventOccurrences,
          get usage() {
            return readTurnUsage();
          },
        }),
      () => latchHistoryCut(frame, turnSourceSnapshot(matcherTurn, coverage.actions, true)),
      () => releaseHistoryFrame(frame),
    );
    const snapshot: TurnScopeSnapshot = {
      events,
      toolCalls,
      toolScope,
      status: turn.status,
      coverage,
      input,
      output: lastAssistantText(events) ?? "",
    };
    const calledTool = (
      target: ToolMatch | ToolOccurrenceMatch | ToolMatchOptions | string,
      options?: ToolMatchOptions,
      ...extra: readonly unknown[]
    ) => {
      if (extra.length > 0) throw new TypeError("calledTool() accepts (match), (options), or (name, options?)");
      return calledToolHandle({
        runtime: runtime as AssertionsRuntime<Kind>,
        subject: snapshot.toolCalls,
        target,
        options,
      });
    };
    const notCalledTool = (
      target: ToolMatch | ToolMatchOptions | string,
      options?: ToolMatchOptions,
      ...extra: readonly unknown[]
    ) => {
      if (extra.length > 0) throw new TypeError("notCalledTool() accepts (match), (options), or (name, options?)");
      return notCalledToolHandle({
        runtime: runtime as AssertionsRuntime<Kind>,
        subject: snapshot.toolCalls,
        target,
        options,
      });
    };
    const toolOrder = (matches: readonly [ToolMatch, ToolMatch, ...ToolMatch[]], ...extra: readonly unknown[]) => {
      if (extra.length > 0) throw new TypeError("toolOrder() accepts exactly one ordered match list");
      return toolOrderHandle({
        runtime: runtime as AssertionsRuntime<Kind>,
        subject: snapshot.toolCalls,
        matches,
      });
    };
    const usedNoTools = (...extra: readonly unknown[]) => {
      if (extra.length > 0) throw new TypeError("usedNoTools() accepts no arguments");
      return usedNoToolsHandle({ runtime: runtime as AssertionsRuntime<Kind>, subject: snapshot.toolCalls });
    };
    const noFailedActions = (...extra: readonly unknown[]) => {
      if (extra.length > 0) throw new TypeError("noFailedActions() accepts no arguments");
      return noFailedActionsHandle({
        runtime: runtime as AssertionsRuntime<Kind>,
        scope: "turn",
        events: matcherTurn.events,
        coverage,
        snapshot: scopeSnapshot,
      });
    };
    const event = (match: EventMatch | EventOccurrenceMatch, ...extra: readonly unknown[]) => {
      if (extra.length > 0) throw new TypeError("event() accepts exactly one match");
      return eventHandle({
        runtime: runtime as AssertionsRuntime<Kind>,
        subject: eventOccurrences,
        match,
      });
    };
    const notEvent = (match: EventMatch, ...extra: readonly unknown[]) => {
      if (extra.length > 0) throw new TypeError("notEvent() accepts exactly one match");
      return notEventOccurrenceHandle({
        runtime: runtime as AssertionsRuntime<Kind>,
        subject: eventOccurrences,
        match,
      });
    };
    const eventOrder = (matches: readonly [EventMatch, EventMatch, ...EventMatch[]], ...extra: readonly unknown[]) => {
      if (extra.length > 0) throw new TypeError("eventOrder() accepts exactly one ordered match list");
      return registerCollectionCheck(runtime as AssertionsRuntime<Kind>, eventOccurrences, inOrder(matches));
    };
    const loadedSkill = (skill?: string | BooleanMatch<string, string, "value">, ...extra: readonly unknown[]) => {
      if (extra.length > 0) throw new TypeError("loadedSkill() accepts at most one argument");
      return loadedSkillHandle({
        runtime: runtime as AssertionsRuntime<Kind>,
        subject: eventOccurrences,
        skill,
      });
    };
    const notLoadedSkill = (skill?: string | BooleanMatch<string, string, "value">, ...extra: readonly unknown[]) => {
      if (extra.length > 0) throw new TypeError("notLoadedSkill() accepts at most one argument");
      return notLoadedSkillHandle({
        runtime: runtime as AssertionsRuntime<Kind>,
        subject: eventOccurrences,
        skill,
      });
    };
    const { maxTokens, maxCost } = usageBudgetMethods(runtime as AssertionsRuntime<Kind>, readTurnUsage);
    const windowSandbox = createAssertFirstSandbox({
      agent: deps.agent,
      sandbox: authorSandbox,
      runtime: runtime as AssertionsRuntime<Kind>,
      late: state.late,
      // An unbound Turn has no send window; its diff Assertions stay unavailable rather than reading all windows.
      window: sendWindowForTurn(turn) ?? "unbound",
    });
    const turnSandbox: AssertFirstTurnSandbox<Kind> = Object.freeze({
      changedPaths: windowSandbox.changedPaths,
      changedOnlyWithin: windowSandbox.changedOnlyWithin,
      unchangedWithin: windowSandbox.unchangedWithin,
      noChanges: windowSandbox.noChanges,
      fileChanged: windowSandbox.fileChanged,
      fileDeleted: windowSandbox.fileDeleted,
      inDiff: windowSandbox.inDiff,
      notInDiff: windowSandbox.notInDiff,
    });
    let handle!: AssertFirstTurnHandle<Kind>;
    const turnJudge = createScopedJudge<Kind, "turn">(scopedCheck, frame, () => handle);
    const turnGrade = createScopedGrade<Kind>(() => handle);
    handle = bindConversationMaterial(
      Object.freeze({
        evaluationKind: deps.evaluationKind as Kind,
        input: snapshot.input,
        sandbox: turnSandbox,
        events: snapshot.events,
        inputRequests: Object.freeze(
          snapshot.events.flatMap((event) =>
            event.type === "input.requested" ? [freezeInputRequest(event.request)] : [],
          ),
        ),
        toolCalls: snapshot.toolCalls,
        eventOccurrences,
        status: snapshot.status,
        reply: snapshot.output,
        data: turn.data,
        get usage() {
          return readTurnUsage();
        },
        get elapsedMs() {
          return core.context.elapsedMs;
        },
        check: scopedCheck,
        require: createScopedAssertionRequire(scopedCheck),
        judge: turnJudge,
        grade: turnGrade,
        succeeded: () =>
          succeededHandle({
            runtime: runtime as AssertionsRuntime<Kind>,
            scope: "turn",
            status: snapshot.status,
            coverage: snapshot.coverage,
            snapshot: scopeSnapshot,
          }),
        calledTool,
        notCalledTool,
        toolOrder,
        usedNoTools,
        noFailedActions,
        event,
        notEvent,
        eventOrder,
        loadedSkill,
        notLoadedSkill,
        maxTokens,
        maxCost,
      }),
      () => projectConversation([[conversationTurn(matcherTurn)]]),
    );
    bindScopedJudgeAgentTarget(runtime, handle, () => ({ input: snapshot.input, reply: snapshot.output }));
    scope.latestTurn = handle;
    scope.turnHandles.push(handle);
    turnOwners.set(handle, { scope, turnId: observed.turnId });
    return handle;
  };

  type TurnInteraction = {
    readonly complete: (turn: () => InteractionResult<"turn">) => void;
    readonly fail: () => void;
  };
  let repliedUsers = 0;
  const freezeObserved = <Value extends object>(
    surface: Parameters<typeof observeFactReads>[1],
    value: Value,
  ): Readonly<Value> => Object.freeze(observeFactReads(value, surface, () => recorder.observeFacts()));

  const recordedTurn = (session: RunSession, turn: Turn): InteractionResult<"turn"> => {
    const observed = observedSnapshotForTurn(turn);
    if (observed === undefined) throw new Error("SessionManager returned a Turn without its sealed snapshot");
    if (!isExactTurn(turn) || !manager.hasExactFailures(observed.turnId))
      throw new InteractionValueUnsupported("/turn");
    return {
      turnId: observed.turnId,
      sessionScopeId: session.sessionScopeId,
      nativeSessionId: session.id ?? null,
      window: sendWindowForTurn(turn) ?? null,
      status: turn.status,
      events: turn.events,
      ...(turn.data === undefined ? {} : { data: turn.data }),
      ...(turn.usage === undefined ? {} : { usage: turn.usage }),
      evidenceCoverage: manager.resolveTurnEvidenceCoverage(turn),
      observed,
      usageContributions: manager
        .usageContributionsSnapshot()
        .filter((contribution) => contribution.turnId === observed.turnId),
      rejectedSends: manager.rejectedSends(observed.turnId),
    };
  };

  const sendEffect = <Kind extends RuntimeKind>(
    scope: SessionScopeState,
    text: string,
    files?: readonly InputFile[],
    responses?: readonly InputResponse[],
    loc?: ReturnType<typeof captureLoc>,
    simulated?: TurnInteraction,
  ): Effect.Effect<AssertFirstTurnHandle<Kind>, unknown> => {
    const capturedLoc = loc ?? captureLoc({ registry: deps.sourceRegistry });
    // Every Turn an author can cause passes here once, outside the queue that serializes Sandbox sends.
    const interaction: TurnInteraction =
      simulated ??
      recorder.begin(
        "turn",
        () => ({
          session: scope.session.index,
          text,
          files: (files ?? []).map(({ filename, mimeType, dataBase64 }) => ({
            ...(filename === undefined ? {} : { filename }),
            mimeType,
            digest: interactionDigest(dataBase64),
          })),
          responses: responses ?? [],
        }),
        undefined,
        () => (files ?? []).map(({ dataBase64 }) => Buffer.from(dataBase64, "base64")),
      );
    return Effect.suspend(() => {
      scope.started = true;
      scope.inFlight += 1;
      return manager.sendEffect(scope.session, text, files, responses, capturedLoc).pipe(
        Effect.onExit((exit) =>
          Effect.sync(() => {
            if (Exit.isSuccess(exit)) interaction.complete(() => recordedTurn(scope.session, exit.value));
            else interaction.fail();
          }),
        ),
        Effect.map((turn) => makeTurn<Kind>(scope, turn, text)),
        Effect.tapError(() =>
          Effect.sync(() => {
            scope.failed = true;
          }),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            scope.inFlight -= 1;
          }),
        ),
      );
    });
  };

  const send = <Kind extends RuntimeKind>(
    scope: SessionScopeState,
    text: string,
    files?: readonly InputFile[],
    responses?: readonly InputResponse[],
  ): Promise<AssertFirstTurnHandle<Kind>> => {
    scope.queuedDrives += 1;
    return deps
      .requestEffect(sendEffect<Kind>(scope, text, files, responses, captureLoc({ registry: deps.sourceRegistry })))
      .finally(() => {
        scope.queuedDrives--;
      });
  };

  /**
   * The only failed-Turn rule. Every author-facing drive method returns through
   * it exactly once, after its last Turn. Those methods must stay `async` and
   * `await` this call: the registered Assertion takes its source location from
   * the async stack, which a bare `return promise` would cut off.
   */
  const settleDrive = async <Kind extends RuntimeKind>(
    turn: AssertFirstTurnHandle<Kind>,
    options: DriveOptions | undefined,
  ): Promise<AssertFirstTurnHandle<Kind>> => {
    if (turn.status === "failed" && options?.allowFailed !== true) await turn.succeeded().require();
    return turn;
  };

  /** Runs one author-facing drive method, so a missing `await` stays inside this Attempt. */
  const drive = <Value>(method: string, run: () => Promise<Value>): Promise<Value> => {
    const location = captureLoc({ registry: deps.sourceRegistry });
    return trackAuthorDrive(runtime, method, location, run());
  };

  const makeSession = <Kind extends RuntimeKind>(scope: SessionScopeState): AssertFirstSessionHandle<Kind> => {
    const session = scope.session;
    const sessionCalls = (): ManagedToolCalls<"session"> =>
      managedToolCalls("session", sessionToolScope(scope), check) as ManagedToolCalls<"session">;
    const sessionEventOccurrences = (): ManagedEventOccurrences<"session"> =>
      managedEventOccurrences("session", sessionEventScope(scope), check) as ManagedEventOccurrences<"session">;
    const readSessionUsage = () => {
      runtime.assertAuthoringOpen();
      return projectAgentEvalUsage({
        contributions: manager
          .usageContributionsSnapshot()
          .filter((call) => call.sessionScopeId === session.sessionScopeId),
        scope: "session",
        pricing: deps.pricing,
      });
    };
    const frame = historyFrame();
    const scopedCheck = createScopedAssertionCheck<Kind, AgentMatchContext<"session">>(
      check,
      () =>
        Object.freeze({
          scope: "session" as const,
          get toolCalls() {
            return sessionCalls();
          },
          get eventOccurrences() {
            return sessionEventOccurrences();
          },
          get usage() {
            return readSessionUsage();
          },
        }),
      () => latchHistoryCut(frame, sessionSourceSnapshot(scope, sessionCoverage(scope).actions, true)),
      () => releaseHistoryFrame(frame),
    );
    const toolOrder = (matches: readonly [ToolMatch, ToolMatch, ...ToolMatch[]], ...extra: readonly unknown[]) => {
      if (extra.length > 0) throw new TypeError("toolOrder() accepts exactly one ordered match list");
      return toolOrderHandle({
        runtime: runtime as AssertionsRuntime<Kind>,
        subject: sessionCalls(),
        matches,
      });
    };
    const usedNoTools = (...extra: readonly unknown[]) => {
      if (extra.length > 0) throw new TypeError("usedNoTools() accepts no arguments");
      return usedNoToolsHandle({
        runtime: runtime as AssertionsRuntime<Kind>,
        subject: sessionCalls(),
      });
    };
    const noFailedActions = (...extra: readonly unknown[]) => {
      if (extra.length > 0) throw new TypeError("noFailedActions() accepts no arguments");
      const coverage = sessionCoverage(scope);
      return noFailedActionsHandle({
        runtime: runtime as AssertionsRuntime<Kind>,
        scope: "session",
        events: sessionScopedEvents(scope),
        coverage,
        snapshot: sessionSnapshot(scope),
      });
    };
    const event = (match: EventMatch | EventOccurrenceMatch, ...extra: readonly unknown[]) => {
      if (extra.length > 0) throw new TypeError("event() accepts exactly one match");
      return eventHandle({
        runtime: runtime as AssertionsRuntime<Kind>,
        subject: sessionEventOccurrences(),
        match,
      });
    };
    const notEvent = (match: EventMatch, ...extra: readonly unknown[]) => {
      if (extra.length > 0) throw new TypeError("notEvent() accepts exactly one match");
      return notEventOccurrenceHandle({
        runtime: runtime as AssertionsRuntime<Kind>,
        subject: sessionEventOccurrences(),
        match,
      });
    };
    const eventOrder = (matches: readonly [EventMatch, EventMatch, ...EventMatch[]], ...extra: readonly unknown[]) => {
      if (extra.length > 0) throw new TypeError("eventOrder() accepts exactly one ordered match list");
      return registerCollectionCheck(runtime as AssertionsRuntime<Kind>, sessionEventOccurrences(), inOrder(matches));
    };
    const loadedSkill = (skill?: string | BooleanMatch<string, string, "value">, ...extra: readonly unknown[]) => {
      if (extra.length > 0) throw new TypeError("loadedSkill() accepts at most one argument");
      return loadedSkillHandle({
        runtime: runtime as AssertionsRuntime<Kind>,
        subject: sessionEventOccurrences(),
        skill,
      });
    };
    const notLoadedSkill = (skill?: string | BooleanMatch<string, string, "value">, ...extra: readonly unknown[]) => {
      if (extra.length > 0) throw new TypeError("notLoadedSkill() accepts at most one argument");
      return notLoadedSkillHandle({
        runtime: runtime as AssertionsRuntime<Kind>,
        subject: sessionEventOccurrences(),
        skill,
      });
    };
    const { maxTokens, maxCost } = usageBudgetMethods(runtime as AssertionsRuntime<Kind>, readSessionUsage);
    let sessionHandle!: AssertFirstSessionHandle<Kind>;
    const sessionJudge = createScopedJudge<Kind, "session">(scopedCheck, frame, () => sessionHandle);
    const sessionGrade = createScopedGrade<Kind>(() => sessionHandle);
    sessionHandle = bindConversationMaterial(
      freezeObserved(AUTHOR_SURFACE.session, {
        user: (definition: UserDefinition | string, options?: UserOptions) => {
          let userNumber = 0;
          return bindSimulatedUser<Kind>(
            definition,
            options,
            {
              assertCurrent(turn) {
                if (simulatedUsersClosed) throw new SimulatedUserError("simulated-user-invalid-turn", "closed");
                const owner = turn !== null && typeof turn === "object" ? turnOwners.get(turn) : undefined;
                if (owner?.scope !== scope) throw new SimulatedUserError("simulated-user-invalid-turn", "foreign-turn");
                if (scope.latestTurn !== turn)
                  throw new SimulatedUserError("simulated-user-invalid-turn", "stale-turn");
                if (scope.inFlight > 0 || scope.queuedDrives > 0)
                  throw new SimulatedUserError("simulated-user-invalid-turn", "session-busy");
                if (
                  turn.status === "waiting" &&
                  JSON.stringify(turn.inputRequests) !== JSON.stringify(session.pendingInputRequests)
                )
                  throw new SimulatedUserError("simulated-user-invalid-turn", "stale-turn");
                return { sessionId: session.sessionScopeId, turnId: owner.turnId };
              },
              acquire() {
                if (scope.simulatedUserBusy)
                  throw new SimulatedUserError("simulated-user-invalid-turn", "session-busy");
                scope.simulatedUserBusy = true;
                return () => {
                  scope.simulatedUserBusy = false;
                };
              },
              begin(turnId, definition, reply) {
                if (reply === 1) userNumber = ++repliedUsers;
                let message: InteractionResult<"simulatedUserReply">["message"] | undefined;
                const params = (): InteractionParams<"simulatedUserReply"> => ({
                  session: session.index,
                  sourceTurnId: turnId,
                  definitionDigest: interactionDigest(
                    JSON.stringify([definition.instructions, definition.timeoutMs ?? null]),
                  ),
                  model: deps.judge?.model ?? null,
                  user: userNumber,
                  reply,
                });
                const open = recorder.begin(
                  "simulatedUserReply",
                  params,
                  deps.judge === undefined ? undefined : simulatedUserModelDigest(deps.judge),
                  () => [definition.instructions],
                );
                const interaction: TurnInteraction = {
                  complete: (turn) => open.complete(() => ({ message: message!, turn: turn() })),
                  fail: open.fail,
                };
                return {
                  fail: open.fail,
                  drive(answer) {
                    const text = "message" in answer ? answer.message : answer.text;
                    const responses = "message" in answer ? undefined : answer.responses;
                    message = { text, responses: responses ?? [] };
                    return deps.requestEffect(
                      sendEffect<Kind>(scope, text, undefined, responses, undefined, interaction),
                    );
                  },
                };
              },
              settle: settleDrive,
              drive,
            },
            {
              signal: deps.signal,
              assertOpen: () => runtime.assertAuthoringOpen(),
              now: deps.timingNow ?? (() => performance.now()),
              deadlineAt: deps.deadlineAt,
              createConversation: (definition) =>
                deps.replay?.createConversation() ??
                createSimulatedUserConversation(
                  definition,
                  deps.judge,
                  deps.pricing,
                  deps.judgeTiming,
                  deps.judgePromptCache,
                  deps.redactEvidenceText,
                  credentials,
                ),
              latchFailure: (error) => {
                state.simulatedUserFailure ??= error;
              },
              redact: deps.redactEvidenceText,
              capture: (activity) => deps.captureSimulatedUser?.(activity) ?? Promise.resolve(),
              onClose: (close) => {
                simulatedUserCleanups.push(close);
              },
              onFactRead: () => recorder.observeFacts(),
            },
          );
        },
        send: (
          input: string | { readonly text: string; readonly files?: readonly InputFile[] },
          options?: SendOptions<Kind>,
        ) =>
          drive("send()", async () => {
            const text = typeof input === "string" ? input : input.text;
            const files = typeof input === "string" ? undefined : input.files;
            let turn = await send<Kind>(scope, text, files);
            if (options?.user !== undefined) {
              const maxReplies = options.maxReplies ?? 6;
              if (!Number.isSafeInteger(maxReplies) || maxReplies < 0) {
                throw new TypeError("send() maxReplies must be a non-negative safe integer.");
              }
              const bound = isBoundUserHandle<Kind>(options.user)
                ? options.user
                : typeof options.user === "string"
                  ? sessionHandle.user(options.user)
                  : sessionHandle.user(options.user);
              let count = 0;
              while (turn.status === "waiting" && count < maxReplies) {
                // The rule applies once, to the last Turn of this send.
                turn = await bound.reply(turn, { allowFailed: true });
                count += 1;
              }
            }
            return await settleDrive(turn, options);
          }),
        sendFile: (path: string, text?: string, options?: DriveOptions) =>
          drive("sendFile()", async () => {
            const loc = captureLoc({ registry: deps.sourceRegistry });
            scope.queuedDrives += 1;
            const turn = await deps
              .requestEffect(
                readInputFileEffect(path).pipe(
                  Effect.flatMap((file) => sendEffect<Kind>(scope, text ?? "", [file], undefined, loc)),
                ),
              )
              .finally(() => {
                scope.queuedDrives--;
              });
            return await settleDrive(turn, options);
          }),
        requireInputRequest: (filter?: InputRequestFilter) => requireInputRequest(session, filter),
        respond: (
          answers: string | AssertFirstRespondAnswer | readonly AssertFirstRespondAnswer[],
          options?: DriveOptions,
          ...extra: readonly unknown[]
        ) =>
          drive("respond()", async () => {
            assertRespondOptions(options, extra);
            const responses = [answers].flat() as readonly (string | AssertFirstRespondAnswer)[];
            if (responses.length === 0) throw new Error("respond() requires at least one answer");
            const built = buildRespondInput(session, responses);
            session.pendingInputRequests.length = 0;
            return await settleDrive(await send<Kind>(scope, built.text, undefined, built.responses), options);
          }),
        respondAll: (optionId: string, options?: DriveOptions) =>
          drive("respondAll()", async () => {
            if (session.pendingInputRequests.length === 0) {
              throw new Error("There is no pending input request to answer");
            }
            const requests = session.pendingInputRequests.slice();
            for (const request of requests) validateOptionId(request, optionId);
            session.pendingInputRequests.length = 0;
            const turn = await send<Kind>(
              scope,
              requests.map(() => optionId).join("\n"),
              undefined,
              requests.map((request) => ({ requestId: requireRequestId(request), optionId })),
            );
            return await settleDrive(turn, options);
          }),
        evaluationKind: deps.evaluationKind as Kind,
        get reply() {
          return session.lastMessage;
        },
        get sessionId() {
          return session.id;
        },
        get events() {
          return Object.freeze([...session.events]);
        },
        get turns() {
          return Object.freeze([...scope.turnHandles]) as readonly AssertFirstTurnHandle<Kind>[];
        },
        get usage() {
          return readSessionUsage();
        },
        get toolCalls() {
          return sessionCalls();
        },
        get eventOccurrences() {
          return sessionEventOccurrences();
        },
        get elapsedMs() {
          return core.context.elapsedMs;
        },
        check: scopedCheck,
        require: createScopedAssertionRequire(scopedCheck),
        judge: sessionJudge,
        grade: sessionGrade,
        succeeded: () =>
          succeededHandle({
            runtime: runtime as AssertionsRuntime<Kind>,
            scope: "session",
            status: sessionStatus(scope),
            coverage: sessionCoverage(scope),
            snapshot: sessionSnapshot(scope),
          }),
        calledTool: (
          target: ToolMatch | ToolOccurrenceMatch | ToolMatchOptions | string,
          options?: ToolMatchOptions,
          ...extra: readonly unknown[]
        ) => {
          if (extra.length > 0) throw new TypeError("calledTool() accepts (match), (options), or (name, options?)");
          return calledToolHandle({
            runtime: runtime as AssertionsRuntime<Kind>,
            subject: sessionCalls(),
            target,
            options,
          });
        },
        notCalledTool: (
          target: ToolMatch | ToolMatchOptions | string,
          options?: ToolMatchOptions,
          ...extra: readonly unknown[]
        ) => {
          if (extra.length > 0) throw new TypeError("notCalledTool() accepts (match), (options), or (name, options?)");
          return notCalledToolHandle({
            runtime: runtime as AssertionsRuntime<Kind>,
            subject: sessionCalls(),
            target,
            options,
          });
        },
        toolOrder,
        usedNoTools,
        noFailedActions,
        event,
        notEvent,
        eventOrder,
        loadedSkill,
        notLoadedSkill,
        maxTokens,
        maxCost,
      }),
      () => projectConversation([scope.turns.map(conversationTurn)]),
    );
    bindScopedJudgeAgentTarget(runtime, sessionHandle, () => readSessionJudgeAgentMaterial(scope));
    return sessionHandle;
  };

  const readSessionJudgeAgentMaterial = (scope: SessionScopeState): Record<string, unknown> | undefined => {
    if (scope.turnHandles.length === 0) return undefined;
    return {
      conversation: scope.turnHandles.map((turn) => ({ input: turn.input, reply: turn.reply })),
      reply: scope.session.lastMessage,
    };
  };

  const primaryScope: SessionScopeState = {
    latestTurn: undefined,
    simulatedUserBusy: false,
    queuedDrives: 0,
    toolScopeCache: undefined,
    session: manager.primary,
    turns: [],
    turnHandles: [],
    started: false,
    inFlight: 0,
    failed: false,
  };
  sessions.push(primaryScope);
  const primary = makeSession<RuntimeKind>(primaryScope);

  const attemptCalls = (): ManagedToolCalls<"attempt"> =>
    managedToolCalls("attempt", attemptToolScope(), check) as ManagedToolCalls<"attempt">;
  const attemptEventOccurrences = (): ManagedEventOccurrences<"attempt"> =>
    managedEventOccurrences("attempt", attemptEventScope(), check) as ManagedEventOccurrences<"attempt">;
  const rootUsedNoTools = (...extra: readonly unknown[]) => {
    if (extra.length > 0) throw new TypeError("usedNoTools() accepts no arguments");
    return usedNoToolsHandle({ runtime, subject: attemptCalls() });
  };
  const rootNoFailedActions = (...extra: readonly unknown[]) => {
    if (extra.length > 0) throw new TypeError("noFailedActions() accepts no arguments");
    const coverage = attemptCoverage();
    return noFailedActionsHandle({
      runtime,
      scope: "attempt",
      events: attemptScopedEvents(),
      coverage,
      snapshot: attemptSnapshot(),
    });
  };
  const rootEvent = (match: EventMatch | EventOccurrenceMatch, ...extra: readonly unknown[]) => {
    if (extra.length > 0) throw new TypeError("event() accepts exactly one match");
    return eventHandle({
      runtime,
      subject: attemptEventOccurrences(),
      match,
    });
  };
  const rootNotEvent = (match: EventMatch, ...extra: readonly unknown[]) => {
    if (extra.length > 0) throw new TypeError("notEvent() accepts exactly one match");
    return notEventOccurrenceHandle({
      runtime,
      subject: attemptEventOccurrences(),
      match,
    });
  };
  const rootLoadedSkill = (skill?: string | BooleanMatch<string, string, "value">, ...extra: readonly unknown[]) => {
    if (extra.length > 0) throw new TypeError("loadedSkill() accepts at most one argument");
    return loadedSkillHandle({
      runtime,
      subject: attemptEventOccurrences(),
      skill,
    });
  };
  const rootNotLoadedSkill = (skill?: string | BooleanMatch<string, string, "value">, ...extra: readonly unknown[]) => {
    if (extra.length > 0) throw new TypeError("notLoadedSkill() accepts at most one argument");
    return notLoadedSkillHandle({
      runtime,
      subject: attemptEventOccurrences(),
      skill,
    });
  };
  const rootFrame = historyFrame();
  bindAssertionContext(
    check,
    () =>
      Object.freeze({
        scope: "attempt" as const,
        get toolCalls() {
          return attemptCalls();
        },
        get eventOccurrences() {
          return attemptEventOccurrences();
        },
        get usage() {
          return readAttemptUsage();
        },
      }),
    () => latchHistoryCut(rootFrame, attemptSourceSnapshot(observedMatcherTurns(), attemptCoverage().actions, true)),
    () => releaseHistoryFrame(rootFrame),
  );
  const { maxTokens: rootMaxTokens, maxCost: rootMaxCost } = usageBudgetMethods(runtime, readAttemptUsage);

  // @concord-code
  // @concord-implements docs/feature/assertions/README.md
  const rootOrder = (
    occurrence: "tool" | "event",
    matches: readonly [ToolMatch, ToolMatch, ...ToolMatch[]] | readonly [EventMatch, EventMatch, ...EventMatch[]],
    extra: readonly unknown[],
  ) => {
    if (extra.length > 0) throw new TypeError(`${occurrence}Order() accepts exactly one ordered match list`);
    runtime.assertAuthoringOpen();
    const match = inOrder(matches as readonly [ToolMatch, ToolMatch, ...ToolMatch[]]);
    const registrations = sessions
      .filter((scope) => scope.started)
      .map((scope) => ({
        sessionId: scope.session.observedSnapshot().sessionId,
        registration:
          occurrence === "tool"
            ? collectionMatchRegistration(managedToolCalls("session", sessionToolScope(scope), check), match)
            : collectionMatchRegistration(managedEventOccurrences("session", sessionEventScope(scope), check), match),
      }));
    return scopedBooleanHandle({
      runtime,
      criterion: {
        kind: "occurrence",
        scope: "attempt",
        occurrence,
        assertion: "order",
        matcher: matches.map((item) => item.name).join(", "),
        quantifier: undefined,
      },
      snapshot: attemptSnapshot(),
      evaluate: () =>
        Effect.gen(function* () {
          let selected: BooleanAssertionEvaluation<void> = mismatchedVoid();
          for (const { sessionId, registration } of registrations) {
            const result = yield* registration.evaluate();
            const diagnostic = createMatchDiagnostic(
              "session-order",
              `Order witness Session: ${sessionId}`,
              [],
              undefined,
              undefined,
              undefined,
              undefined,
              result.diagnostic === undefined
                ? undefined
                : [
                    {
                      index: 0,
                      state: result.state === "not-applicable" ? "unavailable" : result.state,
                      label: undefined,
                      diagnostic: result.diagnostic,
                    },
                  ],
            );
            const evaluation: BooleanAssertionEvaluation<void> =
              result.state === "matched"
                ? matchedAssertionEvaluation(undefined, diagnostic, result.receipt, result.matcherArtifact)
                : { ...result, diagnostic };
            if (evaluation.state === "matched") return evaluation;
            if (selected.state !== "unavailable" || evaluation.state === "unavailable") selected = evaluation;
          }
          return selected;
        }),
    });
  };

  const base = {
    ...Object.fromEntries(
      Object.entries(Object.getOwnPropertyDescriptors(core.context))
        .filter(([, descriptor]) => "value" in descriptor)
        .map(([key, descriptor]) => [key, descriptor.value]),
    ),
    judge: createScopedJudge<RuntimeKind, "attempt">(check, rootFrame, () => primary),
    grade: createScopedGrade<RuntimeKind>(() => primary),
    get reply() {
      return primary.reply;
    },
    get sessionId() {
      return primary.sessionId;
    },
    get events() {
      return primary.events;
    },
    get turns() {
      return primary.turns;
    },
    get elapsedMs() {
      return core.context.elapsedMs;
    },
    send: primary.send,
    user: primary.user,
    sendFile: primary.sendFile,
    requireInputRequest: primary.requireInputRequest,
    respond: primary.respond,
    respondAll: primary.respondAll,
    get eventOccurrences() {
      return attemptEventOccurrences();
    },
    newSession: () => {
      const interaction = recorder.begin("newSession", () => ({}));
      const scope: SessionScopeState = {
        latestTurn: undefined,
        simulatedUserBusy: false,
        queuedDrives: 0,
        toolScopeCache: undefined,
        session: manager.newSession(),
        turns: [],
        turnHandles: [],
        started: false,
        inFlight: 0,
        failed: false,
      };
      sessions.push(scope);
      interaction.complete(() => ({ session: scope.session.index, sessionScopeId: scope.session.sessionScopeId }));
      return makeSession<RuntimeKind>(scope);
    },
    sandbox: createAssertFirstSandbox({
      agent: deps.agent,
      sandbox: authorSandbox,
      runtime,
      late: state.late,
      workspaceAccessRequirement: deps.workspaceAccessRequirement,
    }),
    get observability() {
      return buildO11ySummary(manager.allEvents);
    },
    get usage() {
      runtime.assertAuthoringOpen();
      return readAttemptUsage();
    },
    get toolCalls() {
      return attemptCalls();
    },
    succeeded: () =>
      succeededHandle({
        runtime,
        scope: "attempt",
        status: attemptStatus(),
        coverage: attemptCoverage(),
        snapshot: attemptSnapshot(),
      }),
    calledTool: (
      target: ToolMatch | ToolOccurrenceMatch | ToolMatchOptions | string,
      options?: ToolMatchOptions,
      ...extra: readonly unknown[]
    ) => {
      if (extra.length > 0) throw new TypeError("calledTool() accepts (match), (options), or (name, options?)");
      return calledToolHandle({
        runtime,
        subject: attemptCalls(),
        target,
        options,
      });
    },
    notCalledTool: (
      target: ToolMatch | ToolMatchOptions | string,
      options?: ToolMatchOptions,
      ...extra: readonly unknown[]
    ) => {
      if (extra.length > 0) throw new TypeError("notCalledTool() accepts (match), (options), or (name, options?)");
      return notCalledToolHandle({
        runtime,
        subject: attemptCalls(),
        target,
        options,
      });
    },
    toolOrder: (matches: readonly [ToolMatch, ToolMatch, ...ToolMatch[]], ...extra: readonly unknown[]) =>
      rootOrder("tool", matches, extra),
    eventOrder: (matches: readonly [EventMatch, EventMatch, ...EventMatch[]], ...extra: readonly unknown[]) =>
      rootOrder("event", matches, extra),
    usedNoTools: rootUsedNoTools,
    noFailedActions: rootNoFailedActions,
    event: rootEvent,
    notEvent: rootNotEvent,
    loadedSkill: rootLoadedSkill,
    notLoadedSkill: rootNotLoadedSkill,
    maxTokens: rootMaxTokens,
    maxCost: rootMaxCost,
  };
  if (deps.evaluationKind === "score")
    Object.defineProperty(base, "score", { value: (runtime as AssertionsRuntime<"score">).t.score, enumerable: true });
  const context: object = bindConversationMaterial(freezeObserved(AUTHOR_SURFACE.context, base), () =>
    projectConversation(
      sessions.filter((scope) => scope.turns.length > 0).map((scope) => scope.turns.map(conversationTurn)),
    ),
  );
  bindScopedJudgeAgentTarget(runtime, context, () => readSessionJudgeAgentMaterial(primaryScope));
  return {
    context: context as AssertFirstTestContext<RuntimeKind>,
    state,
  };
}
