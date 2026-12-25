// @concord-file
// @concord-implements docs/feature/replayable-grading/architecture.md#重放
import { Cause, Effect, Exit, Option } from "effect";
import type { SealedAttemptAssertions } from "../../assertions/api.ts";
import type { PriorJudgeResults } from "../../assertions/prior-judge-results.ts";
import { attachAssertionsAgentJudgeSandbox, isAssertionStop, unusedAssertionsError } from "../../assertions/runtime.ts";
import type { ResolvedJudgeConfig } from "../../assertions/types.ts";
import type { AgentWorkspaceDiff } from "../../assertions/workspace-diff.ts";
import { createAssertFirstEvalContext } from "../../context/assert-first.ts";
import { EvalSkipped } from "../../context/control-flow.ts";
import type { AttemptNotesCollector } from "../../context/notes.ts";
import type { RejectedSend, SealedSessionFacts } from "../../context/session.ts";
import type { SimulatedUserConversation } from "../../simulated-user/binding.ts";
import { createNiceEvalCredentials } from "../../credentials/index.ts";
import type { JudgePromptCache } from "../../judge/prompt-cache.ts";
import type { AgentUsageContribution } from "../../o11y/eval-usage.ts";
import type { JudgeCalls } from "../../o11y/judge-usage.ts";
import type { ObservedSourceEvent } from "../../o11y/observed.ts";
import type { RecordReadSession } from "../../record/host/index.ts";
import type { ReadableAttempt } from "../../record/host/types.ts";
import type { SessionScopeId, TurnId } from "../../record/family/source-receipt/model.ts";
import { createSensitiveTextRedactor, redactSensitiveText } from "../../sandbox/redaction.ts";
import type { Sandbox } from "../../sandbox/types.ts";
import { captureLoc, createSourceRegistry } from "../../source-loc.ts";
import type { SourceArtifact } from "../../shared/types.ts";
import type { Agent, PriceOverride, Turn } from "../../types.ts";
import { makeAssertFirstAttemptBridge } from "../assert-first-bridge.ts";
import { assertionOperandRedactor, sealAttemptAssertions } from "../assertions.ts";
import { settleAuthorExit } from "../author-exit.ts";
import { readInteractionLog, type InteractionReadBlock, type RecordedInteraction } from "../interaction-log/read.ts";
import { createRunnerAttemptSourceCapture, type RunnerAttemptSourceCaptureSnapshot } from "../source-producer.ts";
import type { AgentRun, DiscoveredEval } from "../types.ts";
import { sourceCheckFor } from "./execution-check.ts";
import { readSealedWorkspaceDiff } from "./sealed-diff.ts";
import { SOURCE_CLOSURE_BEHAVIOR, type SourceClosureIssue } from "./source-closure.ts";
import { InteractionReplay, type ReplayBlocked } from "./replay-port.ts";

export interface ReplayInput {
  /** Loaded for this replay alone, so that no other Eval of the process has touched its modules. */
  readonly evalDef: DiscoveredEval;
  readonly run: Pick<AgentRun, "experimentId" | "model" | "reasoningEffort" | "flags" | "sandboxReuse" | "sharedState">;
  readonly agent: Agent;
  readonly attempt: number;
  readonly projectRoot: string;
  readonly interactions: readonly RecordedInteraction[];
  /** Undefined when the execution did not collect every change; a check that needs it then blocks the replay. */
  readonly workspaceDiff: AgentWorkspaceDiff | undefined;
  readonly judge: ResolvedJudgeConfig | undefined;
  readonly priorJudgeResults: PriorJudgeResults | undefined;
  readonly judgeUsage: JudgeCalls | undefined;
  readonly judgePromptCache?: JudgePromptCache | undefined;
  readonly pricing: Record<string, PriceOverride> | undefined;
  readonly signal: AbortSignal;
}

export type ReplayResult =
  | {
      readonly state: "graded";
      readonly assertions: SealedAttemptAssertions;
      readonly notes: ReturnType<AttemptNotesCollector["snapshot"]>;
      readonly skipReason: string | undefined;
      readonly sources: RunnerAttemptSourceCaptureSnapshot;
      readonly sourceFiles: readonly SourceArtifact[];
    }
  | { readonly state: "blocked"; readonly blocks: readonly [RegradeBlock, ...RegradeBlock[]] };

/** Why one execution cannot be graded with the current source; it must run again. */
export type RegradeBlock = InteractionReadBlock | SourceClosureIssue | ReplayBlocked;

/** Replays a published Attempt when both checks of its source passed: the one during the execution and one made now. */
export const regradeByReplay = (
  reader: RecordReadSession,
  recorded: ReadableAttempt,
  input: Omit<ReplayInput, "interactions" | "workspaceDiff" | "run"> & {
    readonly run: ReplayInput["run"] & Pick<AgentRun, "experimentExecutionSource">;
  },
) =>
  Effect.gen(function* () {
    const log = yield* readInteractionLog(reader, recorded, { sourceCheckBehavior: SOURCE_CLOSURE_BEHAVIOR });
    if (log.state !== "replayable") return { state: "blocked", blocks: log.blocks } satisfies ReplayResult;
    const check = sourceCheckFor(input.evalDef, input.run);
    const [first, ...rest]: readonly RegradeBlock[] = check?.issues ?? [
      { code: "source-not-closed", summary: "the modules of the Eval are not known" },
    ];
    if (first !== undefined) return { state: "blocked", blocks: [first, ...rest] } satisfies ReplayResult;
    const workspaceDiff = yield* readSealedWorkspaceDiff(reader, recorded);
    return yield* replayAttempt({ ...input, interactions: log.interactions, workspaceDiff });
  });

/**
 * Runs `test(t)` of the current source against one recorded execution. It uses the context, the Assertions runtime and
 * the Verdict of an execution; only the Agent, the Sandbox and the simulated user's model are replaced.
 */
export const replayAttempt = (input: ReplayInput): Effect.Effect<ReplayResult> =>
  Effect.gen(function* () {
    const { evalDef, run, agent, signal } = input;
    const registry = createSourceRegistry(input.projectRoot);
    const sources = createRunnerAttemptSourceCapture(registry);
    const replay = new InteractionReplay(input.interactions, {
      captureSource: () => {
        const loc = captureLoc({ registry });
        return loc === undefined ? undefined : { path: loc.file, line: loc.line };
      },
    });
    const graded = Effect.gen(function* () {
      const bridge = yield* makeAssertFirstAttemptBridge<unknown>();
      const sensitiveValues = new Set<string>();
      const evaluationKind = evalDef.evaluationKind ?? "pass";
      const redact = createSensitiveTextRedactor(sensitiveValues);
      const { context, state } = createAssertFirstEvalContext({
        interactions: { recorder: replay, baseDir: evalDef.baseDir },
        replay: { session: sessionFacts(replay), createConversation: () => recordedConversation(replay) },
        agent: recordedAgent(agent, replay),
        sandbox: replay.sandbox() as Sandbox,
        evalId: evalDef.id,
        attempt: { id: evalDef.id, index: input.attempt },
        ...(evalDef.workspaceAccess === undefined ? {} : { workspaceAccessRequirement: evalDef.workspaceAccess }),
        evalGroup:
          evalDef.evalGroup === undefined
            ? undefined
            : { id: evalDef.evalGroup.id, definitionHash: evalDef.evalGroup.definitionHash },
        experimentId: run.experimentId,
        model: run.model,
        reasoningEffort: run.reasoningEffort,
        flags: run.flags,
        evaluationKind,
        judge: input.judge,
        priorJudgeResults: input.priorJudgeResults,
        judgeUsage: input.judgeUsage,
        judgePromptCache: input.judgePromptCache,
        pricing: input.pricing,
        sensitiveValues,
        credentials: createNiceEvalCredentials(sensitiveValues),
        redactEvidenceText: redact,
        executeStop: (effect) => replay.whileStopping(() => bridge.requestAssertion(effect)),
        requestEffect: bridge.requestEffect,
        signal,
        elapsedMs: () => replay.elapsedMs() as number,
        sourceRegistry: registry,
        nextSourceOrder: sources.nextSourceOrder,
        // The execution has cleaned up after itself, and its messages were shown then.
        onCleanup: () => {},
        log: () => {},
        // Only an Agent's send uses them, and the recorded one answers here.
        resources: undefined as never,
        onTurn: Object.assign(() => undefined, {
          normalizeObservedText: redact,
          normalizeEvaluationText: () => redact,
          onStart: sources.onTurnStart,
        }),
      });
      sources.attachAssertions(state.assertions);
      attachAssertionsAgentJudgeSandbox(
        state.assertions,
        agent.kind === "sandbox" ? ({} as Sandbox) : undefined,
        Boolean(run.sandboxReuse || evalDef.evalGroup || run.sharedState),
        () => {
          throw replay.stop({ code: "sandbox-required", summary: "an Agent Judge needs the original Sandbox" });
        },
      );

      const exit = yield* settleAuthorExit(
        yield* Effect.exit(
          Effect.suspend(() => {
            const returned = evalDef.test(context as never) as unknown;
            if (Effect.isEffect(returned)) return returned as Effect.Effect<unknown, unknown>;
            return Effect.tryPromise({ try: () => Promise.resolve(returned), catch: (error) => error });
          }),
        ),
        state.assertions,
        // The execution has warned about a missing await.
        { diagnostic: () => {} },
        sensitiveValues,
      );
      let skipReason: string | undefined;
      let error = Exit.isSuccess(exit) ? unusedAssertionsError(state.assertions) : undefined;
      if (Exit.isFailure(exit)) {
        const failure = Cause.findErrorOption(exit.cause);
        const thrown = Option.isSome(failure) ? failure.value : Cause.squash(exit.cause);
        if (thrown instanceof EvalSkipped) skipReason = thrown.reason;
        else if (!isAssertionStop(thrown)) error = thrown as typeof error;
      }
      yield* bridge.closeAssertionRequests(new Error("The replayed test has ended"));
      yield* Effect.promise(() => state.closeSimulatedUsers());
      error ??= state.simulatedUserFailure as typeof error;
      if (error !== undefined) {
        // The current source would not have been graded here either; running it shows the error in full.
        const text = error instanceof Error ? error.message : String(error);
        replay.stop({
          code: "replay-failed",
          summary: `test(t) throws: ${redactSensitiveText(text, sensitiveValues)}`,
        });
      }
      replay.finish();
      if (replay.failure !== undefined) return yield* Effect.never;

      provideEvidence(
        state.late,
        replay,
        agent.kind === "sandbox" ? { workspaceDiff: input.workspaceDiff } : undefined,
      );
      const assertions = yield* sealAttemptAssertions(
        state.assertions,
        {
          execution: "completed",
          explicitlySkipped: skipReason !== undefined,
          interrupted: false,
          redactOperandText: assertionOperandRedactor(sensitiveValues),
        },
        input.workspaceDiff,
      );
      state.manager.releaseObservedEvaluationSegments();
      return {
        state: "graded" as const,
        assertions,
        notes: state.notes.snapshot(),
        skipReason: skipReason === undefined ? undefined : redactSensitiveText(skipReason, sensitiveValues),
        sources: sources.snapshot(),
        sourceFiles: registry.artifacts({
          path: evalDef.source.path,
          content: evalDef.source.content,
          role: "entry",
        }),
      };
    }).pipe(
      Effect.scoped,
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
        const thrown = Cause.squash(cause);
        replay.stop({
          code: "replay-failed",
          summary: `grading fails: ${thrown instanceof Error ? thrown.message : String(thrown)}`,
        });
        return Effect.never;
      }),
    );
    // The first difference ends the replay at once. Author code that waits for an answer never gets one.
    const result = yield* Effect.raceFirst(
      graded,
      Effect.promise(() => replay.blocked),
    );
    if (replay.failure !== undefined) return { state: "blocked" as const, blocks: [replay.failure] as const };
    return result as Extract<ReplayResult, { readonly state: "graded" }>;
  });

const sessionFacts = (replay: InteractionReplay): SealedSessionFacts => ({
  sessionScopeId: (index) => replay.sessionScopeId(index) as SessionScopeId | undefined,
  turn: () => {
    const turn = replay.turn();
    return {
      turnId: turn.turnId as TurnId,
      items: (turn.observed as { readonly items: readonly ObservedSourceEvent[] }).items,
      usageContributions: turn.usageContributions as readonly AgentUsageContribution[],
      rejectedSends: turn.rejectedSends as readonly RejectedSend[],
    };
  },
});

/** Only `send` answers differently. The new object has none of the Agent's own hooks. */
function recordedAgent(agent: Agent, replay: InteractionReplay): Agent {
  return {
    ...agent,
    async send(
      _input: unknown,
      context: { readonly session: { capture(id: string | undefined): void } },
    ): Promise<Turn> {
      const turn = await replay.answerTurn();
      context.session.capture(turn.nativeSessionId ?? undefined);
      const { status, events, data, usage, evidenceCoverage } = turn;
      return {
        status,
        events,
        ...(data === undefined ? {} : { data }),
        ...(usage === undefined ? {} : { usage }),
        evidenceCoverage,
      } as Turn;
    },
  } as Agent;
}

const recordedConversation = (replay: InteractionReplay): SimulatedUserConversation => ({
  generate: async ({ requests, submit }) => {
    const { text, responses } = replay.simulatedMessage();
    submit(requests === undefined ? { message: text } : { answers: responses });
  },
  close: async () => {},
  snapshot: async () => "[]",
});

/** Evidence collected after `test(t)`. A check that reads what is missing blocks the replay instead of failing. */
function provideEvidence(
  late: object,
  replay: InteractionReplay,
  sandbox: { readonly workspaceDiff: AgentWorkspaceDiff | undefined } | undefined,
): void {
  const missing = (what: string) => {
    throw replay.stop({ code: "recording-incomplete", summary: `a check needs ${what}, which was not kept in full` });
  };
  Object.defineProperties(late, {
    diff: {
      get() {
        if (sandbox === undefined) return { state: "unavailable", reason: "sandbox-unavailable" };
        return sandbox.workspaceDiff === undefined
          ? missing("the workspace changes")
          : { state: "available", document: sandbox.workspaceDiff };
      },
    },
    workspaceAccess: { get: () => missing("the workspace accesses") },
  });
}
