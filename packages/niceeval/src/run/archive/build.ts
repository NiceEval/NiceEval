import { createRequire } from "node:module";
import type { AssertionFactValue } from "../../assertions/record/model.ts";
import { assertionTitle } from "../../assertions/record/title.ts";
import { readAttemptExecutionDuration } from "../../eval/record/eligibility.ts";
import { archivedEvaluationKind } from "../../inspection/archived.ts";
import {
  attemptAttachment,
  loadSelectedInspectionRuns,
  readInspectionAssertions,
  resolveInspectionMemberAttempt,
  runAttachment,
  type InspectionAssertionsRead,
  type LoadedInspectionRun,
  type ResolvedInspectionAttempt,
} from "../../inspection/facts.ts";
import { costUSDOf } from "../../inspection/overview.ts";
import { assertionScore } from "../../inspection/select.ts";
import type { InspectionFactSource } from "../../inspection/source.ts";
import {
  projectApplicationUsage,
  readCurrentAttachment,
  readInspectionAgentTurns,
  type InspectionAgentTurnsRead,
} from "../../inspection/trace.ts";
import { attemptVerdict } from "../../inspection/verdict.ts";
import { projectJudgeUsage } from "../../o11y/judge-usage-projection.ts";
import type { ModelRolesWire } from "../../model-roles.ts";
import type { AdapterIdentity } from "../../record/model/run-context.ts";
import { NiceEvalCurrentRecordAttachments, NiceEvalRecordAttachments } from "../../record/family/current.ts";
import type {
  ArchivedAttempt,
  ArchivedConversation,
  ArchivedGrading,
  ArchivedRunContent,
  ArchivedSlot,
} from "./format.ts";

let cachedNiceEvalVersion: string | undefined;

function readNiceEvalVersion(): string {
  if (cachedNiceEvalVersion !== undefined) return cachedNiceEvalVersion;
  try {
    const pkg = createRequire(import.meta.url)("../../../package.json") as { version?: unknown };
    cachedNiceEvalVersion = typeof pkg.version === "string" && pkg.version.length > 0 ? pkg.version : "0.0.0-unknown";
  } catch {
    cachedNiceEvalVersion = "0.0.0-unknown";
  }
  return cachedNiceEvalVersion;
}

type ArchivedCost = ArchivedAttempt["costs"][number];
type Entry = Extract<InspectionAssertionsRead, { readonly state: "available" }>["value"]["entries"][number];

/** What is written about one terminal Run, and how to get the conversation of each Attempt it executed. */
export interface RunArchiveContent {
  readonly run: ArchivedRunContent;
  readonly conversationOf: (attemptId: string) => ArchivedConversation | undefined;
}

/**
 * Collects a terminal Run from its published facts only. Verdict and Score are folded here, by the version that
 * wrote the Run, and never again by a reader. Results of other Runs are named by ID.
 */
export function buildRunArchive(source: InspectionFactSource, runId: string): RunArchiveContent {
  const resource = source.readRunResource(runId);
  const own = loadSelectedInspectionRuns(source, [runId])[0];
  if (own === undefined || resource === undefined || !("closeRevision" in resource))
    throw new Error(`Run ${runId} is not terminal`);
  const origins = new Set<string>(
    own.members.flatMap((member) =>
      member.attempt === null ? [] : [member.attempt.originRunId, member.grading.runId],
    ),
  );
  origins.delete(runId);
  const runs = [own, ...[...origins].flatMap((origin) => readableRun(source, origin))];
  const members = new Map(own.members.map((member) => [String(member.slotId), member]));
  const bindings = new Map(own.physical.members.map((member) => [member.slotId, member]));
  const executed = new Map<string, ResolvedInspectionAttempt>();
  const gradings: ArchivedGrading[] = [];
  const attempts: ArchivedAttempt[] = [];
  const kinds = new Map<string, "pass" | "score">();
  const manifests = readCurrentAttachment(
    NiceEvalCurrentRecordAttachments.identityManifests,
    runAttachment(own, NiceEvalRecordAttachments.identityManifests.family),
  );
  const manifestOf = new Map(
    manifests.state === "available" ? manifests.value.entries.map((entry) => [String(entry.evalId), entry]) : [],
  );
  for (const [evalId, { eval: definition }] of manifestOf) {
    const kind = definition?.evaluationKind;
    if (kind === "pass" || kind === "score") kinds.set(evalId, kind);
  }
  const slots = own.physical.slots.map((slot): ArchivedSlot => {
    const { slotId, evalId, attemptOrdinal, executionIdentityDigest, gradingIdentityDigest } = slot;
    const position = {
      slotId,
      evalId,
      attemptOrdinal,
      executionIdentityDigest,
      gradingIdentityDigest,
      ...(slot.runsAgent ? {} : { runsAgent: false as const }),
    };
    const member = members.get(slotId);
    const binding = bindings.get(slotId);
    if (member === undefined || binding === undefined) throw new Error(`Slot ${slotId} has no result`);
    if (member.attempt === null) return { ...position, result: { absenceReason: member.absenceReason } };
    const resolved = resolveInspectionMemberAttempt(runs, own, member);
    if (!("bindingRevision" in binding)) throw new Error(`Slot ${slotId} does not bind a published Attempt`);
    const kind = kinds.get(evalId) ?? (resolved === undefined ? undefined : evaluationKindOf(resolved));
    if (kind !== undefined) kinds.set(evalId, kind);
    if (member.action === "executed" || member.action === "regraded") {
      if (resolved === undefined) throw new Error(`Slot ${slotId} does not bind a published Attempt`);
      gradings.push(archivedGrading(resolved, kind));
      if (member.action === "executed") {
        executed.set(String(resolved.attempt.attemptId), resolved);
        attempts.push(archivedAttempt(resolved));
      }
    }
    return {
      ...position,
      result: {
        action: member.action,
        originRunId: member.attempt.originRunId,
        attemptId: member.attempt.attemptId,
        gradingId: member.grading.gradingId,
        revision: binding.bindingRevision,
      },
    };
  });
  const { execution, labels } = own.run.context;
  const presentation = readCurrentAttachment(
    NiceEvalCurrentRecordAttachments.experimentPresentation,
    runAttachment(own, NiceEvalRecordAttachments.experimentPresentation.family),
  );
  return {
    run: {
      niceevalVersion: readNiceEvalVersion(),
      runId,
      invocationId: own.physical.invocationId,
      experimentId: own.physical.experimentId,
      startedAt: resource.startedAt,
      completedAt: resource.completedAt,
      state: resource.state,
      createdRevision: resource.createdRevision,
      closeRevision: resource.closeRevision,
      conditions: {
        ...(presentation.state === "available" ? { displayName: presentation.value.displayName } : {}),
        labels: { ...labels },
        ...archivedAdapter(execution.adapter),
        ...(execution.models === undefined ? {} : { models: archivedModels(execution.models) }),
        ...(execution.model === null ? {} : { model: execution.model }),
        ...(execution.reasoningEffort === null ? {} : { reasoningEffort: execution.reasoningEffort }),
        flags: execution.flags as ArchivedRunContent["conditions"]["flags"],
        ...(execution.experimentHooks === undefined ? {} : { experimentHooks: execution.experimentHooks }),
      },
      evals: [...new Set(slots.map(({ evalId }) => evalId))].map((evalId) => ({
        evalId,
        ...evaluationKindField(kinds.get(evalId)),
        identityManifest: manifestOf.get(evalId) ?? null,
      })),
      slots,
      attempts,
      gradings,
    },
    conversationOf: (attemptId) => {
      const resolved = executed.get(attemptId);
      return resolved === undefined ? undefined : archivedConversation(agentTurnsOf(resolved));
    },
  };
}

function archivedAdapter(adapter: AdapterIdentity): Pick<ArchivedRunContent["conditions"], "adapter"> {
  if (adapter === null) return {};
  const { name, contract, behaviorRevision } = adapter;
  return { adapter: { name, contract, ...(behaviorRevision === null ? {} : { behaviorRevision }) } };
}

const archivedModels = (models: ModelRolesWire): NonNullable<ArchivedRunContent["conditions"]["models"]> =>
  Object.fromEntries(
    Object.entries(models).map(([role, { model, reasoningEffort }]) => [
      role,
      { ...(model === null ? {} : { model }), ...(reasoningEffort === null ? {} : { reasoningEffort }) },
    ]),
  );

/** A damaged origin that can never close still has readable bindings to it, which name its results by ID alone. */
function readableRun(source: InspectionFactSource, runId: string): readonly LoadedInspectionRun[] {
  try {
    return loadSelectedInspectionRuns(source, [runId]);
  } catch {
    return [];
  }
}

function evaluationKindOf(resolved: ResolvedInspectionAttempt): "pass" | "score" | undefined {
  const archived = archivedEvaluationKind(resolved.grading.run, resolved.attempt.evalId);
  if (archived !== undefined) return archived;
  const assertions = readInspectionAssertions(resolved);
  if (assertions.state !== "available") return undefined;
  const { evaluationKind, entries } = assertions.value;
  return (
    evaluationKind ?? (entries.some(({ contribution }) => contribution.state !== "not-scored") ? "score" : undefined)
  );
}

const agentTurnsOf = (resolved: ResolvedInspectionAttempt): InspectionAgentTurnsRead =>
  readInspectionAgentTurns(attemptAttachment(resolved, NiceEvalRecordAttachments.agentTurns.family));

function archivedAttempt(resolved: ResolvedInspectionAttempt): ArchivedAttempt {
  const activities = readCurrentAttachment(
    NiceEvalCurrentRecordAttachments.runnerActivities.attempt,
    attemptAttachment(resolved, NiceEvalRecordAttachments.runnerActivities.attempt.family),
  );
  const duration = activities.state === "available" ? readAttemptExecutionDuration(activities.value) : undefined;
  const usage = applicationUsageOf(resolved);
  const known = (metric: { readonly state: string; readonly value: number | null }): number | null =>
    metric.state === "available" ? metric.value : null;
  return {
    attemptId: resolved.attempt.attemptId,
    locator: resolved.locator,
    slotId: resolved.attempt.slotId,
    outcome: resolved.attempt.outcome,
    durationMs: duration?.state === "available" ? duration.duration.milliseconds : null,
    inputTokens: known(usage.totals.inputTotalTokens ?? usage.totals.inputTokens),
    outputTokens: known(usage.totals.outputTokens),
    ...attemptCosts(resolved, usage),
  };
}

const applicationUsageOf = (resolved: ResolvedInspectionAttempt) =>
  projectApplicationUsage(
    {
      adapterUsage: attemptAttachment(resolved, NiceEvalRecordAttachments.adapterUsage.family),
      agentTurns: attemptAttachment(resolved, NiceEvalRecordAttachments.agentTurns.family),
    },
    resolved.origin.run.context.execution.models,
  );

function attemptCosts(
  resolved: ResolvedInspectionAttempt,
  { totals }: ReturnType<typeof applicationUsageOf>,
): Pick<ArchivedAttempt, "costs" | "costComplete"> {
  if (attemptAttachment(resolved, NiceEvalRecordAttachments.adapterUsage.family) !== undefined) {
    if (totals.costs === undefined) return { costs: [], costComplete: false };
    // No call at all is a proven zero, which has no currency.
    const free = totals.requests.state === "available" && totals.requests.value === 0;
    return { costs: archivedCosts(totals.costs.values), costComplete: free || totals.costs.state === "complete" };
  }
  const cost = costUSDOf(resolved);
  return cost.state === "unavailable"
    ? { costs: [], costComplete: false }
    : {
        costs: archivedCosts([{ currency: "USD", value: String(cost.value), source: cost.source }]),
        costComplete: cost.state === "available",
      };
}

/** A sum that contains an estimate is an estimate. */
function archivedCosts(
  values: readonly { readonly currency: string; readonly value: string; readonly source: string }[],
): readonly ArchivedCost[] {
  return values.map(({ currency, value, source }) => ({
    currency,
    amount: Number(value),
    basis: source === "reported" ? "reported" : "estimated",
  }));
}

const evaluationKindField = (evaluationKind: "pass" | "score" | undefined) =>
  evaluationKind === undefined ? {} : { evaluationKind };

function archivedGrading(resolved: ResolvedInspectionAttempt, kind: "pass" | "score" | undefined): ArchivedGrading {
  const { gradingId, attemptId, cause, baseGradingId, skip } = resolved.grading.document;
  const assertions = readInspectionAssertions(resolved);
  const entries = assertions.state === "available" ? assertions.value.entries : [];
  const judge = readCurrentAttachment(
    NiceEvalCurrentRecordAttachments.judgeUsage,
    attemptAttachment(resolved, NiceEvalRecordAttachments.judgeUsage.family),
  );
  const judgeUsage = judge.state === "available" ? projectJudgeUsage(judge.value) : undefined;
  const judgeCosts = judgeUsage !== undefined && "totals" in judgeUsage ? judgeUsage.totals.costs : undefined;
  return {
    gradingId,
    originRunId: resolved.origin.run.runId,
    attemptId,
    cause,
    ...(baseGradingId === undefined ? {} : { baseGradingId }),
    // Without readable Assertions nothing proves a better outcome.
    verdict: attemptVerdict(resolved, assertions, kind) ?? "errored",
    ...(skip === undefined ? {} : { skip: { reason: skip.reason, truncated: skip.truncated } }),
    ...(assertions.state === "available" ? scoreFields(assertionScore(entries, kind)) : {}),
    judgeCosts: judgeCosts === undefined ? [] : archivedCosts(judgeCosts.values),
    judgeCostComplete: judgeCosts?.state === "complete",
    assertions: entries.map(archivedAssertion),
  };
}

/** `rawScore` without `score` means that some points could not be judged. */
function scoreFields(
  score: ReturnType<typeof assertionScore>,
): Pick<ArchivedGrading, "score" | "rawScore" | "zeroedByGate"> {
  switch (score.state) {
    case "not-scored":
      return {};
    case "unavailable":
      return { rawScore: score.earned };
    case "complete":
      return {
        score: score.earned,
        rawScore: score.rawEarned ?? score.earned,
        zeroedByGate: score.zeroedByGate ?? false,
      };
  }
}

function archivedAssertion(entry: Entry): ArchivedGrading["assertions"][number] {
  const { decision, contribution, policy, evaluation } = entry;
  const condition = policy.condition.state === "available" ? policy.condition.value.kind : undefined;
  const measurement = condition === "boolean" ? undefined : measuredValue(evaluation.observed);
  const results = {
    matched: condition === "record-only" ? "measured" : "passed",
    mismatched: "failed",
    unavailable: "unavailable",
    errored: "errored",
    "not-applicable": "unavailable",
  } as const;
  return {
    entryId: entry.entryId,
    label: assertionTitle(entry),
    result: results[decision.result],
    ...(measurement === undefined ? {} : { measurement }),
    ...(contribution.state === "not-scored" ? {} : { points: contribution.points }),
    gate: decision.gate !== "not-gate",
  };
}

/** Reads the fact named `value`, including its `{ state, value }` form. */
function measuredValue(fact: AssertionFactValue | undefined): number | undefined {
  if (fact?.kind !== "fields") return undefined;
  const value = fact.fields.find(({ label }) => label === "value")?.value;
  if (value?.kind === "value")
    return typeof value.value === "number" && Number.isFinite(value.value) ? value.value : undefined;
  return measuredValue(value);
}

/** Undefined when no conversation was collected. Texts are what the Record keeps, already redacted. */
function archivedConversation(turns: InspectionAgentTurnsRead): ArchivedConversation | undefined {
  if (turns.state !== "available") return undefined;
  const { collection, segments } = turns.value;
  const items = segments.flatMap((segment) => segment.items);
  const finishes = new Map(
    items.flatMap((item) =>
      item.kind === "tool-finish" && item.occurrence.state === "exact"
        ? [[item.occurrence.toolOccurrenceId, item] as const]
        : [],
    ),
  );
  const complete =
    collection.state === "complete" &&
    items.every(({ textTruncations }) => textTruncations === undefined) &&
    segments.every(
      ({ terminal }) =>
        terminal.state === "recorded" &&
        [terminal.evidenceCoverage.messages, terminal.evidenceCoverage.actions].every(
          ({ status }) => status === "complete",
        ),
    );
  type Item = (typeof items)[number];
  const archivedItems = (item: Item): ArchivedConversation["turns"][number]["items"] => {
    const other = (summary: string) => [{ kind: "other" as const, type: item.kind, summary }];
    switch (item.kind) {
      case "message":
        return [{ kind: "message", role: item.role, text: item.text }];
      case "tool-start": {
        const finish = finishes.get(item.toolOccurrenceId);
        return [
          {
            kind: "tool",
            name: item.tool,
            outcome: finish?.outcome ?? "unknown",
            inputSummary: item.inputSummary,
            outputSummary: finish?.outputSummary ?? "",
          },
        ];
      }
      case "tool-finish":
        return item.occurrence.state === "exact" ? [] : other(`${item.outcome}: ${item.outputSummary}`);
      case "subagent":
        return other(`${item.label} ${item.state}: ${item.summary}`);
      case "input-request":
        return other([item.promptSummary, item.responseSummary ?? item.state].join("\n"));
      case "skill-load":
      case "conversation-error":
        return other(`${item.code}: ${item.summary}`);
      case "thinking-summary":
      case "compaction":
      case "context-injection":
        return other(item.summary);
    }
  };
  return {
    coverage: complete ? "complete" : "partial",
    turns: segments.map(({ sessionId, terminal, items }) => ({
      session: sessionId,
      status: terminal.state === "recorded" ? terminal.status : "unknown",
      items: items.flatMap(archivedItems),
    })),
  };
}
