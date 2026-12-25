// @concord-file
// @concord-implements docs/feature/result-retention/architecture.md#run-upgrade
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { Effect } from "effect";
import { assertLegacyStateAbsent, createRecordDatabase } from "../../record/sqlite/database.ts";
import { sqliteError, SqliteRecordError } from "../../record/sqlite/errors.ts";
import {
  olderStores,
  otherStore,
  recordSqlitePath,
  refuseOtherStore,
  unmergedWrites,
} from "../../record/sqlite/project-store.ts";
import { planRunArchives, projectArchiveRoot, refuseInvalidArchives, type ArchivedRun } from "../archive/index.ts";

export interface RunUpgradeReceipt {
  readonly outcome: "created" | "already-current" | "would-create";
  readonly store: string;
  readonly runs: readonly { readonly runId: string; readonly experimentId: string; readonly attempts: number }[];
  /** Stores of earlier versions. They stay unchanged. */
  readonly olderStores: readonly string[];
}

/**
 * Creates the store of this format from the archives. Older stores are only looked at from outside: a process of
 * their version may still use them.
 */
export const upgradeProjectStore = (
  cwd: string,
  options: { readonly dry: boolean },
): Effect.Effect<RunUpgradeReceipt, SqliteRecordError> =>
  Effect.try({
    try: () => {
      const root = resolve(cwd, ".niceeval");
      const store = recordSqlitePath(root);
      const older = olderStores(store);
      const receipt = (outcome: RunUpgradeReceipt["outcome"], runs: readonly ArchivedRun[]): RunUpgradeReceipt => ({
        outcome,
        store,
        runs: runs.map(({ runId, experimentId, attempts }) => ({ runId, experimentId, attempts: attempts.length })),
        olderStores: older,
      });
      const other = otherStore(store);
      if (other?.newer === true) refuseOtherStore(other);
      if (existsSync(store)) return receipt("already-current", []);
      assertLegacyStateAbsent(store);
      const unmerged = older[0] === undefined ? undefined : unmergedWrites(older[0]);
      if (unmerged !== undefined)
        throw sqliteError(
          "store-in-use",
          "upgrade-store",
          `${unmerged} holds writes that are not merged into the older store, so a run may be unfinished or a finished run may have no archive.\n` +
            "Finish or recover the runs with the version of NiceEval that wrote that store, then retry.\n" +
            "If you do not need them, move the older store and the files beside it out of .niceeval.",
        );
      const archives = projectArchiveRoot(root);
      if (options.dry) {
        const { runs, invalid } = planRunArchives(archives);
        refuseInvalidArchives(archives, invalid);
        return receipt("would-create", runs);
      }
      const created = createRecordDatabase(store, { root: archives, invalid: "refuse" });
      return created.placed ? receipt("created", created.runs) : receipt("already-current", []);
    },
    catch: (cause) =>
      cause instanceof SqliteRecordError
        ? cause
        : sqliteError(
            "record-sqlite-error",
            "upgrade-store",
            `The result store was not created: ${cause instanceof Error ? cause.message : String(cause)}`,
            cause,
          ),
  });
