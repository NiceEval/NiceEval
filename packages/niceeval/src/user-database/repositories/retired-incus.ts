import type { DatabaseSync } from "node:sqlite";
import { UserDatabaseInvalid } from "../errors.ts";

/**
 * The Incus Provider is gone, but its tables stay part of the current UserDatabase format.
 * Every open compares the whole file with that format, and the same file is the only ledger of
 * paid remote snapshots, so dropping these definitions would lock users out of that ledger.
 * Nothing reads or writes the rows.
 */
const Tables = new Map([
  [
    "incus_allocation_intents",
    "CREATE TABLE incus_allocation_intents (allocation_id TEXT PRIMARY KEY, generation INTEGER NOT NULL CHECK (generation >= 1), state TEXT NOT NULL CHECK (state IN ('reserved','creating','ready','handed-off','destroy-requested','destroyed','lost')), execution_domain_id TEXT NOT NULL, project TEXT NOT NULL, payload TEXT NOT NULL) STRICT",
  ],
  [
    "incus_artifact_intents",
    "CREATE TABLE incus_artifact_intents (artifact_id TEXT PRIMARY KEY, generation INTEGER NOT NULL CHECK (generation >= 1), state TEXT NOT NULL CHECK (state IN ('reserved','preparing','publishing','committed','invalid','quarantined','retiring','released')), execution_domain_id TEXT NOT NULL, project TEXT NOT NULL, before_cache_key TEXT NOT NULL, manifest_digest TEXT NOT NULL, payload TEXT NOT NULL) STRICT",
  ],
  [
    "incus_admission_leases",
    "CREATE TABLE incus_admission_leases (lock_id TEXT PRIMARY KEY, fencing_token INTEGER NOT NULL CHECK (fencing_token >= 1), owner_host TEXT NOT NULL, owner_pid INTEGER NOT NULL, owner_started_at TEXT NOT NULL, acquired_at TEXT NOT NULL) STRICT",
  ],
  [
    "incus_artifact_replacement_heads",
    "CREATE TABLE incus_artifact_replacement_heads (replacement_scope_digest TEXT PRIMARY KEY, artifact_id TEXT NOT NULL, generation INTEGER NOT NULL CHECK (generation >= 1)) STRICT",
  ],
  [
    "incus_artifact_consumer_holds",
    "CREATE TABLE incus_artifact_consumer_holds (hold_id TEXT PRIMARY KEY, artifact_id TEXT NOT NULL, generation INTEGER NOT NULL CHECK (generation >= 1), owner_host TEXT NOT NULL, owner_pid INTEGER NOT NULL, owner_started_at TEXT NOT NULL, acquired_at TEXT NOT NULL) STRICT",
  ],
  [
    "incus_artifact_release_receipts",
    "CREATE TABLE incus_artifact_release_receipts (artifact_id TEXT PRIMARY KEY, generation INTEGER NOT NULL CHECK (generation >= 1), instance_absent INTEGER NOT NULL CHECK (instance_absent IN (0,1)), custom_storage_volume_absent INTEGER NOT NULL CHECK (custom_storage_volume_absent IN (0,1)), updated_at TEXT NOT NULL) STRICT",
  ],
  [
    "incus_artifact_gc_plans",
    "CREATE TABLE incus_artifact_gc_plans (plan_id TEXT PRIMARY KEY, payload TEXT NOT NULL, digest TEXT NOT NULL, progress TEXT NOT NULL, outcome TEXT) STRICT",
  ],
]);

type SchemaRow = {
  readonly type: string;
  readonly name: string;
  readonly tbl_name: string;
  readonly sql: string | null;
};

function exactSql(sql: string): string {
  return sql.trim().replace(/;+$/u, "").replace(/\s+/gu, " ");
}

function assertCurrentSchema(database: DatabaseSync): void {
  const names = [...Tables.keys()];
  const slots = names.map(() => "?").join(", ");
  const rows = database
    .prepare(
      `SELECT type, name, tbl_name, sql FROM main.sqlite_schema WHERE tbl_name IN (${slots}) OR name IN (${slots})`,
    )
    .all(...names, ...names) as SchemaRow[];
  const tables = rows.filter((row) => row.type === "table" && exactSql(row.sql ?? "") === Tables.get(row.name));
  const automaticIndexes = rows.filter((row) => row.type === "index" && Tables.has(row.tbl_name) && row.sql === null);
  if (rows.length !== Tables.size * 2 || tables.length !== Tables.size || automaticIndexes.length !== Tables.size) {
    throw new UserDatabaseInvalid({
      code: "user-database-invalid",
      repository: "retired-incus",
      message: "Retired Incus tables do not match the current UserDatabase format",
      cause: undefined,
    });
  }
}

function installCurrentSchema(database: DatabaseSync): void {
  for (const createTable of Tables.values()) database.exec(createTable);
  assertCurrentSchema(database);
}

export const retiredIncusTables = Object.freeze({ installCurrentSchema, assertCurrentSchema });
