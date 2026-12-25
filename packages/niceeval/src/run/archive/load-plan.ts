import { RunArchiveInvalid, type ArchivedRun } from "./format.ts";

export interface ArchiveLoadPlan {
  /** Every Run comes after the Runs whose Attempts and gradings it refers to. */
  readonly runs: readonly ArchivedRun[];
  readonly invalid: readonly RunArchiveInvalid[];
}

const compare = (left: string | number, right: string | number) => (left === right ? 0 : left < right ? -1 : 1);

/**
 * Orders archives for loading. A binding names the Run of the Attempt, but its
 * grading can belong to a third Run, so gradings are looked up in all archives.
 */
export function planArchiveLoad(archives: readonly ArchivedRun[]): ArchiveLoadPlan {
  const candidates = [...archives].sort(
    (left, right) =>
      compare(left.createdRevision, right.createdRevision) ||
      compare(left.startedAt, right.startedAt) ||
      compare(left.runId, right.runId),
  );
  const invalid = new Map<string, RunArchiveInvalid>();
  const attemptOwner = new Map<string, string>();
  const gradingOwner = new Map<string, string>();
  const gradingKey = (attemptId: string, gradingId: string) => `${attemptId}/${gradingId}`;
  for (const run of candidates) {
    const attemptIds = run.attempts.map(({ attemptId }) => attemptId);
    const gradingIds = run.gradings.map(({ attemptId, gradingId }) => gradingKey(attemptId, gradingId));
    const taken = attemptIds.find((id) => attemptOwner.has(id)) ?? gradingIds.find((id) => gradingOwner.has(id));
    if (taken !== undefined) {
      const { runId } = run;
      const message = `${taken} already belongs to another archived Run`;
      invalid.set(runId, new RunArchiveInvalid({ runId, reason: "duplicate-id", message }));
      continue;
    }
    for (const id of attemptIds) attemptOwner.set(id, run.runId);
    for (const id of gradingIds) gradingOwner.set(id, run.runId);
  }

  const loaded = new Set<string>();
  const runs: ArchivedRun[] = [];
  let waiting = candidates.filter(({ runId }) => !invalid.has(runId));
  /** The first reference that no loaded Run provides yet. */
  const missing = (run: ArchivedRun): { readonly what: string; readonly runId: string | undefined } | undefined => {
    for (const { result } of run.slots) {
      if ("absenceReason" in result || result.action === "executed") continue;
      if (attemptOwner.get(result.attemptId) !== result.originRunId || !loaded.has(result.originRunId))
        return { what: `Attempt ${result.attemptId} of Run ${result.originRunId}`, runId: result.originRunId };
      if (result.action === "regraded") continue;
      const owner = gradingOwner.get(gradingKey(result.attemptId, result.gradingId));
      if (owner === undefined || !loaded.has(owner))
        return { what: `grading ${result.gradingId} of ${result.attemptId}`, runId: owner };
    }
    return undefined;
  };
  // References normally point to earlier Runs, so one pass is usually enough.
  for (let progress = true; progress && waiting.length > 0; ) {
    const later: ArchivedRun[] = [];
    for (const run of waiting) {
      if (missing(run) !== undefined) {
        later.push(run);
        continue;
      }
      loaded.add(run.runId);
      runs.push(run);
    }
    progress = later.length < waiting.length;
    waiting = later;
  }
  for (const run of waiting) {
    const { runId } = run;
    const { what, runId: missingRunId } = missing(run)!;
    invalid.set(
      runId,
      new RunArchiveInvalid({
        runId,
        reason: "reference-missing",
        message: `${what} is not in the archive`,
        missingRunId,
      }),
    );
  }
  return {
    runs,
    invalid: candidates.flatMap(({ runId }) => {
      const problem = invalid.get(runId);
      return problem === undefined ? [] : [problem];
    }),
  };
}
