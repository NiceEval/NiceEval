import { realpathSync } from "node:fs";
import { resolve } from "node:path";

/**
 * One physical spelling per project, so project-relative paths stay inside the root when the
 * project is opened through a symlink. A root that cannot be resolved is returned unchanged;
 * the caller's own read then reports it.
 */
export function canonicalProjectRoot(root: string): string {
  try {
    return realpathSync(root);
  } catch {
    return resolve(root);
  }
}
