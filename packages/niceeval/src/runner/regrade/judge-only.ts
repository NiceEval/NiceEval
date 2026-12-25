import { Effect } from "effect";
import type {
  AssertionCollectionReceipt,
  AssertionConditionPolicy,
  AssertionCoverage,
  AssertionEvaluationKind,
  AssertionLimitation,
  SealedAssertionEntry,
} from "../../assertions/api.ts";
import type { AgentJudgeAudit, AgentJudgeTrace } from "../../assertions/agent-judge-audit.ts";
import { agentJudgeBehavior } from "../../assertions/agent-judge-gateway.ts";
import { restoreJudgeMaterial } from "../../assertions/judge-material-capture.ts";
import { managedScoreMatchOf } from "../../assertions/match.ts";
import { isCompleteJudgeAudit } from "../../assertions/prior-judge-results.ts";
import type { AssertionControl, ScoreContribution } from "../../assertions/record/model.ts";
import {
  createAssertionsRuntime,
  registerSealedJudge,
  type SealedJudgeRegistration,
} from "../../assertions/runtime.ts";
import {
  canonicalScoreMatchAuditJson as canonical,
  type ScoreMatchAuditAny,
} from "../../assertions/score-match-audit.ts";
import type { ResolvedJudgeConfig } from "../../assertions/types.ts";
import type { JudgePromptCache } from "../../judge/prompt-cache.ts";
import type { JudgeUsageCollector } from "../../o11y/judge-usage.ts";
import { builtinContextWindow } from "../../o11y/builtin-models.ts";
import type { RedactEvidenceText } from "../../sandbox/redaction.ts";
import { replyModelIdentity, type JudgeConfigIdentity } from "../config-identity.ts";
import { ordinaryJudgeIdentity, type PiRuntimeIdentity } from "../judge-identity.ts";
import type { TimingRecorder } from "../timing.ts";
import { restoreBuiltinJudge } from "./sealed-judge.ts";

export interface SealedJudgeEntry {
  readonly condition: AssertionConditionPolicy;
  readonly contribution: ScoreContribution;
  readonly control: AssertionControl;
  readonly coverage: AssertionCoverage;
  readonly limitations: readonly AssertionLimitation[];
  readonly receipt: AssertionCollectionReceipt | undefined;
  /** An audit that failed validation is undefined. */
  readonly judge:
    | {
        readonly kind: "ordinary";
        readonly name: string;
        readonly audit: ScoreMatchAuditAny | undefined;
        readonly imageBytes: readonly Uint8Array[];
      }
    | {
        readonly kind: "agent";
        readonly audit: AgentJudgeAudit | undefined;
        readonly definition: AgentJudgeTrace["definition"] | undefined;
      };
}

/** What an earlier Judge result depends on besides its own audit. */
export interface JudgeSettings {
  readonly config: JudgeConfigIdentity;
  /** Versions that run Agent Judge. */
  readonly pi: PiRuntimeIdentity | undefined;
}

export type JudgeOnlyStep =
  /** The entry and its Judge result stay as they are. */
  | { readonly kind: "copy" }
  | {
      readonly kind: "evaluate";
      readonly registration: SealedJudgeRegistration;
      readonly atMostCalls: number | null;
    }
  | { readonly kind: "replay"; readonly reason: "awaited" | "author-callback" | "redacted" | "audit-invalid" }
  | { readonly kind: "sandbox-required" };

export type JudgeOnlyPlan =
  | {
      readonly state: "ready";
      /** One step per entry of the earlier grading. */
      readonly steps: readonly Extract<JudgeOnlyStep, { readonly kind: "copy" | "evaluate" }>[];
      /** Null when nothing bounds the number of calls. */
      readonly atMostCalls: number | null;
      /** The entries that have no bound, so that their author can set maxCalls. */
      readonly unboundedEntries: readonly number[];
    }
  | {
      /** Some entry needs its source: replay the Attempt, or run it again when it cannot be replayed. */
      readonly state: "replay";
      readonly entries: readonly { readonly index: number; readonly reason: string }[];
    }
  /** Only a new Attempt has the Sandbox that these Agent Judge entries inspect. */
  | { readonly state: "sandbox-required"; readonly entries: readonly number[] };

/**
 * Decides whether an earlier result came from the model that is configured now.
 * Credentials and timeouts decide only whether an answer arrives. Header values are not recorded, so they do not count.
 */
export function sameJudgeModel(previous: JudgeConfigIdentity, current: JudgeConfigIdentity): boolean {
  if (previous._tag === "Unconfigured" || current._tag === "Unconfigured") return false;
  return canonical(replyModelIdentity(previous)) === canonical(replyModelIdentity(current));
}

/** Plans the case where source and data did not change, so every entry still asks what it asked before. */
export function planJudgeOnly(input: {
  /** Undefined for an entry that no Judge evaluated. */
  readonly entries: readonly (SealedJudgeEntry | undefined)[];
  readonly mode: "auto" | "fresh-judge";
  readonly previous: JudgeSettings;
  readonly current: JudgeSettings;
  readonly judge: ResolvedJudgeConfig | undefined;
}): JudgeOnlyPlan {
  const sameModel = input.mode === "auto" && sameJudgeModel(input.previous.config, input.current.config);
  const steps = input.entries.map((entry): JudgeOnlyStep => {
    if (entry === undefined) return { kind: "copy" };
    if (entry.judge.kind === "agent") {
      const { audit, definition } = entry.judge;
      const reusable =
        sameModel &&
        canonical(input.previous.pi ?? null) === canonical(input.current.pi ?? null) &&
        audit?.result.state === "measured" &&
        definition !== undefined &&
        sameAgentJudgeBehavior(definition, input.judge);
      return reusable ? { kind: "copy" } : { kind: "sandbox-required" };
    }
    return ordinaryStep(entry, entry.judge, sameModel, input.judge);
  });

  const indexes = (kind: JudgeOnlyStep["kind"]) => steps.flatMap((step, index) => (step.kind === kind ? [index] : []));
  const sandbox = indexes("sandbox-required");
  if (sandbox.length > 0) return { state: "sandbox-required", entries: sandbox };
  const replay = steps.flatMap((step, index) => (step.kind === "replay" ? [{ index, reason: step.reason }] : []));
  if (replay.length > 0) return { state: "replay", entries: replay };
  const ready = steps.filter((step) => step.kind === "copy" || step.kind === "evaluate");
  const calls = ready.map((step) => (step.kind === "copy" ? 0 : step.atMostCalls));
  const unboundedEntries = calls.flatMap((count, index) => (count === null ? [index] : []));
  return {
    state: "ready",
    steps: ready,
    atMostCalls: unboundedEntries.length > 0 ? null : calls.reduce<number>((sum, count) => sum + (count ?? 0), 0),
    unboundedEntries,
  };
}

function ordinaryStep(
  entry: SealedJudgeEntry,
  { name, audit, imageBytes }: Extract<SealedJudgeEntry["judge"], { readonly kind: "ordinary" }>,
  sameModel: boolean,
  judge: ResolvedJudgeConfig | undefined,
): JudgeOnlyStep {
  if (audit === undefined) return { kind: "replay", reason: "audit-invalid" };
  if (audit.redacted === true) return { kind: "replay", reason: "redacted" };
  const restored = restoreBuiltinJudge(name, audit);
  if (sameModel && isCompleteJudgeAudit(audit) && sameJudgeBehavior(audit, restored?.match, judge))
    return { kind: "copy" };
  if (entry.control.state !== "available" || entry.control.value !== "none")
    return { kind: "replay", reason: "awaited" };
  if (restored === undefined) return { kind: "replay", reason: "author-callback" };
  return {
    kind: "evaluate",
    atMostCalls: restored.atMostCalls,
    registration: {
      match: restored.match,
      material: restoreJudgeMaterial(audit, imageBytes),
      // Sealing replaces the coverage of an entry without a result. Judge material is complete unless recorded partial.
      coverage: entry.coverage.state === "unavailable" ? { state: "complete" } : entry.coverage,
      limitations: entry.limitations,
      contextual: entry.coverage.state === "partial",
      receipt: entry.receipt,
      detail: restored.detail,
      minimum: entry.condition.kind === "at-least" ? entry.condition.threshold : undefined,
      points: entry.contribution.state === "not-scored" ? undefined : entry.contribution.points,
    },
  };
}

/** The author's definition cannot differ here, so only NiceEval's prompts and the model's context window can. */
function sameJudgeBehavior(
  audit: ScoreMatchAuditAny,
  current: SealedJudgeRegistration["match"] | undefined,
  judge: ResolvedJudgeConfig | undefined,
): boolean {
  const contextWindow = judge === undefined ? undefined : (judge.contextWindow ?? builtinContextWindow(judge.model));
  if (audit.definition.limits.contextWindow !== contextWindow) return false;
  const { definition, ordinaryJudge } = JSON.parse(audit.definition.config);
  if (canonical(ordinaryJudge) !== canonical(ordinaryJudgeIdentity())) return false;
  return current === undefined || managedScoreMatchOf(current)!.canonicalConfig === canonical(definition);
}

function sameAgentJudgeBehavior(definition: AgentJudgeTrace["definition"], judge: ResolvedJudgeConfig | undefined) {
  const sealed = JSON.parse(definition.config) as Record<string, unknown>;
  return Object.entries(agentJudgeBehavior(judge)).every(
    ([key, value]) => canonical(sealed[key] ?? null) === canonical(value),
  );
}

/** Asks the Judge again and seals each answer through the runtime that also seals an execution. */
export const evaluateJudgeOnly = Effect.fn("regrade.judgeOnly")(function* (input: {
  readonly plan: Extract<JudgeOnlyPlan, { readonly state: "ready" }>;
  readonly evaluationKind: AssertionEvaluationKind;
  readonly judge: ResolvedJudgeConfig | undefined;
  readonly signal: AbortSignal | undefined;
  /** Counts calls by position among the evaluated entries, in the order of the returned keys. */
  readonly judgeUsage: JudgeUsageCollector | undefined;
  readonly judgeTiming?: TimingRecorder | undefined;
  readonly judgePromptCache?: JudgePromptCache | undefined;
  readonly redactEvidenceText?: RedactEvidenceText | undefined;
}) {
  const { plan, evaluationKind, ...services } = input;
  const settings = {
    ...services,
    executeStop: () => Promise.reject(new Error("A sealed Judge entry cannot stop author code")),
  };
  const runtime =
    evaluationKind === "pass"
      ? createAssertionsRuntime({ evaluationKind, ...settings })
      : createAssertionsRuntime({ evaluationKind, ...settings });
  const evaluated = plan.steps.flatMap((step, index) => (step.kind === "evaluate" ? [{ index, step }] : []));
  for (const { step } of evaluated) registerSealedJudge(runtime, step.registration);
  const sealed = yield* runtime.seal();
  // Display, subject, policy and control belong to the entry that is being evaluated again.
  return new Map(
    evaluated.map(({ index }, position): [number, SealedJudgeResult] => {
      const { criterion, evidence, coverage, limitations, result, observed, evaluatorFailure } =
        sealed.entries[position]!;
      const failure = evaluatorFailure === undefined ? {} : { evaluatorFailure };
      return [index, { criterion, evidence, coverage, limitations, result, observed, ...failure }];
    }),
  );
});

export type SealedJudgeResult = Pick<
  SealedAssertionEntry,
  "criterion" | "evidence" | "coverage" | "limitations" | "result" | "observed" | "evaluatorFailure"
>;
