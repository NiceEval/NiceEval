import { Effect } from "effect";
import type { AttemptExecutionDurationRead } from "../eval/record/eligibility.ts";
import { EXECUTION_DURATION_DOMAIN } from "../eval/record/eligibility.ts";
import { NiceEvalRecordAttachments } from "../record/family/current.ts";
import type { ReadableAttempt, ReadableRun, RecordReadSession } from "../record/host/types.ts";
import type { RecordReaderReadError } from "../record/reader/errors.ts";
import {
  decodeStoredArchivedRun,
  type ArchivedAttempt,
  type ArchivedGrading,
  type ArchivedRun,
} from "../run/archive/index.ts";

/** What an archive says about one published result. The version that ran it decided all of it. */
export interface ArchivedResult {
  readonly attempt: ArchivedAttempt;
  readonly grading: ArchivedGrading;
}

const runsByReader = new WeakMap<RecordReadSession, Map<string, ArchivedRun | undefined>>();

/** Undefined for a Run with full evidence. */
export const readArchivedRun = Effect.fn("readArchivedRun")(function* (
  reader: RecordReadSession,
  run: { readonly owner: ReadableRun["owner"]; readonly runId: string },
): Effect.fn.Return<ArchivedRun | undefined, RecordReaderReadError> {
  let runs = runsByReader.get(reader);
  if (runs === undefined) runsByReader.set(reader, (runs = new Map()));
  if (runs.has(run.runId)) return runs.get(run.runId);
  const read = yield* reader.read(run.owner, NiceEvalRecordAttachments.archivedRun);
  const archived =
    read.state === "available"
      ? decodeStoredArchivedRun(run.runId, yield* read.content.bytes(read.value.run))
      : undefined;
  runs.set(run.runId, archived);
  return archived;
});

/** Undefined for a result with full evidence. The grading can come from a later archived Run than the Attempt. */
export const readArchivedResult = Effect.fn("readArchivedResult")(function* (
  reader: RecordReadSession,
  { document, grading, origin }: ReadableAttempt,
): Effect.fn.Return<ArchivedResult | undefined, RecordReaderReadError> {
  const executedBy = yield* readArchivedRun(reader, origin);
  const attempt = executedBy?.attempts.find(({ attemptId }) => attemptId === document.attemptId);
  if (executedBy === undefined || attempt === undefined) return undefined;
  const { gradingId, runId } = grading.document;
  let gradedBy: ArchivedRun | undefined = executedBy;
  if (runId !== origin.runId) {
    const [ref] = (yield* reader.selectRuns({ runIds: [runId] })).runRefs;
    const run = ref === undefined ? undefined : yield* reader.readRun(ref);
    gradedBy =
      run?.state === "available" ? yield* readArchivedRun(reader, { owner: run.value.owner, runId }) : undefined;
  }
  const conclusion = gradedBy?.gradings.find(
    (entry) => entry.gradingId === gradingId && entry.attemptId === attempt.attemptId,
  );
  return conclusion === undefined ? undefined : { attempt, grading: conclusion };
});

export const archivedDuration = ({ attempt }: ArchivedResult): AttemptExecutionDurationRead =>
  attempt.durationMs === null
    ? { state: "unavailable", reason: "timing-partial" }
    : { state: "available", duration: { domain: EXECUTION_DURATION_DOMAIN, milliseconds: attempt.durationMs } };
