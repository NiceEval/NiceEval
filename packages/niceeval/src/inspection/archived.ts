import {
  isArchivedRunFamily,
  readStoredArchivedConversation,
  readStoredArchivedRun,
  readStoredRunArchive,
  type ArchivedAttempt,
  type ArchivedConversation,
  type ArchivedGrading,
  type ArchivedRun,
  type ReadRunArchive,
  type StoredRunArchiveSource,
} from "../run/archive/index.ts";
import type { LoadedInspectionRun, ResolvedInspectionAttempt } from "./facts.ts";
import type { InspectionAttemptResult } from "./results.ts";

const archivedRuns = new WeakMap<LoadedInspectionRun, ArchivedRun>();

function storedArchive(run: LoadedInspectionRun): StoredRunArchiveSource {
  return {
    contents: run.attachments.find(({ physical }) => isArchivedRunFamily(physical.family))?.physical.contents ?? [],
    readPage: run.source.readContentPage,
  };
}

/** The archive that a loaded Run came from. Undefined for a Run with full evidence. */
export function archivedRunOf(run: LoadedInspectionRun): ArchivedRun | undefined {
  if (run.physical.source !== "archive") return undefined;
  let archived = archivedRuns.get(run);
  if (archived === undefined)
    archivedRuns.set(run, (archived = readStoredArchivedRun(storedArchive(run), run.run.runId).value));
  return archived;
}

/** The files that a loaded Run came from. Undefined for a Run with full evidence. */
export const archivedFilesOf = (run: LoadedInspectionRun): ReadRunArchive | undefined =>
  run.physical.source === "archive" ? readStoredRunArchive(storedArchive(run), run.run.runId) : undefined;

export function archivedAttemptOf(resolved: ResolvedInspectionAttempt): ArchivedAttempt | undefined {
  return archivedRunOf(resolved.origin)?.attempts.find(({ attemptId }) => attemptId === resolved.attempt.attemptId);
}

/** Verdict and Score as the version that published this grading decided them. */
export function archivedGradingOf(resolved: ResolvedInspectionAttempt): ArchivedGrading | undefined {
  const { attemptId, gradingId } = resolved.grading.document;
  return archivedRunOf(resolved.grading.run)?.gradings.find(
    (grading) => grading.gradingId === gradingId && grading.attemptId === attemptId,
  );
}

/** Undefined when none was collected or it is not in the archive; `archivedAttemptOf` tells the two apart. */
export function archivedConversationOf(resolved: ResolvedInspectionAttempt): ArchivedConversation | undefined {
  const attempt = archivedAttemptOf(resolved);
  return attempt === undefined
    ? undefined
    : readStoredArchivedConversation(storedArchive(resolved.origin), resolved.origin.run.runId, attempt)?.value;
}

export function archivedEvaluationKind(run: LoadedInspectionRun, evalId: string): "pass" | "score" | undefined {
  return archivedRunOf(run)?.evals.find((entry) => entry.evalId === evalId)?.evaluationKind;
}

/** The Score of an archived grading, in the form that recorded Assertions are folded into. */
export function archivedScore({
  score,
  rawScore,
  zeroedByGate,
  assertions,
}: ArchivedGrading): InspectionAttemptResult["score"] {
  if (rawScore === undefined) return { state: "not-scored" };
  const scored = assertions.flatMap(({ points, result }) => (points === undefined ? [] : [{ points, result }]));
  const possible = scored.reduce((sum, { points }) => sum + points, 0);
  if (score === undefined)
    return {
      state: "unavailable",
      earned: rawScore,
      possible,
      unavailable: scored.filter(({ result }) => result === "unavailable" || result === "errored").length,
    };
  return { state: "complete", earned: score, rawEarned: rawScore, zeroedByGate: zeroedByGate ?? false, possible };
}
