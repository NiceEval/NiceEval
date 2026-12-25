// @concord-file
// @concord-implements docs/feature/inspection/architecture.md
import { compareCanonicalIdentity } from "../record/model/identifiers.ts";
import type { RunSummary } from "../run/protocol.ts";
import type { ReadableRunResource } from "../run/storage/types.ts";
import { loadInspectionRuns, loadSelectedInspectionRuns } from "./facts.ts";
import { declaredRunsInput, projectInput, type FrozenProjectInput } from "./project-input.ts";
import type { InspectionFactSource } from "./source.ts";

const RUN_LIST_PAGE_SIZE = 100;

export function positionKey(id: string, evalId: string, ordinal: number) {
  return JSON.stringify([id, evalId, ordinal]);
}

export function isSuperseded(slot: FrozenProjectInput["assessments"][number]) {
  return (
    slot.state === "gap" &&
    (slot.reason === "identity-mismatch" ||
      slot.reason === "grading-identity-mismatch" ||
      slot.reason === "adoption-unproven")
  );
}

function summary(run: ReadableRunResource): RunSummary {
  return {
    runId: run.runId,
    invocationId: run.invocationId,
    experimentId: run.experimentId,
    state: run.state,
    startedAt: run.startedAt,
    ...("completedAt" in run ? { completedAt: run.completedAt } : {}),
    coverage: { expected: run.expected, published: run.published, missing: run.missing },
  };
}

// Resource pages are ordered by Run ID. Choose winners before paging, filtering
// or loading Cores, including an active plan without any published Attempt.
function* resources(source: InspectionFactSource, experimentId?: string) {
  let cursor = "";
  for (;;) {
    const page = source.readRunResourcePage(cursor, RUN_LIST_PAGE_SIZE, experimentId);
    yield* page.runs;
    if (page.nextAfterRunId === null) break;
    if (page.nextAfterRunId <= cursor) throw new Error("Invalid Run resource cursor");
    cursor = page.nextAfterRunId;
  }
}

export function latestPlans(runs: Iterable<ReadableRunResource>) {
  const latest = new Map<string, ReadableRunResource>();
  for (const run of runs) {
    const previous = latest.get(run.experimentId);
    if (
      previous === undefined ||
      run.startedAt > previous.startedAt ||
      (run.startedAt === previous.startedAt && compareCanonicalIdentity(run.runId, previous.runId) < 0)
    )
      latest.set(run.experimentId, run);
  }
  return [...latest.values()].sort((a, b) => compareCanonicalIdentity(a.runId, b.runId));
}

function currentPlans(source: InspectionFactSource) {
  const input = declaredRunsInput(source);
  if (input === undefined) return latestPlans(resources(source));
  const positions = new Set(input.positions.map((slot) => positionKey(slot.experimentId, slot.evalId, slot.attempt)));
  return latestPlans(input.resources).filter((run) =>
    run.slots.some((slot) => positions.has(positionKey(run.experimentId, slot.evalId, slot.attemptOrdinal))),
  );
}

export function listRecordedPlans(source: InspectionFactSource, afterRunId: string, includeHistory: boolean) {
  if (includeHistory) {
    const page = source.readRunResourcePage(afterRunId, RUN_LIST_PAGE_SIZE);
    return { items: page.runs.map(summary), next: page.nextAfterRunId };
  }
  const remaining = currentPlans(source).filter((run) => compareCanonicalIdentity(run.runId, afterRunId) > 0);
  const items = remaining.slice(0, RUN_LIST_PAGE_SIZE).map(summary);
  return { items, next: remaining.length > items.length ? items.at(-1)!.runId : null };
}

export function loadRecordedPlans(
  source: InspectionFactSource,
  experimentIds: readonly string[] | undefined,
  includeHistory = false,
) {
  if (includeHistory) {
    return experimentIds === undefined
      ? loadInspectionRuns(source)
      : loadSelectedInspectionRuns(
          source,
          experimentIds.flatMap((id) => source.findExperimentRunIds(id)),
        );
  }
  const current = projectInput(source);
  if (current !== undefined) {
    // These Cores and their origins are already pinned to the same project cutoff.
    const ids = new Set(
      latestPlans(current.resources)
        .filter((run) => experimentIds === undefined || experimentIds.includes(run.experimentId))
        .map((run) => run.runId),
    );
    return current.runs.filter(({ run }) => ids.has(run.runId));
  }
  const plans =
    experimentIds === undefined
      ? latestPlans(resources(source))
      : experimentIds.flatMap((id) => latestPlans(resources(source, id)));
  return loadSelectedInspectionRuns(
    source,
    plans.map(({ runId }) => runId),
  );
}
