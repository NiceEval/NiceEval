import { existsSync, readdirSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { sqliteError } from "./errors.ts";
import { RECORD_SQLITE_FORMAT } from "./types.ts";

const FORMAT_NUMBER = Number(RECORD_SQLITE_FORMAT.slice(RECORD_SQLITE_FORMAT.lastIndexOf(".") + 1));

/** Every store format has its own file, because a process still using another format would write through a shared name. */
export const RECORD_SQLITE_FILE = `record-${FORMAT_NUMBER}.sqlite`;

/** The format number a store file name stands for. `record.sqlite` held every format before 4. */
function storeNumber(name: string): number | undefined {
  if (name === "record.sqlite") return 0;
  const match = /^record-([1-9]\d*)\.sqlite$/u.exec(name);
  return match === null ? undefined : Number(match[1]);
}

/** True for the store file of any format, and for the files SQLite keeps beside it. */
export function isProjectStoreFile(name: string): boolean {
  return storeNumber(name.replace(/-(?:wal|shm|journal)$/u, "")) !== undefined;
}

/** Resolves the project's store for this format while preserving custom non-project roots. */
export function recordSqlitePath(recordStorageRoot: string): string {
  if (recordStorageRoot.length === 0)
    throw sqliteError("record-database-invalid", "locate", "Record storage root is empty");
  const resolvedRoot = resolve(recordStorageRoot);
  return basename(resolvedRoot) === "record" && basename(dirname(resolvedRoot)) === ".niceeval"
    ? join(dirname(resolvedRoot), RECORD_SQLITE_FILE)
    : join(resolvedRoot, RECORD_SQLITE_FILE);
}

/** The store of another format with the highest number, judged by file name alone; it is never opened. */
function otherStore(path: string): { readonly path: string; readonly newer: boolean } | undefined {
  const directory = dirname(path);
  if (basename(path) !== RECORD_SQLITE_FILE || !existsSync(directory)) return undefined;
  const numbers = new Map<number, string>();
  for (const name of readdirSync(directory)) {
    const number = storeNumber(name);
    if (number !== undefined && number !== FORMAT_NUMBER) numbers.set(number, name);
  }
  if (numbers.size === 0) return undefined;
  const highest = Math.max(...numbers.keys());
  return { path: join(directory, numbers.get(highest)!), newer: highest > FORMAT_NUMBER };
}

function refuseOtherStore(other: { readonly path: string; readonly newer: boolean }): never {
  if (other.newer)
    throw sqliteError(
      "store-newer",
      "locate",
      `This project is already used by a newer version of NiceEval, which wrote ${other.path}. Use that version.`,
    );
  throw sqliteError(
    "record-schema-unsupported",
    "locate",
    `${other.path} was written by an older version of NiceEval. ` +
      "Its results can only be viewed with that version, and this version does not change it. " +
      "To start a new result store beside it, run: niceeval run upgrade",
  );
}

/** Whether the project has a store of any format. Opening one of another format is what refuses it. */
export function projectStoreExists(path: string): boolean {
  return existsSync(path) || otherStore(path) !== undefined;
}

export function assertProjectStoreReadable(path: string): void {
  if (existsSync(path)) return;
  const other = otherStore(path);
  if (other !== undefined) refuseOtherStore(other);
}

/** A write never creates a store beside an older one, nor changes a project that a newer version already uses. */
export function assertProjectStoreWritable(path: string): void {
  const other = otherStore(path);
  if (other !== undefined && (other.newer || !existsSync(path))) refuseOtherStore(other);
}
