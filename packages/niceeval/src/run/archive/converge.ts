import { Effect } from "effect";
import { archivedFilesOf } from "../../inspection/archived.ts";
import { loadSelectedInspectionRuns } from "../../inspection/facts.ts";
import { openInspectionSource, type InspectionFactSource } from "../../inspection/source.ts";
import { ProjectStateDatabase, type ProjectStateDatabaseService } from "../../record/sqlite/project-state-database.ts";
import { recordSqlitePath } from "../../record/sqlite/project-store.ts";
import { readRunArchiveIndex } from "../storage/sqlite.ts";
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
} from "./index.ts";
import { reportArchiveNotice } from "./notices.ts";

const PENDING_ADVICE =
  "Its results are safe and unchanged. Fix the directory permissions or the disk space; the next command that " +
  "writes results tries again. Do this before upgrading NiceEval.";

function reasonOf(cause: unknown): string {
  if (cause instanceof RunArchiveFileError) return `${cause.path}: ${cause.code}`;
  return cause instanceof Error ? cause.message : String(cause);
}

const reportPending = (runId: string, cause: unknown) =>
  reportArchiveNotice({
    code: "archive-pending",
    runId,
    message: `The archive of Run ${runId} was not written: ${reasonOf(cause)}. ${PENDING_ADVICE}`,
    data: cause instanceof RunArchiveFileError ? { path: cause.path, cause: cause.code } : { cause: reasonOf(cause) },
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

const writeOne = Effect.fnUntraced(function* (source: InspectionFactSource, archiveRoot: string, runId: string) {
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
  if (loaded.files !== undefined) return yield* restoreRunArchive(archiveRoot, loaded.files);
  const content = yield* Effect.try({ try: () => buildRunArchive(source, runId), catch: (cause) => cause });
  const { omittedConversations } = yield* writeRunArchive(archiveRoot, content.run, (attemptId) =>
    Effect.try({ try: () => content.conversationOf(attemptId), catch: (cause) => cause }),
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

/**
 * Archives Runs that just became terminal. It never fails: the store already holds the results, so a problem is
 * only reported, and the next write open tries again.
 */
export const archiveRuns = Effect.fnUntraced(function* (recordStorageRoot: string, runIds: readonly string[]) {
  if (runIds.length === 0) return;
  const archiveRoot = projectArchiveRoot(recordStorageRoot);
  yield* Effect.scoped(
    Effect.gen(function* () {
      const source = yield* openInspectionSource({
        kind: "project-record",
        databasePath: recordSqlitePath(recordStorageRoot),
      });
      for (const runId of runIds)
        yield* writeOne(source, archiveRoot, runId).pipe(Effect.catch((cause) => reportPending(runId, cause)));
    }),
  ).pipe(Effect.catch((cause) => Effect.forEach(runIds, (runId) => reportPending(runId, cause), { discard: true })));
  // Another process may have deleted a Run after its facts were read.
  const index = yield* Effect.result(readRunArchiveIndex(recordStorageRoot));
  if (index._tag === "Success")
    for (const runId of runIds) if (index.success.deleted.includes(runId)) yield* removeDeleted(archiveRoot, runId);
});

const converged = new WeakSet<ProjectStateDatabaseService>();

/**
 * Brings the archive directory in line with the store: every terminal Run has an archive and no deleted Run has
 * one. Runs once for each write open and never fails. Archives the store does not know stay untouched.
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
