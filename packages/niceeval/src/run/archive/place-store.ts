import { linkSync, lstatSync, mkdirSync, renameSync, rmdirSync } from "node:fs";

const codeOf = (cause: unknown): unknown => (cause instanceof Error ? Reflect.get(cause, "code") : undefined);

function exists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (cause) {
    if (codeOf(cause) === "ENOENT") return false;
    throw cause;
  }
}

/**
 * Gives a finished, closed store its real name and never replaces a store that another process put there first.
 * A link does both in one step. Without hard links, processes take turns through a directory, which only one
 * can create, and rename. The caller deletes the temporary file.
 */
export function placeNewStore(temporary: string, store: string): "placed" | "already-exists" {
  try {
    linkSync(temporary, store);
    return "placed";
  } catch (cause) {
    if (codeOf(cause) === "EEXIST") return "already-exists";
    if (!["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EMLINK"].includes(String(codeOf(cause)))) throw cause;
  }
  const turn = `${store}.placing`;
  try {
    mkdirSync(turn);
  } catch (cause) {
    if (codeOf(cause) !== "EEXIST") throw cause;
    if (exists(store)) return "already-exists";
    throw new Error(`another process is creating ${store}. If none is running, delete ${turn} and retry`, { cause });
  }
  try {
    if (exists(store)) return "already-exists";
    renameSync(temporary, store);
    return "placed";
  } finally {
    rmdirSync(turn);
  }
}
