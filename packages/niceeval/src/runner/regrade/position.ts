// @concord-file
// @concord-implements docs/feature/replayable-grading/architecture.md#处理选择
// Grades one published execution again: from its sealed Judge entries, or by replaying `test(t)`.
import { Cause, Effect, Result } from "effect";
import type { AssertionEntryId } from "../../assertions/identity.ts";
import { createPriorJudgeResults } from "../../assertions/prior-judge-results.ts";
import {
  createAssertionsAttachmentProducer,
  encodeSealedAssertionEntry,
  type AssertionsAttachmentCapture,
} from "../../assertions/record/attachment.ts";
import type { ResolvedJudgeConfig } from "../../assertions/types.ts";
import type { JudgePromptCache } from "../../judge/prompt-cache.ts";
import type { JudgeCalls } from "../../o11y/judge-usage.ts";
import type { AttemptNote } from "../../record/family/attempt-note/schema.ts";
import type { RecordReadSession } from "../../record/host/index.ts";
import type { ReadableAttempt, ReadableRun } from "../../record/host/types.ts";
import type { EvalManifest } from "../../record/manifest.ts";
import type { GradingSkip } from "../../record/model/core.ts";
import { boundedSafeDiagnosticText } from "../../shared/bounded-error-text.ts";
import type { SourcesAttachmentBuild } from "../../sources/attachment.ts";
import { judgeConfigFromPaths } from "../config-identity.ts";
import { readRecordedIdentityInputs } from "../identity-explanation-read.ts";
import { simulatedUserModelDigest } from "../interaction-log/capture.ts";
import { readInteractionLog, type InteractionReadBlock } from "../interaction-log/read.ts";
import type { PiRuntimeIdentity } from "../judge-identity.ts";
import type { IdentityDelta } from "../manifest.ts";
import { createRunnerAssertionsAttachment, sourceSiteInputs } from "../record/attachments.ts";
import type { ExecutionGapSlot, RegradeBasis, RegradePolicy } from "../reuse-plan.ts";
import { createRunnerSourceWritePlan, retainRunnerAttemptSourceCapture } from "../source-producer.ts";
import type { AgentRun, DiscoveredEval, PriceOverride } from "../types.ts";
import {
  evaluateJudgeOnly,
  planJudgeOnly,
  sameJudgeModel,
  type JudgeOnlyPlan,
  type JudgeSettings,
} from "./judge-only.ts";
import { JudgeCallPreview } from "./judge-call-preview.ts";
import { loadPlannedEval } from "./load-eval.ts";
import { regradeByReplay, type RegradeBlock } from "./replay-attempt.ts";
import { SOURCE_CLOSURE_BEHAVIOR } from "./source-closure.ts";
import { copySources, readStoredGrading, type StoredGrading } from "./stored-grading.ts";

export type RegradableSlot = ExecutionGapSlot & {
  readonly regrade: RegradeBasis;
  readonly candidate: NonNullable<ExecutionGapSlot["candidate"]>;
};

export const isRegradable = (slot: { readonly state: string }): slot is RegradableSlot => {
  const gap = slot as Partial<ExecutionGapSlot>;
  return slot.state === "gap" && gap.regrade !== undefined && gap.candidate !== undefined;
};

export interface RegradePosition {
  readonly slot: RegradableSlot;
  readonly evalDef: DiscoveredEval;
  readonly run: AgentRun;
  readonly judge: ResolvedJudgeConfig | undefined;
  readonly manifest: EvalManifest;
}

export interface RegradeSettings {
  readonly projectRoot: string;
  readonly policy: RegradePolicy;
  readonly pricing: Record<string, PriceOverride> | undefined;
  readonly signal: AbortSignal;
}

/** Why a position runs its Agent instead. */
export interface RegradeBlocked {
  readonly code: RegradeBlock["code"];
  readonly summary: string;
  readonly source?: { readonly path: string; readonly line: number };
}

export type PlannedAction =
  | { readonly state: "reuse" }
  | {
      readonly state: "regrade";
      readonly method: "replay" | "judge-only";
      readonly judgeCalls: { readonly atMost: number | null };
      /** A later message depends on a Judge that has not answered yet. */
      readonly mayNeedRun: boolean;
      readonly deltas: readonly IdentityDelta[];
    }
  | { readonly state: "execute"; readonly regradeBlocked?: RegradeBlocked };

/** An assertion whose Judge has no call limit. */
export interface UnboundedAssertion {
  readonly ordinal: number;
  readonly label?: string;
  readonly criterion: string;
}

export interface RegradePreview {
  readonly action: PlannedAction;
  readonly blocks: readonly RegradeBlocked[];
  readonly unbounded: readonly UnboundedAssertion[];
}

/** One grading that is ready to be written. Nothing in it reads the Record any more. */
export interface GradingDraft {
  readonly cause: "replayed" | "judge-only";
  readonly skip: GradingSkip | undefined;
  readonly sources: SourcesAttachmentBuild | undefined;
  readonly assertions: AssertionsAttachmentCapture<never, never>;
  readonly entryIds: readonly AssertionEntryId[];
  readonly notes: readonly AttemptNote[];
}

export type RegradeOutcome =
  | { readonly state: "graded"; readonly draft: GradingDraft }
  | { readonly state: "blocked"; readonly blocks: readonly RegradeBlocked[] };

type Method =
  | {
      readonly method: "judge-only";
      readonly attempt: ReadableAttempt;
      readonly run: ReadableRun;
      readonly stored: StoredGrading;
      readonly plan: Extract<JudgeOnlyPlan, { readonly state: "ready" }>;
    }
  | {
      readonly method: "replay";
      readonly attempt: ReadableAttempt;
      readonly stored: StoredGrading | undefined;
      readonly sameModel: boolean;
    }
  | { readonly method: undefined; readonly blocks: readonly RegradeBlocked[] };

const execute = (...blocks: readonly RegradeBlocked[]) => ({ method: undefined, blocks }) satisfies Method;
const incomplete = (summary: string): RegradeBlocked => ({ code: "recording-incomplete", summary });

/**
 * At most how a Judge is asked changed, so every entry still judges the same material. Digests decide it:
 * a list of named differences cannot prove that nothing else differs.
 */
function onlyJudgeChanged(
  { slot, manifest }: RegradePosition,
  attempt: ReadableAttempt,
  recorded: Pick<EvalManifest, "digests"> | undefined,
): boolean {
  if (attempt.grading.document.gradingIdentityDigest === slot.identity.grading) return true;
  const before = recorded?.digests?.gradingExceptJudge;
  return before !== undefined && before === manifest.digests?.gradingExceptJudge;
}

function identityDeltasOf(explanation: RegradeBasis["explanation"]): readonly IdentityDelta[] {
  if (explanation?.kind === "changed") return explanation.deltas;
  // Without both manifests the known differences may not be all of them.
  return explanation?.kind === "unexplained" && explanation.diagnostic.code === "niceeval-identity-changed"
    ? (explanation.diagnostic.observedDeltas ?? [])
    : [];
}

function judgeSettings(manifest: Pick<EvalManifest, "config" | "niceeval">): JudgeSettings {
  const agentJudge = manifest.niceeval.agentJudge as Partial<PiRuntimeIdentity> | undefined;
  return {
    config: judgeConfigFromPaths(manifest.config),
    pi:
      agentJudge?.piCodingAgent === undefined || agentJudge.piAi === undefined
        ? undefined
        : { piCodingAgent: agentJudge.piCodingAgent, piAi: agentJudge.piAi },
  };
}

/** Reads the source of a position through `reader`; references of the plan belong to an earlier one. */
const readPosition = Effect.fnUntraced(function* (reader: RecordReadSession, { slot }: RegradePosition) {
  const { sourceBarrier, attemptId } = slot.candidate;
  const { runRefs } = yield* reader.selectRuns({ runIds: [sourceBarrier.runId], includePublishedActive: true });
  const barrier = runRefs[0] === undefined ? undefined : yield* reader.readRun(runRefs[0]);
  if (barrier?.state !== "available") return undefined;
  const expected = barrier.value.document.expectedSlots.find(
    ({ evalId, attemptOrdinal }) => evalId === slot.evalId && attemptOrdinal === slot.attempt,
  );
  const member = barrier.value.members.find(({ document }) => document.slotId === expected?.slotId);
  if (member?.attempt?.attemptId !== attemptId) return undefined;
  const attempt = yield* reader.readAttempt(member.attempt);
  if (attempt.state !== "available") return undefined;
  const { runId } = attempt.value.grading.document;
  if (runId === sourceBarrier.runId) return { attempt: attempt.value, run: barrier.value };
  const [ref] = (yield* reader.selectRuns({ runIds: [runId], includePublishedActive: true })).runRefs;
  const run = ref === undefined ? undefined : yield* reader.readRun(ref);
  return run?.state === "available" ? { attempt: attempt.value, run: run.value } : undefined;
});

const chooseMethod = Effect.fnUntraced(function* (
  reader: RecordReadSession,
  position: RegradePosition,
  settings: RegradeSettings,
): Effect.fn.Return<Method, unknown> {
  const { slot, judge } = position;
  const read = yield* readPosition(reader, position);
  if (read === undefined) return execute(incomplete("the earlier result cannot be read"));
  const { attempt, run } = read;
  const stored = yield* readStoredGrading(reader, attempt);
  const { manifest: recorded } = yield* readRecordedIdentityInputs({ reader, run, evalId: slot.evalId });
  const previous = recorded === undefined ? undefined : judgeSettings(recorded);
  const current = judgeSettings(position.manifest);
  const sameModel = previous !== undefined && sameJudgeModel(previous.config, current.config);
  const replay = { method: "replay", attempt, stored, sameModel } satisfies Method;
  if (!onlyJudgeChanged(position, attempt, recorded)) return replay;
  // The same source and data would skip again.
  if (slot.regrade.verdict === "skipped") return execute();

  // `test(t)` does not run below, so nothing else would notice that the conversation came from another model.
  const log = yield* readInteractionLog(reader, attempt, { sourceCheckBehavior: SOURCE_CLOSURE_BEHAVIOR });
  if (log.interactions.length === 0 && log.state !== "replayable" && log.blocks.some(isUnreadable))
    return execute(...log.blocks.map(describeBlock));
  const digest = judge === undefined ? undefined : simulatedUserModelDigest(judge);
  if (log.interactions.some(({ modelDigest }) => modelDigest !== null && modelDigest !== digest))
    return execute({
      code: "interaction-changed",
      summary: "the model that writes the simulated user's replies changed",
    });

  if (stored === undefined || previous === undefined) return replay;
  const plan = planJudgeOnly({
    entries: stored.judges,
    mode: settings.policy === "all" ? "fresh-judge" : "auto",
    previous,
    current,
    judge,
  });
  if (plan.state === "sandbox-required")
    return execute({
      code: "sandbox-required",
      summary: `an Agent Judge (check ${plan.entries.map((index) => index + 1).join(", ")}) needs the original Sandbox`,
    });
  if (plan.state === "replay") return replay;
  // Asking nobody would give the same incomplete grading again.
  if (slot.regrade.explanation === undefined && plan.steps.every(({ kind }) => kind === "copy")) return execute();
  return { method: "judge-only", attempt, run, stored, plan };
});

const isUnreadable = (block: InteractionReadBlock): boolean =>
  block.code === "recording-incomplete" && (block.detail === "not-recorded" || block.detail === "unreadable");

const runReplay = Effect.fnUntraced(function* (
  reader: RecordReadSession,
  position: RegradePosition,
  settings: RegradeSettings,
  method: Extract<Method, { readonly method: "replay" }>,
  services: { readonly judgeUsage: JudgeCalls; readonly judgePromptCache?: JudgePromptCache | undefined },
) {
  const { slot, run, judge } = position;
  const evalDef = yield* loadPlannedEval(settings.projectRoot, position.evalDef, position.manifest);
  if (evalDef === undefined)
    return {
      state: "blocked",
      blocks: [{ code: "replay-failed", summary: "the Eval source changed while it was loaded again" }],
    } as const;
  if (run.agent === undefined)
    return { state: "blocked", blocks: [{ code: "replay-failed", summary: "the Experiment has no Agent" }] } as const;
  return yield* regradeByReplay(reader, method.attempt, {
    evalDef,
    run,
    agent: run.agent,
    attempt: slot.attempt,
    projectRoot: settings.projectRoot,
    judge,
    priorJudgeResults:
      settings.policy === "all" || !method.sameModel || method.stored === undefined
        ? undefined
        : createPriorJudgeResults(method.stored.priorResults),
    ...services,
    pricing: settings.pricing,
    signal: settings.signal,
  });
});

/** A failure to read or load leaves the earlier result as it is; the position then runs its Agent. */
const orBlocked = <A, R>(work: Effect.Effect<A, unknown, R>) =>
  work.pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.succeed({
            state: "blocked" as const,
            blocks: [{ code: "replay-failed", summary: firstLine(Cause.squash(cause)) }] satisfies RegradeBlocked[],
          }),
    ),
  );

const firstLine = (error: unknown): string =>
  boundedSafeDiagnosticText((error instanceof Error ? error.message : String(error)).split("\n", 1)[0]!).text;

/** What a run would do with this position. Asks no Judge and writes nothing. */
export const previewRegrade = (
  reader: RecordReadSession,
  position: RegradePosition,
  settings: RegradeSettings,
): Effect.Effect<RegradePreview> => {
  const deltas = identityDeltasOf(position.slot.regrade.explanation);
  const regrade = (
    method: "replay" | "judge-only",
    atMost: number | null,
    unbounded: readonly UnboundedAssertion[],
    mayNeedRun = false,
  ): RegradePreview => ({
    action: { state: "regrade", method, judgeCalls: { atMost }, mayNeedRun, deltas },
    blocks: [],
    unbounded,
  });
  const work = Effect.gen(function* () {
    const method = yield* chooseMethod(reader, position, settings);
    if (method.method === undefined) return { state: "blocked" as const, blocks: method.blocks };
    if (method.method === "judge-only") {
      const { plan, stored } = method;
      return regrade(
        "judge-only",
        plan.atMostCalls,
        plan.unboundedEntries.map((ordinal) => {
          const label = stored.entries[ordinal]!.display.label;
          const judge = stored.judges[ordinal]!.judge;
          return {
            ordinal,
            ...(label === undefined ? {} : { label }),
            criterion: judge.kind === "ordinary" ? judge.name : "judge-agent",
          };
        }),
      );
    }
    let stop!: (entry: { readonly ordinal: number; readonly label: string | undefined }) => void;
    const awaited = new Promise<Parameters<typeof stop>[0]>((resolve) => {
      stop = resolve;
    });
    const calls = new JudgeCallPreview((ordinal, label) => stop({ ordinal, label }));
    const unboundedEntry = (ordinal: number, label: string | undefined): UnboundedAssertion => ({
      ordinal,
      ...(label === undefined ? {} : { label }),
      criterion: calls.unanswered.get(ordinal)!.name,
    });
    const result = yield* Effect.raceFirst(
      runReplay(reader, position, settings, method, { judgeUsage: calls }),
      Effect.map(
        Effect.promise(() => awaited),
        (entry) => ({ state: "awaited" as const, entry }),
      ),
    );
    if (result.state === "blocked") return { state: "blocked" as const, blocks: result.blocks.map(describeBlock) };
    // The author code after an unanswered Judge is unknown, and so is the number of its Judge calls.
    if (result.state === "awaited")
      return regrade("replay", null, [unboundedEntry(result.entry.ordinal, result.entry.label)], true);
    const counts = [...calls.unanswered.values()].map(({ atMost }) => atMost);
    return regrade(
      "replay",
      counts.includes(null) ? null : counts.reduce<number>((sum, count) => sum + count!, 0),
      [...calls.unanswered].flatMap(([ordinal, { atMost }]) =>
        atMost === null ? [unboundedEntry(ordinal, result.assertions.entries[ordinal]?.display.label)] : [],
      ),
    );
  });
  return Effect.map(orBlocked(work), (result) => {
    if (!("state" in result)) return result;
    const [first] = result.blocks;
    return {
      action: { state: "execute", ...(first === undefined ? {} : { regradeBlocked: first }) },
      blocks: result.blocks,
      unbounded: [],
    };
  });
};

/** Grades the position again. The caller publishes the draft and charges the calls that `judgeUsage` counted. */
export const regrade = (
  reader: RecordReadSession,
  position: RegradePosition,
  settings: RegradeSettings,
  services: { readonly judgeUsage: JudgeCalls; readonly judgePromptCache: JudgePromptCache | undefined },
): Effect.Effect<RegradeOutcome> =>
  orBlocked(
    Effect.gen(function* (): Effect.fn.Return<RegradeOutcome, unknown> {
      const method = yield* chooseMethod(reader, position, settings);
      if (method.method === undefined) return { state: "blocked", blocks: method.blocks };
      if (method.method === "judge-only")
        return { state: "graded", draft: yield* judgeOnlyDraft(reader, position, settings, method, services) };
      const result = yield* runReplay(reader, position, settings, method, services);
      if (result.state === "blocked") return { state: "blocked", blocks: result.blocks.map(describeBlock) };
      const prepared = yield* Effect.fromResult(createRunnerAssertionsAttachment(result.assertions));
      const carrier = retainRunnerAttemptSourceCapture({ sources: [...result.sourceFiles] }, result.sources);
      const { slotId } = position.slot;
      const sources = yield* Effect.fromResult(
        createRunnerSourceWritePlan([{ slotId, result: carrier, assertionEntryIds: prepared.entryIds }]),
      );
      const { attachment, entryIds } = yield* Effect.fromResult(
        createRunnerAssertionsAttachment(result.assertions, {
          entryIds: prepared.entryIds,
          sourceSites: sources.sourceSitesBySlot.get(slotId),
        }),
      );
      const reason = result.skipReason === undefined ? undefined : boundedSafeDiagnosticText(result.skipReason);
      return {
        state: "graded",
        draft: {
          cause: "replayed",
          skip: reason === undefined ? undefined : { reason: reason.text, truncated: reason.truncated },
          sources: sources.sources,
          assertions: attachment,
          entryIds,
          notes: result.notes,
        },
      };
    }),
  );

const judgeOnlyDraft = Effect.fnUntraced(function* (
  reader: RecordReadSession,
  position: RegradePosition,
  settings: RegradeSettings,
  { attempt, run, stored, plan }: Extract<Method, { readonly method: "judge-only" }>,
  services: { readonly judgeUsage: JudgeCalls; readonly judgePromptCache: JudgePromptCache | undefined },
) {
  const { assertions } = stored;
  const evaluated = plan.steps.flatMap(({ kind }, index) => (kind === "evaluate" ? [index] : []));
  const sources = yield* copySources(reader, run, assertions);
  const results = yield* evaluateJudgeOnly({
    plan,
    evaluationKind: position.evalDef.evaluationKind ?? "pass",
    judge: position.judge,
    signal: settings.signal,
    judgeUsage: { forEntry: (at) => services.judgeUsage.forEntry(evaluated[at]!) },
    judgePromptCache: services.judgePromptCache,
  });
  const entryIds = assertions.entries.map(({ entryId }) => entryId);
  let next = 0;
  const producer = createAssertionsAttachmentProducer<never, never>({ entryIds: { next: () => entryIds[next++]! } });
  for (const [index, kept] of stored.entries.entries()) {
    const result = results.get(index);
    if (result === undefined) {
      yield* Effect.fromResult(producer.append(kept));
      continue;
    }
    const encoded = encodeSealedAssertionEntry({
      ...result,
      // Replaced below by what the earlier grading kept.
      display: { label: undefined, groupPath: [] },
      subject: { kind: "record-attachment", preview: "" },
      policy: { requirement: "required", condition: { kind: "record-only" } },
      control: { state: "available", value: "none" },
      matcherArtifact: undefined,
    });
    yield* Effect.fromResult(
      producer.append({
        ...encoded,
        display: kept.display,
        materials: { ...encoded.materials, source: kept.materials.source },
        policy: kept.policy,
        control: kept.control,
      }),
    );
  }
  const sealed = producer.seal({
    sourceSites: sourceSiteInputs(assertions.sourceSites),
    evaluationKind: assertions.evaluationKind,
  });
  if (Result.isFailure(sealed)) return yield* Effect.fail(sealed.failure);
  return {
    cause: "judge-only",
    skip: attempt.grading.document.skip,
    sources,
    assertions: sealed.success,
    entryIds,
    notes: stored.notes,
  } satisfies GradingDraft;
});

const BLOCK_DETAILS: Readonly<Record<string, string>> = {
  overlapping: "two interactions ran at the same time",
  "facts-during-turn": "test(t) read a Session while its Agent was still answering",
  "unstable-read": "the same read gave different results",
  "background-command": "test(t) started a background command",
  download: "test(t) downloaded files",
  "output-callback": "a command used an output callback",
  "foreign-signal": "a command used a signal other than t.signal",
  "business-object": "the Eval used a business object that it shares with the Agent",
  redacted: "a recorded interaction was redacted",
  "capture-failed": "an interaction could not be recorded",
  "unsupported-value": "an interaction returned a value that cannot be recorded exactly",
  "size-limit": "the interactions exceed the size that is recorded",
  "operation-threw": "the Eval caught the error of an interaction",
  "still-open": "an interaction had not finished when test(t) ended",
  "input-changed": "the parameters of an interaction changed while it ran",
  "workspace-access": "the workspace accesses were not kept",
  "not-recorded": "the execution recorded no interactions",
  unreadable: "the recorded interactions cannot be read",
  "source-check": "the source was not checked during the execution, or by another version of the check",
  "capture-version": "another version of NiceEval recorded the interactions",
};

function describeBlock(block: RegradeBlock | RegradeBlocked): RegradeBlocked {
  const { code } = block;
  if ("summary" in block)
    return { code, summary: block.summary, ...(block.source === undefined ? {} : { source: block.source }) };
  if (code === "agent-judges-overlapped") return { code, summary: "two Agent Judges ran at the same time" };
  const detail = BLOCK_DETAILS[block.detail] ?? block.detail;
  const [first] = block.interactions;
  return { code, summary: first === undefined ? detail : `${detail} (interaction ${first})` };
}
