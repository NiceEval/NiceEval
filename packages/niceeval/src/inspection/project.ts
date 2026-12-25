import { Schema } from "effect";
import { resolveInspectionMemberAttempt } from "./facts.ts";
import { attemptVerdict } from "./verdict.ts";
import { isSuperseded, positionKey as logicalKey } from "./run-selection.ts";
import { aggregateInspectionCurrentSlots, selectInspectionOverview } from "./overview.ts";
import type { FrozenProjectInput } from "./project-input.ts";
import { InspectionProjectResultSchema, type InspectionProjectResult } from "./project-result.ts";
import type { ExecutionGapReason } from "../runner/reuse-plan.ts";

export function selectInspectionProject(
  input: FrozenProjectInput,
  experimentIds?: readonly string[],
  includeHistory = false,
): InspectionProjectResult {
  const selectedIds = new Set(experimentIds ?? input.target.experiments.map((experiment) => experiment.experimentId));
  const assessments = input.assessments.filter((slot) => selectedIds.has(slot.experimentId));
  const unplanned = input.target.unplanned.filter((slot) => selectedIds.has(slot.experimentId));
  // Select historical entrances before aggregation; they never contribute quality.
  const previous = new Map<string, InspectionProjectResult["history"][number]>();
  const recorded = [...input.runs].sort(
    (left, right) =>
      (left.physical.createdRevision ?? 0) - (right.physical.createdRevision ?? 0) ||
      compare(left.run.runId, right.run.runId),
  );
  const historical = includeHistory ? recorded : [];
  for (const run of historical)
    for (const slot of run.run.expectedSlots) {
      const member = run.members.find((member) => member.slotId === slot.slotId);
      const resolved = member === undefined ? undefined : resolveInspectionMemberAttempt(input.runs, run, member);
      previous.set(logicalKey(run.run.experimentId, slot.evalId, slot.attemptOrdinal), {
        experimentId: run.run.experimentId,
        evalId: slot.evalId,
        attemptOrdinal: slot.attemptOrdinal,
        sourceRunId: run.run.runId,
        locator: resolved?.locator ?? null,
      });
    }
  // A newer Run with no published Core is still the latest history occurrence.
  const unpublished = includeHistory
    ? input.resources.filter((resource) => !input.runs.some((run) => run.run.runId === resource.runId))
    : [];
  for (const resource of unpublished.sort(
    (left, right) => left.createdRevision - right.createdRevision || compare(left.runId, right.runId),
  )) {
    for (const slot of resource.slots) {
      const key = logicalKey(resource.experimentId, slot.evalId, slot.attemptOrdinal);
      const old = previous.get(key);
      const oldRevision =
        old === undefined ? -1 : (input.resources.find((run) => run.runId === old.sourceRunId)?.createdRevision ?? 0);
      if (
        resource.createdRevision < oldRevision ||
        (resource.createdRevision === oldRevision && old !== undefined && compare(resource.runId, old.sourceRunId) <= 0)
      )
        continue;
      previous.set(
        key,
        Schema.decodeUnknownSync(InspectionProjectResultSchema.fields.history.value)({
          experimentId: resource.experimentId,
          evalId: slot.evalId,
          attemptOrdinal: slot.attemptOrdinal,
          sourceRunId: resource.runId,
          locator: null,
        }),
      );
    }
  }
  const currentPositions = new Set(
    [...input.target.slots, ...input.target.unplanned].map((slot) =>
      logicalKey(slot.experimentId, slot.evalId, slot.attempt),
    ),
  );
  function latestPublished(runs: FrozenProjectInput["runs"], position: Position) {
    for (const run of runs.toReversed()) {
      if (run.run.experimentId !== position.experimentId) continue;
      const resolved = recordedPosition(input, run, position)?.resolved;
      if (resolved !== undefined) return { sourceRunId: run.run.runId, resolved };
    }
    return undefined;
  }
  function previousResult(position: Position) {
    const published = latestPublished(historical, position);
    return published === undefined ? null : { sourceRunId: published.sourceRunId, locator: published.resolved.locator };
  }
  const assessed = assessments.map((slot) => {
    const position = {
      experimentId: slot.experimentId as InspectionProjectResult["plannedAttempts"][number]["experimentId"],
      evalId: slot.evalId as InspectionProjectResult["plannedAttempts"][number]["evalId"],
      attemptOrdinal: slot.attempt,
    };
    // The mismatch that decided the gap comes first; an accepted difference only explains a reuse.
    const explained = slot.comparisons.filter(({ explanation }) => explanation !== undefined);
    const explanation = (explained.find(({ result }) => result === "mismatch") ?? explained[0])?.explanation;
    if (slot.state === "reuse")
      return {
        ...position,
        state: "reuse" as const,
        ...(explanation?.kind === "match" ? { explanation } : {}),
        ...{
          sourceRunId: slot.source.sourceBarrier.runId,
          locator: slot.source.locator,
          relation: slot.source.relation,
          action: slot.source.action,
        },
      };
    const resource = input.resources.find((resource) => resource.runId === slot.sourceBarrier?.runId);
    const reason =
      slot.reason === "source-member-missing" && resource?.state === "active" ? "pending" : gapReason(slot.reason);
    return {
      ...position,
      state: "gap" as const,
      reason,
      sourceRunId: !includeHistory && isSuperseded(slot) ? null : (slot.sourceBarrier?.runId ?? null),
      latestAttempt: latestAttempt(input, slot),
      previous: previousResult(slot),
      ...(explanation === undefined ? {} : { explanation }),
      issues: [
        ...slot.issues.map((issue) => ({ code: issue.code, path: [...issue.path] })),
        { reason: slot.reason, scope: slot.scope },
      ],
    };
  });
  // Without an execution identity nothing proves these results stale, so the latest one stays readable.
  const uncompared = unplanned.map((slot) => {
    const latest = latestPublished(recorded, slot);
    return {
      experimentId: slot.experimentId as InspectionProjectResult["plannedAttempts"][number]["experimentId"],
      evalId: slot.evalId as InspectionProjectResult["plannedAttempts"][number]["evalId"],
      attemptOrdinal: slot.attempt,
      state: "gap" as const,
      reason: "applicability-unknown" as const,
      blocker: slot.blocker,
      sourceRunId: latest?.sourceRunId ?? null,
      latestAttempt:
        latest === undefined
          ? null
          : {
              locator: latest.resolved.locator,
              verdict: attemptVerdict(latest.resolved, undefined, slot.evaluationKind) ?? null,
            },
      previous: previousResult(slot),
      issues: [],
    };
  });
  const plannedAttempts = [...assessed, ...uncompared].sort(comparePositions);
  const overview = aggregateProjectPositions(input, selectedIds, assessments);
  const covered = plannedAttempts.filter((slot) => slot.state === "reuse").length;
  const history = [...previous.values()]
    .filter(
      (slot) =>
        !currentPositions.has(logicalKey(slot.experimentId, slot.evalId, slot.attemptOrdinal)) &&
        (experimentIds === undefined || selectedIds.has(slot.experimentId)),
    )
    .sort(comparePositions);
  return Schema.decodeUnknownSync(InspectionProjectResultSchema)({
    targetIdentity: input.target.identity,
    coverage: { expected: plannedAttempts.length, covered, gaps: plannedAttempts.length - covered },
    plannedAttempts,
    totals: overview.totals,
    experiments: overview.experiments,
    cells: overview.cells,
    history,
  });
}

interface Position {
  readonly experimentId: string;
  readonly evalId: string;
  readonly attempt: number;
}

function recordedPosition(input: FrozenProjectInput, target: FrozenProjectInput["runs"][number], position: Position) {
  const slot = target.run.expectedSlots.find(
    (expected) => expected.evalId === position.evalId && expected.attemptOrdinal === position.attempt,
  );
  const member = target.members.find((member) => member.slotId === slot?.slotId);
  const resolved = member === undefined ? undefined : resolveInspectionMemberAttempt(input.runs, target, member);
  return slot && member && resolved ? { target, slot, member, resolved } : undefined;
}

// Attempts recorded under another identity stay behind the explicit history request.
function latestAttempt(
  input: FrozenProjectInput,
  slot: Extract<FrozenProjectInput["assessments"][number], { state: "gap" }>,
) {
  const candidate = slot.candidate;
  if (candidate === undefined || isSuperseded(slot)) return null;
  const run = input.runs.find((run) => run.run.runId === candidate.sourceRunId);
  const resolved = run === undefined ? undefined : recordedPosition(input, run, slot)?.resolved;
  if (resolved === undefined) return null;
  return {
    locator: candidate.locator,
    verdict: attemptVerdict(resolved, undefined, slot.evaluationKind) ?? null,
  };
}

// Current coverage counts reusable results. Recorded plans also retain published
// errors and skips so that changing another Eval cannot turn them into gaps.
export function aggregateProjectPositions(
  input: FrozenProjectInput,
  selectedIds: ReadonlySet<string>,
  assessments: FrozenProjectInput["assessments"],
  recordedPlans?: FrozenProjectInput["runs"],
) {
  const planFor = (position: Position) => recordedPlans?.find((run) => run.run.experimentId === position.experimentId);
  // A recorded plan keeps the positions it declared, even when the current project cannot compare them.
  const unplanned = input.target.unplanned.filter(
    (slot) =>
      selectedIds.has(slot.experimentId) &&
      (recordedPlans === undefined ||
        planFor(slot)?.run.expectedSlots.some(
          (expected) => expected.evalId === slot.evalId && expected.attemptOrdinal === slot.attempt,
        )),
  );
  function targetFor(slot: (typeof assessments)[number] | (typeof unplanned)[number]) {
    if (!("state" in slot)) return planFor(slot);
    if (recordedPlans !== undefined) return isSuperseded(slot) ? undefined : planFor(slot);
    if (slot.state !== "reuse") return undefined;
    return input.runs.find((run) => run.run.runId === slot.source.sourceRunId);
  }
  const overview = aggregateInspectionCurrentSlots(
    [...assessments, ...unplanned].map((slot) => {
      const experiment = input.target.experiments.find((experiment) => experiment.experimentId === slot.experimentId)!;
      const target = targetFor(slot);
      const recorded = target === undefined ? undefined : recordedPosition(input, target, slot);
      if (recordedPlans === undefined && target !== undefined && !recorded)
        throw new Error("Current result is missing its assessed Attempt");
      return {
        experimentId: slot.experimentId,
        evalId: slot.evalId,
        attemptOrdinal: slot.attempt,
        evaluationKind: slot.evaluationKind,
        adapter: experiment.adapter,
        model: experiment.model ?? null,
        labels: experiment.labels,
        recorded,
      };
    }),
  );
  const empty = selectInspectionOverview([]).totals;
  const experiments = input.target.experiments
    .filter((experiment) => selectedIds.has(experiment.experimentId))
    .map(
      (experiment) =>
        overview.experiments.find((entry) => entry.experimentId === experiment.experimentId) ?? {
          ...empty,
          experimentId: experiment.experimentId,
          adapter: { state: "available" as const, value: experiment.adapter },
          model:
            experiment.model === undefined
              ? { state: "unavailable" as const }
              : { state: "available" as const, value: experiment.model },
          labels: {},
          plugins: [],
          groups: [],
        },
    );
  return { ...overview, experiments };
}

function gapReason(
  reason: ExecutionGapReason,
): Extract<InspectionProjectResult["plannedAttempts"][number], { state: "gap" }>["reason"] {
  switch (reason) {
    case "no-source-run":
    case "source-slot-missing":
      return "no-result";
    case "source-member-missing":
      return "not-published";
    case "identity-mismatch":
      return "identity-mismatch";
    case "grading-identity-mismatch":
      return "grading-identity-mismatch";
    case "attempt-outcome-ineligible":
    case "verdict-ineligible":
      return "outcome-ineligible";
    case "dynamic-module-unresolved":
      return "dynamic-module-unresolved";
    case "score-incomplete":
      return "score-incomplete";
    case "timeout-exceeded":
      return "timeout-exceeded";
    case "adoption-unproven":
      return "adoption-unproven";
    case "stateful-input":
      return "stateful-input";
    default:
      return "evidence-unavailable";
  }
}
type OrderedPosition = Pick<
  InspectionProjectResult["plannedAttempts"][number],
  "experimentId" | "evalId" | "attemptOrdinal"
>;
function comparePositions(left: OrderedPosition, right: OrderedPosition): number {
  return (
    compare(left.experimentId, right.experimentId) ||
    compare(left.evalId, right.evalId) ||
    left.attemptOrdinal - right.attemptOrdinal
  );
}

function compare(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}
