import type { RecordDatabase } from "./database.ts";
import { isSqliteBusy, sqliteError } from "./errors.ts";

export function withImmediateTransaction<A>(
  connection: RecordDatabase,
  deadlineEpochMs: number,
  operation: string,
  body: () => A,
): A {
  return withRecordTransaction(connection, deadlineEpochMs, operation, "write", body);
}

export function withRecordTransaction<A>(
  connection: RecordDatabase,
  deadlineEpochMs: number,
  operation: string,
  access: "read" | "write",
  body: () => A,
): A {
  const begin = access === "read" ? "BEGIN" : "BEGIN IMMEDIATE";
  const remaining = Math.trunc(deadlineEpochMs - Date.now());
  if (!Number.isFinite(deadlineEpochMs) || remaining <= 0) {
    throw sqliteError("record-write-busy", operation, `${access} deadline elapsed before ${begin}`);
  }
  connection.db.exec(`PRAGMA busy_timeout=${Math.min(30_000, remaining)}`);
  try {
    connection.db.exec(begin);
  } catch (cause) {
    if (isSqliteBusy(cause))
      throw sqliteError("record-write-busy", operation, "database remained busy until the operation deadline", cause);
    throw sqliteError("record-sqlite-error", operation, `${begin} failed`, cause);
  }
  try {
    const result = body();
    if (Date.now() > deadlineEpochMs) {
      throw sqliteError("record-write-busy", operation, `${access} deadline elapsed before commit`);
    }
    connection.db.exec("COMMIT");
    return result;
  } catch (cause) {
    if (connection.db.isTransaction) connection.db.exec("ROLLBACK");
    throw cause;
  }
}
