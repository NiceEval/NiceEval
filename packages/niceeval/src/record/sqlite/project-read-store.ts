import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Effect } from "effect";
import { listRunArchives, projectArchiveRoot } from "../../run/archive/index.ts";
import { reportArchiveNotice } from "../../run/archive/notices.ts";
import { createRecordDatabase } from "./database.ts";
import {
  otherStore,
  projectStoreExists,
  recordSqlitePath,
  refuseOtherStore,
  type OtherStore,
} from "./project-store.ts";

export type ProjectReadStore =
  | { readonly kind: "project"; readonly path: string }
  | {
      readonly kind: "archive";
      /** A private store that is deleted when the scope closes. */
      readonly path: string;
      readonly runs: number;
      /** The store of another version, which is why the archives are read. */
      readonly other: OtherStore | undefined;
    };

/** What a person must know before reading results that did not come from a result store. */
export function describeArchiveSource({
  runs,
  other,
}: Extract<ProjectReadStore, { readonly kind: "archive" }>): string {
  const reason =
    other === undefined
      ? "This project has no result store."
      : `.niceeval/${basename(other.path)} was written by ${other.newer ? "a newer" : "an earlier"} version.`;
  return `Reading ${runs} archived ${runs === 1 ? "run" : "runs"}. ${reason}`;
}

/** Whether a read has anything to open: a store of any format, or archives. */
export function projectResultsExist(recordStorageRoot: string): boolean {
  const path = recordSqlitePath(recordStorageRoot);
  return projectStoreExists(path) || listRunArchives(projectArchiveRoot(recordStorageRoot)).length > 0;
}

/**
 * The store that read-only commands use. Archives stand in only while the project has no store of this format, so
 * a damaged store is reported instead of being hidden behind them. Nothing is created in the project.
 */
export const acquireProjectReadStore = Effect.fnUntraced(function* (recordStorageRoot: string) {
  const path = recordSqlitePath(recordStorageRoot);
  const project: ProjectReadStore = { kind: "project", path };
  const { present, other, archives } = yield* Effect.try({
    try: () => {
      const root = projectArchiveRoot(recordStorageRoot);
      const present = existsSync(path);
      const other = otherStore(path);
      return { present, other, archives: !present && listRunArchives(root).length > 0 ? root : undefined };
    },
    catch: (cause) => cause,
  });
  if (present) {
    if (other?.newer === true)
      yield* reportArchiveNotice({
        code: "store-newer",
        message: `This project is already used by a newer version of NiceEval, which wrote ${other.path}. This version can still read its own results but no longer write.`,
        data: { path: other.path },
      });
    return project;
  }
  if (archives === undefined) {
    if (other !== undefined) yield* Effect.try({ try: () => refuseOtherStore(other), catch: (cause) => cause });
    return project;
  }
  const directory = yield* Effect.acquireRelease(
    Effect.try({ try: () => mkdtempSync(join(tmpdir(), "niceeval-archive-")), catch: (cause) => cause }),
    (temporary) => Effect.sync(() => rmSync(temporary, { recursive: true, force: true })),
  );
  const loaded = join(directory, basename(path));
  const { runs, invalid } = yield* Effect.try({
    try: () => createRecordDatabase(loaded, { root: archives, invalid: "skip" }),
    catch: (cause) => cause,
  });
  for (const { runId, message } of invalid)
    yield* reportArchiveNotice({
      code: "archive-invalid",
      runId,
      message: `${join(archives, runId)} is not a valid archive and was left out: ${message}`,
      data: { path: join(archives, runId) },
    });
  const archive: ProjectReadStore = { kind: "archive", path: loaded, runs: runs.length, other };
  return archive;
});
