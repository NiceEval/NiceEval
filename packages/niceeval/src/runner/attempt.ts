import { modelRolesToWire } from "../model-roles.ts";
import { registerCommandAssertionSnapshot } from "../assertions/command-evidence.ts";
import { collectAttemptTelemetry } from "../o11y/otlp/collection.ts";
import { isTraceSource, type TraceSource } from "../o11y/telemetry/source.ts";
import type { ExecutionTraceLimitation } from "../adapter-execution-trace.ts";
import { randomUUID } from "node:crypto";
import { beforeCacheFailureDetail, snapshotRestoreDiagnostic } from "../sandbox/remote-snapshot/failure.ts";
import { resolveProjectDisplayName } from "../sandbox/project-name.ts";
import { pauseOnFailure } from "./pause-on-failure.ts";
import { retainAttemptNotes } from "./attempt-notes.ts";
import { retainAgentInstallFacts } from "./agent-install-facts.ts";
import type { AgentInstallFact } from "../record/family/agent-install/schema.ts";
import type { AttemptNotesCollector } from "../context/notes.ts";
import { AttemptCancellationController } from "./attempt-cancellation.ts";
import type { AttemptSignal } from "../shared/attempt-lifecycle.ts";
// 单个 attempt 的完整生命周期:资源(沙箱 / OTLP 接收器)经 Effect.Sample 的
// acquireRelease 接管,无论 body 成功 / 抛错 / 被中断,stop() / close() 都保证执行。
// 沙箱编排的固定段在 runAttemptBody(基线→setup→驱动 test→采 diff→评分→判定→收 trace),
// adapter 只填「把 agent 跑起来」一段。

import { Data, Effect, Cause, Duration, Result, Exit, Fiber, Option, Semaphore, Scope } from "effect";
import { recordRootPaths } from "../record/platform/root.ts";
import {
  acquireSandboxRunPlan,
  prepareMaterializedSandboxRunPlan,
  liveSandboxRuntimeServices,
  sandboxRuntimeCapabilities,
  type SandboxRuntimeDeadline,
  type SandboxRuntimeAdmission,
  type SandboxRuntimeMaterializeInput,
} from "../sandbox/runtime.ts";
import type { ConcurrencySlot } from "../context/send-retry.ts";
import { makeProvisioningPermitOwner } from "./provisioning-permit.ts";
import { unregisterSandbox } from "../sandbox/registry.ts";
import { makeSandboxAuthorFacade } from "../sandbox/paths.ts";
import { makeSandboxRequestExecutor } from "../sandbox/request-executor.ts";
import { SandboxCommandTerminationError } from "../sandbox/background-command.ts";
import { AttemptBackgroundCommands } from "./background-commands.ts";
import { CLEANUP_TIMEOUT_MS, cleanupCallback, withCleanupTimeout } from "./cleanup-timeout.ts";
import { AdapterUsageCollector, retainAdapterUsage } from "./adapter-usage.ts";
import { JudgeUsageCollector } from "../o11y/judge-usage.ts";
import { JudgePromptCache } from "../judge/prompt-cache.ts";
import { retainJudgeUsage } from "./judge-usage.ts";
import { SimulatedUserError } from "../simulated-user/definition.ts";
import {
  captureSimulatedUserActivity,
  retainSimulatedUserActivities,
  type SimulatedUserActivity,
} from "../simulated-user/audit.ts";
import {
  createAdapterAttachmentCollector,
  retainAdapterAttachments,
  type AdapterAttachmentCollector,
} from "./adapter-attachments.ts";
import {
  createAdapterExecutionTraceCollector,
  retainAdapterExecutionTraces,
  type AdapterExecutionTraceCollector,
} from "./adapter-execution-trace.ts";
import { buildScorePayload } from "../eval/record/score.ts";
import { foldVerdict } from "../eval/record/verdict.ts";
import { AdapterAttemptResources, adapterEvidenceUnavailable, ManagedAttemptResources } from "./attempt-resources.ts";
import { bindAttemptResources } from "../context/attempt-resources.ts";
import {
  forkNiceEvalCredentials,
  NiceEvalCredentials,
  type NiceEvalCredentialsHandle,
  type NiceEvalCredentialsStore,
} from "../credentials/index.ts";
import { resolveAttemptTimeout, type TimeoutSource } from "./timeout.ts";
import { applyCommandDeadline, SandboxCommandTimeoutError } from "../sandbox/deadline.ts";
import { ExperimentFatalError } from "../shared/failure-class.ts";
import type { ExternalCause } from "../shared/external-cause.ts";
import { nativeEnterCommand, retainedSandboxCommands, suspendSandbox } from "../sandbox/keep.ts";
import {
  AgentInstallError,
  SandboxTargetVerificationError,
  runAgentInstall,
  verifySandboxTargetPlatform,
} from "../agents/provisioner.ts";
import { withAgentCallbackContext } from "../agents/callback-context.ts";
import { agentBeforeEffect, agentAfterEffect, authorCallbackEffect } from "../agents/agent-effects.ts";
import { withLoaderExecutionPhase } from "../loaders/runtime.ts";
import { createTraceReceiver, interruptOnAbort, type TraceReceiver } from "../o11y/otlp/receiver.ts";
import { createInSandboxTraceReceiver } from "../o11y/otlp/sandbox-receiver.ts";
import { AgentOtelChannel } from "../o11y/otlp/turn-otel.ts";
import { mapGenericSpans } from "../o11y/otlp/mappers/index.ts";
import {
  createAssertFirstCoreContext,
  createAssertFirstEvalContext,
  type AssertFirstContextState,
  type AssertFirstCoreContextState,
} from "../context/assert-first.ts";
import { AssertionAuthoringClosedError } from "../assertions/api.ts";
import { captureLoc } from "../source-loc.ts";
import { InteractionRecorder } from "./interaction-log/recorder.ts";
import { blockIncompleteWorkspaceAccess, recordAgentJudge, retainInteractionLog } from "./interaction-log/capture.ts";
import {
  createAssertionsRuntime,
  attachAssertionsAgentJudgeSandbox,
  settleUnawaitedControls,
  unusedAssertionsError,
} from "../assertions/runtime.ts";
import type { AssertionStopError, AssertionsRuntime, SealedAttemptAssertions } from "../assertions/api.ts";
import type { AgentWorkspaceDiff } from "../assertions/workspace-diff.ts";
import { assertionEvaluationFacts, sealAttemptAssertions } from "./assertions.ts";
import {
  makeAssertFirstAttemptBridge,
  type AssertFirstAttemptBridge,
  type AttemptAuthorCompletion,
} from "./assert-first-bridge.ts";
import {
  adapterIdentity,
  assertPlainDirectAgentApp,
  bindAdapterEvalContext,
  bindDirectAgentEvalContext,
  type AdapterRuntimeDefinition,
} from "../adapter.ts";
import { createAgentSession, type SessionDeps } from "../context/session.ts";
import { EvalSkipped } from "../context/control-flow.ts";
import { isSendFailure, sendFailureText } from "../context/send-failures.ts";
import { deriveRunFacts, buildO11ySummary } from "../o11y/derive.ts";
import { pricingEstimate } from "../o11y/cost.ts";
import { bindPricingEstimateReceipt } from "./pricing-estimate-receipt.ts";
import { describeError, firstLine, formatThrown } from "../util.ts";
import { toFeedbackDiagnostic } from "../error-assistance/index.ts";
import { createChangeLedger, LedgerExportError, type ChangeLedger } from "./ledger.ts";
import { deriveDiffData } from "../assertions/diff.ts";
import { createAgentWorkspaceDiff } from "../assertions/workspace-diff.ts";
import {
  assertFileChangesCaptureRecordable,
  createEmptyFileChangesCapture,
  createFileChangesCapture,
  type FileChangesCapture,
} from "../assertions/record/diff.ts";
import { createDirectAgentSandbox, createEvalSandboxView } from "./direct-agent-sandbox.ts";
import { evalModules } from "./module-graph.ts";
import { createSandboxCommandTarget, SandboxCommandExitError } from "../sandbox/operations.ts";
import {
  inheritSandboxCapabilities,
  providerBoundaryEffect,
  sandboxCapabilities,
  sandboxWorkspaceAccessCapability,
  BeforeCacheAmbiguityError,
  type AttemptBeforeCache,
} from "../sandbox/backend.ts";
import {
  validateWorkspaceAccessCollection,
  type WorkspaceAccessCollectorSeal,
  type WorkspaceAccessCollectorSession,
} from "../workspace-access/index.ts";
import type { MaterializedSandboxCase } from "../sandbox/case-types.ts";
import type { PreparedBeforeCacheUse } from "./before-cache-preparation.ts";
import {
  mergeSandboxActionState,
  sandboxActionStateCovers,
  sandboxStepExecutionOf,
  type SandboxActionData,
  type SandboxActionState,
} from "../sandbox/action.ts";
import {
  commandDisplay,
  commandSensitiveValues,
  createMatcherTextRedactor,
  createSensitiveTextRedactor,
  redactSensitiveEvidence,
  redactSensitiveText,
  rememberSensitiveValues,
} from "../sandbox/redaction.ts";
import type { SandboxCleanupCommand, SandboxCommandContext, TestCleanupContext } from "../sandbox/commands.ts";
import { sandboxLayerIdentityFor, type ScheduledSandboxBefore } from "../sandbox/link.ts";
import { agentInstallPlansForRun } from "./config-identity.ts";
import { plannedBeforeCacheActions, beforeCacheStep } from "./before-cache-plan.ts";
import type { ObserveAttemptBeforeCache } from "./before-cache-collisions.ts";
import type { AttemptPluginContext } from "../plugin/contracts.ts";
import { attemptPluginLifecycles } from "../plugin/link.ts";
import { createSourceRegistry, type SourceRegistry } from "../source-loc.ts";
import {
  createRunnerAttemptSourceCapture,
  retainRunnerAttemptSourceCapture,
  type RunnerAttemptSourceCapture,
} from "./source-producer.ts";
import { retainAssertionLocations } from "./failed-assertions.ts";
import { retainRunnerAttemptFileChangesCapture } from "./sandbox-record-producer.ts";
import {
  bindRunnerAttemptObservabilityCapture,
  beginRunnerPhysicalConversationTurn,
  captureRunnerCommandCaptureFailed,
  captureRunnerCommandInterrupted,
  captureRunnerCommandResult,
  captureRunnerCommandStart,
  captureRunnerCommandTimeout,
  captureRunnerPhysicalConversationTurn,
  captureRunnerTurnUsage,
  createRunnerAttemptObservabilityRuntime,
  markRunnerCommandChecked,
  type RunnerCommandCaptureHandle,
  type RunnerAttemptObservabilityRuntime,
} from "./source-receipts/runtime.ts";
import { attemptFailureInfo, resolveAttemptFailureClass, type FailureClass } from "../shared/failure-class.ts";
import type { CapturedEvalSource } from "./eval-source.ts";
import type { CommandOptions, CommandResult } from "../sandbox/types.ts";
import type {
  AgentContext,
  SandboxAgentContext,
  AgentInstallationManifest,
  Config,
  DiagnosticInput,
  DiffArtifact,
  EvalResult,
  CommandExitEvidence,
  ResolvedJudgeConfig,
  JsonValue,
  Sandbox,
  ScopedFeedback,
  ScriptResult,
  SourceArtifact,
  StreamEvent,
  Telemetry,
  TimingActivity,
  TraceSpan,
  Usage,
  RetryAttemptRecord,
} from "../types.ts";
import { reportAssistedDiagnostic, reportAttemptLifecycle, reportDiagnostic, reportKept } from "./feedback/sink.ts";
import { encodeAttemptKey, EVALUATION_ALGORITHM, runWho } from "./types.ts";
import {
  attemptOrigin,
  commandLimitAttribution,
  commandNode,
  createTimingRecorder,
  sandboxPrepareActivity,
  turnActivity,
  workspaceDiffExportActivity,
  type TimingRecorder,
} from "./timing.ts";
import type {
  AgentRun,
  Attempt,
  AttemptError,
  TimeoutAttribution,
  AttemptRef,
  DiagnosticRecord,
  LifecyclePhase,
  RunRuntimeOptions,
} from "./types.ts";

const ACTIVE_DETAIL_UTF8_LIMIT = 256;
const ACTIVE_ESCAPE_SEQUENCE =
  /(?:(?:\u001b\]|\u009d)[\s\S]*?(?:\u0007|\u001b\\|\u009c|$)|(?:\u001b[PX^_]|\u0090|\u0098|\u009e|\u009f)[\s\S]*?(?:\u001b\\|\u009c|$)|\u001b\[[0-?]*[ -/]*[@-~]|\u009b[0-?]*[ -/]*[@-~]|\u001b[ -/]*[@-~])/g;
const ACTIVE_CONTROL_CHARACTER = /[\u0000-\u001f\u007f-\u009f]/g;
const activeDetailEncoder = new TextEncoder();
const activeDetailSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function evalGroupContext(evalDef: Attempt["evalDef"]): AttemptPluginContext["evalGroup"] {
  const group = evalDef.evalGroup;
  return group === undefined ? undefined : { id: group.id, definitionHash: group.definitionHash };
}

/**
 * ACTIVE receives untrusted Adapter and author text. Redact before cleanup so
 * no prefix of a long secret can survive truncation, then redact again after
 * escape/control removal closes any split-secret evasion.
 */
function activeDetailText(text: string, sensitiveValues: Iterable<string>): string {
  const cleaned = redactSensitiveText(text, sensitiveValues)
    .replace(ACTIVE_ESCAPE_SEQUENCE, "")
    .replace(ACTIVE_CONTROL_CHARACTER, "")
    .replace(/\s+/g, " ")
    .trim();
  const redacted = redactSensitiveText(cleaned, sensitiveValues);
  if (activeDetailEncoder.encode(redacted).byteLength <= ACTIVE_DETAIL_UTF8_LIMIT) return redacted;

  const suffix = "…";
  const suffixBytes = activeDetailEncoder.encode(suffix).byteLength;
  let prefix = "";
  for (const { segment } of activeDetailSegmenter.segment(redacted)) {
    if (activeDetailEncoder.encode(`${prefix}${segment}`).byteLength + suffixBytes > ACTIVE_DETAIL_UTF8_LIMIT) break;
    prefix += segment;
  }
  return `${prefix}${suffix}`;
}

function machineActivityText(text: string, sensitiveValues: ReadonlySet<string>): string {
  const redacted = redactSensitiveText(text, sensitiveValues);
  if (sensitiveValues.size === 0) return redacted;
  const cleaned = redacted.replace(ACTIVE_ESCAPE_SEQUENCE, "").replace(ACTIVE_CONTROL_CHARACTER, "");
  const checked = redactSensitiveText(cleaned, sensitiveValues);
  return checked === cleaned ? redacted : checked;
}

function assertionOperandRedactor(sensitiveValues: ReadonlySet<string>): ((value: string) => string) | undefined {
  if (sensitiveValues.size === 0) return undefined;
  return createMatcherTextRedactor(sensitiveValues);
}

/**
 * 一次终局失败的空间轴回执:止损闸的消费点(见 docs/feature/error-classification/architecture.md
 * 「止损执行体」)。`class` 是分类链决议出的 `FailureClass`,`text` 与报错文案同源(作者的修复
 * 提示),`phase` 是失败所在的生命周期阶段。回执是旁路:不改 verdict、不改 `AttemptError` 形状,
 * 也不走错误通道传播(attempt fiber 的 `E` 仍恒为 `never`)。
 */
export interface AttemptFailureDeclaration {
  readonly class: FailureClass;
  readonly phase: LifecyclePhase;
  readonly text: string;
}

function reportJudgeErrorAssistance(a: Attempt, sealed: SealedAttemptAssertions): void {
  const judge = a.judge;
  if (judge === undefined || judge.credential.kind !== "environment") return;
  const missingKey = sealed.entries.some(
    (entry) =>
      entry.criterion.kind === "managed-score-measurement" &&
      (entry.result.state === "unavailable" || entry.result.state === "errored") &&
      entry.result.diagnostic?.failureDetail === "judge-key-unresolved",
  );
  if (!missingKey) return;
  reportAssistedDiagnostic({
    ...toFeedbackDiagnostic({
      code: "judge-key-unresolved",
      owner: "judge",
      summary: `Judge credential is unavailable for ${judge.provider}.`,
      repairTarget: `${judge.provider}:env:${judge.credential.name}`,
      nextStep: `Set ${judge.credential.name} before running this evaluation.`,
      service: judge.provider,
      affectedObject: a.evalDef.id,
    }),
    identity: { experimentId: a.run.experimentId, evalId: a.evalDef.id, attempt: a.attempt },
  });
}

/**
 * 一次终局失败的空间轴决议:读取抛出点声明，否则缺省不可重试(见
 * src/shared/failure-class.ts 的 `resolveAttemptFailureClass`),缺省档(`scope` 省略或
 * `"attempt"`)返回 undefined —— 死因只属于本次执行,没有闸可落。
 *
 * **必须在把错误折成纯数据 `AttemptError` 之前调**:折完之后原错误对象(连同它携带的
 * `_tag`/`class` 与 cause 链)就不再是任何人的引用,空间轴声明再也读不出来。
 * attempt 内的失败(本文件的 `declareFailure`)与 attempt 开跑前的资源获取失败
 * (run.ts 的复用池租借)共用这一份决议,两处不各写一遍链。
 */
export function attemptFailureDeclaration(phase: LifecyclePhase, e: unknown): AttemptFailureDeclaration | undefined {
  const info = attemptFailureInfo(phase, e);
  const cls = resolveAttemptFailureClass(info);
  if (cls.scope !== "eval" && cls.scope !== "experiment") return undefined;
  return { class: cls, phase, text: info.text };
}

export interface RunAttemptEffectOptions<SealRequirements = never> {
  readonly runId: string | undefined;
  /** Retains staged attachment files through publication and releases them on every Invocation exit. */
  readonly attachmentScope: Scope.Scope;
  /** Run 级构建执行产出的 locator；key 集合必须与 Attempt.plan 的完成态物理计划完全一致。 */
  readonly buildLocators: ReadonlyMap<string, JsonValue>;
  /** Run-level prepared prefix already materialized as this Attempt's starting sandbox. */
  readonly preparedBeforeCache: PreparedBeforeCacheUse | undefined;
  readonly stateBound?: boolean | undefined;
  readonly observeAttemptBeforeCache?: ObserveAttemptBeforeCache;
  /** Invocation 级 Run timing，供 Dockerfile Agent 派生镜像 lookup/build 观测。 */
  readonly runTiming: import("./timing.ts").RunTimingRecorder | undefined;
  /**
   * Attempt 的协作取消信号；可同时包含 Invocation 取消、earlyExit sibling
   * 取消等来源。测试直调时省略。
   */
  parentSignal: AbortSignal | undefined;
  /**
   * 只代表整个 Invocation 的外部取消。与 parentSignal 分开保存，避免把
   * earlyExit 的 Attempt-local abort 升级成 Ctrl+C / exit 130。
   */
  invocationSignal: AbortSignal | undefined;
  /** 每次跨入一个新 `LifecyclePhase` 边界时同步回调一次(与下面的 `enterPhase` 同一调用点,见
   *  该函数)。run.ts 用它在本地跟踪「这个 attempt 目前所在的阶段」,好在 attempt 失败/errored
   *  时把 phase 塞进 `reportFailure()`(见 sink.ts 的 `FailureInput.phase`)—— 到那时
   *  attempt:complete 已经让 coordinator 把 active map 里的条目删掉,没有别的地方能事后查到。 */
  onPhase: (phase: LifecyclePhase) => void;
  /**
   * Turn 退避期间归还全局名额，Experiment 名额始终由当前 Attempt 持有。
   * 省略时(如测试直调)退避不释放槽位。
   */
  concurrencySlot: ConcurrencySlot | undefined;
  /** Provider admission moves an Attempt from queued to running only after capacity is granted. */
  providerAdmission: SandboxRuntimeAdmission | undefined;
  /** A reserved Attempt can fail while the pool is acquiring its Sandbox. */
  acquisitionError?: AttemptError | undefined;
  /**
   * 终局失败的空间轴回执(每条终局失败各回调一次,含 per-attempt teardown 的失败——teardown
   * 声明照常落闸、不改 verdict,见 architecture.md「生命周期边界」)。省略(如测试直调)时
   * 分类照常决议、只是无人消费。回调必须不抛错:它跑在 attempt 的失败路径上,不得掩盖原始失败。
   */
  onFailureClass: (declaration: AttemptFailureDeclaration) => void;
  /** An unresolved Host publication stops later Invocation dispatch without interrupting running siblings. */
  onEnvironmentIncomplete: (failure: BeforeCacheAmbiguityError) => void;
  /**
   * Sandbox cleanup normally turns errors into diagnostics so the remaining
   * finalizers can run. An Experiment with sharedState must still retain every
   * terminal cleanup fact until it decides whether releasing its lease is safe.
   */
  onSandboxCleanupFailure: (failure: SandboxCleanupFailure) => void;
  /**
   * Invocation coordination may consume the single sealed Assert-first result
   * here and pass it to EvaluationRecordContract. The Attempt never opens a
   * Record session or owns Record I/O itself.
   */
  onSealedEvaluation: (sealed: SealedAttemptAssertions) => Effect.Effect<void, never, SealRequirements>;
  /** Publish a drained custom Attempt before restoring Invocation interruption. */
  onInterruptedResult: (result: EvalResult) => Effect.Effect<void, never, SealRequirements>;
  /** Invocation-level credential store inherited by this Attempt for automatic redaction. */
  invocationCredentials?: NiceEvalCredentialsStore | undefined;
  /** 由复用池独占借出的实例；池负责物理 Sandbox 生命周期与最终 stop。 */
  reusedSandbox:
    | {
        /** Resource facade remains callable while this Attempt Scope is closing. */
        resourceSandbox: Sandbox;
        sandbox: Sandbox;
        reuseSandbox: number;
        reuseOrdinal: number;
        materializedCase: MaterializedSandboxCase;
      }
    | undefined;
}

/** Internal handoff from an Attempt Scope to its owning Experiment lifecycle. */
export interface SandboxCleanupFailure {
  readonly stage: "sandbox.lifecycle" | "sandbox.cleanup" | "sandbox.stop";
  readonly error: Error;
}

export function runAttemptEffect<SealRequirements, AttachmentError, AttachmentRequirements>(
  a: Attempt,
  opts: RunRuntimeOptions<AttachmentError, AttachmentRequirements>,
  sandboxSem: Semaphore.Semaphore,
  {
    attachmentScope,
    runId,
    buildLocators,
    preparedBeforeCache,
    stateBound,
    observeAttemptBeforeCache,
    runTiming,
    parentSignal,
    invocationSignal,
    onPhase,
    concurrencySlot,
    providerAdmission,
    acquisitionError,
    onFailureClass,
    onEnvironmentIncomplete,
    onSandboxCleanupFailure,
    onSealedEvaluation: publishSealedEvaluation,
    onInterruptedResult,
    invocationCredentials,
    reusedSandbox,
  }: RunAttemptEffectOptions<SealRequirements>,
) {
  return Effect.clockWith((clock) =>
    Effect.suspend(() => {
      let assistanceReported = false;
      const onSealedEvaluation = (sealed: SealedAttemptAssertions) =>
        Effect.suspend(() => {
          if (!assistanceReported) {
            assistanceReported = true;
            reportJudgeErrorAssistance(a, sealed);
          }
          return publishSealedEvaluation(sealed);
        });
      const config = opts.config;
      const { evalDef, run, attempt } = a;
      const adapter = run.adapter;
      const agent = run.agent;
      const t0 = Date.now();
      // Source bytes are snapshotted at the author action, then held only through
      // an internal capability until the Record producer seals its own Attachments.
      const sourceRegistry = createSourceRegistry(opts.projectRoot);
      const sourceCapture = createRunnerAttemptSourceCapture(sourceRegistry);
      const attemptResources = new ManagedAttemptResources();
      let attemptResourceReleaseFailureReported = false;
      const reportAttemptResourceReleaseFailure = (error: unknown): void => {
        if (attemptResourceReleaseFailureReported) return;
        attemptResourceReleaseFailureReported = true;
        declareFailure("agent.teardown", error);
        diagnostics.push(teardownDiagnostic("agent.teardown", error));
      };

      const experiment = experimentRunInfo(run, a.plan, a.sandboxPlansByEval, config, a.judge);
      const base: EvalResult = {
        id: evalDef.id,
        ...(evalDef.description === undefined ? {} : { description: evalDef.description }),
        experimentId: run.experimentId,
        ...(experiment === undefined ? {} : { experiment }),
        adapter: adapterIdentity(adapter),
        ...(run.model === undefined ? {} : { model: run.model }),
        verdict: "errored",
        fingerprint: a.fingerprint,
        evaluationAlgorithm: EVALUATION_ALGORITHM,
        configHash: a.configHash,
        attempt,
        startedAt: new Date(t0).toISOString(),
        durationMs: 0,
        failedAssertions: [],
        evidenceCoverage: agent?.evidenceCoverage ?? adapterEvidenceUnavailable,
        evaluationKind: evalDef.evaluationKind ?? "pass",
      };

      /**
       * 调度事实:Sandbox 租借给这条 Attempt 的那一刻定死(复用池借出的实例在进入本函数时就已经
       * 借定,一次性沙箱在 create 返回那一刻借定)。Attempt 在任何阶段终结——Eval `setup` 失败、
       * 超时、资源获取失败——记录里都要带全 provider / sandboxId / reused / 编号与承接序号,
       * 只有 `kept` 在收尾时点决定(见 docs/feature/record/architecture.md 的 `sandbox` 字段)。
       * 所以它挂在唯一出口(下方 Effect.map)上,而不是分散在各条返回路径里。
       */
      let sandboxFacts: NonNullable<EvalResult["sandbox"]> | undefined;
      let currentSandbox: Sandbox | undefined;
      let backgroundCommands: AttemptBackgroundCommands | undefined;
      /** 留存提交成功(`--keep-sandbox`)——唯一一个在收尾时点才知道的 sandbox 记录键。 */
      let kept = false;
      if (reusedSandbox && agent?.kind === "sandbox") {
        if (a.plan._tag !== "Sandbox") {
          throw new Error(`sandbox agent ${JSON.stringify(agent.name)} received a Direct plan`);
        }
        sandboxFacts = {
          provider: a.plan.providerPlan.provider,
          sandboxId: reusedSandbox.sandbox.sandboxId,
          reused: true,
          reuseSandbox: reusedSandbox.reuseSandbox,
          reuseOrdinal: reusedSandbox.reuseOrdinal,
        };
      }

      // 四层解析链的最后两层(eval → config)在这里接上,并把赢家那一层带出来:超时消息要说得出
      // 「这个上限是哪一层给的」,否则撞线时得回头逐层对照四个声明点(契约见
      // docs/feature/experiments/cli/README.md「timeout、budget 与基础设施错误」)。
      // 四层都没声明 = 无上限:不挂 deadline、不发软截止信号,也不给 provider 递命令超时,
      // 链末端不发明一条隐藏的线。
      const attemptTimeout = resolveAttemptTimeout(run, evalDef, config);
      // deadline 的截止**时刻**:沙箱内一切时限从它派生(单条命令未显式传 timeout 时上限 =
      // 剩余量,见 sandbox/deadline.ts)。与 Effect.timeoutTo 同一个锚点,不各取各的 now()。
      const deadlineAt = attemptTimeout ? clock.currentTimeMillisUnsafe() + attemptTimeout.timeoutMs : undefined;
      const executionStartedAt = clock.monotonicTimeNanosUnsafe();
      // Adapter 的协作式 deadline 由专用 controller 承载。它绝不能自己设 timer：Effect.timeoutTo
      // 是唯一的 deadline owner，并会在 onTimeout 同步 abort 这个 controller；否则独立 timer
      // 可能让 adapter 先 reject，把 deadline 错分成外部 interrupt。
      const cancellation = new AttemptCancellationController();
      const signal = cancellation.signal;

      // Attempt 阶段的正式生命周期投影(见 docs/feature/experiments/cli/README.md「Attempt 阶段」)。
      // Direct / reused Attempt 由 run.ts 在进入本函数前发 start；fresh Sandbox 则由下面的 provider
      // admission 在 granted 后发 start，再于同一边界进入 sandbox.create。没有对应 hook/配置的步骤
      // 直接不调用，不产生空阶段。没有活跃 feedback coordinator 时 lifecycle 投影静默 no-op。
      const identity: AttemptRef = { experimentId: run.experimentId, evalId: evalDef.id, attempt };
      // 最近跨入的正式 phase:errored 结果的 `error.phase` 从它取(见下方 timeout / scope
      // 兜底与 runAttemptBody 的 body catch)。body 与本函数共用同一个 enterPhase 闭包(经 res 传下去),
      // 所以 body 内部的阶段推进也会更新它,不需要 body 再单独维护一份。
      // 阶段计时:live 展示、error.phase、落盘 phases[].name 用同一套 LifecyclePhase 闭集,
      // 一次 enterPhase 同时推进三者(词表全仓只有一套,见 runner/types.ts 的 LifecyclePhase)。
      let lastPhase: LifecyclePhase | undefined;
      const recorder = createTimingRecorder();
      // adapter send 在飞时,错误/诊断归因到嵌套的 `agent.run`(eval.run 内打开,不单列计时条目)。
      let sendActive = false;
      // 超时证据保全的外层句柄:与 recorder 同一模式,runAttemptBody 内部一建好 SessionManager /
      // ChangeLedger 就经 AttemptResources.registerEvidence/registerLedger 登记回这里——中断后由
      // Sample 外层直接读它们组装结果,不随被 Effect 中断放弃的 body fiber 一起消失(见
      // docs/runner.md「超时:双层保护」超时不丢证据)。
      let liveEvents: (() => readonly StreamEvent[]) | undefined;
      let liveUsage: (() => Usage) | undefined;
      let liveRetryAttempts: (() => readonly RetryAttemptRecord[]) | undefined;
      let liveLedger: ChangeLedger | undefined;
      // Assert-first state becomes visible only after the real TestContext has
      // been constructed. Scope finalization owns the interruption seal so an
      // aborted Attempt cannot leave declared entries unsealed.
      let liveNotes: AttemptNotesCollector | undefined;
      const agentInstallFacts: AgentInstallFact[] = [];
      let liveAssertions: AssertionsRuntime<"pass" | "score"> | undefined;
      let liveAssertionState: AssertFirstContextState | undefined;
      let liveSkipState: Pick<AssertFirstCoreContextState, "skipReason"> | undefined;
      let adapterResources: AdapterAttemptResources | undefined;
      let adapterUsage: AdapterUsageCollector | undefined;
      let adapterUsageSnapshot: ReturnType<AdapterUsageCollector["close"]> | undefined;
      let adapterAttachments: AdapterAttachmentCollector | undefined;
      let adapterExecutionTraces: AdapterExecutionTraceCollector | undefined;
      const simulatedUserActivities: SimulatedUserActivity[] = [];
      let adapterSealedAssertions: SealedAttemptAssertions | undefined;
      let adapterCleanupError: AttemptError | undefined;
      let invocationInterrupted = false;
      let assertionsSealed = false;
      let resolveExecutionTerminal!: () => void;
      const executionTerminal = new Promise<void>((resolve) => {
        resolveExecutionTerminal = resolve;
      });
      const markExecutionTerminal = (): void => {
        if (assertionsSealed) return;
        assertionsSealed = true;
        resolveExecutionTerminal();
      };
      let timeoutSealedAssertions: SealedAttemptAssertions | undefined;
      // Effect.timeoutTo 的 onTimeout 是同步回调,在中断真正下发给 body fiber(从而触发下面的
      // finalizer 链)之前就已经跑完并同步置位这个标记——下面新增的 finalizer 靠它判断本次 Sample
      // release 是不是超时触发的,只在超时路径补折叠证据,正常收尾路径不重复做(见文件顶部
      // Effect.timeoutTo 调用点的注释)。
      let timedOut = false;
      let deadlineError: AttemptError | undefined;
      let timeoutDiff: DiffArtifact | undefined;
      let fileChangesCapture: FileChangesCapture | undefined;
      let timeoutFileChangesCapture: FileChangesCapture | undefined;
      let timeoutSources: SourceArtifact[] | undefined;
      const closeAuthoring = (reason: "attempt-sealing" | "attempt-interrupted"): void => {
        adapterResources?.closeAuthoring();
        liveAssertions?.closeAuthoring(reason);
      };
      const forwardParentAbort = (): void => {
        closeAuthoring("attempt-interrupted");
        cancellation.abort({ kind: "cancelled" });
      };
      if (parentSignal?.aborted === true) forwardParentAbort();
      else parentSignal?.addEventListener("abort", forwardParentAbort, { once: true });
      const enterPhase = (phase: LifecyclePhase) => {
        lastPhase = phase;
        recorder.enter(phase);
        onPhase(phase);
        reportAttemptLifecycle({ type: "attempt:phase", at: Date.now(), identity, phase });
      };
      /**
       * 终局失败的分类与回执 —— **必须在把错误折成纯数据 `AttemptError` 之前调**:折完之后原错误
       * 对象(连同它携带的 `_tag`/`class` 与 cause 链)就不再是任何人的引用,空间轴声明再也读不出来。
       * 读取抛出点声明，否则缺省不可重试(见
       * src/shared/failure-class.ts 的 `resolveAttemptFailureClass`);send 失败的时间轴已由 send 重试
       * 执行体在 context 层消费完,浮出到这里的一定是终局失败,这里只读空间轴。
       * 缺省档(`scope` 省略或 `"attempt"`)不回执:那是「死因只属于本次执行」,没有闸可落。
       */
      const declareFailure = (phase: LifecyclePhase, e: unknown): void => {
        const declaration = attemptFailureDeclaration(phase, e);
        if (declaration) {
          // 空间轴回执会先于 Attempt 结果封口进入 run.ts，并立即生成运行期反馈与 run.json 的
          // dispatch-halted 诊断。它不能依赖下面的 EvalResult 最终扫描补救，否则同一条错误在
          // result.json 已脱敏、Run 级诊断却仍保留原值。分类决策只消费原始错误；对外回执单独
          // 复制并脱敏正文，scope / phase 等路由事实保持原样。
          onFailureClass({
            ...declaration,
            text: redactSensitiveText(declaration.text, sensitiveValues),
          });
        }
      };
      // 本 attempt 累计的诊断(与 verdict 独立):ScopedFeedback.diagnostic 与 teardown 失败都落这里,
      // 收尾时并入结果;dedupeKey 相同的并发诊断折叠成一条并累计 count。
      const diagnostics: DiagnosticRecord[] = [];
      const dedupeIndex = new Map<string, DiagnosticRecord>();
      // Sandbox 命令证据的累加器(与 diagnostics 同一种「共享容器」模式):
      // withCommandTiming 在 CommandResult 交还调用方之前把每条命令(成功与非零退出都算)push 进来,
      // runAttemptBody 的 finally 与本函数的超时/中断兜底分支都读同一个数组引用
      // (见 docs/feature/record/architecture.md「commandsjson」「证据在 CommandResult 返回
      // 调用方之前写入内存」)。
      const commands: CommandExitEvidence[] = [];
      // Attempt 与命令登记的敏感值。值只供记录边界精确替换；最终
      // result 封口后集合随本次调用释放，不进入任何 artifact、指纹或 provider identity。
      const sensitiveValues = new Set<string>();
      const { credentials: attemptCredentials, detach: detachAttemptCredentials } = forkNiceEvalCredentials(
        sensitiveValues,
        invocationCredentials,
      );
      // Preserve the existing command normalization of evaluator inputs. Author
      // registrations apply only to evidence and never to matcher/model inputs.
      const commandValues = new Set<string>();
      // Package-internal only: the final EvalResult is weakly associated with this
      // capture after all Runner evidence is sealed. No public result field or
      // legacy artifact is used as a transport.
      const observabilityRuntime = createRunnerAttemptObservabilityRuntime({
        providerName: adapter?.name ?? "niceeval",
        sensitiveValues,
      });
      const recordDiagnostic = (
        input: DiagnosticInput,
        closingPhase?: LifecyclePhase,
        causes?: DiagnosticRecord["causes"],
      ) => {
        const phase = closingPhase ?? (sendActive ? "agent.run" : lastPhase) ?? "eval.run";
        if (input.dedupeKey !== undefined) {
          const existing = dedupeIndex.get(input.dedupeKey);
          if (existing) {
            existing.count = (existing.count ?? 1) + 1;
            return;
          }
        }
        const message = redactSensitiveText(input.message, sensitiveValues);
        const context = input.data === undefined ? undefined : redactSensitiveEvidence(input.data, sensitiveValues);
        const record: DiagnosticRecord = {
          code: input.code,
          level: input.level,
          detail: message,
          ...(causes === undefined
            ? {}
            : {
                causes: causes.map((cause) => ({
                  code: redactSensitiveText(cause.code, sensitiveValues),
                  summary: redactSensitiveText(cause.summary, sensitiveValues),
                })),
              }),
          origin: attemptOrigin(phase),
          ...(context !== undefined ? { context } : {}),
        };
        if (input.dedupeKey !== undefined) dedupeIndex.set(input.dedupeKey, record);
        diagnostics.push(record);
        // Run preparation reports shared failures once. Preserve the affected
        // nodes in the Attempt receipt without repeating the Run stream warning.
        if (input.code === "cache-degraded" && typeof context?.beforeCacheDiagnosticKey === "string") return;
        // 同时进运行级永久事件流(human 撤下 dashboard 后追加、JSON stdout 追加 warning,去重按 key)。
        // `key` 只管折叠到多细(作者没给 dedupeKey 时折到「这一条 attempt 的这种诊断」,身份因此
        // 编进去);对外稳定词法始终单独给 `code`,不让消费方从 key 反推(见 sink.ts 的
        // DiagnosticInput.code、docs/feature/experiments/cli/README.md 的 WarningEvent)。
        const { origin: _authorOrigin, phase: _authorPhase, ...diagnosticData } = context ?? {};
        reportDiagnostic({
          key:
            input.dedupeKey === undefined
              ? `${input.code}:${encodeAttemptKey(identity)}`
              : redactSensitiveText(input.dedupeKey, sensitiveValues),
          code: input.code,
          severity: input.level,
          message,
          identity,
          // phase 由运行器给,且**压过**作者 `data` 里的同名字段:`WarningEvent.phase` 是
          // `LifecyclePhase` 闭集,取值只能由「这条诊断报上来时运行器正处在哪一步」决定。
          // 作者的 `data` 是开放词表,让它盖住这个字段等于允许从 eval / adapter 代码里冒充一个
          // 别的(甚至不在闭集里的)阶段,消费方按 phase 分支就此失效——与 ScopedFeedback
          // 「两个方法都不接受 phase」是同一条纪律(见 src/shared/types.ts 的接口注释)。
          data: { ...diagnosticData, phase, origin: attemptOrigin(phase) },
        });
      };
      // 作用域反馈:progress 只走 attempt:progress(短命状态,归因由 runner 的当前阶段决定),
      // 不进入 recentLogs / timeout stack；diagnostic 落 attempt diagnostics + 运行级永久事件。
      // 绑定见 docs/feature/experiments/library/README.md。
      const scopedFeedback: ScopedFeedback = {
        progress: (u) => {
          const suffix = u.current !== undefined && u.total !== undefined ? ` (${u.current}/${u.total})` : "";
          const machineDetail =
            sendActive && /^(?:tool|commentary):/u.test(u.message)
              ? machineActivityText(u.message, sensitiveValues)
              : undefined;
          reportAttemptLifecycle({
            type: "attempt:progress",
            at: Date.now(),
            identity,
            detail: activeDetailText(`${u.message}${suffix}`, sensitiveValues),
            ...(machineDetail === undefined ? {} : { machineDetail }),
          });
        },
        diagnostic: recordDiagnostic,
      };
      const recordSandboxCleanupFailure = (stage: SandboxCleanupFailure["stage"], cause: unknown): void => {
        // The ledger is later surfaced as an Experiment diagnostic, outside this
        // Attempt's normal diagnostic sink. Preserve the real cleanup outcome, but
        // cross that boundary only after applying this Attempt's evidence redaction.
        const error = new Error(redactSensitiveText(describeError(cause).message, sensitiveValues));
        // This receiver runs inside the Scope finalizer path. It must not let a
        // bookkeeping failure replace the provider or lifecycle cleanup outcome.
        try {
          onSandboxCleanupFailure({ stage, error });
        } catch {
          // The owning Experiment will still receive the original cleanup result.
        }
      };
      /**
       * Sandbox runtime deliberately keeps lifecycle cleanup diagnostic-only so it
       * can continue other finalizers. Only this fresh Sandbox wrapper
       * observes those runtime-owned diagnostics; Eval/Agent diagnostics with the
       * same public sink never enter the physical cleanup ledger.
       */
      const freshSandboxLifecycleFeedback: ScopedFeedback = {
        progress: scopedFeedback.progress,
        diagnostic: (input) => {
          scopedFeedback.diagnostic(input);
          if (
            input.code === "sandbox-teardown-failed" ||
            input.code === "sandbox-stop-failed" ||
            input.code === "plugin-lifecycle-teardown-failed"
          ) {
            recordSandboxCleanupFailure(
              "sandbox.lifecycle",
              new Error(redactSensitiveText(input.message, sensitiveValues)),
            );
          }
        },
      };

      const interactions = new InteractionRecorder({
        captureSource: () => {
          const loc = captureLoc({ registry: sourceRegistry });
          return loc === undefined ? undefined : { path: loc.file, line: loc.line };
        },
      });
      const judgeUsage = new JudgeUsageCollector(config.pricing, signal, () =>
        recordDiagnostic({
          code: "judge-transport-cleanup-incomplete",
          level: "warning",
          message: "Judge transport cleanup did not settle before its local deadline; remote completion is unknown.",
        }),
      );
      const judgePromptCache =
        a.judge === undefined || a.attemptId === undefined || a.judge.protocol.kind !== "chat-completions"
          ? undefined
          : new JudgePromptCache(a.judge, a.attemptId, () =>
              recordDiagnostic({
                code: "judge-prompt-cache-key-rejected",
                level: "warning",
                message: "Judge Provider rejected prompt_cache_key. Remaining requests in this Attempt will omit it.",
              }),
            );

      const sealExecutionError = (): Effect.Effect<
        SealedAttemptAssertions,
        import("../assertions/api.ts").AssertionSealError | import("../eval/record/score.ts").ScorePayloadBuildError,
        SealRequirements
      > => {
        const runtime =
          liveAssertions ??
          (evalDef.evaluationKind === "score"
            ? createAssertionsRuntime({
                evaluationKind: "score",
                executeStop: () => Promise.reject(new AssertionAuthoringClosedError("runtime-unattached")),
                judge: undefined,
                signal,
                judgeUsage,
              })
            : createAssertionsRuntime({
                evaluationKind: "pass",
                executeStop: () => Promise.reject(new AssertionAuthoringClosedError("runtime-unattached")),
                judge: undefined,
                signal,
                judgeUsage,
              }));
        if (liveAssertions === undefined) {
          // Sandbox acquire/prepare may fail before TestContext exists. It is still
          // an executed Attempt, so seal its empty assertion set with the same
          // execution-error terminal used by failures after Context construction.
          liveAssertions = runtime;
          sourceCapture.attachAssertions(runtime);
        }
        return sealAttemptAssertions(runtime, {
          execution: "errored",
          explicitlySkipped: false,
          interrupted: false,
        }).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              markExecutionTerminal();
            }),
          ),
          Effect.tap((sealed) =>
            adapter === undefined || adapter.kind === "custom"
              ? Effect.sync(() => {
                  adapterSealedAssertions = sealed;
                })
              : (onSealedEvaluation?.(sealed) ?? Effect.void),
          ),
        );
      };

      // `log` 是显式 timeout breadcrumb；与短命 progress 分开，避免 user/tool ACTIVE 文本落盘。
      const recentLogs: string[] = [];
      const log = (m: string) => {
        const detail = redactSensitiveText(m, sensitiveValues);
        recentLogs.push(detail);
        if (recentLogs.length > 20) recentLogs.shift();
        // 附着在「当前阶段」上的次要文本(见 ActiveAttempt.detail)。所有调用点都晚于 Direct/reuse
        // start，或 fresh provider 的 granted callback，active map 因而已经有这个 identity。这是唯一出口 ——
        // 没有裸写 stderr 的兜底分支(那是给已删除的 Live reporter 用的旧接线,见
        // docs/feature/experiments/cli/README.md「一个 run 内只有一个终端协调者」);由当前 renderer 决定
        // 是否消费这条 detail（human 展示，JSON 不消费 lifecycle detail）。
        reportAttemptLifecycle({
          type: "attempt:progress",
          at: Date.now(),
          identity,
          detail: activeDetailText(m, sensitiveValues),
        });
      };
      /**
       * ── attempt 总超时的硬边界(P1)──
       * 上限是「整个 attempt(setup+agent+脚本+评分)」的,不是 docker 单条命令的。
       * 到点 → 中断整段 body → Sample 跑 release(停容器、关接收器)→ 产出一条 errored 结果。
       * 即便 adapter / test 完全无视 signal 挂死,这一层也能把它停下来并回收资源。
       *
       * 四层解析链都没声明上限时**这个算子整个不挂**——不是挂一条无穷大的 timer:没有线就没有
       * deadline,attempt 跑到自己结束为止(与携带判据的 `Infinity` 同一个语义)。
       */
      const applyAttemptDeadline = <E, R>(self: Effect.Effect<EvalResult, E, R>): Effect.Effect<EvalResult, E, R> => {
        if (attemptTimeout === undefined) return self;
        const { timeoutMs, source: timeoutSource } = attemptTimeout;
        const waitForDeadline: Effect.Effect<void> = Effect.suspend(() => {
          const remaining = timeoutMs - Number(clock.monotonicTimeNanosUnsafe() - executionStartedAt) / 1_000_000;
          // Native timers truncate fractional milliseconds. Recheck the same
          // monotonic deadline after waking rather than cancelling early.
          return remaining <= 0
            ? Effect.void
            : Effect.sleep(Duration.millis(Math.ceil(remaining))).pipe(Effect.andThen(waitForDeadline));
        });
        const deadline = Effect.raceFirst(
          waitForDeadline.pipe(Effect.as("deadline" as const)),
          Effect.promise(() => executionTerminal).pipe(Effect.as("terminal" as const)),
        ).pipe(
          Effect.flatMap((winner): Effect.Effect<EvalResult> => {
            // Assertion seal is the Attempt's terminal freeze. Once it wins, the
            // deadline competitor is permanently retired while publication,
            // source capture, and cleanup finish under their own ownership.
            if (winner === "terminal") return Effect.never;
            return Effect.suspend(() => {
              // Recheck in the same synchronous section that closes admission and
              // flips `timedOut`; seal may have won after the race selected its
              // timer but before this continuation was scheduled.
              if (assertionsSealed || signal.aborted) return Effect.never;
              // 超时:message 是一层原因(首行),recentLogs 明细放进 stack 供 show 展开「卡在哪一步」;
              // operation 取超时那一刻打开的 lifecycle operation。code 稳定为 "timeout"。
              const text = `attempt timed out (${timeoutMs}ms, from ${timeoutSource})
Recent progress:
${recentLogs.map((l) => `  · ${l}`).join("\n")}`;
              const message = firstLine(text);
              const rest = text.length > message.length ? text.slice(message.length + 1).replace(/\n+$/, "") : "";
              const error: AttemptError = {
                code: "timeout",
                message,
                origin: attemptOrigin((sendActive ? "agent.run" : lastPhase) ?? "eval.run"),
                // 归属三样一起落盘:撞的是哪层时限、值多少、值从四层解析链的哪层来。
                // 不打一个没有归属说明的 ✗(见 docs/feature/sandbox/architecture/README.md「时限归属」)。
                timeout: { trigger: "attempt-deadline", limitMs: timeoutMs, source: timeoutSource },
                ...(rest.trim() !== "" ? { stack: rest } : {}),
              };
              deadlineError = error;
              recorder.failCurrent();
              // `timeoutTo` 已经赢得 deadline：先同步关闭所有作者/Core 修改入口，
              // 再标记并 abort 协作式 adapter。同步 abort listener 因而也不能追加断言。
              // Scope release below seals the Attempt-local Assertions runtime as
              // producer-interrupted before resources are released.
              // 这个 controller 没有独立 timer；它只把已经裁定的 timeout 传给观察 signal 的
              // adapter。标记必须先于 abort，才能把本 fiber 的 timeout 中断与真正外层取消区分。
              closeAuthoring("attempt-interrupted");
              timedOut = true;
              cancellation.abort({ kind: "timeout", timeoutMs, source: timeoutSource, deadlineAt: deadlineAt! });
              // 置位给下面的 finalizer 用(它在 Sample release 里跑,LIFO 早于 sandbox stop,
              // 补折叠 workspace.diff / sources——见该 finalizer 的注释)。events/usage 不必等它:
              // SessionManager 是外层已经登记过的活引用(见 liveEvents/liveUsage),截至这一刻已经
              // 归一化的事件与已累计的用量此刻就能直接读出,不随放弃的 body fiber 一起消失。
              const events = liveEvents?.();
              const usage = liveUsage?.();
              const retryAttempts = liveRetryAttempts?.();
              return Effect.succeed({
                ...base,
                durationMs: recorder.offsetNow(),
                error,
                ...(evalDef.evaluationKind === "score" ? { scoreResult: scoreFactOutcomeForAttemptError(error) } : {}),
                ...(events !== undefined ? { events: [...events], o11y: buildO11ySummary(events) } : {}),
                ...(usage !== undefined ? { usage: { ...usage } } : {}),
                ...(retryAttempts !== undefined && retryAttempts.length > 0
                  ? { retryAttempts: retryAttempts.map((attempt) => ({ ...attempt })) }
                  : {}),
                // 超时前已经登记的命令证据(见 withCommandTiming)不因中断而丢失——它们在
                // CommandResult 返回调用方那一刻就已经写进了这个共享数组。
                ...(commands.length > 0 ? { commands: [...commands] } : {}),
              });
            });
          }),
        );
        return Effect.raceFirst(self, deadline);
      };

      const attemptCleanups: AttemptCleanupEntry[] = [];
      const testCleanup = makeTestCleanupRegistration(signal, (run) => {
        attemptCleanups.push({
          origin: "test",
          label: `eval:${evalDef.id} test(t)`,
          context: {
            phase: "before",
            evalGroup: evalGroupContext(evalDef),
            owner: { kind: "eval", id: evalDef.id },
            attempt: { id: `${a.run.experimentId}/${evalDef.id}`, index: a.attempt },
            signal,
            credentials: attemptCredentials,
            progress: scopedFeedback.progress,
            diagnostic: scopedFeedback.diagnostic,
          },
          run,
        });
      });
      const drainCleanups = () =>
        Effect.suspend(() => {
          if (attemptCleanups.length === 0) return Effect.void;
          enterPhase("sandbox.cleanup");
          const phaseStartedAt = recorder.offsetNow();
          const before = diagnostics.length;
          return Effect.forEach(
            [...attemptCleanups].reverse(),
            (cleanup) => {
              scopedFeedback.progress({ message: `Running cleanup for ${cleanup.label}` });
              const startedAt = recorder.offsetNow();
              const node = recorder.child(
                sandboxPrepareActivity({
                  label: `${cleanup.label} cleanup`,
                  durationMs: 0,
                  failed: false,
                  startOffsetMs: startedAt,
                }),
              );
              if (node) recorder.pushParent(node);
              return cleanupCallback((cleanupSignal) =>
                cleanup.run(
                  Object.freeze({
                    ...cleanup.context,
                    signal: cleanupSignal,
                    timeoutMs: CLEANUP_TIMEOUT_MS,
                    deadlineAt: clock.currentTimeMillisUnsafe() + CLEANUP_TIMEOUT_MS,
                  }),
                ),
              ).pipe(
                Effect.catch((error) =>
                  Effect.sync(() => {
                    if (node) node.failed = true;
                    const diagnostic = teardownDiagnostic("sandbox.cleanup", error);
                    diagnostics.push({
                      ...diagnostic,
                      detail: `Cleanup for ${cleanup.label} failed: ${diagnostic.detail}`,
                    });
                    if (cleanup.origin === "layer") {
                      declareFailure("sandbox.cleanup", error);
                      recordSandboxCleanupFailure("sandbox.cleanup", error);
                    }
                  }),
                ),
                Effect.ensuring(
                  Effect.sync(() => {
                    if (node) {
                      node.durationMs = Math.max(0, recorder.offsetNow() - startedAt);
                      recorder.popParent();
                    }
                  }),
                ),
              );
            },
            { discard: true },
          ).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                recorder.record(
                  "sandbox.cleanup",
                  Math.max(0, recorder.offsetNow() - phaseStartedAt),
                  diagnostics.length > before,
                );
              }),
            ),
          );
        });
      let pauseBeforeCleanup: (verdict: EvalResult["verdict"]) => Effect.Effect<void> = () => Effect.void;
      return Effect.uninterruptibleMask((restore) =>
        restore(
          Effect.scoped(
            Effect.gen(function* () {
              yield* Effect.addFinalizer(() => Effect.promise(() => judgeUsage.closeAndDrain()));
              if (acquisitionError !== undefined) {
                return {
                  ...base,
                  error: acquisitionError,
                  ...(evalDef.evaluationKind === "score"
                    ? { scoreResult: scoreFactOutcomeForAttemptError(acquisitionError) }
                    : {}),
                };
              }
              const pause = yield* Effect.cached(
                Effect.suspend(() => {
                  const sandboxId = currentSandbox?.sandboxId ?? sandboxFacts?.sandboxId;
                  return pauseOnFailure(
                    sandboxFacts === undefined
                      ? undefined
                      : nativeEnterCommand(sandboxFacts.provider, sandboxFacts.sandboxId),
                    parentSignal ?? invocationSignal,
                    {
                      nonInteractive: opts.maxConcurrency > 1 || process.stdin.isTTY !== true,
                      sandboxId,
                    },
                  );
                }),
              );
              pauseBeforeCleanup = (verdict) =>
                (opts.pauseOnFailure ?? config.pauseOnFailure ?? false) &&
                (verdict === "failed" || verdict === "errored") &&
                !invocationSignal?.aborted &&
                !parentSignal?.aborted
                  ? pause
                  : Effect.void;
              // Every Adapter kind enters through the same Attempt-owned bridge,
              // execution deadline, Assertion seal, feedback sink, and publication
              // callback. The driver below contributes only its own preparation,
              // author context, and observations.
              const assertFirst = yield* makeAssertFirstAttemptBridge<unknown>();
              // Agent input generators use the same sealed evidence transport with
              // their own producer; creating collectors does not add identity inputs.
              if (adapter?.kind !== "custom") {
                adapterAttachments = createAdapterAttachmentCollector(
                  `${recordRootPaths(opts.recordRoot)!.portableRoot}/attachment-staging`,
                );
                const ownedAttachments = adapterAttachments;
                yield* Scope.addFinalizer(
                  attachmentScope,
                  Effect.promise(() => ownedAttachments.dispose()),
                );
                const traces = createAdapterExecutionTraceCollector(ownedAttachments.artifacts, {
                  diagnostic: scopedFeedback.diagnostic,
                  track: () => undefined,
                });
                adapterExecutionTraces = traces;
                yield* Scope.addFinalizer(attachmentScope, Effect.sync(traces.dispose));
                yield* Effect.addFinalizer(() =>
                  Effect.promise(() => {
                    adapterAttachments?.close();
                    return traces.close();
                  }),
                );
              }
              if (adapter === undefined || adapter.kind === "custom") {
                const pluginHooks = attemptPluginLifecycles(evalDef, run);
                let activated = 0;
                const pluginContext: AttemptPluginContext = {
                  experimentId: run.experimentId,
                  evalId: evalDef.id,
                  attempt: a.attempt,
                  evalGroup: evalGroupContext(evalDef),
                  signal,
                  progress: scopedFeedback.progress,
                  diagnostic: scopedFeedback.diagnostic,
                };
                yield* Effect.addFinalizer(() =>
                  Effect.forEach(
                    pluginHooks.slice(0, activated).reverse(),
                    (entry) =>
                      entry.teardown === undefined
                        ? Effect.void
                        : cleanupCallback((cleanupSignal) =>
                            entry.teardown!({ ...pluginContext, signal: cleanupSignal }),
                          ).pipe(
                            Effect.catchCause((cause) =>
                              Effect.sync(() =>
                                scopedFeedback.diagnostic({
                                  code: "plugin-after-failed",
                                  level: "warning",
                                  message: String(Cause.squash(cause)),
                                }),
                              ),
                            ),
                          ),
                    { concurrency: 1, discard: true },
                  ),
                );
                for (const entry of pluginHooks) {
                  activated += 1;
                  if (entry.setup !== undefined)
                    yield* Effect.tryPromise({
                      try: () => Promise.resolve(entry.setup!(pluginContext)),
                      catch: (cause) => cause,
                    });
                }
                const resources = new AdapterAttemptResources(() => {
                  adapterUsageSnapshot = adapterUsage?.close();
                  void adapterExecutionTraces?.close();
                  adapterAttachments?.close();
                });
                adapterResources = resources;
                if (adapter !== undefined) {
                  adapterUsage = new AdapterUsageCollector(
                    () => resources.assertCaptureOpen(),
                    config.pricing,
                    run.models ?? {},
                  );
                  adapterAttachments = createAdapterAttachmentCollector(
                    `${recordRootPaths(opts.recordRoot)!.portableRoot}/attachment-staging`,
                  );
                  const ownedAttachments = adapterAttachments;
                  yield* Scope.addFinalizer(
                    attachmentScope,
                    Effect.promise(() => ownedAttachments.dispose()),
                  );
                  const traces = createAdapterExecutionTraceCollector(adapterAttachments.artifacts, {
                    diagnostic: scopedFeedback.diagnostic,
                    track: (promise) => resources.trackHandoff(promise, "trace"),
                  });
                  adapterExecutionTraces = traces;
                  yield* Scope.addFinalizer(attachmentScope, Effect.sync(traces.dispose));
                  yield* Effect.addFinalizer(() => Effect.promise(traces.close));
                }

                // Scope LIFO freezes Assertions before releasing author resources.
                // The final execution outcome is handed off only after capture drains.
                if (adapter !== undefined)
                  yield* Effect.addFinalizer(() =>
                    cleanupAdapterResources(resources, {
                      timeoutMs: adapter.cleanupTimeoutMs,
                      enterPhase,
                      recorder,
                      feedback: scopedFeedback,
                      onTimeout: (error) => {
                        adapterCleanupError = error;
                      },
                    }),
                  );
                yield* Effect.addFinalizer(drainCleanups);
                yield* Effect.addFinalizer((exit) =>
                  Effect.suspend(() => {
                    const interrupted = timedOut || (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
                    if (!interrupted || liveAssertions === undefined || assertionsSealed) {
                      return Effect.void;
                    }
                    closeAuthoring("attempt-interrupted");
                    sourceCapture.markInterrupted();
                    return sealAttemptAssertions(liveAssertions, {
                      execution: "errored",
                      interrupted: true,
                      explicitlySkipped: false,
                    }).pipe(
                      Effect.tap((sealed) =>
                        Effect.sync(() => {
                          markExecutionTerminal();
                          timeoutSealedAssertions = sealed;
                          adapterSealedAssertions = sealed;
                        }),
                      ),
                      Effect.catchCause(() => Effect.void),
                    );
                  }),
                );

                return yield* runAdapterAttemptBody({
                  a,
                  base,
                  adapter,
                  resources,
                  usage: adapterUsage,
                  judgeUsage,
                  judgePromptCache,
                  sensitiveValues,
                  attachments: adapterAttachments,
                  executionTraces: adapterExecutionTraces,
                  signal,
                  sourceCapture,
                  sourceRegistry,
                  interactions,
                  assertFirst,
                  enterPhase,
                  recorder,
                  feedback: scopedFeedback,
                  log,
                  declareFailure,
                  testCleanup,
                  registerAssertions: (runtime, state) => {
                    liveNotes = state.notes;
                    if (liveAssertions !== undefined && liveAssertions !== runtime) {
                      throw new Error("Attempt tried to register a second Assertions runtime");
                    }
                    liveAssertions = runtime;
                    liveSkipState = state;
                  },
                  closeAuthoring,
                  markAssertionsSealed: (sealed) => {
                    markExecutionTerminal();
                    adapterSealedAssertions = sealed;
                    timeoutSealedAssertions = timedOut ? sealed : timeoutSealedAssertions;
                  },
                });
              }
              if (agent === undefined) {
                throw new Error(`Agent Adapter ${JSON.stringify(adapter.name)} is missing its Agent runtime`);
              }
              const sandboxPlan = a.plan._tag === "Sandbox" ? a.plan : undefined;
              if (agent.kind === "sandbox" && sandboxPlan === undefined) {
                throw new Error(`sandbox agent ${JSON.stringify(agent.name)} received a Direct plan`);
              }
              const runtimeCapabilities =
                sandboxPlan === undefined ? undefined : sandboxRuntimeCapabilities(sandboxPlan);
              // 留存 disposition:只在本 attempt 内可变,初始 stop;只有留存提交成功才改成 keep
              // (Ctrl+C 中断外层 Sample 时仍是 stop,照常清理)。是否可留存只读 physical plan
              // 的中性 retention 能力；不在 runner 里按 provider 名或旧声明结构分支。
              let disposition: "stop" | "keep" = "stop";
              // Release runs after teardown and timeout evidence finalizers, while
              // the scene is still accessible. Only it may grant retention.
              let retainScene: Effect.Effect<void> | undefined;
              let retireRequested = false;
              let groupStopped = false;
              // The bridge owns its Queue worker inside this Attempt Scope. Promise
              // code only offers work; no internal module starts a second runtime.
              // 退避重试(runtime.ts → retry.ts)期间临时归还这个名额:被限流的 provider 只是在
              // setTimeout 里睡觉,不该攥着 sandboxSem 的槽位陪跑,不然一批 429 能把整体并发拖成个位数。
              const provisioningPermit = makeProvisioningPermitOwner(sandboxSem);
              const provisionSlot = provisioningPermit;
              const admissionSlot = {
                // The ordinary provisioning permit is innermost and leaves first. The
                // scheduler permits then leave through their stateful owner handle.
                release: provisioningPermit.release.pipe(
                  Effect.andThen(providerAdmission?.slot?.release ?? Effect.void),
                ),
                // Re-enter the scheduler in its original order before taking the
                // ordinary provisioning permit again. Each scheduler owner and the
                // provisioning owner is stateful; cancellation cleans only permits
                // actually reacquired and never issues a blind release.
                reacquire: (providerAdmission?.slot?.reacquire ?? Effect.void).pipe(
                  Effect.andThen(provisioningPermit.reacquire),
                ),
              };
              const runtimeAdmission: SandboxRuntimeAdmission = {
                queued: (reason) =>
                  (providerAdmission?.queued(reason) ?? Effect.void).pipe(
                    Effect.andThen(Effect.sync(() => enterPhase("sandbox.queue"))),
                  ),
                granted: (providerAdmission?.granted ?? Effect.void).pipe(
                  Effect.andThen(
                    Effect.sync(() => {
                      enterPhase("sandbox.create");
                      log(`starting sandbox...`);
                    }),
                  ),
                ),
                slot: admissionSlot,
              };
              // Sample release(receiver close + provider stop)整段计成 sandbox.stop:先加的 finalizer
              // 后跑(LIFO),所以「先加的」在 release 链末尾打终点戳、「后加的」在 release 开始前打起点戳;
              // 结果封口(附 phases)发生在 Sample release 完成之后(见下方 Effect.map)。
              let releaseStartedAt: number | undefined;
              if (agent.kind === "sandbox" && !reusedSandbox) {
                yield* Effect.addFinalizer(() =>
                  Effect.sync(() => {
                    // 留存路径的 phases 以 sandbox.suspend 结尾,没有 sandbox.stop 条目(见 release)。
                    if (releaseStartedAt !== undefined && disposition !== "keep") {
                      recorder.record("sandbox.stop", recorder.offsetNow() - releaseStartedAt);
                    }
                  }),
                );
              }
              let materializedCase: MaterializedSandboxCase | undefined = reusedSandbox?.materializedCase;
              const sandbox =
                reusedSandbox?.sandbox ??
                (agent.kind === "sandbox"
                  ? yield* Effect.gen(function* () {
                      // ── 沙箱:acquire=起,release=整组 stop(成功 / 失败 / 中断都跑)──
                      // sandboxSem 只覆盖「容器创建」阶段;容器起好后立即释放,后续 npm install / agent 不占位。
                      // provider 固有的会话上限不能静默充当默认值:deadline 超出它时,attempt
                      // 会跑到一半被平台截断。在派发前就报环境约束,点名 provider 与上限值。
                      if (sandboxPlan === undefined || runtimeCapabilities === undefined) {
                        throw new Error("sandbox plan invariant violated before materialization");
                      }
                      assertDeadlineFitsPlan(runtimeCapabilities, attemptTimeout?.timeoutMs);
                      if (opts.keepSandbox !== undefined && runtimeCapabilities.retention._tag !== "Suspendable") {
                        throw new Error(
                          `--keep-sandbox is unsupported by provider ${JSON.stringify(runtimeCapabilities.provider)}`,
                        );
                      }
                      const runtimeDeadline: SandboxRuntimeDeadline =
                        attemptTimeout === undefined || deadlineAt === undefined
                          ? { _tag: "Unlimited" }
                          : { _tag: "Bounded", timeoutMs: attemptTimeout.timeoutMs, deadlineAt };
                      const runtimeInput: SandboxRuntimeMaterializeInput = {
                        runId: runId,
                        attemptId: a.attemptId,
                        sandboxLabels: run.sandboxLabels,
                        projectName:
                          preparedBeforeCache?.context.projectName ?? resolveProjectDisplayName(opts.projectRoot),
                        plan: sandboxPlan,
                        evalId: evalDef.id,
                        creationEvalId: evalDef.id,
                        deadline: runtimeDeadline,
                        feedback: freshSandboxLifecycleFeedback,
                        signal,
                        hookContext: {
                          experimentId: sandboxPlan.pair.experimentId,
                          evalGroup: evalGroupContext(evalDef),
                          signal,
                          progress: freshSandboxLifecycleFeedback.progress,
                          diagnostic: freshSandboxLifecycleFeedback.diagnostic,
                        },
                        buildLocators,
                        beforeCachePreparationContext: preparedBeforeCache?.context,
                        beforeCacheArtifact: preparedBeforeCache?.artifact,
                        agent: agent.kind === "sandbox" ? agent : undefined,
                        runTiming,
                        provisionSlot: { _tag: "Bound", value: provisionSlot },
                        admission: { _tag: "Bound", value: runtimeAdmission },
                        services: liveSandboxRuntimeServices,
                        // Provider runtime 自己用 acquireRelease 持有 Case；Attempt 只提交显式
                        // Managed disposition，避免外层再包一层 acquireRelease 造成 double-stop。
                        release: {
                          _tag: "Managed",
                          run: (owned) =>
                            Effect.gen(function* () {
                              const sb = owned.sandbox;
                              if (groupStopped) return;
                              if (retainScene === undefined) {
                                return yield* providerBoundaryEffect(() => owned.group.stop()).pipe(
                                  Effect.onExit((exit) =>
                                    Exit.isFailure(exit)
                                      ? Effect.sync(() => {
                                          recordSandboxCleanupFailure("sandbox.stop", Cause.squash(exit.cause));
                                        })
                                      : Effect.void,
                                  ),
                                  Effect.catch((cause) =>
                                    Effect.sync(() => {
                                      recordDiagnostic(
                                        {
                                          code: "sandbox-stop-failed",
                                          level: "warning",
                                          message: `Sandbox ${sb.sandboxId} provider cleanup failed: ${describeError(cause).message}`,
                                          data: { provider: runtimeCapabilities.provider, sandboxId: sb.sandboxId },
                                          dedupeKey: `sandbox-stop-failed:${sb.sandboxId}`,
                                        },
                                        "sandbox.stop",
                                      );
                                    }),
                                  ),
                                );
                              }
                              yield* retainScene;
                              // The Scope that created this instance closes later and must not delete the scene.
                              owned.group.retain();
                            }),
                        },
                      };
                      const materialized = yield* Effect.acquireUseRelease(
                        provisioningPermit.acquire,
                        () =>
                          acquireSandboxRunPlan(runtimeInput).pipe(
                            Effect.onExit((exit) =>
                              Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)
                                ? Effect.sync(() => recorder.failCurrent())
                                : Effect.void,
                            ),
                          ),
                        () => provisioningPermit.release,
                      );
                      // Keep the physical identity available if preparation fails.
                      sandboxFacts = {
                        provider: runtimeCapabilities.provider,
                        sandboxId: materialized.sandbox.sandboxId,
                      };
                      reportAttemptLifecycle({
                        type: "attempt:sandbox",
                        at: Date.now(),
                        identity,
                        provider: runtimeCapabilities.provider,
                        nativeInstanceId: materialized.sandbox.nativeInstanceId,
                      });
                      // Legacy layer/plugin setup is the earliest opaque barrier and runs after
                      // provider admission has been returned, while the same Attempt Scope still owns release.
                      if (sandboxPlan.pair.setupHooks.length > 0 || sandboxPlan.pair.pluginLifecycles.length > 0) {
                        enterPhase("sandbox.prepare");
                      }
                      yield* prepareMaterializedSandboxRunPlan(runtimeInput, materialized);
                      materializedCase = materialized;
                      // fresh Attempt:author facade 在当前 Attempt Scope 内构建。executor 捕获本
                      // Scope 的 Runtime,Scope 关闭时统一中断在飞请求并拒绝新调用;release closure
                      // 继续用 materialized.sandbox(资源面 facade),两者生命周期互不借用。
                      const executor = yield* makeSandboxRequestExecutor();
                      return makeSandboxAuthorFacade(
                        materialized.authorBackend,
                        executor,
                        runtimeCapabilities.provider,
                      );
                    })
                  : createDirectAgentSandbox());
              currentSandbox = sandbox;
              // 一次性沙箱的租借时刻:实例到手就定归属,后面无论走到哪一步终结都带着它。
              if (agent.kind === "sandbox" && !sandboxFacts) {
                sandboxFacts = { provider: runtimeCapabilities!.provider, sandboxId: sandbox.sandboxId };
                reportAttemptLifecycle({
                  type: "attempt:sandbox",
                  at: Date.now(),
                  identity,
                  provider: runtimeCapabilities!.provider,
                  nativeInstanceId: sandbox.nativeInstanceId,
                });
              }
              if (agent.kind !== "sandbox") log(`using Direct Agent (no Sandbox created)...`);

              // A fresh author facade forks requests into this Attempt Scope. Once Scope.close starts,
              // forkIn() interrupts new children immediately even before the executor's own finalizer flips
              // its closed flag. Cleanup therefore uses the provider-owned resource facade; before/Agent/test
              // continue to use the interruptible author facade above.
              const cleanupSandbox = reusedSandbox?.resourceSandbox ?? materializedCase?.sandbox ?? sandbox;
              const cleanupCommandTarget = createSandboxCommandTarget(cleanupSandbox);
              const ownedBackgroundCommands = new AttemptBackgroundCommands();
              backgroundCommands = ownedBackgroundCommands;
              const closeBackgroundCommands = yield* Effect.cached(
                cleanupCallback(() => ownedBackgroundCommands.drain()).pipe(
                  Effect.result,
                  Effect.flatMap((drained) => {
                    if (Result.isSuccess(drained) && !drained.success) return Effect.void;
                    return Effect.gen(function* () {
                      retireRequested = true;
                      retainScene = undefined;
                      recordDiagnostic(
                        {
                          code: "sandbox-background-command-retired",
                          level: "warning",
                          message: "Retiring the Sandbox to complete background command cleanup.",
                        },
                        "sandbox.cleanup",
                      );
                      const stopped = yield* Effect.result(
                        providerBoundaryEffect(() => materializedCase?.group.stop() ?? cleanupSandbox.stop()),
                      );
                      groupStopped = Result.isSuccess(stopped);
                      const failure = Result.isFailure(stopped) ? stopped.failure : undefined;
                      if (Result.isFailure(stopped)) recordSandboxCleanupFailure("sandbox.stop", stopped.failure);
                      yield* Effect.promise(() => ownedBackgroundCommands.completeRetirement(failure));
                    });
                  }),
                  Effect.uninterruptible,
                ),
              );
              // ── tracing ──────────────────────────────────────────────────────────────────
              // sandbox.otlpHost:
              //   string → provider 承诺该 hostname 可访问宿主 receiver
              //   null   → provider 不承诺宿主回连,改在沙箱内起 attempt-scope collector
              // defineConfig({ telemetry: { host } }) 可强制覆盖(如配好 tunnel 时)。
              //
              // 非沙箱 agent(远程 / 进程内)不走 per-attempt receiver:被测应用是长驻进程,只有一条
              // 全局 OTel 管线(OTEL_* env 进程启动时读一次)—— per-attempt 端口会在第一个 attempt
              // 结束时关掉,后续 span 全丢。改走 run 级共享池,span 逐轮归属(traceparent / 窗口)。
              let receiver: TraceReceiver | undefined;
              let telemetry: Telemetry | undefined;
              let otelChannel: AgentOtelChannel | undefined;
              const configuredTraceSource = isTraceSource(config.telemetry) ? config.telemetry : undefined;
              const configuredReceiver =
                config.telemetry !== undefined && !isTraceSource(config.telemetry) ? config.telemetry : undefined;
              let pullTraceSource: TraceSource | undefined;
              // 共享池仅限:config 配了本地 receiver(固定端口,无侵入接入的长驻服务)或显式 tracing.scope === "run"。
              // 外部 pull source(TraceSource)不开本地接收端口,每轮注入 traceparent 后于 telemetry.collect 拉取。
              // 只声明 tracing 的进程内 adapter(如 aiSdkAgent)保持 per-attempt receiver,attempt 全并发。
              const wantsSharedOtel = configuredReceiver !== undefined || agent.tracing?.scope === "run";
              if (agent.kind !== "sandbox" && configuredTraceSource !== undefined) {
                enterPhase("telemetry.configure");
                pullTraceSource = configuredTraceSource;
                telemetry = {};
                log(`OTLP external pull source -> ${configuredTraceSource.name}`);
              } else if (agent.kind !== "sandbox" && wantsSharedOtel) {
                enterPhase("telemetry.configure");
                try {
                  otelChannel = yield* opts.otelPool.channel(agent.name);
                  const endpoint = otelChannel.receiver.endpoint(configuredReceiver?.host ?? "127.0.0.1");
                  const env = agent.tracing?.env?.(endpoint);
                  telemetry = env ? { endpoint, env } : { endpoint };
                  log(`OTLP shared receiver (run-scoped) -> ${endpoint}`);
                } catch (e) {
                  if (isAttemptAborted(parentSignal)) throw e;
                  recordDiagnostic({
                    code: "telemetry-configure-failed",
                    level: "warning",
                    message: `telemetry configure failed; continuing without OTLP trace: ${firstLine(formatThrown(e))}`,
                    data: evidenceDiagnosticData("configure", e),
                  });
                  otelChannel = undefined;
                  telemetry = undefined;
                }
              } else if (agent.tracing !== undefined) {
                enterPhase("telemetry.configure");
                try {
                  const forcedHost = configuredReceiver?.host;
                  if (forcedHost) {
                    // 显式覆盖:走本地接收器,把指定 host 交给 agent
                    receiver = yield* createTraceReceiver();
                    const endpoint = receiver.endpoint(forcedHost);
                    const env = agent.tracing?.env?.(endpoint);
                    telemetry = env ? { endpoint, env } : { endpoint };
                    log(`OTLP receiver (host override) -> ${endpoint}`);
                  } else if (sandbox.otlpHost !== null) {
                    // provider 明确承诺宿主回连:宿主开接收器
                    receiver = yield* createTraceReceiver();
                    const endpoint = receiver.endpoint(sandbox.otlpHost);
                    const env = agent.tracing?.env?.(endpoint);
                    telemetry = env ? { endpoint, env } : { endpoint };
                    const proto = agent.tracing?.protocol;
                    log(`OTLP receiver -> ${endpoint}${proto ? ` (${proto})` : ""}`);
                  } else {
                    // provider 不承诺宿主回连:在沙箱内起 collector,agent 往 localhost 端口发。
                    receiver = yield* createInSandboxTraceReceiver(sandbox);
                    const endpoint = receiver.endpoint("");
                    const env = agent.tracing?.env?.(endpoint);
                    telemetry = env ? { endpoint, env } : { endpoint };
                    const proto = agent.tracing?.protocol;
                    log(`OTLP in-sandbox collector -> ${endpoint}${proto ? ` (${proto})` : ""}`);
                  }
                } catch (e) {
                  if (isAttemptAborted(parentSignal)) throw e;
                  recordDiagnostic({
                    code: "telemetry-configure-failed",
                    level: "warning",
                    message: `telemetry configure failed; continuing without OTLP trace: ${firstLine(formatThrown(e))}`,
                    data: evidenceDiagnosticData("configure", e, runtimeCapabilities?.provider),
                  });
                  receiver = undefined;
                  telemetry = undefined;
                }
              }

              // attempt-scope 的进程内 adapter（如 aiSdkAgent + aiSdkOtel）虽然拥有独立 receiver，
              // 仍需要逐轮窗口归属来给 TimingActivity 写入真实 traceId。独立 receiver 不会与其它
              // attempt 混流，因此直接复用同一个 AgentOtelChannel 算法，不必升级成 run 级共享池。
              if (agent.kind !== "sandbox" && receiver !== undefined && otelChannel === undefined) {
                otelChannel = new AgentOtelChannel(receiver);
              }

              if (agent.kind === "sandbox" && !reusedSandbox) {
                // 后加先跑:release 链开始时打起点戳(与上面的终点戳配对,测出整段 sandbox.stop)。
                yield* Effect.addFinalizer(() =>
                  Effect.sync(() => {
                    releaseStartedAt = recorder.offsetNow();
                  }),
                );
              }

              // 超时收尾段的证据保全(docs/runner.md「超时:双层保护」超时不丢证据)。注册在这里,
              // LIFO 意味着 release 时它先于上面已注册的 sandbox stop/suspend finalizer 跑——此刻沙箱
              // (若有)仍然存活,赶在停之前抢一次 workspace.diff 折叠;`timedOut` 由 Effect.timeoutTo
              // 的 onTimeout 同步置位,正常收尾(body 走完)时这里直接跳过,不重复采一次已经采过的证据。
              // 沙箱此刻可能已经被 agent 搞挂——withCleanupTimeout 有界执行,导出挂起也不能拖住收尾,
              // 到点如实缺失。计时单独记一条 phases 条目,不入 durationMs(durationMs 已在 onTimeout
              // 按中断时刻定格)。sources 折叠是本地文件读取,与沙箱是否存活无关,一并在这里补。
              yield* Effect.addFinalizer(() =>
                Effect.gen(function* () {
                  if (!timedOut) return;
                  if (agent.kind === "sandbox" && liveLedger) {
                    const startedAt = recorder.offsetNow();
                    const diff = yield* Effect.result(cleanupCallback(() => liveLedger!.exportWindows()));
                    const safeWindows = Result.isSuccess(diff)
                      ? diff.success
                      : diff.failure instanceof LedgerExportError
                        ? diff.failure.windows
                        : undefined;
                    if (Result.isSuccess(diff)) timeoutDiff = diff.success;
                    if (safeWindows !== undefined) {
                      let document: AgentWorkspaceDiff | undefined;
                      try {
                        document = createAgentWorkspaceDiff({
                          windows: safeWindows,
                          policy: liveLedger.attribution,
                        });
                      } catch {
                        timeoutFileChangesCapture = createEmptyFileChangesCapture({
                          policy: liveLedger.attribution,
                          limitations: [
                            {
                              code: "capture-failed" as const,
                              stage: "normalize" as const,
                              atWindowId: null,
                            },
                          ],
                        });
                      }
                      if (document !== undefined) {
                        timeoutFileChangesCapture = createFileChangesCapture({
                          document,
                          limitations: [
                            ...(Result.isFailure(diff)
                              ? [
                                  {
                                    code: "capture-failed" as const,
                                    stage: "finalizer-export" as const,
                                    atWindowId: null,
                                  },
                                ]
                              : []),
                            {
                              code: "capture-interrupted" as const,
                              stage: "finalizer-export" as const,
                              atWindowId: null,
                            },
                          ],
                        });
                      }
                    } else {
                      timeoutFileChangesCapture = createEmptyFileChangesCapture({
                        policy: liveLedger.attribution,
                        limitations: [
                          {
                            code: "capture-interrupted" as const,
                            stage: "finalizer-export" as const,
                            atWindowId: null,
                          },
                        ],
                      });
                    }
                    if (timeoutFileChangesCapture !== undefined) {
                      assertFileChangesCaptureRecordable(timeoutFileChangesCapture);
                    }
                    // 沙箱不可用 / 导出挂起到点:如实缺失,不阻塞收尾。
                    recorder.record("workspace.diff", recorder.offsetNow() - startedAt);
                  }
                  const sources = yield* Effect.result(
                    cleanupCallback(() => collectSources(evalDef.source, sourceRegistry)),
                  );
                  if (Result.isSuccess(sources)) timeoutSources = sources.success;
                  // 源码读不到:如实缺失,不阻塞收尾。
                }),
              );

              // LIFO seals interrupted Assertions before entering author cleanup and releases
              // the physical Sandbox only after all callbacks have run.
              yield* Effect.addFinalizer(drainCleanups);

              // Matcher-only source material must not outlive the Attempt. Register
              // this before the interruption seal so LIFO runs that seal first, then
              // clears the sidecar immediately afterwards.
              yield* Effect.addFinalizer(() =>
                Effect.sync(() => liveAssertionState?.manager.releaseObservedEvaluationSegments()),
              );

              // Scope release owns the interruption seal. It runs before resource
              // release, so entries already declared by the real Context survive a
              // timeout or external cancellation in declaration order.
              yield* Effect.addFinalizer((exit) =>
                Effect.suspend(() => {
                  const interrupted = timedOut || (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
                  if (interrupted) sourceCapture.markInterrupted();
                  if (!interrupted || liveAssertions === undefined || assertionsSealed) {
                    return Effect.void;
                  }
                  if (liveAssertionState?.late.diff.state === "pending") {
                    liveAssertionState.late.diff = {
                      state: "unavailable" as const,
                      reason: "producer-interrupted" as const,
                    };
                  }
                  return sealAttemptAssertions(liveAssertions, {
                    execution: "errored",
                    interrupted: true,
                    explicitlySkipped: false,
                    redactOperandText: assertionOperandRedactor(sensitiveValues),
                  }).pipe(
                    Effect.tap((sealed) =>
                      Effect.sync(() => {
                        markExecutionTerminal();
                        timeoutSealedAssertions = sealed;
                      }),
                    ),
                    Effect.tap((sealed) => onSealedEvaluation?.(sealed) ?? Effect.void),
                    // Release must preserve the original interruption/failure. A
                    // malformed attachment is still reflected by the sealed runtime,
                    // but cannot mask the owning Attempt's terminal cause.
                    Effect.catchCause(() => Effect.void),
                  );
                }),
              );

              // Cross-send adapter processes belong to the Attempt Scope, not to the
              // Promise-shaped body. On timeout the bridge is intentionally sealed
              // before that Promise's finally continuation can submit more work, so a
              // scope finalizer must remain the unconditional release owner.
              yield* Effect.addFinalizer(() =>
                cleanupCallback((cleanupSignal) => attemptResources.releaseAll(cleanupSignal)).pipe(
                  Effect.catch((error) =>
                    Effect.sync(() => {
                      reportAttemptResourceReleaseFailure(error);
                    }),
                  ),
                ),
              );

              // Register the cleanup join after every outer resource finalizer, then
              // register the forward close last. Scope LIFO therefore first rejects
              // outstanding Promise work, then lets the body finish Agent teardown →
              // managed Attempt release → Eval Plugin teardown, and only afterwards
              // releases the enclosing Sandbox / Provider owners. The join abandons
              // only a body that never enters cleanup; each cleanup callback owns its
              // deadline without sharing an aggregate deadline with later callbacks.
              yield* Effect.addFinalizer(() => assertFirst.awaitCleanup());
              yield* Effect.addFinalizer((exit) =>
                Effect.suspend(() => {
                  const interrupted = timedOut || (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
                  return assertFirst.closeEffectRequests(
                    new AssertionAuthoringClosedError(interrupted ? "attempt-interrupted" : "attempt-sealed"),
                  );
                }),
              );

              // Runs even when the Promise body cannot enter its evidence stage.
              yield* Effect.addFinalizer(() => closeBackgroundCommands);

              // The legacy setup/diff body remains Promise-shaped, while OTLP waits,
              // author execution, and sealing run in this Attempt's Effect scope. No
              // nested runtime is introduced.
              function beforeCacheForAttempt(): PreparedBeforeCacheUse | undefined {
                if (preparedBeforeCache === undefined) return undefined;
                if (reusedSandbox !== undefined && reusedSandbox.reuseOrdinal > 1)
                  return {
                    context: preparedBeforeCache.context,
                    satisfiedActionCount: 0,
                    artifact: undefined,
                    agentDerived: false,
                    degraded: undefined,
                  };
                return preparedBeforeCache;
              }
              const bodyFiber = yield* Effect.forkChild(
                tryPromiseAsDefect((interruptSignal) =>
                  runAttemptBody(
                    a,
                    config,
                    t0,
                    base,
                    {
                      recordTelemetryTrace: async (spans, limitations) => {
                        if (adapterExecutionTraces === undefined || (spans.length === 0 && limitations.length === 0))
                          return;
                        await adapterExecutionTraces.recordTrace({
                          traceId: "niceeval.telemetry",
                          schema: { id: "niceeval.otlp" },
                          collection: {
                            state: limitations.length === 0 ? "complete" : "partial",
                            limitations,
                          },
                          scopes: [],
                          events: spans.map((span, index) => ({
                            key: `span-${index}`,
                            type: "otlp.span",
                            source: { id: span.traceId, eventId: span.spanId },
                            time: { clockId: "unix", value: span.startMs, unit: "ms" },
                            summary: Buffer.from(span.name).subarray(0, 480).toString("utf8"),
                            payload: {
                              traceId: span.traceId,
                              spanId: span.spanId,
                              name: span.name,
                              startMs: span.startMs,
                              endMs: span.endMs,
                              status: span.status ?? "unset",
                              kind: span.kind ?? "other",
                            },
                          })),
                        });
                      },
                      captureSimulatedUser: async (activity) => {
                        const sealed = redactSensitiveEvidence(activity, sensitiveValues);
                        simulatedUserActivities.push(sealed);
                        await captureSimulatedUserActivity(sealed, adapterAttachments!, adapterExecutionTraces!);
                      },
                      judgeUsage,
                      judgePromptCache,
                      interactions,
                      sandbox,
                      backgroundCommands: ownedBackgroundCommands,
                      closeBackgroundCommands,
                      backgroundSandbox: cleanupSandbox,
                      sourceRegistry,
                      sourceCapture,
                      receiver: receiver,
                      telemetry: telemetry,
                      otel: otelChannel,
                      traceSource: pullTraceSource,
                      signal: AbortSignal.any([signal, interruptSignal]),
                      log,
                      enterPhase,
                      // send 在飞时归因到嵌套的 agent.run(不切换顶层阶段,见 LifecyclePhase 注释)。
                      getPhase: () => (sendActive ? "agent.run" : lastPhase),
                      setSendActive: (active) => {
                        sendActive = active;
                        if (active && stateBound) onPhase("agent.run");
                        reportAttemptLifecycle({
                          type: "attempt:phase",
                          at: Date.now(),
                          identity,
                          phase: active ? "agent.run" : (lastPhase ?? "eval.run"),
                        });
                      },
                      recorder,
                      attemptTimeout,
                      deadlineAt,
                      feedback: scopedFeedback,
                      recordBeforeCacheDiagnostic: (input, causes) => recordDiagnostic(input, undefined, causes),
                      diagnostics,
                      commands,
                      recordAgentInstallFact: (fact) => agentInstallFacts.push(fact),
                      sensitiveValues,
                      credentials: attemptCredentials,
                      commandValues,
                      observabilityRuntime,
                      materializedCase,
                      preparedBeforeCache: beforeCacheForAttempt(),
                      stateBound: stateBound === true,
                      observeAttemptBeforeCache,
                      concurrencySlot: concurrencySlot,
                      declareFailure,
                      onEnvironmentIncomplete: onEnvironmentIncomplete,
                      isDeadlineTimedOut: () => timedOut,
                      onTestCleanup: testCleanup.register,
                      registerAgentCleanup: (runCleanup, label) => {
                        attemptCleanups.push({
                          origin: "test",
                          label,
                          context: {
                            phase: "before",
                            evalGroup: evalGroupContext(evalDef),
                            owner: { kind: "eval", id: evalDef.id },
                            attempt: { id: `${a.run.experimentId}/${evalDef.id}`, index: a.attempt },
                            signal,
                            credentials: attemptCredentials,
                            progress: scopedFeedback.progress,
                            diagnostic: scopedFeedback.diagnostic,
                          },
                          run: runCleanup,
                        });
                      },
                      registerLayerCleanup: (command, context, label) => {
                        if (typeof command !== "function") throw new TypeError("sandbox cleanup must be a function");
                        attemptCleanups.push({
                          origin: "layer",
                          context,
                          label,
                          run: (cleanupContext) => {
                            applyCommandDeadline(cleanupSandbox, cleanupContext.deadlineAt);
                            return command(cleanupCommandTarget, cleanupContext);
                          },
                        });
                      },
                      attemptResources,
                      reportAttemptResourceReleaseFailure,
                      registerEvidence: (getEvents, getUsage, getRetryAttempts) => {
                        liveEvents = getEvents;
                        liveUsage = getUsage;
                        liveRetryAttempts = getRetryAttempts;
                      },
                      registerLedger: (ledger) => {
                        liveLedger = ledger;
                      },
                      retainFileChangesCapture: (capture) => {
                        fileChangesCapture = capture;
                      },
                      assertFirst,
                      pauseBeforeCleanup,
                      registerAssertions: (runtime, state) => {
                        liveNotes = state.notes;
                        if (liveAssertions !== undefined && liveAssertions !== runtime) {
                          throw new Error("Attempt tried to register a second Assertions runtime");
                        }
                        if (liveAssertionState !== undefined && liveAssertionState !== state) {
                          throw new Error("Attempt tried to register a second Assertions state");
                        }
                        liveAssertions = runtime;
                        liveAssertionState = state;
                        liveSkipState = state;
                      },
                      prepareCoordinator: opts.artifactPrepare,
                    },
                    parentSignal,
                  ),
                ),
              );

              const contextExit = yield* Effect.exit(assertFirst.awaitContext());
              if (Exit.isFailure(contextExit)) {
                if (Cause.hasInterruptsOnly(contextExit.cause)) return yield* Effect.interrupt;
                // Context construction failed before the Agent body could register its
                // runtime. Seal the single empty execution-error result now so the
                // execution deadline retires before the Promise body's existing
                // Agent/Plugin cleanup chain is joined.
                const sealed = yield* sealExecutionError();
                const bodyResult = yield* Fiber.join(bodyFiber);
                return withSealedAssertions(bodyResult, sealed);
              }

              const author = Effect.suspend(() => {
                // This is the original frozen author Context; the assertion only
                // resolves Eval-kind overloads and never substitutes a wrapper.
                // Both Promise and deferred Effect calls capture through explicit
                // Attempt-owned dependencies, never fiber-local ALS.
                const returned = testCleanup.invoke(() => evalDef.test(contextExit.value as never)) as unknown;
                if (Effect.isEffect(returned)) {
                  return returned as Effect.Effect<void, unknown, never>;
                }
                const settled = testCleanup.untilSettled(returned);
                return Effect.tryPromise({
                  try: () => settled,
                  catch: (error) => error,
                });
              });
              const authorExit = yield* settleAuthorExit(
                yield* Effect.exit(author.pipe(Effect.ensuring(Effect.sync(testCleanup.close)))),
                liveAssertionState?.assertions,
                scopedFeedback,
                sensitiveValues,
              );
              // An interrupted test did not finish, which the sealed log must say.
              if (Exit.isSuccess(authorExit) || !Cause.hasInterruptsOnly(authorExit.cause)) interactions.finishTest();
              if (Exit.isSuccess(authorExit)) {
                const unused = unusedAssertionsError(liveAssertionState?.assertions);
                yield* assertFirst.completeAuthor(
                  unused === undefined ? { _tag: "succeeded" } : { _tag: "failed", error: unused },
                );
              } else {
                if (Cause.hasInterruptsOnly(authorExit.cause)) return yield* Effect.interrupt;
                const failure = Cause.findErrorOption(authorExit.cause);
                const defect = Cause.findDefect(authorExit.cause);
                const completion: AttemptAuthorCompletion = Option.isSome(failure)
                  ? isAssertionStopError(failure.value)
                    ? { _tag: "stopped" }
                    : { _tag: "failed", error: failure.value }
                  : { _tag: "defect", cause: Result.isSuccess(defect) ? defect.success : authorExit.cause };
                yield* assertFirst.completeAuthor(completion);
              }

              // The declared author callback has returned. A detached continuation may
              // still hold a handle, but it cannot enqueue a new control barrier while
              // this Attempt moves to its single ordered seal.
              yield* assertFirst.closeAssertionRequests(new AssertionAuthoringClosedError("attempt-sealing"));

              const sealRequestExit = yield* Effect.exit(assertFirst.awaitSealRequest());
              if (Exit.isFailure(sealRequestExit)) {
                if (Cause.hasInterruptsOnly(sealRequestExit.cause)) return yield* Effect.interrupt;
                return yield* Fiber.join(bodyFiber);
              }

              const sealExit = yield* Effect.exit(
                sealAttemptAssertions(
                  sealRequestExit.value.runtime,
                  sealRequestExit.value.options,
                  sealRequestExit.value.workspaceDiff,
                ).pipe(
                  Effect.tap(() =>
                    Effect.sync(() => {
                      markExecutionTerminal();
                    }),
                  ),
                  Effect.tap((sealed) => onSealedEvaluation?.(sealed) ?? Effect.void),
                ),
              );
              liveAssertionState?.manager.releaseObservedEvaluationSegments();
              if (Exit.isSuccess(sealExit)) {
                yield* assertFirst.completeSeal(sealExit.value);
              } else {
                if (Cause.hasInterruptsOnly(sealExit.cause)) return yield* Effect.interrupt;
                const failure = Cause.findErrorOption(sealExit.cause);
                const defect = Cause.findDefect(sealExit.cause);
                yield* assertFirst.failSeal(
                  Option.isSome(failure)
                    ? failure.value
                    : Result.isSuccess(defect)
                      ? defect.success
                      : Cause.squash(sealExit.cause),
                );
              }
              const bodyResult = yield* Fiber.join(bodyFiber);

              // 请求留存，等所有 teardown 和证据 finalizer 完成后再停驻与授予。
              // suspend 失败仍保留现场并记录诊断，不伪造休眠状态。
              const keepMode = opts.keepSandbox;
              if (
                agent.kind === "sandbox" &&
                !retireRequested &&
                keepMode !== undefined &&
                a.locator !== undefined &&
                (keepMode === "all" || bodyResult.verdict === "failed" || bodyResult.verdict === "errored")
              ) {
                const providerName = runtimeCapabilities!.provider;
                if (runtimeCapabilities!.retention._tag === "Suspendable") {
                  const commands = retainedSandboxCommands(providerName, sandbox.sandboxId);
                  const locator = a.locator;
                  retainScene = Effect.gen(function* () {
                    const suspendStart = recorder.offsetNow();
                    yield* cleanupCallback(() => suspendSandbox(sandbox)).pipe(
                      Effect.tap(() =>
                        Effect.sync(() => {
                          recorder.record("sandbox.suspend", recorder.offsetNow() - suspendStart);
                        }),
                      ),
                      Effect.catchCause((cause) =>
                        Effect.sync(() => {
                          const error = Cause.squash(cause);
                          recorder.record("sandbox.suspend", recorder.offsetNow() - suspendStart, true);
                          recordDiagnostic({
                            code: "sandbox-suspend-failed",
                            level: "warning",
                            message: `sandbox ${sandbox.sandboxId} kept but suspend failed; the instance may still be running: ${error instanceof Error ? error.message : String(error)}`,
                            dedupeKey: `sandbox-suspend-failed:${sandbox.sandboxId}`,
                          });
                        }),
                      ),
                    );
                    disposition = "keep";
                    unregisterSandbox(sandbox);
                    kept = true;
                    reportKept({
                      locator,
                      identity,
                      who: runWho({
                        agentName: agent.name,
                        model: run.model,
                        experimentId: run.experimentId,
                        displayName: run.displayName,
                      }),
                      verdict: bodyResult.verdict,
                      provider: providerName,
                      sandboxId: sandbox.sandboxId,
                      ...commands,
                    });
                  });
                }
              }
              return bodyResult;
            }).pipe(
              Effect.provideService(NiceEvalCredentials, attemptCredentials),
              Effect.ensuring(Effect.sync(detachAttemptCredentials)),
              applyAttemptDeadline,
              Effect.onExit((exit) =>
                Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause) && !timedOut
                  ? Effect.void
                  : pauseBeforeCleanup(Exit.isSuccess(exit) ? exit.value.verdict : "errored"),
              ),
              // Observe only interruption of the complete Attempt execution, never a
              // losing internal race fiber. The original Cause continues unchanged.
              Effect.onInterrupt(() =>
                Effect.sync(() => {
                  if (!assertionsSealed) forwardParentAbort();
                }),
              ),
            ),
          ),
        ).pipe(
          // The execution race ends before Scope finalizers start. Cleanup retains
          // its own budgets; custom capture failure participates in the final fold.
          // body 自己已兜了 agent 执行错;这里兜的是资源获取 / Sample 层的意外(起沙箱失败等)。
          // 中断【不】吞:此时 Sample 已跑完 release(容器已停),把中断继续上抛,让 forEach 整体停掉,
          // 否则会把中断「恢复」成一条 errored 结果、并让后续 attempt 继续起 —— 那就停不下来了。
          // `timeoutTo` 已在内层把自己的中断消费成 onTimeout 的成功值。这里不能仅凭 Cause 中含
          // interrupt 就升级成整批取消：earlyExit 也会中断 losing attempt 的 fiber。整个 Invocation
          // 是否取消只由 invocationSignal 裁决；其它中断在本 attempt 内封成 errored，随后由调度器
          // 的 earlyExit 去重分支丢弃。兄弟 fiber 的真实 defect 仍由它自己的 Cause 向外传播。
          Effect.catchCause((cause) =>
            isAttemptAborted(invocationSignal) &&
            adapter !== undefined &&
            adapter.kind !== "custom" &&
            backgroundCommands?.started !== true
              ? Effect.interrupt
              : Effect.suspend(() => {
                  invocationInterrupted = isAttemptAborted(invocationSignal) && Cause.hasInterruptsOnly(cause);
                  // 资源获取 / Sample 层的意外(起沙箱失败、provisioning 的确定性配置死因)同样是终局
                  // 失败:先读空间轴回执,再折成纯数据 AttemptError(顺序不可换,见 declareFailure)。
                  const raw = Cause.squash(cause);
                  const phase = (sendActive ? "agent.run" : lastPhase) ?? "eval.run";
                  declareFailure(phase, raw);
                  const error =
                    timedOut && deadlineError !== undefined
                      ? deadlineError
                      : errorFromThrown(raw, sendActive ? "agent.run" : lastPhase, attemptTimeout);
                  const fallback: EvalResult = {
                    ...base,
                    durationMs: recorder.offsetNow(),
                    error,
                    ...(evalDef.evaluationKind === "score"
                      ? { scoreResult: scoreFactOutcomeForAttemptError(error) }
                      : {}),
                    ...(commands.length > 0 ? { commands: [...commands] } : {}),
                  };
                  return Effect.succeed(fallback);
                }),
          ),
          // A prepare/setup failure can be caught by runAttemptBody before a real
          // TestContext exists. In that case the scoped body returns an errored
          // value successfully, so catchAllCause above never runs. Enforce the
          // Record boundary as an output postcondition: every executed errored
          // Attempt owns one sealed (possibly empty) assertion result.
          Effect.flatMap((result) =>
            assertionsSealed || result.verdict !== "errored"
              ? Effect.succeed(result)
              : sealExecutionError().pipe(
                  Effect.map((sealed) => withSealedAssertions(result, sealed)),
                  Effect.catch(() => Effect.succeed(result)),
                ),
          ),
          Effect.map((result) =>
            !timedOut || timeoutSealedAssertions === undefined
              ? result
              : withSealedAssertions(result, timeoutSealedAssertions),
          ),
          Effect.flatMap((result) =>
            Effect.gen(function* () {
              if (adapter !== undefined && adapter.kind !== "custom") return result;
              const captureFailure =
                adapterUsage?.failure ?? adapterAttachments?.failure() ?? adapterExecutionTraces?.failure();
              // Cleanup must not erase the original execution failure or timeout attribution.
              // Its own timeout remains independently recorded as a teardown diagnostic.
              const error =
                result.error ??
                adapterCleanupError ??
                (captureFailure === undefined ? undefined : errorFromThrown(captureFailure, "attempt.teardown"));
              let sealed = adapterSealedAssertions;
              if (sealed === undefined) return result;
              if (error !== undefined || invocationInterrupted) {
                // Assertions were evaluated once before cleanup. Only the execution
                // outcome changes; the existing domain folds retain every earned point.
                const evaluation = { ...sealed.evaluation, execution: "errored" as const };
                const facts = assertionEvaluationFacts(evaluation, evalDef.evaluationKind);
                const score = evalDef.evaluationKind === "score" ? buildScorePayload(facts) : undefined;
                if (score !== undefined && Result.isFailure(score)) return yield* Effect.fail(score.failure);
                sealed = {
                  ...sealed,
                  evaluation,
                  verdict: { state: foldVerdict(facts) },
                  ...(score === undefined ? {} : { score: score.success }),
                };
              }
              yield* onSealedEvaluation?.(sealed) ?? Effect.void;
              return withSealedAssertions({ ...result, ...(error === undefined ? {} : { error }) }, sealed);
            }),
          ),
          // 结果封口在 Sample release 完成之后:sandbox.stop 已由 finalizer 写进 recorder,
          // 这里把完整的阶段计时挂到即将交还的结果上(timeout / scope 兜底分支同样带上)。超时路径
          // 额外把上面那个 finalizer 折叠出的 workspace.diff / sources 并进来——它俩是异步产出,
          // 必须等 Sample release(本 map 之前的所有 finalizer)跑完才有值,不能在 onTimeout 的同步
          // 回调里就地给,原理与 phases 完全一致(见该 finalizer 与 onTimeout 的注释)。
          Effect.map((r: EvalResult): EvalResult => {
            const withEvidence: EvalResult = {
              ...r,
              ...(diagnostics.length > 0 ? { diagnostics: [...diagnostics] } : {}),
              ...(commands.length > 0 ? { commands: [...commands] } : {}),
            };
            const phases = recorder.finalize();
            // 现有阶段计时尚未把 sandbox.create 起点单独持久化；在它可用前落同口径的保守值，
            // 读取旧记录也按 durationMs 回退，绝不因缺值错误携带。
            const withPhases = {
              ...(phases ? { ...withEvidence, phases } : withEvidence),
              executionMs: withEvidence.executionMs ?? withEvidence.durationMs,
            };
            // 调度事实统一在这里挂:每条出口(正常、body 抛错、超时、Sample 层失败)都经过本 map,
            // 归属因此不随「走到了哪一步」丢失(见 sandboxFacts 的声明)。
            const withSandbox: EvalResult = sandboxFacts
              ? {
                  ...withPhases,
                  sandbox: {
                    ...sandboxFacts,
                    // BeforeCache restore/capture rebases the stable backend onto a new private clone.
                    // Read the final dynamic facade here instead of retaining the acquisition id.
                    sandboxId: currentSandbox?.sandboxId ?? sandboxFacts.sandboxId,
                    ...(kept ? { kept: true as const } : {}),
                  },
                }
              : withPhases;
            const completed: EvalResult = timedOut
              ? {
                  ...withSandbox,
                  ...(timeoutDiff !== undefined ? { diff: timeoutDiff } : {}),
                  sources: timeoutSources ?? [],
                }
              : withSandbox;
            const skipReason =
              completed.skipReason === undefined && (completed.verdict === "errored" || completed.verdict === "failed")
                ? liveSkipState?.skipReason
                : undefined;
            const finalResult = retainRunnerAttemptSourceCapture(
              redactEvalResultEvidence(
                skipReason === undefined ? completed : { ...completed, skipReason },
                sensitiveValues,
              ),
              sourceCapture.snapshot(),
            );
            retainAssertionLocations(finalResult, sourceCapture.snapshot());
            const capture = timedOut ? (timeoutFileChangesCapture ?? fileChangesCapture) : fileChangesCapture;
            if (capture !== undefined) {
              retainRunnerAttemptFileChangesCapture(finalResult, capture);
            }
            retainAttemptNotes(finalResult, liveNotes?.snapshot() ?? []);
            retainAgentInstallFacts(finalResult, agentInstallFacts);
            retainJudgeUsage(finalResult, judgeUsage.snapshot());
            // Every way out of an Attempt passes here once, after the last secret was registered.
            retainInteractionLog(finalResult, interactions.seal(createSensitiveTextRedactor(sensitiveValues)));
            retainSimulatedUserActivities(finalResult, simulatedUserActivities);
            if (adapterUsageSnapshot !== undefined) retainAdapterUsage(finalResult, adapterUsageSnapshot);
            if (adapterAttachments !== undefined) retainAdapterAttachments(finalResult, adapterAttachments.snapshot());
            if (adapterExecutionTraces !== undefined)
              retainAdapterExecutionTraces(finalResult, adapterExecutionTraces.snapshot());
            return finalResult;
          }),
          Effect.tap((finalResult) => bindRunnerAttemptObservabilityCapture(finalResult, observabilityRuntime)),
          Effect.flatMap((finalResult) =>
            invocationInterrupted
              ? (onInterruptedResult?.(finalResult) ?? Effect.void).pipe(Effect.andThen(Effect.interrupt))
              : Effect.succeed(finalResult),
          ),
          Effect.ensuring(
            Effect.sync(() => {
              parentSignal?.removeEventListener("abort", forwardParentAbort);
            }),
          ),
        ),
      );
    }),
  );
}

interface AdapterAttemptBodyInput {
  readonly a: Attempt;
  readonly base: EvalResult;
  readonly adapter: AdapterRuntimeDefinition | undefined;
  readonly resources: AdapterAttemptResources;
  readonly usage: AdapterUsageCollector | undefined;
  readonly judgeUsage: JudgeUsageCollector;
  readonly judgePromptCache: JudgePromptCache | undefined;
  readonly attachments: AdapterAttachmentCollector | undefined;
  readonly executionTraces: AdapterExecutionTraceCollector | undefined;
  readonly signal: AttemptSignal;
  readonly sourceCapture: RunnerAttemptSourceCapture;
  readonly sourceRegistry: SourceRegistry;
  readonly interactions: InteractionRecorder;
  readonly assertFirst: AssertFirstAttemptBridge<unknown>;
  readonly enterPhase: (phase: LifecyclePhase) => void;
  readonly recorder: TimingRecorder;
  readonly feedback: ScopedFeedback;
  readonly log: (message: string) => void;
  readonly declareFailure: (phase: LifecyclePhase, error: unknown) => void;
  readonly registerAssertions: (
    runtime: AssertionsRuntime<"pass" | "score">,
    state: import("../context/assert-first.ts").AssertFirstCoreContextState,
  ) => void;
  readonly closeAuthoring: (reason: "attempt-sealing" | "attempt-interrupted") => void;
  readonly testCleanup: TestCleanupRegistration;
  readonly sensitiveValues: Set<string>;
  readonly markAssertionsSealed: (sealed: SealedAttemptAssertions) => void;
}

function adapterAuthorCallbackEffect<Value>(
  resources: AdapterAttemptResources,
  signal: AbortSignal,
  callback: () => Value | Promise<Value>,
): Effect.Effect<Value, unknown> {
  const author = Effect.tryPromise({
    try: () => {
      let promise: Promise<Value>;
      try {
        resources.assertForwardOpen();
        promise = Promise.resolve(callback());
      } catch (error) {
        promise = Promise.reject(error);
      }
      return resources.trackHandoff(promise);
    },
    catch: (error) => error,
  });
  return Effect.raceFirst(author, interruptOnAbort(signal));
}

function runAdapterAttemptBody(input: AdapterAttemptBodyInput): Effect.Effect<EvalResult, unknown> {
  const {
    a,
    base,
    adapter,
    resources,
    usage,
    attachments,
    executionTraces,
    signal,
    sourceCapture,
    sourceRegistry,
    interactions,
    assertFirst,
    enterPhase,
    recorder,
    feedback,
    log,
    declareFailure,
    registerAssertions,
    closeAuthoring,
    markAssertionsSealed,
  } = input;
  return Effect.gen(function* () {
    // The object an Adapter creates belongs to this execution, and only its own Evals can receive it.
    if (adapter !== undefined) interactions.block({ code: "state-shared-with-agent", detail: "business-object" });
    const { context: core, state } = createAssertFirstCoreContext({
      interactions: { recorder: interactions },
      onCleanup: input.testCleanup.register,
      readUsage: usage === undefined ? undefined : () => usage.snapshot(),
      judgeUsage: input.judgeUsage,
      judgePromptCache: input.judgePromptCache,
      judgeTiming: recorder,
      sensitiveValues: input.sensitiveValues,
      redactEvidenceText: createSensitiveTextRedactor(input.sensitiveValues),
      elapsedMs: recorder.offsetNow,
      evaluationKind: a.evalDef.evaluationKind ?? "pass",
      model: a.run.model,
      reasoningEffort: a.run.reasoningEffort,
      flags: a.run.flags,
      signal,
      feedback,
      log,
      judge: a.judge,
      executeStop: assertFirst.requestAssertion,
    });
    registerAssertions(state.assertions, state);
    sourceCapture.attachAssertions(state.assertions);

    let error: AttemptError | undefined;
    let skipReason: string | undefined;
    let context: object | undefined;

    if (adapter === undefined) {
      context = core;
    } else {
      if (usage === undefined || attachments === undefined || executionTraces === undefined) {
        return yield* Effect.die(new Error("Adapter capture resources were not acquired"));
      }
      enterPhase("attempt.setup");
      log(`creating Adapter ${adapter.name}...`);
      const createExit = yield* Effect.exit(
        adapterAuthorCallbackEffect(resources, signal, () => {
          const created = adapter.create({
            evalId: a.evalDef.id,
            experimentId: a.run.experimentId,
            attempt: a.attempt,
            signal,
            models: a.run.models ?? {},
            model: a.run.model,
            reasoningEffort: a.run.reasoningEffort,
            flags: a.run.flags,
            progress: feedback.progress,
            diagnostic: feedback.diagnostic,
            log,
            onCleanup: (cleanup) => resources.onCleanup(cleanup),
            recordUsage: usage.record,
            sealUsage: usage.seal,
            attach: (input) => resources.trackHandoff(attachments.attach(input)),
            recordTrace: executionTraces.recordTrace,
          });
          // A synchronous plain object is validated before Promise assimilation;
          // async factories are validated only after their Promise settles.
          return created instanceof Promise
            ? created.then((value) => bindAdapterEvalContext(core, value, adapter, () => resources.assertForwardOpen()))
            : bindAdapterEvalContext(core, created, adapter, () => resources.assertForwardOpen());
        }),
      );
      if (Exit.isSuccess(createExit)) {
        context = createExit.value;
      } else if (!Cause.hasInterruptsOnly(createExit.cause)) {
        const cause = Cause.squash(createExit.cause);
        declareFailure("attempt.setup", cause);
        error = errorFromThrown(cause, "attempt.setup");
      } else {
        return yield* Effect.interrupt;
      }
    }

    if (context !== undefined) {
      enterPhase("eval.run");
      log("running Eval...");
      const testExit = yield* settleAuthorExit(
        yield* Effect.exit(
          adapterAuthorCallbackEffect(resources, signal, () => {
            const returned = input.testCleanup.invoke(() => a.evalDef.test(context as never));
            return input.testCleanup.untilSettled(returned);
          }).pipe(Effect.ensuring(Effect.sync(input.testCleanup.close))),
        ),
        state.assertions,
        feedback,
        input.sensitiveValues,
      );
      if (Exit.isSuccess(testExit) || !Cause.hasInterruptsOnly(testExit.cause)) interactions.finishTest();
      if (Exit.isFailure(testExit)) {
        if (Cause.hasInterruptsOnly(testExit.cause)) return yield* Effect.interrupt;
        const cause = Cause.squash(testExit.cause);
        if (cause instanceof EvalSkipped) {
          skipReason = cause.reason;
        } else if (isAssertionStopError(cause)) {
          // require() is ordinary author control flow; the sealed entry owns
          // the failed/unavailable terminal result.
        } else {
          declareFailure("eval.run", cause);
          error = errorFromThrown(cause, "eval.run");
        }
      } else {
        const unused = unusedAssertionsError(state.assertions);
        if (unused !== undefined) {
          declareFailure("eval.run", unused);
          error = errorFromThrown(unused, "eval.run");
        }
      }
    }

    // Close every author mutation entry synchronously before evaluators can
    // yield. Cleanup registration remains accepted until its own window ends.
    closeAuthoring("attempt-sealing");
    enterPhase("assertions.evaluate");
    const sealed = yield* sealAttemptAssertions(state.assertions, {
      execution: error === undefined ? "completed" : "errored",
      explicitlySkipped: skipReason !== undefined,
      interrupted: false,
    });
    markAssertionsSealed(sealed);
    recorder.closeCurrent();
    const durationMs = recorder.offsetNow();
    const sourcesExit = yield* Effect.exit(
      Effect.tryPromise({
        try: () => collectSources(a.evalDef.source, sourceRegistry),
        catch: (cause) => cause,
      }),
    );
    const sources = Exit.isSuccess(sourcesExit) ? sourcesExit.value : [];
    if (Exit.isFailure(sourcesExit) && !Cause.hasInterruptsOnly(sourcesExit.cause)) {
      feedback.diagnostic({
        code: "adapter-source-capture-failed",
        level: "warning",
        message: firstLine(formatThrown(Cause.squash(sourcesExit.cause))),
      });
    }
    return {
      ...base,
      verdict: sealed.verdict.state,
      durationMs,
      ...scoreResultFromSealedAssertions(sealed, error, skipReason),
      ...(error === undefined ? {} : { error }),
      ...(skipReason === undefined ? {} : { skipReason }),
      sources,
      evidenceCoverage: adapterEvidenceUnavailable,
    };
  });
}

function cleanupAdapterResources(
  resources: AdapterAttemptResources,
  input: {
    readonly timeoutMs: number;
    readonly enterPhase: (phase: LifecyclePhase) => void;
    readonly recorder: TimingRecorder;
    readonly feedback: ScopedFeedback;
    readonly onTimeout: (error: AttemptError) => void;
  },
): Effect.Effect<void> {
  return Effect.clockWith((clock) =>
    Effect.suspend(() => {
      const timeoutMs = input.timeoutMs;
      const deadlineAt = clock.currentTimeMillisUnsafe() + timeoutMs;
      const cleanupStartedAt = clock.monotonicTimeNanosUnsafe();
      resources.beginCleanup();
      input.enterPhase("attempt.teardown");
      const startedAt = input.recorder.offsetNow();
      let failed = false;
      return cleanupCallback(
        (signal) => resources.cleanup({ signal, timeoutMs, deadlineAt }),
        Math.max(0, Math.ceil(timeoutMs - Number(clock.monotonicTimeNanosUnsafe() - cleanupStartedAt) / 1_000_000)),
      ).pipe(
        Effect.tap((result) =>
          Effect.sync(() => {
            for (const failure of result.failures) {
              failed = true;
              input.feedback.diagnostic({
                code: "adapter-cleanup-failed",
                level: "warning",
                message: firstLine(formatThrown(failure)),
              });
            }
            if (result.timedOut) {
              failed = true;
              input.onTimeout({
                code: "adapter-cleanup-timeout",
                message: `Adapter cleanup timed out after ${timeoutMs}ms`,
                origin: attemptOrigin("attempt.teardown"),
              });
              input.feedback.diagnostic({
                code: "adapter-cleanup-timeout",
                level: "warning",
                message: `Adapter cleanup timed out after ${timeoutMs}ms`,
              });
            }
          }),
        ),
        Effect.catch((failure) =>
          Effect.sync(() => {
            if (resources.traceOnlyTimeout) return;
            failed = true;
            input.onTimeout({ ...errorFromThrown(failure, "attempt.teardown"), code: "adapter-cleanup-timeout" });
            input.feedback.diagnostic({
              code: "adapter-cleanup-timeout",
              level: "warning",
              message: firstLine(formatThrown(failure)),
            });
          }),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            resources.close();
            input.recorder.record("attempt.teardown", input.recorder.offsetNow() - startedAt, failed || undefined);
          }),
        ),
      );
    }),
  );
}

/** Projects the sealed Score onto the Attempt's Score outcome; a Pass Eval has none. */
function scoreResultFromSealedAssertions(
  sealed: SealedAttemptAssertions,
  error?: AttemptError,
  skipReason?: string,
): Pick<EvalResult, "scoreResult"> {
  if (sealed.score === undefined) return {};
  const score = sealed.score;
  const rawScore =
    score.state === "complete" ? (score.rawEarned ?? score.earned) : score.state === "partial" ? score.earned : 0;
  if (sealed.verdict.state === "errored") {
    const reasons = score.state === "complete" ? [] : score.reasons;
    const errors = [
      {
        kind: "error" as const,
        error: {
          class: "execution" as const,
          code: error?.code ?? "assertion-execution-errored",
          message: error?.message ?? "Assert-first Attempt sealed after an execution error",
        },
        factId: undefined,
        useSourceOrder: undefined,
      },
    ] as const;
    const scoreResult: Extract<NonNullable<EvalResult["scoreResult"]>, { readonly status: "errored" }> = {
      status: "errored",
      rawScore,
      errors,
      issues: reasons.map((reason) => ({
        kind: "unavailable" as const,
        reason,
        factId: undefined,
        useSourceOrder: undefined,
      })),
    };
    return {
      scoreResult,
    };
  }
  if (sealed.verdict.state === "skipped") {
    return {
      scoreResult: {
        status: "skipped" as const,
        rawScore,
        reason: skipReason ?? "Attempt skipped",
      },
    };
  }
  if (score.state === "complete") {
    return {
      scoreResult: {
        status: "scored" as const,
        score: score.earned,
        rawScore: score.rawEarned ?? score.earned,
        zeroedByGate: score.zeroedByGate ?? false,
      },
    };
  }
  const [firstReason, ...laterReasons] = score.reasons;
  const issues = [
    {
      kind: "unavailable" as const,
      reason: firstReason,
      factId: undefined,
      useSourceOrder: undefined,
    },
    ...laterReasons.map((reason) => ({
      kind: "unavailable" as const,
      reason,
      factId: undefined,
      useSourceOrder: undefined,
    })),
  ] as const;
  const scoreResult: Extract<NonNullable<EvalResult["scoreResult"]>, { readonly status: "unavailable" }> = {
    status: "unavailable",
    rawScore,
    issues,
  };
  return {
    scoreResult,
  };
}

function withSealedAssertions(result: EvalResult, sealed: SealedAttemptAssertions): EvalResult {
  return {
    ...result,
    verdict: sealed.verdict.state,
    ...scoreResultFromSealedAssertions(sealed, result.error, result.skipReason),
  };
}

/**
 * Settles the `.require()`, `t.group()` and Turn calls `test(t)` left without `await`, so their outcome
 * decides this Attempt and nothing else. A Turn is not waited for once the author's own error or stop ended the test. The author's own error still wins, except for the closed
 * handle error an unmet `.require()` caused by itself.
 */
function settleAuthorExit<Value>(
  exit: Exit.Exit<Value, unknown>,
  runtime: AssertionsRuntime<"pass" | "score"> | undefined,
  feedback: ScopedFeedback,
  sensitiveValues: ReadonlySet<string>,
): Effect.Effect<Exit.Exit<Value, unknown>> {
  if (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)) return Effect.succeed(exit);
  const authorError = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined;
  const closedByStop = authorError instanceof AssertionAuthoringClosedError && authorError.reason === "stop-latched";
  return Effect.promise(() => settleUnawaitedControls(runtime, Exit.isSuccess(exit) || closedByStop)).pipe(
    Effect.map((unawaited) => {
      if (unawaited === undefined) return exit;
      // A message quotes the Assertion's name, which may escape a registered value once more.
      const redact = assertionOperandRedactor(sensitiveValues) ?? ((text: string) => text);
      for (const message of unawaited.messages) {
        feedback.diagnostic({ code: "assertion-not-awaited", level: "warning", message: redact(message) });
      }
      if (Exit.isFailure(exit)) {
        return closedByStop && unawaited.stop !== undefined ? Exit.fail(unawaited.stop) : exit;
      }
      if (unawaited.failure !== undefined) return Exit.fail(unawaited.failure.error);
      return unawaited.stop === undefined ? exit : Exit.fail(unawaited.stop);
    }),
  );
}

function isAssertionStopError(value: unknown): value is AssertionStopError {
  return (
    typeof value === "object" && value !== null && (value as { readonly _tag?: unknown })._tag === "AssertionStopError"
  );
}

/** Runner-originated failures before Fact folding still produce a closed Score terminal outcome. */
export function scoreFactOutcomeForAttemptError(
  error: AttemptError,
): import("../assertions/types.ts").ScoreFactAttemptOutcome {
  return {
    status: "errored",
    rawScore: 0,
    errors: [
      {
        kind: "error",
        error: { class: "execution", code: error.code, message: error.message },
        factId: undefined,
        useSourceOrder: undefined,
      },
    ],
    issues: [],
  };
}

/** 把 catch 到的 e(body 里 test()/setup 抛错,或 Sample 层 squash 出来的原始错误)折成
 *  `AttemptError`。message/stack/cause 由 `describeError` 拆分;phase 取失败那一刻打开的
 *  生命周期阶段(极早期就挂、还没跨进任何阶段时兜底 `eval.run`——phase 是必填字段,不留空);
 *  code 目前只对确定已知的类别赋稳定码,其余走 `"unexpected-error"`——provider 专属的限流码
 *  分类留在各 provider 的 `classifyProvisionError`,没有中性入口能在这里复算,不猜一个可能错的码。 */
export function errorFromThrown(
  e: unknown,
  phase: LifecyclePhase | undefined,
  deadline?: { timeoutMs: number; source: TimeoutSource },
): AttemptError {
  if (e instanceof SimulatedUserError)
    return {
      code: e.code,
      message: e.message,
      origin: attemptOrigin("eval.run"),
      cause: { code: e.reason, message: e.message },
    };
  if (e instanceof AgentInstallError)
    return {
      ...describeError(e),
      code: `agent.install.${e.reason}`,
      message: `Agent Install phase=${e.phase}; identity=${JSON.stringify(e.identity)}\n${e.message}`,
      origin: attemptOrigin("agent.install"),
      cause: { name: e._tag, code: e.reason, message: e.message },
    };
  if (e instanceof SandboxTargetVerificationError)
    return {
      ...describeError(e),
      code:
        e.actual._tag === "Unreadable" ? "sandbox-target-platform-detect-failed" : "sandbox-target-platform-mismatch",
      origin: attemptOrigin(phase ?? "agent.install"),
      cause: { name: e._tag, message: e.message },
    };
  if (e instanceof BeforeCacheAmbiguityError) {
    return {
      code: "sandbox-environment-incomplete",
      message:
        `Before cache operation ${JSON.stringify(e.operationId)} has no proven publish terminal; ` +
        `run \`${e.diagnosticCommand}\` before starting another Invocation.`,
      origin: attemptOrigin(phase ?? "sandbox.prepare"),
    };
  }
  if (isSendFailure(e)) {
    const detail = e.cause === undefined ? undefined : describeExternalCause(e.cause);
    return {
      code: "agent-send-failed",
      message: sendFailureText(e),
      origin: attemptOrigin(phase ?? "eval.run"),
      ...(detail?.stack ? { stack: detail.stack } : {}),
      ...(detail ? { cause: detail.cause } : {}),
    };
  }
  const { message, stack, cause } = describeError(e);
  // 沙箱命令撞线抛的是带归属的错(见 sandbox/deadline.ts):显式传 timeout 的那条命令归
  // `command-timeout`,没显式传的那条上限本来就是 attempt deadline 派生的,归属如实指回
  // deadline —— 两者都不是「不明原因的 unexpected-error」。
  const timeout = timeoutAttributionOf(e, deadline);
  return {
    code: timeout ? "timeout" : "unexpected-error",
    message,
    origin: attemptOrigin(phase ?? "eval.run"),
    ...(timeout ? { timeout } : {}),
    ...(stack ? { stack } : {}),
    ...(cause ? { cause } : {}),
  };
}

function describeExternalCause(cause: ExternalCause): {
  stack: string | undefined;
  cause: NonNullable<AttemptError["cause"]>;
} {
  if (cause._tag === "ThrownValue") return { stack: undefined, cause: { message: cause.message } };
  return {
    stack: cause.stack._tag === "Present" ? cause.stack.value : undefined,
    cause: {
      name: cause.name,
      ...(cause.code._tag === "Present" ? { code: String(cause.code.value) } : {}),
      message: cause.message,
    },
  };
}

/**
 * 命令撞线错误 → 归属三元组;不是这类错误返回 undefined。
 *
 * 命令没显式传 `timeout` 时,它撞的那条线本来就是 attempt deadline 派生出来的剩余量:
 * 归属如实指回 deadline 那一层(值与来源都取解析链的赢家),而不是编造一个「命令自己的上限」。
 */
function timeoutAttributionOf(
  e: unknown,
  deadline?: { timeoutMs: number; source: TimeoutSource },
): TimeoutAttribution | undefined {
  if (!(e instanceof SandboxCommandTimeoutError)) return undefined;
  if (e.explicit) return { trigger: "command-timeout", limitMs: e.limitMs, source: "command" };
  return deadline === undefined
    ? { trigger: "command-timeout", limitMs: e.limitMs, source: "command" }
    : { trigger: "attempt-deadline", limitMs: deadline.timeoutMs, source: deadline.source };
}

/**
 * provider 固有会话上限的派发前预检:deadline 超出它时 attempt 会跑到一半被平台截断,
 * 与其让它跑一半赔钱,不如在这里报环境约束——点名 provider 与上限值,并给出两条出路。
 * 全实验同因必死(同一个 provider、同一条 deadline),因此按 experiment 域止损。
 */
function assertDeadlineFitsPlan(
  capabilities: ReturnType<typeof sandboxRuntimeCapabilities>,
  deadlineMs: number | undefined,
): void {
  if (deadlineMs === undefined) return;
  if (capabilities.sessionLimit._tag !== "Bounded") return;
  const limit = capabilities.sessionLimit.milliseconds;
  if (deadlineMs <= limit) return;
  throw new ExperimentFatalError(
    `error: this attempt's timeout (${deadlineMs}ms) is longer than what a single ${capabilities.provider} session lives (${limit}ms); the sandbox would be reclaimed mid-attempt.
  fix: lower timeoutMs below ${limit}ms, or declare a longer lifetimeMs on the sandbox spec if your plan allows it.
`,
  );
}

interface AttemptResources {
  readonly recordTelemetryTrace: (
    spans: TraceSpan[],
    limitations: readonly ExecutionTraceLimitation[],
  ) => Promise<void>;
  readonly captureSimulatedUser: (activity: SimulatedUserActivity) => Promise<void>;
  readonly pauseBeforeCleanup: (verdict: EvalResult["verdict"]) => Effect.Effect<void>;
  judgeUsage: JudgeUsageCollector;
  judgePromptCache: JudgePromptCache | undefined;
  sandbox: Sandbox;
  /** Fresh provider-owned backend; before-cache capability mutates this stable object across rebases. */
  materializedCase: MaterializedSandboxCase | undefined;
  preparedBeforeCache: PreparedBeforeCacheUse | undefined;
  readonly stateBound: boolean;
  readonly observeAttemptBeforeCache: ObserveAttemptBeforeCache | undefined;
  /** Attempt-local source snapshot and semantic-token journal; never public Record values. */
  sourceRegistry: SourceRegistry;
  sourceCapture: RunnerAttemptSourceCapture;
  /** 本 attempt 解析出的超时上限与它的出处;超时归属(`error.timeout`)照它落盘。 */
  attemptTimeout: { timeoutMs: number; source: TimeoutSource } | undefined;
  /** attempt deadline 的截止**时刻**;命令节点的时限归属按它算剩余量。四层都没声明上限时缺席。 */
  deadlineAt: number | undefined;
  receiver: TraceReceiver | undefined;
  telemetry: Telemetry | undefined;
  /** 非沙箱 tracing agent 的共享 OTLP 通道(run 级池持有,不随 attempt 关)。 */
  otel: AgentOtelChannel | undefined;
  /** External pull trace source when `config.telemetry` is a TraceSource for a non-sandbox agent. */
  traceSource: TraceSource | undefined;
  signal: AbortSignal;
  /** Background commands keep their provider settlement available even as the author executor closes. */
  backgroundCommands: AttemptBackgroundCommands;
  backgroundSandbox: Sandbox;
  closeBackgroundCommands: Effect.Effect<void>;
  log: (m: string) => void;
  /** 进入一个正式 LifecyclePhase 边界(见 runAttemptEffect 顶部的定义)。 */
  enterPhase: (phase: LifecyclePhase) => void;
  /** 读当前最近跨入的 phase(send 在飞时返回嵌套的 `agent.run`):error/diagnostic 归因用。 */
  getPhase: () => LifecyclePhase | undefined;
  /** SessionManager 的 send 在飞通知落点(agent.run 归因)。 */
  setSendActive: (active: boolean) => void;
  /** 阶段计时 recorder(turn/command 时间树挂载点)。 */
  recorder: TimingRecorder;
  /** 作用域反馈句柄(归因随 runner 当前阶段);各生命周期入口共享同一实现。 */
  feedback: ScopedFeedback;
  recordBeforeCacheDiagnostic: (input: DiagnosticInput, causes: DiagnosticRecord["causes"]) => void;
  /** attempt 级诊断累计(runAttemptEffect 持有,含 sandbox.create 期间的诊断)。 */
  diagnostics: DiagnosticRecord[];
  /**
   * attempt 级 Sandbox 命令证据累加(runAttemptEffect 持有的同一个数组引用,与
   * diagnostics 同一种「共享容器」模式):`withCommandTiming` 往这里 push,
   * finally 挂到即将返回的结果上(见 diagnostics 的并入点)。
   */
  commands: CommandExitEvidence[];
  recordAgentInstallFact: (fact: AgentInstallFact) => void;
  /** What `test(t)` exchanges with the Agent and the Sandbox; sealed once by the outer Effect boundary. */
  interactions: InteractionRecorder;
  /** Attempt-local union of author and command registrations. */
  sensitiveValues: Set<string>;
  credentials: NiceEvalCredentialsHandle;
  commandValues: Set<string>;
  /** Private Observability capture; its final attachment facts are read only by the Record adapter. */
  observabilityRuntime: RunnerAttemptObservabilityRuntime;
  /** turn 级重试退避期间释放/收回的全局并发槽位;透传给 Assert-first Context。 */
  concurrencySlot: ConcurrencySlot | undefined;
  /** 终局失败的空间轴回执(runAttemptEffect 持有的同一个闭包):body 的失败路径与 finally 里的
   *  per-attempt teardown 失败都经它上报,止损闸据此落闸(见 runAttemptEffect 的 declareFailure)。 */
  declareFailure: (phase: LifecyclePhase, e: unknown) => void;
  onEnvironmentIncomplete: (failure: BeforeCacheAmbiguityError) => void;
  /** `timeoutTo` 已经裁定 deadline 后才为 true；用于区分它触发的协作式 abort 与外层 fiber 取消。 */
  isDeadlineTimedOut: () => boolean;
  /** 作者 prepare 成功后登记的 cleanup；由外层 Scope 全局 LIFO 执行。 */
  readonly onTestCleanup: TestCleanupRegistration["register"];
  readonly registerAgentCleanup: (run: AttemptCleanupEntry["run"], label: string) => void;
  readonly registerLayerCleanup: (
    command: SandboxCleanupCommand,
    context: Omit<SandboxCommandContext, "onCleanup">,
    label: string,
  ) => void;
  /** SessionManager 一建好就登记事件/用量的读取句柄回外层(超时证据保全用,见
   *  runAttemptEffect 顶部 liveEvents/liveUsage 的注释与 docs/runner.md「超时:双层保护」)。 */
  registerEvidence: (
    getEvents: () => readonly StreamEvent[],
    getUsage: () => Usage,
    getRetryAttempts: () => readonly RetryAttemptRecord[],
  ) => void;
  /** 变更分类账一建好(workspace.baseline 阶段)就登记回外层(超时收尾段折叠 workspace.diff 用)。 */
  registerLedger: (ledger: ChangeLedger) => void;
  /** Record capture freezes independently of Assertion late evidence and crosses the Result boundary once. */
  retainFileChangesCapture: (capture: FileChangesCapture) => void;
  /** The outer Effect boundary owns author execution and the one seal. */
  assertFirst: AssertFirstAttemptBridge<unknown>;
  /** Registers the Attempt-local runtime and its post-run evidence state for scope sealing. */
  registerAssertions: (runtime: AssertionsRuntime<"pass" | "score">, state: AssertFirstContextState) => void;
  /** Run 级 Agent artifact prepare 协调器；仅 Runner 的 agent.install 使用。 */
  prepareCoordinator: import("../agents/provisioner.ts").ArtifactPrepareCoordinator | undefined;
  /** Attempt Scope-owned registry for adapter processes spanning sends. */
  attemptResources: ManagedAttemptResources;
  /** Records the registry's single terminal release failure at most once. */
  reportAttemptResourceReleaseFailure: (error: unknown) => void;
}

interface AttemptCleanupEntry {
  readonly origin: "layer" | "test";
  readonly run: (context: TestCleanupContext) => void | PromiseLike<void>;
  readonly context: Omit<SandboxCommandContext, "onCleanup">;
  readonly label: string;
}

type TestCleanupRegistration = ReturnType<typeof makeTestCleanupRegistration>;

function makeTestCleanupRegistration(signal: AbortSignal, push: (run: AttemptCleanupEntry["run"]) => void) {
  let accepting = false;
  const close = () => {
    accepting = false;
  };
  return {
    invoke<Value>(callback: () => Value): Value {
      accepting = true;
      try {
        return callback();
      } catch (error) {
        close();
        throw error;
      }
    },
    close,
    register(fn: AttemptCleanupEntry["run"]): void {
      if (!accepting || signal.aborted) throw new Error("t.onCleanup() registration is closed");
      if (typeof fn !== "function") throw new TypeError("t.onCleanup() requires a function");
      push(fn);
    },
    untilSettled(value: unknown): Promise<void> {
      if (value === undefined) {
        close();
        return Promise.resolve();
      }
      return Promise.resolve(value).then(close, (error) => {
        close();
        throw error;
      });
    },
  };
}

class SandboxStepOperationUnavailableError extends Error {
  readonly code = "sandbox.standard-operation-unavailable";
  readonly operation: string;

  constructor(operation: string, message: string) {
    super(message);
    this.name = "SandboxStepOperationUnavailableError";
    this.operation = operation;
  }
}

class SandboxBeforeCapabilityPlanningError extends Data.TaggedError("SandboxBeforeCapabilityPlanningError")<{
  readonly code: "sandbox.before-capability-unavailable";
  readonly capability: "managed-process" | "managed-process-user";
  readonly provider: string;
  readonly actionIds: readonly string[];
  readonly reason: string;
  readonly message: string;
}> {}

class SandboxBeforeExecutionError extends Error {
  readonly code: string;
  readonly actionId: string;
  readonly owner: ScheduledSandboxBefore["owner"];

  constructor(entry: ScheduledSandboxBefore, cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    const code = `sandbox.before.${entry.owner.kind}`;
    super(`${code} action ${JSON.stringify(entry.id)} failed: ${detail}`, { cause });
    this.name = "SandboxBeforeExecutionError";
    this.code = code;
    this.actionId = entry.id;
    this.owner = entry.owner;
  }
}

export async function executeSandboxAction(
  data: SandboxActionData,
  sandbox: ReturnType<typeof createSandboxCommandTarget>,
  managedProcess:
    | ((
        input: import("../sandbox/types.ts").ManagedProcessStart,
      ) => Promise<import("../sandbox/types.ts").ManagedProcess>)
    | undefined,
  signal: AbortSignal,
  progress: (update: { readonly message: string }) => void,
): Promise<void> {
  for (const step of data.steps) {
    progress({ message: data.metadata.label ?? data.metadata.id });
    const execution = sandboxStepExecutionOf(step);
    switch (execution.kind) {
      case "exec": {
        const input = execution.input;
        if (input.stdin !== undefined) {
          if (managedProcess === undefined) {
            // The complete before plan is preflighted before its first action. Retain this
            // invariant guard for after/cleanup calls without turning it into a fallback path.
            throw new Error("managed-process capability was not preflighted for exec.stdin");
          }
          const process = await managedProcess({
            argv: [input.executable, ...(input.args ?? [])],
            ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
            ...(input.env === undefined ? {} : { env: input.env }),
          });
          const stdout: Buffer[] = [];
          const stderr: Buffer[] = [];
          const output = (async () => {
            for await (const chunk of process.output) {
              (chunk._tag === "Stdout" ? stdout : stderr).push(Buffer.from(chunk.bytes));
            }
          })();
          const timeoutSignal =
            input.timeoutMs === undefined ? signal : AbortSignal.any([signal, AbortSignal.timeout(input.timeoutMs)]);
          const wait = async (): Promise<import("../sandbox/types.ts").ManagedProcessExit> => {
            if (timeoutSignal.aborted) throw timeoutSignal.reason;
            return new Promise((resolve, reject) => {
              const aborted = (): void => reject(timeoutSignal.reason);
              timeoutSignal.addEventListener("abort", aborted, { once: true });
              void process.wait().then(
                (exit) => {
                  timeoutSignal.removeEventListener("abort", aborted);
                  resolve(exit);
                },
                (cause) => {
                  timeoutSignal.removeEventListener("abort", aborted);
                  reject(cause);
                },
              );
            });
          };
          let exit: import("../sandbox/types.ts").ManagedProcessExit;
          try {
            await process.writeStdin(new TextEncoder().encode(input.stdin));
            await process.closeStdin();
            exit = await wait();
            await output;
          } catch (cause) {
            await process.terminate().catch(() => undefined);
            await output.catch(() => undefined);
            throw cause;
          }
          if (exit.exitCode !== 0) {
            throw new SandboxCommandExitError({
              stdout: Buffer.concat(stdout).toString("utf8"),
              stderr: Buffer.concat(stderr).toString("utf8"),
              exitCode: exit.exitCode ?? -1,
            });
          }
          break;
        }
        await sandbox.runCommandOrThrow(input.executable, input.args, {
          ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
          ...(input.env === undefined ? {} : { env: input.env }),
          ...(input.user === undefined ? {} : { user: input.user }),
          ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
        });
        break;
      }
      case "putText":
        await sandbox.writeText(execution.input.path, execution.input.text);
        break;
      case "putBytes":
        await sandbox.writeBytes(execution.input.path, execution.input.bytes);
        break;
      case "transferFile":
      case "transferDirectory":
        await sandbox.putContent(execution.input.source, execution.input.to);
        break;
      case "checkoutGit": {
        const input = execution.input;
        let repository: URL;
        try {
          repository = new URL(input.repository);
        } catch (cause) {
          throw new SandboxStepOperationUnavailableError(
            "checkoutGit.repository",
            `checkoutGit repository is not a valid URL: ${String(cause)}`,
          );
        }
        if (
          repository.protocol !== "https:" ||
          repository.username !== "" ||
          repository.password !== "" ||
          repository.search !== "" ||
          repository.hash !== ""
        ) {
          throw new SandboxStepOperationUnavailableError(
            "checkoutGit.repository",
            "checkoutGit requires credential-free HTTPS without query or fragment.",
          );
        }
        if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/iu.test(input.ref)) {
          throw new SandboxStepOperationUnavailableError(
            "checkoutGit.ref",
            "checkoutGit requires a normalized full 40- or 64-hex commit id.",
          );
        }
        await sandbox.runCommandOrThrow("mkdir", ["-p", input.to]);
        await sandbox.runCommandOrThrow("git", ["init", input.to]);
        await sandbox.runCommandOrThrow("git", ["-C", input.to, "remote", "add", "origin", repository.href]);
        if (input.sparse !== undefined) {
          await sandbox.runCommandOrThrow("git", ["-C", input.to, "sparse-checkout", "init", "--no-cone"]);
          const sparse = [
            ...(input.sparse.include ?? []),
            ...(input.sparse.exclude ?? []).map((pattern) => `!${pattern}`),
          ];
          await sandbox.writeText(
            `${input.to.replace(/\/$/u, "")}/.git/info/sparse-checkout`,
            `${(sparse.length === 0 ? ["/*"] : sparse).join("\n")}\n`,
          );
        }
        await sandbox.runCommandOrThrow("git", ["-C", input.to, "fetch", "--depth", "1", "origin", input.ref]);
        await sandbox.runCommandOrThrow("git", ["-C", input.to, "checkout", "--detach", "FETCH_HEAD"]);
        break;
      }
    }
  }
}

// attempt 的固定段(上传→基线→setup→驱动 agent→采 diff→脚本→评分→判定)。
// 资源已由 runAttemptEffect 的 Sample 持有;这里只在 finally 跑 agent 自己的 cleanup/teardown。
async function runAttemptBody(
  a: Attempt,
  config: Config,
  t0: number,
  base: EvalResult,
  res: AttemptResources,
  parentSignal: AbortSignal | undefined,
): Promise<EvalResult> {
  // Mark the cleanup obligation only once the Promise body has actually
  // entered. An interruption before tryPromise invokes this body must not make
  // Scope shutdown wait for cleanup that can never start.
  res.assertFirst.expectCleanup();
  let cleanupVerdict: EvalResult["verdict"] = "errored";
  const { evalDef, run, attempt } = a;
  const agent = run.agent;
  if (agent === undefined) {
    throw new Error(`Agent Adapter ${JSON.stringify(run.adapter?.name)} is missing its Agent runtime`);
  }
  const {
    sandbox: rawSandbox,
    materializedCase,
    sourceRegistry,
    sourceCapture,
    interactions,
    receiver,
    telemetry,
    otel,
    traceSource,
    signal,
    log,
    enterPhase,
    getPhase,
    setSendActive,
    recorder,
    feedback,
    recordBeforeCacheDiagnostic,
    diagnostics,
    commands,
    sensitiveValues,
    commandValues,
    observabilityRuntime,
    concurrencySlot,
    declareFailure,
    onEnvironmentIncomplete,
    isDeadlineTimedOut,
    onTestCleanup,
    registerLayerCleanup,
    registerEvidence,
    registerLedger,
    retainFileChangesCapture,
    assertFirst,
    registerAssertions,
    prepareCoordinator,
    preparedBeforeCache,
  } = res;
  const usesSandbox = agent.kind === "sandbox";
  // 命令时间树:所有经这个包装 sandbox 发出的 runCommand/runShell 都挂成当前阶段(或当前 hook
  // 节点)下的 command 子节点。包装只在最外层公开调用记录一次——provider 内部转调不经过它。
  const sandbox = usesSandbox
    ? withCommandTiming(
        rawSandbox,
        recorder,
        getPhase,
        commands,
        sensitiveValues,
        commandValues,
        res.deadlineAt,
        observabilityRuntime,
        signal,
        res.backgroundCommands,
        res.backgroundSandbox,
      )
    : rawSandbox;
  const { attemptResources, reportAttemptResourceReleaseFailure } = res;
  // Direct Agent 只拿基础 ctx；Sandbox Agent 才拿带真实 Sandbox 的扩展 ctx。
  const attemptCtx: AgentContext = bindAttemptResources(
    {
      signal,
      credentials: res.credentials,
      evalId: evalDef.id,
      attempt: { id: evalDef.id, index: attempt },
      ...(run.model === undefined ? {} : { model: run.model }),
      ...(run.reasoningEffort === undefined ? {} : { reasoningEffort: run.reasoningEffort }),
      flags: run.flags,
      experimentId: run.experimentId,
      ...(evalDef.evalGroup === undefined
        ? {}
        : {
            evalGroup: {
              id: evalDef.evalGroup.id,
              definitionHash: evalDef.evalGroup.definitionHash,
            },
          }),
      session: createAgentSession(),
      ...(telemetry === undefined ? {} : { telemetry: telemetry }),
      progress: feedback.progress,
      diagnostic: feedback.diagnostic,
      // log 是显式 timeout breadcrumb；progress 另走短命 ACTIVE 通道。
      log,
    },
    attemptResources,
  );
  const sandboxAttemptCtx: SandboxAgentContext = bindAttemptResources({ ...attemptCtx, sandbox }, attemptResources);
  const commandTarget = createSandboxCommandTarget(sandbox);
  const managedProcessSupport = usesSandbox ? sandboxCapabilities(sandbox).managedProcess : undefined;
  const managedProcess = managedProcessSupport?._tag === "Supported" ? managedProcessSupport.value : undefined;
  /** agent.before 时点已走到(未声明 setup 也置位)——agent.after 的触发条件(成对触发规则)。 */
  let agentSetupReached = false;
  /** Per-Attempt 业务对象，由 `defineAgent({ create(ctx) })` 返回。 */
  let agentApp: object | undefined;
  const evalPluginLifecycles = attemptPluginLifecycles(evalDef, run);
  let activatedEvalPlugins = 0;
  const evalPluginContext: AttemptPluginContext = {
    experimentId: run.experimentId,
    evalId: evalDef.id,
    attempt,
    evalGroup: evalGroupContext(evalDef),
    signal,
    progress: feedback.progress,
    diagnostic: feedback.diagnostic,
  };
  // Only the Assert-first runtime is registered with the outer Scope. The
  // body requests its single seal after gathering non-authoring evidence.
  let assertionState: AssertFirstContextState | undefined;
  /** adapter 在 agent.before 里经 `ctx.reportInstallation()` 交回的安装清单(宿主侧内存对象,不经沙箱磁盘;
   *  装了 Skill / plugin / MCP 的沙箱型 adapter 才有)。运行器只把它抬成 attempt artifact,
   *  不解释内容、不按 agent 名字分支;什么都没装的 adapter 不调用 → undefined,不生成空 artifact。 */
  let agentInstallation: AgentInstallationManifest | undefined;
  // 变更分类账(仅沙箱型;workspace.baseline 阶段建立)。
  let ledger: ChangeLedger | undefined;
  const linked = usesSandbox && a.plan._tag === "Sandbox" ? a.plan.pair : undefined;

  const cleanupContextFor = (owner: ScheduledSandboxBefore["owner"]): Omit<SandboxCommandContext, "onCleanup"> => ({
    phase: "before",
    evalGroup:
      evalDef.evalGroup === undefined
        ? undefined
        : {
            id: evalDef.evalGroup.id,
            definitionHash: evalDef.evalGroup.definitionHash,
          },
    owner,
    attempt: { id: `${run.experimentId}/${evalDef.id}`, index: attempt },
    signal,
    credentials: res.credentials,
    progress: feedback.progress,
    diagnostic: feedback.diagnostic,
  });

  // Standalone after is unconditional: register every declaration immediately after a usable
  // occurrence is available. Later callback cleanups are pushed later and therefore leave first.
  if (linked !== undefined) {
    for (const entry of linked.after) {
      const context = cleanupContextFor(entry.owner);
      const label = `${entry.owner.kind}:${entry.owner.id} after#${entry.ordinal}`;
      const command: SandboxCleanupCommand =
        entry.kind === "action"
          ? (target, cleanupContext) =>
              executeSandboxAction(entry.data, target, managedProcess, cleanupContext.signal, cleanupContext.progress)
          : entry.declaration.command;
      registerLayerCleanup(command, context, label);
    }
  }

  const executeBefore = async (entry: ScheduledSandboxBefore): Promise<void> => {
    function ownerPhase(): LifecyclePhase {
      switch (entry.owner.kind) {
        case "eval":
          return "sandbox.prepare.eval";
        case "eval-group":
          return "sandbox.prepare.group";
        case "experiment":
          return "sandbox.prepare.experiment";
        default:
          return "sandbox.prepare";
      }
    }
    enterPhase(ownerPhase());
    const label = `${entry.owner.kind}:${entry.owner.id}/${entry.id}`;
    const startedAt = recorder.offsetNow();
    const node = recorder.child(
      sandboxPrepareActivity({ label, startOffsetMs: startedAt, durationMs: 0, failed: false }),
    );
    if (node) recorder.pushParent(node);
    const cleanupContext = cleanupContextFor(entry.owner);
    let acceptingCleanup = true;
    const onCleanup = (command: SandboxCleanupCommand): void => {
      if (!acceptingCleanup) {
        throw new Error(`sandbox onCleanup for ${JSON.stringify(entry.id)} must be called before its callback settles`);
      }
      registerLayerCleanup(command, cleanupContext, label);
    };
    try {
      if (entry.kind === "action") {
        await executeSandboxAction(entry.data, commandTarget, managedProcess, signal, feedback.progress);
      } else if (entry.kind === "command") {
        await entry.declaration.command(commandTarget, { ...cleanupContext, onCleanup });
      } else {
        await entry.hook(sandbox, {
          experimentId: run.experimentId,
          ...(evalDef.evalGroup === undefined
            ? {}
            : {
                evalGroup: {
                  id: evalDef.evalGroup.id,
                  definitionHash: evalDef.evalGroup.definitionHash,
                },
              }),
          signal,
          progress: feedback.progress,
          diagnostic: feedback.diagnostic,
          onCleanup,
        } as import("../sandbox/types.ts").SandboxHookContext & {
          readonly onCleanup: (command: SandboxCleanupCommand) => void;
        });
      }
    } catch (cause) {
      if (node) node.failed = true;
      throw cause instanceof SandboxBeforeExecutionError ? cause : new SandboxBeforeExecutionError(entry, cause);
    } finally {
      acceptingCleanup = false;
      if (node) {
        node.durationMs = Math.max(0, recorder.offsetNow() - startedAt);
        recorder.popParent();
      }
    }
  };

  const cacheProgress = (
    status:
      | "hit"
      | "replay(miss)"
      | "replay(restore-failed)"
      | "replay(bypass)"
      | "replay(contended)"
      | "executed(publish-failed)"
      | "unsupported-state"
      | "unsupported-state-ancestor"
      | "unsupported"
      | "degraded",
    entry: ScheduledSandboxBefore,
  ): void => {
    function cacheMessage(): string {
      switch (status) {
        case "unsupported-state":
        case "unsupported-state-ancestor":
          return `before-cache cache=unsupported reason=${status} action=${entry.id} owner=${entry.owner.kind}:${entry.owner.id}`;
        case "replay(contended)":
          return `before-cache cache=replay reason=contended action=${entry.id} owner=${entry.owner.kind}:${entry.owner.id}`;
        case "replay(restore-failed)":
          return `before-cache cache=replay reason=restore-failed action=${entry.id} owner=${entry.owner.kind}:${entry.owner.id}`;
        case "executed(publish-failed)":
          return `before-cache cache=uncached reason=publish-failed action=${entry.id} owner=${entry.owner.kind}:${entry.owner.id}`;
        default:
          return `before-cache cache=${status} action=${entry.id} owner=${entry.owner.kind}:${entry.owner.id}`;
      }
    }
    feedback.progress({ message: cacheMessage() });
  };

  const restoreFailedDiagnostic = (entry: ScheduledSandboxBefore): void =>
    feedback.diagnostic({
      code: "cache-restore-failed-replayed",
      level: "warning",
      message:
        "Sandbox before-cache restore failed; the provider scrubbed the same private slot before a clean replay.",
      data: {
        operation: "restore",
        state: "restore-failed/replayed",
        actionId: entry.id,
        owner: { kind: entry.owner.kind, id: entry.owner.id },
      },
    });

  const replayAllBefore = async (
    entries: readonly ScheduledSandboxBefore[],
    status: "replay(miss)" | "replay(bypass)" | "unsupported" | "degraded",
  ): Promise<void> => {
    for (const entry of entries) {
      cacheProgress(status, entry);
      await executeBefore(entry);
    }
  };

  const runBeforePlan = async (): Promise<void> => {
    const agentDerived = preparedBeforeCache?.agentDerived === true;
    if (linked === undefined || (linked.before.length === 0 && !agentDerived)) return;
    enterPhase("sandbox.prepare");

    const legacyBarrier = linked.setupHooks.length > 0 || linked.pluginLifecycles.length > 0;
    let structurallyEligibleCount = 0;
    if (!legacyBarrier) {
      while (
        structurallyEligibleCount < linked.before.length &&
        linked.before[structurallyEligibleCount]?.kind === "action"
      ) {
        structurallyEligibleCount += 1;
      }
    }

    if (res.stateBound || run.sandboxBeforeCache === "bypass") {
      await replayAllBefore(linked.before, "replay(bypass)");
      return;
    }
    if (materializedCase === undefined || (structurallyEligibleCount === 0 && !agentDerived)) {
      await replayAllBefore(linked.before, "unsupported");
      return;
    }

    if (preparedBeforeCache !== undefined) {
      const satisfied = preparedBeforeCache.satisfiedActionCount;
      if (!Number.isSafeInteger(satisfied) || satisfied < 0 || satisfied > structurallyEligibleCount) {
        throw new SandboxStepOperationUnavailableError(
          "beforeCache.preparedArtifact",
          "Run-level prepared before-cache coverage does not match the linked before plan.",
        );
      }
      const start =
        materializedCase.beforeCache._tag === "RunPrepared" ? materializedCase.beforeCache.start : undefined;
      const fallback = start?._tag === "FellBackToBase" ? start : undefined;
      const preparationFailure = preparedBeforeCache.degraded;
      if (preparationFailure !== undefined) {
        const nodes = preparationFailure.nodes?.length
          ? preparationFailure.nodes
          : linked.before.slice(satisfied, structurallyEligibleCount).map((entry) => ({
              actionId: entry.id,
              owner: `${entry.owner.kind}:${entry.owner.id}`,
              reason: preparationFailure.reason,
              detail: preparationFailure.detail,
              causes: undefined,
            }));
        const restoreEffects = nodes.filter(
          (node) => node.reason !== "snapshot-uncertain" && node.reason !== "snapshot-rejected" && node.causes?.length,
        ).length;
        for (const node of nodes) {
          const publicationFailure = node.reason === "snapshot-uncertain" || node.reason === "snapshot-rejected";
          // Persist the named reason and node in the existing diagnostic summary:
          // arbitrary feedback data is intentionally not retained by this family.
          recordBeforeCacheDiagnostic(
            {
              code: "cache-degraded",
              level: "warning",
              message:
                `Before cache degraded: ${node.reason}` +
                `; ${node.detail}` +
                `; Before ${node.owner} / ${node.actionId}` +
                ("key" in node ? `; node ${node.key}` : "") +
                "." +
                (!publicationFailure && node.causes !== undefined && restoreEffects > 1
                  ? ` One restore failure affects ${restoreEffects} actions.`
                  : "") +
                " The remaining before actions will run on the usable sandbox state.",
              data: {
                operation: publicationFailure ? "before-cache.publish" : "before-cache.prepare",
                operationId: preparationFailure.operationId,
                reason: node.reason,
                actionId: node.actionId,
                ...(preparationFailure.diagnosticKey !== undefined
                  ? { beforeCacheDiagnosticKey: preparationFailure.diagnosticKey }
                  : {}),
              },
            },
            node.causes,
          );
        }
      }
      if (fallback !== undefined) {
        const operationId = `before-cache-${randomUUID()}`;
        const { artifactId, stage } = snapshotRestoreDiagnostic(preparedBeforeCache.artifact, fallback.reason);
        const summary =
          `Before cache degraded: ${fallback.reason}; restore stage ${stage}` +
          (artifactId === undefined ? "" : `; selected artifact ${artifactId}`);
        const affected = linked.before.slice(0, structurallyEligibleCount);
        for (const entry of affected.length === 0 ? [undefined] : affected) {
          recordBeforeCacheDiagnostic(
            {
              code: "cache-degraded",
              level: "warning",
              message:
                entry === undefined
                  ? `${summary}. Agent installation will run on Base.`
                  : summary +
                    `; Before ${entry.owner.kind}:${entry.owner.id} / ${entry.id}.` +
                    (affected.length > 1 ? ` One restore failure affects ${affected.length} actions.` : "") +
                    " The action will run on Base.",
              data: {
                operation: "before-cache.restore",
                operationId,
                reason: fallback.reason,
                stage,
                ...(artifactId === undefined ? {} : { artifactId }),
                ...(entry === undefined ? {} : { actionId: entry.id }),
              },
            },
            fallback.causes,
          );
        }
      }
      const restoredCount = fallback === undefined ? satisfied : 0;
      for (let index = 0; index < restoredCount; index++) {
        cacheProgress("hit", linked.before[index]!);
      }
      for (let index = restoredCount; index < linked.before.length; index++) {
        cacheProgress(
          fallback === undefined && preparationFailure === undefined ? "replay(miss)" : "degraded",
          linked.before[index]!,
        );
        await executeBefore(linked.before[index]!);
      }
      return;
    }

    if (a.plan._tag !== "Sandbox" || a.plan.providerPlan.capabilities.beforeCache._tag !== "AttemptCaptured") {
      await replayAllBefore(linked.before, "unsupported");
      return;
    }
    // The module's AttemptCaptured materializer must supply this implementation.
    if (materializedCase.beforeCache._tag !== "AttemptCaptured") {
      throw new SandboxStepOperationUnavailableError(
        "beforeCache",
        "AttemptCaptured materialization has no cache capability.",
      );
    }
    const capability = materializedCase.beforeCache.capability;
    let eligibility: Effect.Success<ReturnType<AttemptBeforeCache["eligibility"]>>;
    try {
      eligibility = await assertFirst.requestEffect(capability.eligibility());
    } catch (cause) {
      feedback.diagnostic({
        code: "cache-degraded",
        level: "warning",
        message:
          "Sandbox before-cache eligibility failed; recovering the clean Base and replaying every before action.",
        data: { operation: "eligibility" },
      });
      const recovered = await assertFirst.requestEffect(Effect.result(capability.fallBackToBase()));
      if (Result.isFailure(recovered) || recovered.success._tag !== "FellBackToBase") {
        throw Result.isFailure(recovered)
          ? recovered.failure
          : new SandboxStepOperationUnavailableError(
              "beforeCache.fallBackToBase",
              "Before cache clean Base recovery is unsupported.",
            );
      }
      await replayAllBefore(linked.before, "degraded");
      return;
    }
    if (eligibility._tag !== "Eligible") {
      if (eligibility._tag === "Degraded")
        feedback.diagnostic({
          code: "cache-degraded",
          level: "warning",
          message: eligibility.detail,
          data: { operation: "eligibility", reason: eligibility.reason },
        });
      await replayAllBefore(linked.before, eligibility._tag === "Unsupported" ? "unsupported" : "degraded");
      return;
    }

    let eligibleCount = 0;
    let cumulativeState: SandboxActionState | undefined;
    while (eligibleCount < structurallyEligibleCount) {
      const entry = linked.before[eligibleCount];
      if (entry?.kind !== "action") break;
      cumulativeState = mergeSandboxActionState(cumulativeState, entry.data.plan.state);
      if (!sandboxActionStateCovers(eligibility.coverage, cumulativeState)) break;
      eligibleCount += 1;
    }
    const stateBarrierIndex = eligibleCount < structurallyEligibleCount ? eligibleCount : undefined;
    function stateBarrierStatus(index: number, fallback: "unsupported" | "replay(miss)") {
      if (stateBarrierIndex === index) return "unsupported-state";
      if (stateBarrierIndex !== undefined && index > stateBarrierIndex) return "unsupported-state-ancestor";
      return fallback;
    }
    if (eligibleCount === 0) {
      for (let index = 0; index < linked.before.length; index++) {
        const entry = linked.before[index]!;
        cacheProgress(stateBarrierStatus(index, "unsupported"), entry);
        await executeBefore(entry);
      }
      return;
    }

    const prefixEntries = linked.before.slice(0, eligibleCount) as readonly Extract<
      ScheduledSandboxBefore,
      { readonly kind: "action" }
    >[];
    if (a.plan._tag !== "Sandbox") {
      await replayAllBefore(linked.before, "unsupported");
      return;
    }
    const planned = plannedBeforeCacheActions(a.plan, prefixEntries, eligibility);
    if (planned.length === 0) {
      await replayAllBefore(linked.before, "unsupported");
      return;
    }
    res.observeAttemptBeforeCache?.(a.plan, eligibility.replacementScope, planned);

    let satisfied = 0;
    let cacheAvailable = true;
    let actionSucceededInAttempt = false;
    const recoverLookupAndReplay = async (
      entry: ScheduledSandboxBefore,
      failure: import("../sandbox/backend.ts").BeforeCacheError,
    ): Promise<void> => {
      if (actionSucceededInAttempt) {
        throw new SandboxStepOperationUnavailableError(
          "beforeCache.lookupAfterAction",
          "Before cache lookup failed after an Action succeeded; clean-Base replay is forbidden.",
        );
      }
      const classifiedDetail =
        failure._tag === "BeforeCacheLookupError" ? beforeCacheFailureDetail(failure.cause, "") : "";
      feedback.diagnostic({
        code: "cache-degraded",
        level: "warning",
        message:
          (classifiedDetail === "" ? "" : `${classifiedDetail} `) +
          `Sandbox before-cache lookup failed for action ${JSON.stringify(entry.id)}; ` +
          `recovering the clean Base once and replaying every before action ` +
          `(${failure._tag}/${failure.operation}: ${failure.reason}).`,
        data: {
          operation: "lookup",
          state: "restore-failed/replayed",
          failureKind: failure._tag,
          providerOperation: failure.operation,
          providerReason: failure.reason,
          actionId: entry.id,
          owner: { kind: entry.owner.kind, id: entry.owner.id },
        },
        dedupeKey: `cache-degraded:${run.experimentId}:${evalDef.id}`,
      });
      const recovered = await assertFirst.requestEffect(Effect.result(capability.fallBackToBase()));
      if (Result.isFailure(recovered)) throw recovered.failure;
      if (recovered.success._tag !== "FellBackToBase") {
        throw new SandboxStepOperationUnavailableError(
          "beforeCache.fallBackToBase",
          `Before cache recovery is unsupported after an operational failure: ${recovered.success.reason}`,
        );
      }
      cacheAvailable = false;
      await replayAllBefore(linked.before, "degraded");
    };

    for (let index = planned.length - 1; index >= 0; index--) {
      const candidate = planned[index]!;
      const lookup = await assertFirst.requestEffect(
        Effect.result(capability.lookupAndRestore(beforeCacheStep(candidate))),
      );
      if (Result.isFailure(lookup)) {
        await recoverLookupAndReplay(candidate.entry, lookup.failure);
        return;
      }
      if (lookup.success._tag === "Degraded") {
        feedback.diagnostic({
          code: "cache-degraded",
          level: "warning",
          message: lookup.success.detail,
          data: { reason: lookup.success.reason },
        });
        await replayAllBefore(linked.before, "degraded");
        return;
      }
      if (lookup.success._tag === "Unsupported") {
        cacheAvailable = false;
        break;
      }
      if (lookup.success._tag === "Restored") {
        satisfied = index + 1;
        break;
      }
      if (lookup.success.recovery === "restore-failed-replayed") {
        restoreFailedDiagnostic(candidate.entry);
      }
    }

    if (!cacheAvailable) {
      await replayAllBefore(linked.before, "unsupported");
      return;
    }
    for (let index = 0; index < satisfied; index++) cacheProgress("hit", planned[index]!.entry);

    for (let index = satisfied; index < planned.length; index++) {
      const candidate = planned[index]!;
      const outcome = await (async (): Promise<
        | "hit"
        | "captured"
        | "contended"
        | "continued-uncached"
        | "unsupported-lookup"
        | "unsupported-capture"
        | "degraded"
      > => {
        // Re-query closes the lookup-to-capture window. A cross-process winner that appears
        // after this read is reported as typed Contended by capture; this staging remains private.
        const lookup = await assertFirst.requestEffect(
          Effect.result(capability.lookupAndRestore(beforeCacheStep(candidate))),
        );
        if (Result.isFailure(lookup)) {
          await recoverLookupAndReplay(candidate.entry, lookup.failure);
          return "degraded";
        }
        if (lookup.success._tag === "Degraded") {
          feedback.diagnostic({
            code: "cache-degraded",
            level: "warning",
            message: lookup.success.detail,
            data: { reason: lookup.success.reason },
          });
          await replayAllBefore(linked.before.slice(index), "degraded");
          return "degraded";
        }
        if (lookup.success._tag === "Unsupported") {
          return "unsupported-lookup";
        }
        if (lookup.success._tag === "Restored") {
          return "hit";
        }
        if (lookup.success.recovery === "restore-failed-replayed") {
          restoreFailedDiagnostic(candidate.entry);
        }
        cacheProgress(
          lookup.success.recovery === "restore-failed-replayed" ? "replay(restore-failed)" : "replay(miss)",
          candidate.entry,
        );
        await executeBefore(candidate.entry);
        actionSucceededInAttempt = true;
        const captured = await assertFirst.requestEffect(
          Effect.result(capability.capture(beforeCacheStep(candidate, [...sensitiveValues]))),
        );
        if (Result.isFailure(captured)) {
          if (captured.failure instanceof BeforeCacheAmbiguityError) {
            feedback.diagnostic({
              code: "sandbox-environment-incomplete",
              level: "error",
              message:
                `Sandbox environment is incomplete because before-cache operation ` +
                `${JSON.stringify(captured.failure.operationId)} has no proven publish terminal. ` +
                `Run \`${captured.failure.diagnosticCommand}\` before starting another Invocation.`,
              data: {
                operation: "capture",
                state: "environment-incomplete",
                operationId: captured.failure.operationId,
                terminal: captured.failure.terminal,
                diagnosticCommand: captured.failure.diagnosticCommand,
              },
              dedupeKey: `sandbox-environment-incomplete:${captured.failure.operationId}`,
            });
            onEnvironmentIncomplete(captured.failure);
          }
          feedback.diagnostic({
            code: "cache-capture-failed-after-execution",
            level: "error",
            message:
              `Sandbox before-cache capture failed after action ${JSON.stringify(candidate.entry.id)} succeeded; ` +
              "the action will not be replayed.",
            data: {
              operation: "capture",
              state: "executed/capture-failed",
              actionId: candidate.entry.id,
              owner: { kind: candidate.entry.owner.kind, id: candidate.entry.owner.id },
            },
            dedupeKey: `cache-capture-failed-after-execution:${run.experimentId}:${evalDef.id}`,
          });
          throw captured.failure;
        }
        if (captured.success._tag === "Degraded") {
          cacheAvailable = false;
          feedback.diagnostic({
            code: "cache-degraded",
            level: "warning",
            message: captured.success.detail,
            data: { reason: captured.success.reason },
          });
          return "continued-uncached";
        }
        if (captured.success._tag === "Unsupported") {
          return "unsupported-capture";
        }
        if (captured.success._tag === "Contended") {
          feedback.diagnostic({
            code: "cache-publication-contended",
            level: "warning",
            message:
              `before-cache cache=replay reason=contended action=${candidate.entry.id} ` +
              `owner=${candidate.entry.owner.kind}:${candidate.entry.owner.id}`,
            data: {
              operation: "capture",
              state: "executed/contended",
              reason: captured.success.reason,
              actionId: candidate.entry.id,
              owner: { kind: candidate.entry.owner.kind, id: candidate.entry.owner.id },
            },
            dedupeKey: `cache-publication-contended:${run.experimentId}:${evalDef.id}:${candidate.entry.id}`,
          });
          return "contended";
        }
        if (captured.success._tag === "ContinuedUncached") {
          feedback.diagnostic({
            code: "cache-publication-failed",
            level: "warning",
            message:
              `Sandbox before-cache publication failed after action ${JSON.stringify(candidate.entry.id)} succeeded; ` +
              "continuing in the same private sandbox without further publication.",
            data: {
              operation: "capture",
              state: `executed/${captured.success.reason}`,
              actionId: candidate.entry.id,
              owner: { kind: candidate.entry.owner.kind, id: candidate.entry.owner.id },
            },
            dedupeKey: `cache-publication-failed:${run.experimentId}:${evalDef.id}`,
          });
          return "continued-uncached";
        }
        return "captured";
      })();
      if (outcome === "degraded") return;
      if (outcome === "hit") cacheProgress("hit", candidate.entry);
      if (outcome === "contended") {
        cacheProgress("replay(contended)", candidate.entry);
        cacheAvailable = false;
        for (let suffix = index + 1; suffix < linked.before.length; suffix++) {
          cacheProgress("replay(contended)", linked.before[suffix]!);
          await executeBefore(linked.before[suffix]!);
        }
        return;
      }
      if (outcome === "continued-uncached") {
        cacheProgress("executed(publish-failed)", candidate.entry);
        cacheAvailable = false;
        for (let suffix = index + 1; suffix < linked.before.length; suffix++) {
          cacheProgress("unsupported", linked.before[suffix]!);
          await executeBefore(linked.before[suffix]!);
        }
        return;
      }
      if (outcome === "unsupported-lookup" || outcome === "unsupported-capture") {
        const firstSuffix = outcome === "unsupported-capture" ? index + 1 : index;
        for (let suffix = firstSuffix; suffix < linked.before.length; suffix++) {
          cacheProgress("unsupported", linked.before[suffix]!);
          await executeBefore(linked.before[suffix]!);
        }
        return;
      }
    }

    // The first opaque or unsupported-state node is a lineage barrier. Every
    // suffix action replays even if its own declared state would fit coverage.
    for (let index = eligibleCount; index < linked.before.length; index++) {
      cacheProgress(stateBarrierStatus(index, "replay(miss)"), linked.before[index]!);
      await executeBefore(linked.before[index]!);
    }
  };
  // discovery 的 entry 快照加上调用发生时首次读取的 helper 快照；不在 attempt 收尾重读。
  try {
    if (usesSandbox) {
      const actionEntries =
        linked === undefined
          ? []
          : [
              ...linked.before.filter(
                (entry): entry is Extract<typeof entry, { readonly kind: "action" }> => entry.kind === "action",
              ),
              ...linked.after.filter(
                (entry): entry is Extract<typeof entry, { readonly kind: "action" }> => entry.kind === "action",
              ),
            ];
      const stdinActions = actionEntries.filter((entry) =>
        entry.data.steps.some((step) => {
          const execution = sandboxStepExecutionOf(step);
          return execution.kind === "exec" && execution.input.stdin !== undefined;
        }),
      );
      if (stdinActions.length > 0 && managedProcess === undefined) {
        const reason =
          managedProcessSupport?._tag === "Unsupported"
            ? managedProcessSupport.reason
            : "the provider facade did not publish managed-process capability facts";
        throw new SandboxBeforeCapabilityPlanningError({
          code: "sandbox.before-capability-unavailable",
          capability: "managed-process",
          provider: a.plan._tag === "Sandbox" ? a.plan.providerPlan.provider : "direct",
          actionIds: stdinActions.map((entry) => entry.data.plan.id),
          reason,
          message: `Sandbox before planning requires managed-process stdin for ${stdinActions.length} actions, but the provider cannot supply it: ${reason}`,
        });
      }
      const explicitUserActions = stdinActions.filter((entry) =>
        entry.data.steps.some((step) => {
          const execution = sandboxStepExecutionOf(step);
          return execution.kind === "exec" && execution.input.stdin !== undefined && execution.input.user !== undefined;
        }),
      );
      if (explicitUserActions.length > 0) {
        throw new SandboxBeforeCapabilityPlanningError({
          code: "sandbox.before-capability-unavailable",
          capability: "managed-process-user",
          provider: a.plan._tag === "Sandbox" ? a.plan.providerPlan.provider : "direct",
          actionIds: explicitUserActions.map((entry) => entry.data.plan.id),
          reason: "the provider-neutral managed-process seam does not yet carry an execution-user override",
          message:
            "Sandbox before planning cannot combine exec.stdin with an explicit user until the provider-neutral managed-process seam carries that option.",
        });
      }
      // `pair.before` is the sole runtime prepare plan. Legacy `pair.commands` is a debug/
      // fingerprint projection only and must never create a second execution loop.
      await runBeforePlan();

      for (const lifecycle of evalPluginLifecycles) {
        activatedEvalPlugins += 1;
        if (lifecycle.setup !== undefined) {
          await (lifecycle.setup as (context: AttemptPluginContext) => void | Promise<void>)(evalPluginContext);
        }
      }

      // 两侧作者的环境准备完成后，Runner 统一执行 Agent install；adapter setup 只能写运行时
      // 配置/凭据，不能自行安装或跳过 probe → install → recheck 循环。
      if (agent.kind === "sandbox") {
        if (a.plan._tag !== "Sandbox") {
          throw new Error(`sandbox agent ${JSON.stringify(agent.name)} received a Direct plan`);
        }
        enterPhase("agent.install");
        log(`preparing agent...`);
        const verified = await assertFirst.requestEffect(
          Effect.result(verifySandboxTargetPlatform(sandbox, a.plan.providerPlan.target.platform)),
        );
        if (Result.isFailure(verified)) throw verified.failure;
        const installEffect = runAgentInstall(agent.install, agent.installers, sandbox, {
          coordinator: Option.fromNullishOr(prepareCoordinator),
          targetPlatform: a.plan.providerPlan.target.platform,
          signal,
          redactReason: createSensitiveTextRedactor(sensitiveValues),
          recordFact: res.recordAgentInstallFact,
          progress: feedback.progress,
        });
        const installed = await assertFirst.requestEffect(Effect.result(installEffect));
        if (Result.isFailure(installed)) throw installed.failure;
        if (
          preparedBeforeCache?.agentDerived === true &&
          !(
            materializedCase?.beforeCache._tag === "RunPrepared" &&
            materializedCase.beforeCache.start._tag === "FellBackToBase"
          )
        ) {
          for (const result of installed.success) {
            if (result.outcome === "hit")
              feedback.progress({
                message: `agent.install hit; agent=${result.identity.agent}; source=agent-derived-snapshot`,
              });
          }
        }
      }

      // 作者准备与 Agent install 都不属于 Agent diff；Runner 在这些
      // 基础设施活动完成后建立统一的 Agent 可归因起点。
      enterPhase("workspace.baseline");
      ledger = await createChangeLedger(sandbox, {
        include: [...(run.diff?.include ?? []), ...(evalDef.diff?.include ?? [])],
        ignore: [...(run.diff?.ignore ?? []), ...(evalDef.diff?.ignore ?? [])],
        retainResetState: run.sandboxReuse === true,
      });
      registerLedger(ledger);
    }

    if (!usesSandbox) {
      for (const lifecycle of evalPluginLifecycles) {
        activatedEvalPlugins += 1;
        if (lifecycle.setup !== undefined) {
          await (lifecycle.setup as (context: AttemptPluginContext) => void | Promise<void>)(evalPluginContext);
        }
      }
    }

    // agent 自己的 lifecycle:装 CLI、写 config(每个沙箱一次,不在每轮 send 里)。
    // 时点在此走到(未声明 setup 也算)——agent.after 据此触发；声明了 setup 时以 before 真正开始为准，
    // 中断使 before 未被调用则不执行 after。
    if (!agent.before) agentSetupReached = true;
    if (agent.before) {
      enterPhase("agent.setup");
      log(`agent setup (install CLI / write config)...`);
      const context = {
        ...sandboxAttemptCtx,
        reportInstallation: (manifest: AgentInstallationManifest) => {
          agentInstallation = manifest;
        },
      };
      const returned: unknown = await assertFirst.requestEffect(
        withAgentCallbackContext(context, (callbackContext) => {
          agentSetupReached = true;
          return agentBeforeEffect(agent, sandbox, callbackContext) ?? Effect.void;
        }),
      );
      if (typeof returned === "function") {
        throw new Error(
          `${`Agent.setup (${agent.name})`} returned a function. setup does not carry cleanup and the returned value will not be executed — put the cleanup in the paired teardown of the same layer (${"Agent.teardown"}); see the experiments tutorial on docs-site or docs/runner.md.
`.trimEnd(),
        );
      }
    }

    if (agent.kind === "direct" && agent.create !== undefined) {
      enterPhase("agent.setup");
      log(`creating Agent ${agent.name}...`);
      let acceptingCreateCleanup = true;
      const createContext: import("../agents/types.ts").DirectAgentCreateContext = bindAttemptResources(
        {
          ...attemptCtx,
          onCleanup: (fn) => {
            if (!acceptingCreateCleanup || signal.aborted) {
              throw new Error("Agent create() onCleanup() registration is closed");
            }
            if (typeof fn !== "function") {
              throw new TypeError("Agent create() onCleanup() requires a function");
            }
            res.registerAgentCleanup(fn, `agent:${agent.name} create()`);
          },
        },
        attemptResources,
      );
      try {
        const created: unknown = await assertFirst.requestEffect(
          withAgentCallbackContext(createContext, (callbackContext) =>
            authorCallbackEffect(() =>
              withLoaderExecutionPhase("Adapter create", () => agent.create!(callbackContext)),
            ),
          ),
        );
        assertPlainDirectAgentApp(created);
        agentApp = created;
      } finally {
        acceptingCreateCleanup = false;
      }
    }

    // OTLP 导出配置(file-based,如 codex 的 config.toml [otel] 块):与 setup 分开,
    // 在主配置写完后追加。仅当 tracing 开 + 有 endpoint 时调一次(env-based 的不实现 configure)。
    if (telemetry?.endpoint && agent.kind === "sandbox" && agent.tracing?.configure) {
      enterPhase("telemetry.configure");
      log(`agent tracing (write OTEL export config)...`);
      try {
        await agent.tracing.configure(sandbox, sandboxAttemptCtx);
      } catch (configureError) {
        if (isBodyInterrupted(signal, parentSignal, isDeadlineTimedOut())) throw configureError;
        feedback.diagnostic({
          code: "telemetry-configure-failed",
          level: "warning",
          message: `telemetry configure failed; continuing without OTLP trace: ${firstLine(formatThrown(configureError))}`,
          data: evidenceDiagnosticData(
            "configure",
            configureError,
            a.plan._tag === "Sandbox" ? a.plan.providerPlan.provider : undefined,
          ),
        });
      }
    }

    // 构造 t,跑 test
    enterPhase("eval.run");
    log("running eval...");
    let evalSendOrdinal = 0;
    const moduleProjection = evalModules(evalDef);
    const transferPlans =
      moduleProjection?.unresolved.length === 0
        ? moduleProjection.modules
            .filter((fact) => fact.path === evalDef.sourcePath)
            .flatMap((fact) =>
              (fact.managedInputs ?? []).flatMap((input) => (input.transfer === undefined ? [] : [input.transfer])),
            )
        : undefined;
    const evalSandbox = createEvalSandboxView(sandbox, evalDef.baseDir, {
      ownerRoot: moduleProjection?.root ?? sourceRegistry.root,
      plans: usesSandbox && transferPlans !== undefined && transferPlans.length > 0 ? transferPlans : undefined,
      sendOrdinal: () => evalSendOrdinal,
    });
    // Attempt-local workspace access collector: starts right before eval.run (after prepare)
    // and seals right after Agent teardown (before post-run assertions).
    let workspaceAccessCollector: WorkspaceAccessCollectorSession | undefined;
    let initialWorkspaceAccessSeal: WorkspaceAccessCollectorSeal | undefined;
    let agentRuntimeSandbox: Sandbox | undefined;
    if (usesSandbox && evalDef.workspaceAccess !== undefined) {
      const capability = sandboxWorkspaceAccessCapability(rawSandbox);
      if (capability._tag === "Supported") {
        try {
          workspaceAccessCollector = await capability.value({
            attemptId: `${run.experimentId}/${evalDef.id}#${attempt}`,
            workdir: rawSandbox.workdir,
            sandbox: rawSandbox,
          });
          if (workspaceAccessCollector.agentSandbox !== undefined) {
            agentRuntimeSandbox = withCommandTiming(
              workspaceAccessCollector.agentSandbox,
              recorder,
              getPhase,
              commands,
              sensitiveValues,
              commandValues,
              res.deadlineAt,
              observabilityRuntime,
              signal,
              res.backgroundCommands,
              res.backgroundSandbox,
            );
          }
        } catch {
          initialWorkspaceAccessSeal = {
            collection: { state: "unavailable", reason: "collector-start-failed" },
          };
        }
      } else {
        initialWorkspaceAccessSeal = {
          collection: { state: "unavailable", reason: "provider-unsupported" },
        };
      }
    }
    const redactEvidenceText = createSensitiveTextRedactor(sensitiveValues);
    const redactEvaluationText = createSensitiveTextRedactor(commandValues);
    const { context, state } = createAssertFirstEvalContext({
      interactions: { recorder: interactions, baseDir: evalDef.baseDir },
      onCleanup: onTestCleanup,
      captureSimulatedUser: res.captureSimulatedUser,
      deadlineAt: res.deadlineAt,
      agent,
      ...(agentApp === undefined ? {} : { agentApp }),
      sandbox: evalSandbox.sandbox,
      ...(agentRuntimeSandbox === undefined ? {} : { agentSandbox: agentRuntimeSandbox }),
      ...(evalDef.workspaceAccess === undefined ? {} : { workspaceAccessRequirement: evalDef.workspaceAccess }),
      evalId: evalDef.id,
      attempt: { id: evalDef.id, index: attempt },
      evalGroup:
        evalDef.evalGroup === undefined
          ? undefined
          : {
              id: evalDef.evalGroup.id,
              definitionHash: evalDef.evalGroup.definitionHash,
            },
      model: run.model,
      reasoningEffort: run.reasoningEffort,
      judgeUsage: res.judgeUsage,
      judgePromptCache: res.judgePromptCache,
      judgeTiming: recorder,
      sensitiveValues,
      credentials: res.credentials,
      redactEvidenceText,
      // maxCost 断言的估算价目表;与 observed usage.costUSD 互不兜底。
      pricing: config.pricing,
      flags: run.flags,
      experimentId: run.experimentId,
      judge: a.judge,
      executeStop: assertFirst.requestAssertion,
      // Public author send/respond keep their Promise surface, but their
      // complete Effect graph is executed only by this Attempt-owned bridge.
      requestEffect: assertFirst.requestEffect,
      signal,
      log,
      telemetry,
      otel,
      pullTelemetry: traceSource !== undefined,
      feedback,
      concurrencySlot,
      sourceRegistry,
      resources: attemptResources,
      nextSourceOrder: sourceCapture.nextSourceOrder,
      // Pass / Score share the same Assert-first entry runtime. Their
      // independent folds are both derived only after this Attempt seals.
      evaluationKind: evalDef.evaluationKind ?? "pass",
      // send 窗口钩子:进入前落 eval 归因、返回后落 agent 归因(见 ledger.ts)。
      ledgerHooks:
        ledger || workspaceAccessCollector
          ? {
              beforeSend: async (label) => {
                if (ledger) await ledger.commitEvalWindow(label);
                if (workspaceAccessCollector?.beginAgentWindow) {
                  await workspaceAccessCollector.beginAgentWindow();
                }
              },
              afterSend: async (label) => {
                if (workspaceAccessCollector?.endAgentWindow) {
                  await workspaceAccessCollector.endAgentWindow();
                }
                if (ledger) await ledger.commitAgentWindow(label);
              },
            }
          : undefined,
      onSendActive: (active) => {
        if (active) evalSendOrdinal++;
        setSendActive(active);
      },
      elapsedMs: recorder.offsetNow,
      timingNow: recorder.offsetNow,
      // 每次 send 一个 turn 节点:本地单调时钟测得的端到端包络 + 与 diff/source 共用的
      // session/turn 身份 token;
      // OTel 接入时再带 traceId,trace.json 的 spans 由消费方按它临时挂到 turn 下。usage 有记录
      // 才带(show `--execution`/`--timing` 的 turn 头行读 TimingNode.usage,见 docs/feature/
      // results/architecture.md「result.json」TimingNode.usage)。
      onTurn: Object.assign(
        (info: Parameters<NonNullable<SessionDeps["onTurn"]>>[0]) => {
          captureRunnerPhysicalConversationTurn({
            runtime: observabilityRuntime,
            turnId: info.turnId,
            outcome: info.outcome,
            observed: info.observed,
            adapterStatus: info.adapterStatus,
            evidenceCoverage: info.evidenceCoverage,
          });
          if (info.usage !== undefined) {
            captureRunnerTurnUsage(observabilityRuntime, info.turnId, info.usage);
          }
          return recorder.child(
            turnActivity({
              label: info.label,
              startOffsetMs: info.startOffsetMs,
              durationMs: info.durationMs,
              failed: info.outcome !== "completed",
              sessionIndex: info.sessionIndex,
              turnIndex: info.turnIndex,
              turnId: info.turnId,
              traceId: info.trace.attribution === "none" ? undefined : info.trace.traceId,
              traceAttribution: info.trace.attribution,
              usage: info.usage,
            }),
          );
        },
        {
          normalizeObservedText: redactEvidenceText,
          normalizeEvaluationText: () =>
            sensitiveValues.size === commandValues.size ? redactEvidenceText : redactEvaluationText,
          onStart: (info: Parameters<NonNullable<NonNullable<SessionDeps["onTurn"]>["onStart"]>>[0]) => {
            beginRunnerPhysicalConversationTurn(observabilityRuntime, info.turnId, info.sessionScopeId);
            sourceCapture.onTurnStart(info);
          },
        },
      ),
    });
    const evalContext =
      agentApp === undefined
        ? context
        : bindDirectAgentEvalContext(context, agentApp, () =>
            interactions.block({ code: "state-shared-with-agent", detail: "business-object" }),
          );
    sourceCapture.attachAssertions(state.assertions);
    // 登记回外层:超时中断后由 onTimeout 直接读这两个句柄组装 events/usage(见
    // registerEvidence 注释、docs/runner.md「超时:双层保护」超时不丢证据)。
    registerEvidence(
      () => state.manager.allEvents,
      () => state.manager.usage,
      () => state.manager.retryAttempts,
    );
    assertionState = state;
    attachAssertionsAgentJudgeSandbox(
      state.assertions,
      usesSandbox ? rawSandbox : undefined,
      Boolean(run.sandboxReuse || evalDef.evalGroup || run.sharedState),
      recordAgentJudge(interactions),
    );
    registerAssertions(state.assertions, state);

    let error: AttemptError | undefined;
    let skipReason: string | undefined;
    try {
      await assertFirst.requestEffect(assertFirst.offerContext(evalContext));
      const author = await assertFirst.requestEffect(assertFirst.awaitAuthor());
      if (author._tag === "failed") throw author.error;
      if (author._tag === "defect") throw author.cause;
      evalSandbox.complete();
    } catch (e) {
      if (e instanceof EvalSkipped) {
        skipReason = e.reason;
      } else {
        // eval 脚本(比如引用了已改名/删掉的 API)抛出的 TypeError:message 是一层原因,完整 stack
        // 单独进 `error.stack`,niceeval view 展开时才看得到 eval 文件的 file:line。
        // 作者从 test(t) 体内抛的 ExperimentFatalError / EvalFatalError 也走这条分支。
        declareFailure(getPhase() ?? "eval.run", e);
        error = errorFromThrown(e, getPhase(), res.attemptTimeout);
      }
    }

    await assertFirst.requestEffect(res.closeBackgroundCommands);
    await state.closeSimulatedUsers();
    if (error === undefined && state.simulatedUserFailure !== undefined) {
      declareFailure("eval.run", state.simulatedUserFailure);
      error = errorFromThrown(state.simulatedUserFailure, "eval.run");
    }
    if (usesSandbox && evalDef.workspaceAccess !== undefined) {
      let sealedWorkspaceAccess: WorkspaceAccessCollectorSeal;
      if (workspaceAccessCollector !== undefined) {
        try {
          const rawSealed = await workspaceAccessCollector.seal();
          sealedWorkspaceAccess = {
            collection: validateWorkspaceAccessCollection(rawSealed.collection, "workspace access seal"),
            ...(rawSealed.pathEscape === undefined ? {} : { pathEscape: rawSealed.pathEscape }),
          };
        } catch {
          sealedWorkspaceAccess = {
            collection: { state: "unavailable", reason: "producer-interrupted-before-first-operation" },
          };
        }
      } else {
        sealedWorkspaceAccess = initialWorkspaceAccessSeal ?? {
          collection: { state: "unavailable", reason: "provider-unsupported" },
        };
      }
      state.late.workspaceAccess = sealedWorkspaceAccess.collection;
      blockIncompleteWorkspaceAccess(interactions, evalDef.workspaceAccess.collection, sealedWorkspaceAccess);
      if (!skipReason && sealedWorkspaceAccess.pathEscape !== undefined) {
        const escapeMessage =
          "An attributed Agent workspace access operation resolved outside the canonical workspace root.";
        if (error === undefined) {
          declareFailure("eval.run", new Error(escapeMessage));
          error = {
            code: "workspace-access.path-escape",
            message: escapeMessage,
            origin: attemptOrigin("eval.run"),
          };
        }
      } else if (
        !skipReason &&
        evalDef.workspaceAccess.collection === "required" &&
        sealedWorkspaceAccess.collection.state !== "complete"
      ) {
        const incompleteMessage = "Required workspace access evidence is incomplete because collection ended early.";
        if (error === undefined) {
          declareFailure("eval.run", new Error(incompleteMessage));
          error = {
            code: "workspace-access.collection-incomplete",
            message: incompleteMessage,
            origin: attemptOrigin("eval.run"),
          };
        }
      }
    }
    if (skipReason) log(`skip: ${redactSensitiveText(skipReason, sensitiveValues)}`);

    // 采 agent 归因增量(workspace.diff 阶段:从分类账折叠逐窗口 delta)。Direct Agent 没有 workspace。
    if (!skipReason && usesSandbox) enterPhase("workspace.diff");
    let diffWindows: DiffArtifact = [];
    let diffArtifactAvailable = true;
    let diffExportAvailable = true;
    const captureFailure = state.manager.ledgerCaptureFailure;
    if (captureFailure !== undefined) {
      // `afterSend` is intentionally non-fatal to the completed agent Turn,
      // but its missing checkpoint makes every later workspace document
      // incomplete. Do not export the surviving prefix as a complete diff.
      diffArtifactAvailable = false;
      feedback.diagnostic({
        code: "workspace-diff-unavailable",
        level: "warning",
        message: `workspace diff capture failed after ${captureFailure.label}; treating the diff as unavailable: ${firstLine(formatThrown(captureFailure.error))}`,
        data: evidenceDiagnosticData(
          "capture",
          captureFailure.error,
          a.plan._tag === "Sandbox" ? a.plan.providerPlan.provider : undefined,
        ),
      });
    }
    if (usesSandbox && ledger) {
      const startedAt = recorder.offsetNow();
      const operation = recorder.child(
        workspaceDiffExportActivity({
          label: "export workspace diff",
          startOffsetMs: startedAt,
          durationMs: 0,
          failed: false,
        }),
      );
      if (operation) recorder.pushParent(operation);
      try {
        diffWindows = await ledger.exportWindows();
        if (operation) {
          const files = new Set(diffWindows.flatMap((window) => Object.keys(window.changes))).size;
          operation.label = `export workspace diff · ${diffWindows.length} windows · ${files} files`;
        }
      } catch (diffError) {
        if (operation) operation.failed = true;
        if (isBodyInterrupted(signal, parentSignal, isDeadlineTimedOut())) throw diffError;
        if (diffError instanceof LedgerExportError) diffWindows = diffError.windows;
        diffArtifactAvailable = false;
        diffExportAvailable = false;
        feedback.diagnostic({
          code: "workspace-diff-unavailable",
          level: "warning",
          message: `workspace diff export failed; continuing with command/event evidence: ${firstLine(formatThrown(diffError))}`,
          data: evidenceDiagnosticData(
            "exportWindows",
            diffError,
            a.plan._tag === "Sandbox" ? a.plan.providerPlan.provider : undefined,
          ),
        });
      } finally {
        if (operation) {
          operation.durationMs = Math.max(0, recorder.offsetNow() - startedAt);
          recorder.popParent();
        }
      }
    }
    const diff = deriveDiffData(diffWindows);
    let workspaceDiff: AgentWorkspaceDiff | undefined;
    if (usesSandbox && ledger) {
      let document: AgentWorkspaceDiff | undefined;
      const hasExportedWindows = diffExportAvailable || diffWindows.length > 0;
      if (hasExportedWindows) {
        try {
          document = createAgentWorkspaceDiff({
            windows: diffWindows,
            policy: ledger.attribution,
          });
        } catch (diffError) {
          diffArtifactAvailable = false;
          feedback.diagnostic({
            code: "workspace-diff-unavailable",
            level: "warning",
            message: `workspace diff freeze failed; continuing with command/event evidence: ${firstLine(formatThrown(diffError))}`,
            data: evidenceDiagnosticData(
              "freeze",
              diffError,
              a.plan._tag === "Sandbox" ? a.plan.providerPlan.provider : undefined,
            ),
          });
        }
      }

      const limitations = [
        ...(captureFailure === undefined
          ? []
          : [
              {
                code: "capture-failed" as const,
                stage: "checkpoint" as const,
                atWindowId: captureFailure.label,
              },
            ]),
        ...(!diffExportAvailable
          ? [
              {
                code: "capture-failed" as const,
                stage: "export" as const,
                atWindowId: null,
              },
            ]
          : []),
      ];
      if (document === undefined) {
        const capture = createEmptyFileChangesCapture({
          policy: ledger.attribution,
          limitations: [
            ...limitations,
            ...(hasExportedWindows
              ? [
                  {
                    code: "capture-failed" as const,
                    stage: "normalize" as const,
                    atWindowId: null,
                  },
                ]
              : []),
          ],
        });
        assertFileChangesCaptureRecordable(capture);
        retainFileChangesCapture(capture);
      } else {
        const capture = createFileChangesCapture({ document, limitations });
        assertFileChangesCaptureRecordable(capture);
        retainFileChangesCapture(capture);
      }
      // A malformed family payload or its blob closure is a producer defect,
      // not a collector limitation. Keep this outside the collector catches.

      if (!skipReason && diffArtifactAvailable && captureFailure === undefined && document !== undefined) {
        state.late.diff = {
          state: "available" as const,
          document,
        };
        workspaceDiff = document;
      } else {
        state.late.diff = {
          state: "unavailable" as const,
          reason: "producer-failed" as const,
        };
      }
    } else {
      state.late.diff = {
        state: "unavailable" as const,
        reason: usesSandbox ? ("producer-failed" as const) : ("sandbox-unavailable" as const),
      };
    }
    if (!skipReason && usesSandbox && diffArtifactAvailable) {
      const files = Object.values(diff.files);
      log(
        `captured diff: ${files.filter((f) => f.net !== "deleted").length} changed / ${files.filter((f) => f.net === "deleted").length} deleted`,
      );
    }

    const scripts: globalThis.Record<string, ScriptResult> = {};
    state.late.scripts = scripts;

    // Runtime observations remain available to trace/cost projection. Assertion
    // authoring itself has already been captured as sealed-entry registrations.
    const events = state.manager.allEvents;
    const usage = state.manager.usage;
    const facts = deriveRunFacts(events);
    if (!skipReason) enterPhase("assertions.evaluate");
    let sealedAssertions: SealedAttemptAssertions;
    try {
      sealedAssertions = await assertFirst.requestEffect(
        assertFirst.requestSeal({
          runtime: state.assertions,
          options: {
            execution: error === undefined ? "completed" : "errored",
            explicitlySkipped: skipReason !== undefined,
            interrupted: false,
            redactOperandText: assertionOperandRedactor(sensitiveValues),
          },
          workspaceDiff,
        }),
      );
    } finally {
      state.manager.releaseObservedEvaluationSegments();
    }
    const verdict = sealedAssertions.verdict.state;
    cleanupVerdict = verdict;

    // 收 OTLP trace:给最后一批导出留点落地时间,再 collect(空则不挂)。
    // codex 的 OTLP 把内部 Rust tracing 全导出来(handle_responses / append_items … 上万条);
    // 先经每个 Agent 的 mapper 归一到 canonical GenAI semconv，再保存所有收集到的 span。
    let trace: TraceSpan[] | undefined;
    if (receiver || otel || traceSource) {
      enterPhase("telemetry.collect");
      try {
        const { manager } = state;
        const windows = manager.otelTurnWindows;
        const shared =
          otel === undefined || (manager.otelTraceIds.size === 0 && windows.length === 0)
            ? undefined
            : {
                receiver: otel.receiver,
                disconnectedRequestsAtStart: manager.otelDisconnectedRequestsAtStart,
                turnSettleExpired: manager.otelTurnSettleExpired,
                read: () => {
                  const late = otel.sweep(manager.otelTraceIds, windows);
                  const known = late.filter((span) => manager.otelTraceIds.has(span.traceId));
                  const deferred = manager.attributeDeferredOtel(late);
                  const spansById = new Map<string, TraceSpan>();
                  for (const span of manager.otelSpans) {
                    if (!spansById.has(span.spanId)) spansById.set(span.spanId, span);
                  }
                  const earlierSpanCount = spansById.size;
                  for (const span of [...known, ...deferred]) {
                    if (!spansById.has(span.spanId)) spansById.set(span.spanId, span);
                  }
                  return { spans: [...spansById.values()], lateSpanCount: spansById.size - earlierSpanCount };
                },
              };
        const pull =
          traceSource === undefined
            ? undefined
            : {
                source: traceSource,
                requests: manager.otelPullRequests,
                onTraceCollected: (traceId: string, collectedSpans: readonly TraceSpan[]) => {
                  manager.attributePulledOtel(traceId, collectedSpans.length);
                },
              };
        const collected = await assertFirst.requestEffect(
          Effect.raceFirst(
            collectAttemptTelemetry({
              ...(receiver === undefined ? {} : { receiver: receiver }),
              ...(shared === undefined ? {} : { shared: shared }),
              ...(pull === undefined ? {} : { pull: pull }),
              initialSpans: state.manager.otelSpans,
              map: agent.spanMapper ?? mapGenericSpans,
              toolCalls: facts.toolCalls,
              recorder,
              diagnostic: feedback.diagnostic,
            }),
            interruptOnAbort(signal),
          ),
        );
        trace = collected.trace;
        await res.recordTelemetryTrace(collected.trace, collected.limitations);
      } catch (collectError) {
        if (isBodyInterrupted(signal, parentSignal, isDeadlineTimedOut())) throw collectError;
        feedback.diagnostic({
          code: "telemetry-collect-failed",
          level: "warning",
          message: `telemetry collect failed; retaining the existing verdict: ${firstLine(formatThrown(collectError))}`,
          data: evidenceDiagnosticData("collect", collectError),
        });
      }
    }

    // 主链到 telemetry.collect 为止。必须在 Effect Sample release 之前显式封口；否则最后一个
    // 主链 phase 会一直开到 sandbox.stop 完成，既把收尾时间重复算进主链，也会让 phases
    // 主链合计大于 durationMs。Sample finalizer 只负责另记 sandbox.stop / sandbox.suspend。
    recorder.closeCurrent();
    const durationMs = recorder.offsetNow();
    const o11y = buildO11ySummary(events);
    // 一次计算同时产生 Runner outcome 金额与待原子发布的 sealed pricing receipt；SQLite
    // Attempt Cost attachment 是 observed / estimated 原始成本事实的唯一持久 owner。
    const estimate = pricingEstimate(run.model, usage, config.pricing);
    const estimatedCostUSD = estimate.state === "available" ? estimate.receipt.amountUSD : undefined;
    const pricingEstimateReceipt = estimate.state === "available" ? estimate.receipt : undefined;

    // Assert-first entries carry no legacy source graph. Session events and the
    // captured entry module still provide the stable source artifact surface.
    const sources = await collectSources(evalDef.source, sourceRegistry);
    const scoreProjection = scoreResultFromSealedAssertions(sealedAssertions, error, skipReason);

    const experiment = experimentRunInfo(run, a.plan, a.sandboxPlansByEval, config, a.judge);
    const value: EvalResult = bindPricingEstimateReceipt(
      {
        id: evalDef.id,
        ...(evalDef.description === undefined ? {} : { description: evalDef.description }),
        experimentId: run.experimentId,
        ...(experiment === undefined ? {} : { experiment }),
        adapter: adapterIdentity(run.adapter),
        ...(run.model === undefined ? {} : { model: run.model }),
        verdict,
        fingerprint: a.fingerprint,
        evaluationAlgorithm: EVALUATION_ALGORITHM,
        configHash: a.configHash,
        attempt,
        startedAt: new Date(t0).toISOString(),
        durationMs,
        failedAssertions: [],
        ...scoreProjection,
        evaluationKind: evalDef.evaluationKind ?? "pass",
        ...(state.manager.retryAttempts.length > 0 ? { retryAttempts: state.manager.retryAttempts } : {}),
        ...(usage === undefined ? {} : { usage }),
        ...(estimatedCostUSD === undefined ? {} : { estimatedCostUSD }),
        ...(error === undefined ? {} : { error }),
        ...(skipReason === undefined ? {} : { skipReason }),
        ...(events === undefined ? {} : { events }),
        ...(sources === undefined ? {} : { sources }),
        ...(o11y === undefined ? {} : { o11y }),
        ...(trace === undefined ? {} : { trace }),
        ...(agentInstallation === undefined ? {} : { agentInstallation }),
        ...(diffArtifactAvailable ? { diff: diffWindows } : {}),
        evidenceCoverage: state.manager.evidenceCoverage,
        // sandbox 归属不在这里拼:它是租借时刻就定死的调度事实,由 runAttemptEffect 统一挂到
        // 每一条出口结果上(含 setup 失败与超时),见那边的 `sandboxFacts`。
      },
      pricingEstimateReceipt,
    );
    return value;
  } catch (e) {
    cleanupVerdict = "errored";
    // telemetry / diff 等 supplemental 路径显式保留 AbortSignal 语义；不要把用户中断
    // 降成 AttemptError 或 warning。外层 Effect 会负责中止并运行 release/finalizer。
    if (isBodyInterrupted(signal, parentSignal, isDeadlineTimedOut())) throw e;
    await assertFirst.requestEffect(res.closeBackgroundCommands);
    recorder.failCurrent();
    // SandboxLayer command / agent.before / 评分链路抛出的终局失败:同样先读空间轴回执,
    // 再折成纯数据 AttemptError(顺序不可换,见 declareFailure)。
    declareFailure(getPhase() ?? "eval.run", e);
    const error = errorFromThrown(e, getPhase(), res.attemptTimeout);
    // If setup failed before Context construction, release the outer Effect
    // boundary instead of leaving it waiting for a Context that cannot exist.
    await assertFirst.requestEffect(assertFirst.failBeforeContext(e));
    let sealed: SealedAttemptAssertions | undefined;
    if (assertionState !== undefined) {
      if (assertionState.late.diff.state === "pending") {
        assertionState.late.diff = {
          state: "unavailable" as const,
          reason: "producer-failed" as const,
        };
      }
      try {
        sealed = await assertFirst.requestEffect(
          assertFirst.requestSeal({
            runtime: assertionState.assertions,
            options: {
              execution: "errored",
              explicitlySkipped: false,
              interrupted: false,
              redactOperandText: assertionOperandRedactor(sensitiveValues),
            },
            workspaceDiff: undefined,
          }),
        );
      } catch {
        // The outer Effect branch owns attachment/seal failures. Keep this
        // fallback as an execution error without inventing another runtime.
      }
    }
    function failedResultProjection() {
      if (sealed !== undefined) return scoreResultFromSealedAssertions(sealed, error);
      if (evalDef.evaluationKind === "score") return { scoreResult: scoreFactOutcomeForAttemptError(error) };
      return {};
    }
    const value: EvalResult = {
      ...base,
      durationMs: recorder.offsetNow(),
      error,
      ...failedResultProjection(),
      ...(agentInstallation !== undefined ? { agentInstallation } : {}),
    };
    return value;
  } finally {
    // 收尾段一律在 finally 跑(主链成败都执行),不改判定,各自兜错(diagnostic)、各自计时
    // (不计入 durationMs 口径,见 docs/feature/record/architecture.md)。执行序与 LifecyclePhase
    // 闭集声明一致:agent.after → sandbox.cleanup;各段可独立标 failed。
    // 沙箱 stop / 接收器 close 不在这里 —— 由 runAttemptEffect 的 Sample 在本函数返回后回收,
    // 并经 finalizer 计成 sandbox.stop。没有对应 teardown/cleanup 的段直接跳过，不产生空阶段。
    if (assertFirst.beginCleanup()) {
      try {
        await assertFirst.requestCleanup(res.pauseBeforeCleanup(cleanupVerdict));
        if (agentSetupReached && agent.after) {
          enterPhase("agent.teardown");
          await recorder
            .measureClosing("agent.teardown", async () => {
              try {
                const context = {
                  ...sandboxAttemptCtx,
                  ...(agent.kind === "direct" && agent.create !== undefined ? { app: agentApp } : {}),
                  signal,
                };
                await assertFirst.requestCleanup(
                  withCleanupTimeout(
                    withAgentCallbackContext(
                      context,
                      (callbackContext) => agentAfterEffect(agent, sandbox, callbackContext) ?? Effect.void,
                      { inheritAttemptSignal: false },
                    ),
                  ),
                );
              } catch (e) {
                declareFailure("agent.teardown", e);
                diagnostics.push(teardownDiagnostic("agent.teardown", e));
                throw e;
              }
            })
            .catch(() => {});
        }
        try {
          await assertFirst.requestCleanup(
            cleanupCallback((cleanupSignal) => attemptResources.releaseAll(cleanupSignal)),
          );
        } catch (error) {
          reportAttemptResourceReleaseFailure(error);
        }
        for (const lifecycle of evalPluginLifecycles.slice(0, activatedEvalPlugins).reverse()) {
          if (lifecycle.teardown === undefined) continue;
          try {
            await assertFirst.requestCleanup(
              cleanupCallback((signal) =>
                (lifecycle.teardown as (context: AttemptPluginContext) => void | Promise<void>)({
                  ...evalPluginContext,
                  signal,
                }),
              ),
            );
          } catch (error) {
            feedback.diagnostic({
              code: "plugin-lifecycle-teardown-failed",
              level: "warning",
              message: error instanceof Error ? error.message : String(error),
            });
          }
        }
      } finally {
        assertFirst.completeCleanup();
      }
    }
    // Agent / Eval Plugin teardown 留在 Promise author 边界的同一 ordered cleanup；
    // 作者 Sandbox cleanup / Provider Case 仍由外层 Effect Scope finalizer 接管。
  }
}

/** 把一次 teardown / cleanup 失败折成一条 `DiagnosticRecord`(warning,不改判定)。message 取一层
 *  摘要(含 AggregateError 子错误),完整 stack 不塞进单 attempt 诊断 —— 诊断是「顺带发生的清理
 *  问题」,不是 attempt 的主因(主因在 verdict / error)。稳定 code `teardown-failed`。 */
function teardownDiagnostic(phase: LifecyclePhase, e: unknown): DiagnosticRecord {
  return {
    code: "teardown-failed",
    level: "warning",
    detail: describeError(e).message,
    origin: attemptOrigin(phase),
  };
}

/** telemetry / diff 等 supplemental 采集失败不能吞掉 Attempt 自己的中断。 */
function isAttemptAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/**
 * The legacy body treated rejected author and SDK promises as defects. Keep
 * that result channel while giving every Promise a named Effect boundary
 * and its cancellation signal.
 */
function tryPromiseAsDefect<Value>(run: (signal: AbortSignal) => PromiseLike<Value>): Effect.Effect<Value> {
  return Effect.tryPromise({
    try: run,
    catch: (error) => error,
  }).pipe(Effect.orDie);
}

/**
 * This named `Effect.tryPromise` bridge aborts its callback signal for every
 * fiber interruption while preserving the legacy defect channel for rejected
 * setup/body promises. A timeout uses that same path only after `timeoutTo`
 * has synchronously set its winner bit, so only the unmarked case is an
 * external fiber cancellation.
 */
function isBodyInterrupted(
  signal: AbortSignal,
  parentSignal: AbortSignal | undefined,
  deadlineTimedOut: boolean,
): boolean {
  return isAttemptAborted(parentSignal) || (signal.aborted && !deadlineTimedOut);
}

/** 诊断只保存有界结构化 cause，不把完整 SDK response 或 stack 灌进结果。 */
function evidenceDiagnosticData(
  operation: string,
  e: unknown,
  provider?: string,
): Readonly<globalThis.Record<string, JsonValue>> {
  const described = describeError(e);
  const bounded = (value: string): string => firstLine(value).slice(0, 500);
  const cause =
    described.cause === undefined
      ? undefined
      : {
          ...(described.cause.name !== undefined ? { name: described.cause.name } : {}),
          ...(described.cause.code !== undefined ? { code: described.cause.code } : {}),
          message: bounded(described.cause.message),
        };
  return {
    operation,
    ...(provider !== undefined ? { provider } : {}),
    error: bounded(described.message),
    ...(cause !== undefined ? { cause } : {}),
  };
}

/**
 * 不参加敏感值替换的 Attempt 元数据。它们是调度、缓存与引用身份，或作者源码的原样快照；
 * 改写会让 result 与 run/manifests 身份分叉。其余 EvalResult 字段一律视为运行期证据并在
 * Attempt 交给 reporter 前递归封口。新增 EvalResult 字段默认不能悄悄落进豁免表：下面的
 * `EvalResultRedactionUnclassifiedKey` 会迫使作者明确裁决它属于哪一侧。
 */
const EVAL_RESULT_REDACTION_EXEMPT_KEYS = [
  "id",
  "description",
  "experimentId",
  "experiment",
  "adapter",
  "model",
  "verdict",
  "fingerprint",
  "evaluationAlgorithm",
  "configHash",
  "attempt",
  "startedAt",
  "locator",
  "locatorRunId",
  "durationMs",
  "executionMs",
  "evaluationKind",
  "usage",
  "estimatedCostUSD",
  "sources",
  "sandbox",
  "artifactBase",
  "carriedAccepting",
  "acceptedFrom",
  "renamedFrom",
  "artifacts",
] as const satisfies readonly (keyof EvalResult)[];

const EVAL_RESULT_REDACTED_EVIDENCE_KEYS = [
  "failedAssertions",
  "scoreResult",
  "retryAttempts",
  "error",
  "diagnostics",
  "phases",
  "skipReason",
  "events",
  "o11y",
  "trace",
  "agentInstallation",
  "evidenceCoverage",
  "diff",
  "commands",
  "rawTranscript",
] as const satisfies readonly (keyof EvalResult)[];

type EvalResultRedactionUnclassifiedKey = Exclude<
  keyof EvalResult,
  (typeof EVAL_RESULT_REDACTION_EXEMPT_KEYS)[number] | (typeof EVAL_RESULT_REDACTED_EVIDENCE_KEYS)[number]
>;

/**
 * Attempt 的持久化证据封口。命令级元数据可能在较晚的 send/teardown 才登记，因此这里对
 * result.json、聚合 JSON/JUnit 与独立 artifact 会消费的全部运行期结构再做一次最终扫描，
 * 堵住“较早证据已写进内存、较晚才得知同一敏感值”的时序洞。源码与身份不是命令证据；
 * 任意自由文本里的未知 secret 仍必须由产生它的命令显式登记。
 */
function redactEvalResultEvidence(result: EvalResult, sensitiveValues: ReadonlySet<string>): EvalResult {
  if (sensitiveValues.size === 0) return result;
  // 编译期穷尽守卫：EvalResult 新增字段却没在上面两侧明确归类时，这里不再能赋值。
  const allFieldsClassified: EvalResultRedactionUnclassifiedKey extends never ? true : never = true;
  void allFieldsClassified;
  const redact = <Value>(value: Value): Value => redactSensitiveEvidence(value, sensitiveValues);
  const redactedEvidence = Object.fromEntries(
    EVAL_RESULT_REDACTED_EVIDENCE_KEYS.flatMap((key) => {
      const value = result[key];
      return value === undefined ? [] : [[key, redact(value)] as const];
    }),
  );
  return {
    ...result,
    ...redactedEvidence,
  };
}

/**
 * 命令时间树包装:四个公开 run* 方法的最外层调用各记一个 command 子节点
 * (有界脱敏摘要 + exitCode;env 值不进入时间树)。Proxy 拦截 checked 与 unchecked 两组方法,
 * provider 内部 `this.runCommand(...)` 转调不经过它——不形成重复节点。每条命令(成功与非零
 * 退出都算)额外把已按已知敏感值脱敏的 `CommandResult` 登记进 `commands` 累加器,登记发生在
 * 把结果交还调用方**之前**
 * (docs/feature/record/architecture.md「commandsjson」);登记不改变 `runCommand` 的
 * 返回/抛错语义,调用方可以处理非零退出并继续,证据仍保留。checked 方法抛出的
 * `SandboxCommandExitError` 自带 `CommandResult`,同样登记；没有结果的 transport 错误只落
 * 时间树 `failed` 标记，同时保留 manifest 和准确的非正常终态。
 */
function isCommandSpawnFailure(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const candidate = error as { readonly code?: unknown; readonly syscall?: unknown };
  return (
    (candidate.code === "ENOENT" || candidate.code === "EACCES") &&
    typeof candidate.syscall === "string" &&
    candidate.syscall.startsWith("spawn")
  );
}

function withCommandTiming(
  sandbox: Sandbox,
  recorder: TimingRecorder,
  getPhase: () => LifecyclePhase | undefined,
  commands: CommandExitEvidence[],
  sensitiveValues: Set<string>,
  commandValues: Set<string>,
  deadlineAt: number | undefined,
  observabilityRuntime: RunnerAttemptObservabilityRuntime,
  attemptSignal: AbortSignal,
  backgroundCommands: AttemptBackgroundCommands,
  backgroundSandbox: Sandbox,
): Sandbox {
  const retainAssertionEvidence = <T extends CommandResult>(result: T, display: string): T => {
    const exposed = { ...result, command: display };
    const tail = (value: string): string =>
      Buffer.from(redactSensitiveText(value, sensitiveValues), "utf8").subarray(-4_096).toString("utf8");
    registerCommandAssertionSnapshot(exposed, {
      command: display,
      exitCode: result.exitCode,
      ...(result.startError === undefined ? {} : { startError: tail(result.startError) }),
      stdout: tail(result.stdout),
      stderr: tail(result.stderr),
      stdoutOmittedBytes: Math.max(0, Buffer.byteLength(redactSensitiveText(result.stdout, sensitiveValues)) - 4_096),
      stderrOmittedBytes: Math.max(0, Buffer.byteLength(redactSensitiveText(result.stderr, sensitiveValues)) - 4_096),
    });
    return exposed;
  };
  const recordCommandExit = (
    node: TimingActivity | undefined,
    display: string,
    result: CommandResult,
    checked: boolean,
    phase: LifecyclePhase,
  ): CommandExitEvidence | undefined => {
    if (!node) return undefined;
    const evidence: CommandExitEvidence = {
      timingNodeId: node.id,
      phase,
      display,
      exitCode: result.exitCode,
      checked,
      stdout: redactSensitiveText(typeof result.stdout === "string" ? result.stdout : "", sensitiveValues),
      stderr: redactSensitiveText(typeof result.stderr === "string" ? result.stderr : "", sensitiveValues),
    };
    commands.push(evidence);
    return evidence;
  };
  type BackgroundTiming = {
    checked: boolean;
    node?: TimingActivity | undefined;
    exit?: CommandExitEvidence | undefined;
    capture?: RunnerCommandCaptureHandle | undefined;
  };

  const registerCommandValues = (options: CommandOptions | undefined): void => {
    const values = commandSensitiveValues(options);
    rememberSensitiveValues(commandValues, values);
    rememberSensitiveValues(sensitiveValues, values);
  };

  const wrap = async <T extends CommandResult>(
    cmd: string,
    args: readonly string[] | undefined,
    opts: CommandOptions | undefined,
    checked: boolean,
    invocationKind: "argv" | "shell",
    fn: () => Promise<T>,
    background?: BackgroundTiming,
  ): Promise<T> => {
    registerCommandValues(opts);
    const display = () => commandDisplay(cmd, args, sensitiveValues);
    const phase = getPhase() ?? "eval.run";
    // Register the command manifest capability before process launch. The
    // later result can only be attached through this opaque handle.
    const observabilityCommand = captureRunnerCommandStart({
      runtime: observabilityRuntime,
      phase,
      invocationKind,
      checked,
      command: cmd,
      args,
      options: opts,
    });
    const startOffsetMs = recorder.offsetNow();
    const wallStartedAt = Date.now();
    // 这条命令这次生效的线:显式 timeout 归命令自己那层,否则是 attempt deadline 在**命令开始
    // 这一刻**的剩余量——同一台沙箱上的第二条命令拿到的不是一整份上限。
    const limit = commandLimitAttribution(
      { timeoutMs: opts?.timeoutMs },
      { commandTimeoutMs: undefined, deadlineAt },
      wallStartedAt,
    );
    if (background !== undefined) {
      background.capture = observabilityCommand;
      background.node = recorder.child(
        commandNode({
          display: display(),
          startOffsetMs,
          durationMs: 0,
          checked: false,
          limit,
          exitCode: undefined,
          failed: false,
        }),
      );
    }
    const recordTiming = (terminal: Omit<TimingActivity, "id">): TimingActivity | undefined => {
      if (background === undefined) return recorder.child(terminal);
      if (background.node !== undefined) Object.assign(background.node, terminal);
      return background.node;
    };
    const recordExit = (node: TimingActivity | undefined, result: CommandResult, checked: boolean): void => {
      const evidence = recordCommandExit(
        node,
        display(),
        result,
        checked,
        background === undefined ? (getPhase() ?? phase) : phase,
      );
      if (background !== undefined) background.exit = evidence;
    };
    try {
      const result = await fn();
      checked ||= background?.checked === true;
      const exitCode = result.exitCode;
      const nonZero = exitCode !== 0;
      const node = recordTiming(
        commandNode({
          display: display(),
          startOffsetMs,
          durationMs: Math.max(0, recorder.offsetNow() - startOffsetMs),
          checked,
          limit,
          exitCode,
          failed: nonZero && checked,
        }),
      );
      if (typeof exitCode === "number") {
        recordExit(node, result, checked);
        captureRunnerCommandResult({
          handle: observabilityCommand,
          exitCode,
          stdout: result.stdout,
          stderr: result.stderr,
        });
      } else {
        captureRunnerCommandCaptureFailed(observabilityCommand);
      }
      // CommandResult.command:最外层公开调用恰好是「eval 实际跑了什么」的定义点,摘要
      // 与时间树节点同一份。记录边界是权威来源，provider 即使给过原始 command 也必须覆盖，
      // 不能让它从 CommandResult → assertion/error 旁路带出未脱敏文本。
      if (result !== null && typeof result === "object") {
        return retainAssertionEvidence(result, display());
      }
      return result;
    } catch (e) {
      checked ||= background?.checked === true;
      const commandResult = e instanceof SandboxCommandExitError ? e.result : undefined;
      const exitCode = commandResult?.exitCode;
      // 撞线失败的节点带 provider 实际执行的那条线(`SandboxCommandTimeoutError` 自带上限与
      // 「是不是显式声明」),不是这里事前算的那份——两者同源,但 provider 那份是真正掐断它的值。
      const hit =
        e instanceof SandboxCommandTimeoutError
          ? {
              source: e.explicit ? ("command-timeout" as const) : ("attempt-deadline" as const),
              limitMs: e.limitMs,
              timedOut: true as const,
            }
          : limit;
      const node = recordTiming(
        commandNode({
          display: display(),
          startOffsetMs,
          durationMs: Math.max(0, recorder.offsetNow() - startOffsetMs),
          checked,
          exitCode,
          failed: exitCode === undefined || (checked && exitCode !== 0),
          limit: hit,
        }),
      );
      if (commandResult !== undefined) {
        recordExit(node, commandResult, checked);
        captureRunnerCommandResult({
          handle: observabilityCommand,
          exitCode: commandResult.exitCode,
          stdout: commandResult.stdout,
          stderr: commandResult.stderr,
        });
      } else if (e instanceof SandboxCommandTimeoutError) {
        captureRunnerCommandTimeout(observabilityCommand);
      } else if (
        !(e instanceof SandboxCommandTerminationError) &&
        (attemptSignal.aborted || opts?.signal?.aborted === true)
      ) {
        // The provider call was already entered, so cancellation terminates
        // this registered command rather than claiming it never started.
        captureRunnerCommandInterrupted(observabilityCommand);
      } else {
        captureRunnerCommandCaptureFailed(
          observabilityCommand,
          isCommandSpawnFailure(e) ? "spawn-failed" : "transport-lost",
        );
      }
      if (
        background === undefined &&
        !checked &&
        isCommandSpawnFailure(e) &&
        !attemptSignal.aborted &&
        !opts?.signal?.aborted
      ) {
        return retainAssertionEvidence(
          {
            stdout: "",
            stderr: "",
            exitCode: -1,
            startError: redactSensitiveText(e instanceof Error ? e.message : String(e), sensitiveValues),
          } as T,
          display(),
        );
      }
      if (e instanceof SandboxCommandExitError && sensitiveValues.size > 0) {
        throw new SandboxCommandExitError(e.result, [...sensitiveValues]);
      }
      throw e;
    }
  };
  const start = async (
    command: string,
    args: readonly string[] | undefined,
    options: CommandOptions | undefined,
    invocationKind: "argv" | "shell",
    run: (opts: CommandOptions) => Promise<CommandResult>,
  ) => {
    registerCommandValues(options);
    const background: BackgroundTiming = { checked: false };
    return backgroundCommands.start({
      command: commandDisplay(command, args, sensitiveValues),
      diagnosticSensitiveValues: () => [...sensitiveValues],
      options,
      attemptSignal,
      onChecked: () => {
        background.checked = true;
        markRunnerCommandChecked(background.capture);
        if (background.exit !== undefined) background.exit.checked = true;
        if (background.node?.command !== undefined) {
          background.node.command.checked = true;
          if (background.node.command.exitCode !== undefined && background.node.command.exitCode !== 0) {
            background.node.failed = true;
          }
        }
      },
      run: (opts) =>
        wrap(
          command,
          args,
          opts,
          false,
          invocationKind,
          () => backgroundCommands.observe(() => run(opts), opts.signal),
          background,
        ),
    });
  };
  const timed = new Proxy(sandbox, {
    get(target, prop, receiver) {
      if (prop === "runCommand") {
        return (cmd: string, args?: readonly string[], opts?: CommandOptions) =>
          wrap(cmd, args, opts, false, "argv", () => target.runCommand(cmd, args, opts));
      }
      if (prop === "runShell") {
        return (script: string, opts?: CommandOptions) =>
          wrap(script, undefined, opts, false, "shell", () => target.runShell(script, opts));
      }
      if (prop === "runCommandOrThrow") {
        return (cmd: string, args?: readonly string[], opts?: CommandOptions) =>
          wrap(cmd, args, opts, true, "argv", () => target.runCommandOrThrow(cmd, args, opts));
      }
      if (prop === "runShellOrThrow") {
        return (script: string, opts?: CommandOptions) =>
          wrap(script, undefined, opts, true, "shell", () => target.runShellOrThrow(script, opts));
      }
      if (prop === "startCommand") {
        return (command: string, args?: readonly string[], opts?: CommandOptions) =>
          start(command, args, opts, "argv", (options) => backgroundSandbox.runCommand(command, args, options));
      }
      if (prop === "startShell") {
        return (script: string, opts?: CommandOptions) =>
          start(script, undefined, opts, "shell", (options) => backgroundSandbox.runShell(script, options));
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
  inheritSandboxCapabilities(sandbox, timed);
  return timed;
}

async function collectSources(evalSource: CapturedEvalSource, registry: SourceRegistry): Promise<SourceArtifact[]> {
  // The registry holds only discovery input plus bytes captured at the action
  // boundary. Deliberately never reread today's workspace to fill history.
  return registry.artifacts({ path: evalSource.path, content: evalSource.content, role: "entry" });
}

/** 解析后运行配置的穷尽投影(ExperimentRunInfo,见 docs/feature/record/architecture.md):
 *  agent/model 只在快照顶层,这里不复制;sandbox 只经 provider 的公开参数投影落盘。
 *  第二个参数收整份项目配置(而不是只收 sandbox):`sandbox` 与 `timeoutMs` 记录真正生效的
 *  run 级值；Judge 则连同 Eval 层逐字段解析并按 pair 落盘，使同一 Eval 的裁判 A/B 可回放。 */
export function experimentRunInfo(
  run: AgentRun,
  plan: Attempt["plan"],
  sandboxPlansByEval: globalThis.Record<string, import("../types.ts").JsonValue>,
  config?: Pick<Config, "timeoutMs">,
  judge?: ResolvedJudgeConfig,
): EvalResult["experiment"] {
  const runLevelTimeoutMs = run.timeoutMs ?? config?.timeoutMs;
  return {
    ...(run.models === undefined ? {} : { models: modelRolesToWire(run.models) }),
    ...(run.description !== undefined ? { description: run.description } : {}),
    ...(run.reasoningEffort !== undefined ? { reasoningEffort: run.reasoningEffort } : {}),
    ...(Object.keys(run.flags).length > 0 ? { flags: run.flags } : {}),
    ...(run.labels !== undefined && Object.keys(run.labels).length > 0 ? { labels: run.labels } : {}),
    ...(run.pluginBehavior === undefined ? {} : { plugins: run.pluginBehavior }),
    attempts: run.attempts,
    earlyExit: run.earlyExit,
    ...(runLevelTimeoutMs !== undefined ? { timeoutMs: runLevelTimeoutMs } : {}),
    ...(run.budget !== undefined ? { budget: run.budget } : {}),
    ...(run.maxConcurrency !== undefined ? { maxConcurrency: run.maxConcurrency } : {}),
    sandboxLayer: sandboxLayerIdentityFor(plan.pair, "experiment"),
    sandboxPlansByEval: { ...sandboxPlansByEval },
    ...(run.sandboxReuse ? { sandboxReuse: true } : {}),
    ...(run.diff === undefined ? {} : { diff: { include: [...run.diff.include], ignore: [...run.diff.ignore] } }),
    ...(run.sharedState === undefined ? {} : { sharedState: { key: run.sharedState.key } }),
    ...(judge
      ? {
          judgeRuntime: {
            provider: judge.provider,
            model: judge.model,
            baseUrl: judge.baseUrl,
            credential: { ...judge.credential },
            timeoutMs: judge.timeoutMs,
            maxResponseBytes: judge.maxResponseBytes,
            ...(judge.supportsImages === true ? { supportsImages: true } : {}),
            protocol: { ...judge.protocol },
          },
        }
      : {}),
    agentInstalls: [...agentInstallPlansForRun(run)],
  };
}
