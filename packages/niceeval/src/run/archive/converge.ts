import { Clock, Context, Effect, Fiber } from "effect";
import { archivedFilesOf } from "../../inspection/archived.ts";
import { loadSelectedInspectionRuns } from "../../inspection/facts.ts";
import { SqliteRecordError } from "../../record/sqlite/errors.ts";
import { openInspectionSource, type InspectionFactSource } from "../../inspection/source.ts";
import { ProjectStateDatabase, type ProjectStateDatabaseService } from "../../record/sqlite/project-state-database.ts";
import { recordSqlitePath } from "../../record/sqlite/project-store.ts";
import { closeAbandonedRun, type RunOwnerNotStopped } from "../recovery.ts";
import {
  placeStagedRunArchive,
  readRunArchiveIndex,
  readRunResource,
  type RunArchiveIndex,
  type RunStorageCommandError,
} from "../storage/sqlite.ts";
import { buildRunArchive } from "./build.ts";
import {
  isRunArchiveReady,
  projectArchiveRoot,
  removeRunArchive,
  removeUnfinishedRunArchives,
  restoreRunArchive,
  RunArchiveFileError,
  runsWithArchiveFiles,
  writeRunArchive,
  type RunArchivePlacement,
} from "./index.ts";
import { reportArchiveNotice } from "./notices.ts";

const PENDING_ADVICE =
  "Its results are safe and unchanged. Fix the directory permissions or the disk space; the next command that " +
  "writes results tries again. Do this before upgrading NiceEval.";

function reasonOf(cause: unknown): string {
  if (cause instanceof RunArchiveFileError) return `${cause.path}: ${cause.code}`;
  return cause instanceof Error ? cause.message : String(cause);
}

const reportPending = Effect.fnUntraced(function* (recordStorageRoot: string, runId: string, cause: unknown) {
  // Its deletion in another process also removes the files that were being written.
  const index = yield* Effect.result(readRunArchiveIndex(recordStorageRoot));
  if (index._tag === "Success" && index.success.deleted.includes(runId)) return;
  yield* reportArchiveNotice({
    code: "archive-pending",
    runId,
    message: `The archive of Run ${runId} was not written: ${reasonOf(cause)}. ${PENDING_ADVICE}`,
    data: cause instanceof RunArchiveFileError ? { path: cause.path, cause: cause.code } : { cause: reasonOf(cause) },
  });
});

const removeDeleted = (archiveRoot: string, runId: string) =>
  removeRunArchive(archiveRoot, runId).pipe(
    Effect.catch((cause) =>
      reportArchiveNotice({
        code: "archive-cleanup-pending",
        runId,
        message:
          `Run ${runId} is deleted, but files of its archive remain and may contain conversations: ${reasonOf(cause)}. ` +
          "They are never loaded again. Fix the directory permissions; the next command that writes results removes them. " +
          "Do this before upgrading NiceEval.",
        data: { path: cause.path, cause: cause.code },
      }),
    ),
  );

/** How long one command waits in total for the write lock to place archives, and when it says that it waits. */
export const RunArchiveWait = Context.Reference<{ readonly limitMs: number; readonly noticeAfterMs: number }>(
  "niceeval/run/ArchiveWait",
  { defaultValue: () => ({ limitMs: 30_000, noticeAfterMs: 2_000 }) },
);

/** One wait for all archives of a command. A store that stays busy would otherwise delay it once for each Run. */
interface WriteWait {
  remainingMs: number;
  noticed: boolean;
  /** Set once the store stayed busy for the whole wait. */
  busy: SqliteRecordError | undefined;
}

const newWriteWait = Effect.map(
  RunArchiveWait,
  ({ limitMs }): WriteWait => ({ remainingMs: limitMs, noticed: false, busy: undefined }),
);

const isBusy = (cause: unknown): cause is SqliteRecordError =>
  cause instanceof SqliteRecordError && cause.code === "record-write-busy";

/** Runs one write with what is left of the wait, and says once that another process holds the store. */
const waiting = Effect.fnUntraced(function* <A, E, R>(
  wait: WriteWait,
  write: (deadlineEpochMs: number) => Effect.Effect<A, E, R>,
) {
  if (wait.busy !== undefined) return yield* Effect.fail(wait.busy);
  const { noticeAfterMs } = yield* RunArchiveWait;
  const started = yield* Clock.currentTimeMillis;
  const notice = yield* Effect.forkChild(
    Effect.gen(function* () {
      if (wait.noticed) return;
      yield* Effect.sleep(noticeAfterMs);
      wait.noticed = true;
      yield* reportArchiveNotice({
        code: "archive-waiting",
        message: `Waiting up to ${Math.ceil(wait.remainingMs / 1_000)}s to write archives: another process is writing results.`,
      });
    }),
  );
  return yield* write(started + wait.remainingMs).pipe(
    Effect.tapError((cause) =>
      Effect.sync(() => {
        if (isBusy(cause)) wait.busy = cause;
      }),
    ),
    Effect.ensuring(
      Effect.gen(function* () {
        yield* Fiber.interrupt(notice);
        wait.remainingMs -= (yield* Clock.currentTimeMillis) - started;
      }),
    ),
  );
});

const placeInStore =
  (
    recordStorageRoot: string,
    runId: string,
    wait: WriteWait,
  ): RunArchivePlacement<RunArchiveFileError | RunStorageCommandError, ProjectStateDatabase> =>
  (stage) =>
    Effect.gen(function* () {
      const archiveRoot = projectArchiveRoot(recordStorageRoot);
      const placed = yield* waiting(wait, (deadlineEpochMs) =>
        placeStagedRunArchive(recordStorageRoot, { runId, archiveRoot, stage, deadlineEpochMs }),
      );
      if (placed.state !== "failed") return placed.state;
      const { path, code, message } = placed;
      return yield* new RunArchiveFileError({ runId, operation: "write", path, code, message });
    });

const writeOne = Effect.fnUntraced(function* (
  source: InspectionFactSource,
  recordStorageRoot: string,
  runId: string,
  wait: WriteWait,
) {
  // Building an archive that cannot be placed would only take time.
  if (wait.busy !== undefined) return yield* Effect.fail(wait.busy);
  const archiveRoot = projectArchiveRoot(recordStorageRoot);
  const place = placeInStore(recordStorageRoot, runId, wait);
  const loaded = yield* Effect.try({
    try: () => {
      source.beginOperation();
      const run = loadSelectedInspectionRuns(source, [runId])[0];
      if (run === undefined) return undefined;
      return { files: archivedFilesOf(run), run };
    },
    catch: (cause) => cause,
  });
  // Deleted meanwhile.
  if (loaded === undefined) return;
  if (loaded.files !== undefined) return yield* restoreRunArchive(archiveRoot, loaded.files, place);
  const content = yield* Effect.try({ try: () => buildRunArchive(source, runId), catch: (cause) => cause });
  const { omittedConversations } = yield* writeRunArchive(
    archiveRoot,
    content.run,
    (attemptId) => Effect.try({ try: () => content.conversationOf(attemptId), catch: (cause) => cause }),
    place,
  );
  if (omittedConversations.length === 0) return;
  const locators = content.run.attempts
    .filter(({ attemptId }) => omittedConversations.includes(attemptId))
    .map(({ locator }) => locator);
  yield* reportArchiveNotice({
    code: "archive-conversation-too-large",
    runId,
    message: `Conversations above 256 MiB were left out of the archive of Run ${runId}: ${locators.join(", ")}. Their results are archived.`,
    data: { attempts: locators },
  });
});

const writeArchives = Effect.fnUntraced(function* (
  recordStorageRoot: string,
  runIds: readonly string[],
  wait: WriteWait,
) {
  if (runIds.length === 0) return;
  yield* Effect.scoped(
    Effect.gen(function* () {
      const source = yield* openInspectionSource({
        kind: "project-record",
        databasePath: recordSqlitePath(recordStorageRoot),
      });
      for (const runId of runIds)
        yield* writeOne(source, recordStorageRoot, runId, wait).pipe(
          Effect.catch((cause) => reportPending(recordStorageRoot, runId, cause)),
        );
    }),
  ).pipe(
    Effect.catch((cause) =>
      Effect.forEach(runIds, (runId) => reportPending(recordStorageRoot, runId, cause), { discard: true }),
    ),
  );
});

const settledOrigins = new Set<string>();
const originKey = (recordStorageRoot: string, runId: string) => JSON.stringify([recordStorageRoot, runId]);

/** Whether this process recovered the Run on its own, so that a request to recover it is already fulfilled. */
export const takeSettledOrigin = (recordStorageRoot: string, runId: string): boolean =>
  settledOrigins.delete(originKey(recordStorageRoot, runId));

const reportedOrigins = new WeakMap<ProjectStateDatabaseService, Set<string>>();

const RETRY_ADVICE = (runId: string) =>
  `Once it has stopped, the next command that writes results tries again, or run: niceeval run recover ${runId}.`;

/** Why the Run is still unfinished, and what can be done about it. */
function unfinishedBecause(
  runId: string,
  cause: RunOwnerNotStopped | RunStorageCommandError,
): readonly [string, string] {
  if (cause._tag === "RunOwnerNotStopped" && cause.owner === "possible-clone")
    return [
      "it was started under another host name, so it may still run on a machine that this one is a clone of",
      `If it has stopped, run: niceeval run recover ${runId}.`,
    ];
  if (cause._tag === "RunOwnerNotStopped")
    return [
      cause.owner === "active"
        ? "the process that writes it is still running"
        : "nothing proves that its owner stopped",
      RETRY_ADVICE(runId),
    ];
  if (cause._tag === "RunStorageError" && cause.code === "run-damaged")
    return [
      "attachments it needs are missing",
      `It can only be deleted, after the Runs that use its results: niceeval run delete ${runId}.`,
    ];
  return [reasonOf(cause), RETRY_ADVICE(runId)];
}

const reportUnfinishedOrigin = Effect.fnUntraced(function* (
  { runId, dependentRunIds }: RunArchiveIndex["unfinishedOrigins"][number],
  cause: RunOwnerNotStopped | RunStorageCommandError,
) {
  const database = yield* ProjectStateDatabase;
  const reported = reportedOrigins.get(database) ?? new Set();
  if (reported.has(runId)) return;
  reportedOrigins.set(database, reported.add(runId));
  const [reason, advice] = unfinishedBecause(runId, cause);
  yield* reportArchiveNotice({
    code: "archive-pending",
    runId,
    message:
      `Run ${runId} is unfinished and has no archive, but archived Runs use its results: ${dependentRunIds.join(", ")}. ` +
      `It was not recovered: ${reason}. ${advice} Do this before upgrading NiceEval.`,
    data: { cause: reason, dependentRunIds: [...dependentRunIds] },
  });
});

/**
 * An archive can only be loaded together with the Runs whose results it uses. Such a Run can be unfinished, because
 * published Attempts are usable at once. It is recovered here if its owner is proven to have stopped, by the same
 * rules as `run recover`, and otherwise left alone and reported.
 */
const settleUnfinishedOrigins = Effect.fnUntraced(function* (recordStorageRoot: string, wait: WriteWait) {
  const tried = new Set<string>();
  for (;;) {
    const index = yield* Effect.result(readRunArchiveIndex(recordStorageRoot));
    if (index._tag === "Failure") return;
    // A Run that was just recovered can itself use results of an unfinished Run.
    const origins = index.success.unfinishedOrigins.filter(({ runId }) => !tried.has(runId));
    if (origins.length === 0) return;
    for (const origin of origins) {
      const { runId } = origin;
      tried.add(runId);
      yield* Effect.gen(function* () {
        const run = yield* readRunResource(recordStorageRoot, runId);
        if (run?.state === "active" || run?.state === "recovering") {
          yield* waiting(wait, (deadlineEpochMs) =>
            closeAbandonedRun(recordStorageRoot, run, { settleDamagedState: false, deadlineEpochMs, automatic: true }),
          );
          settledOrigins.add(originKey(recordStorageRoot, runId));
        }
        yield* writeArchives(recordStorageRoot, [runId], wait);
      }).pipe(Effect.catch((cause) => reportUnfinishedOrigin(origin, cause)));
    }
  }
});

/**
 * Archives Runs that just became terminal. It never fails: the store already holds the results, so a problem is
 * only reported, and the next write open tries again.
 */
export const archiveRuns = Effect.fnUntraced(function* (recordStorageRoot: string, runIds: readonly string[]) {
  const wait = yield* newWriteWait;
  yield* writeArchives(recordStorageRoot, runIds, wait);
  yield* settleUnfinishedOrigins(recordStorageRoot, wait);
});

const converged = new WeakSet<ProjectStateDatabaseService>();

/**
 * Brings the archive directory in line with the store: every terminal Run has an archive, no deleted Run has one,
 * and no archive refers to a Run that could be archived but is not. Runs once for each write open and never fails.
 * Archives the store does not know stay untouched.
 */
export const convergeRunArchives = Effect.fnUntraced(function* (recordStorageRoot: string) {
  const database = yield* ProjectStateDatabase;
  if (converged.has(database)) return;
  converged.add(database);
  const archiveRoot = projectArchiveRoot(recordStorageRoot);
  const index = yield* Effect.result(readRunArchiveIndex(recordStorageRoot));
  // The command itself reports a store that cannot be read.
  if (index._tag === "Failure") return;
  const { terminal, deleted } = index.success;
  const present = yield* Effect.sync(() => {
    try {
      return runsWithArchiveFiles(archiveRoot);
    } catch {
      // Unreadable: writing below reports why.
      return new Set<string>();
    }
  });
  for (const runId of deleted) if (present.has(runId)) yield* removeDeleted(archiveRoot, runId);
  const missing = terminal.filter((runId) => !isRunArchiveReady(archiveRoot, runId));
  for (const runId of terminal)
    if (present.has(runId) && !missing.includes(runId))
      yield* removeUnfinishedRunArchives(archiveRoot, runId).pipe(Effect.ignore);
  yield* archiveRuns(recordStorageRoot, missing);
});

/** For the end of `run delete`: the deletion is committed, so leftovers are only reported. */
export const removeDeletedRunArchive = (recordStorageRoot: string, runId: string) =>
  removeDeleted(projectArchiveRoot(recordStorageRoot), runId);
