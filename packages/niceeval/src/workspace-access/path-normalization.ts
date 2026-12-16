import { realpathSync } from "node:fs";
import { posix } from "node:path";
import { assertWorkspaceRelativePath } from "./validation.ts";
import type { WorkspaceRelativePath } from "./types.ts";

export interface RealpathResolver {
  realpathSync(path: string): string;
}

const NODE_REALPATH_RESOLVER: RealpathResolver = {
  realpathSync: (path) => realpathSync(path),
};

export type NormalizedObservedWorkspacePath =
  | { readonly state: "inside"; readonly path: WorkspaceRelativePath }
  | { readonly state: "escape" }
  | { readonly state: "unresolved" };

const CONTROL_CHAR_PATTERN = /\p{Cc}/u;

function isErrnoCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === code;
}

function mapCanonicalPathToWorkspace(canonicalRoot: string, canonicalTarget: string): NormalizedObservedWorkspacePath {
  const normRoot = posix.normalize(canonicalRoot).replace(/\/+$/u, "") || "/";
  const normTarget = posix.normalize(canonicalTarget).replace(/\/+$/u, "") || "/";
  if (normTarget === normRoot) {
    // Workspace root itself is not a non-empty WorkspaceRelativePath; treat as unresolved rather than escape.
    return { state: "unresolved" };
  }
  const prefix = normRoot === "/" ? "/" : `${normRoot}/`;
  if (!normTarget.startsWith(prefix)) {
    return { state: "escape" };
  }
  const rel = normTarget.slice(prefix.length);
  try {
    return { state: "inside", path: assertWorkspaceRelativePath(rel, "normalized workspace path") };
  } catch {
    return { state: "unresolved" };
  }
}

/**
 * Resolves an attributed filesystem path against the fixed canonical workspace root.
 *
 * Follows all existing symlinks, strips `.` and `..`, handles non-existent leaf targets for
 * create/rename by resolving the nearest existing ancestor, and never echoes host paths.
 */
export function normalizeObservedWorkspacePath(input: {
  readonly canonicalWorkspaceRoot: string;
  readonly processCwd: string;
  readonly rawPath: string;
  readonly allowNonExistentLeaf?: boolean | undefined;
  readonly resolver?: RealpathResolver | undefined;
}): NormalizedObservedWorkspacePath {
  const resolver = input.resolver ?? NODE_REALPATH_RESOLVER;
  if (
    typeof input.rawPath !== "string" ||
    input.rawPath.length === 0 ||
    CONTROL_CHAR_PATTERN.test(input.rawPath) ||
    input.rawPath.includes("\\")
  ) {
    return { state: "unresolved" };
  }
  if (typeof input.processCwd !== "string" || !input.processCwd.startsWith("/")) {
    return { state: "unresolved" };
  }

  const candidate = input.rawPath.startsWith("/")
    ? posix.normalize(input.rawPath)
    : posix.normalize(posix.join(input.processCwd, input.rawPath));

  try {
    const resolved = resolver.realpathSync(candidate);
    return mapCanonicalPathToWorkspace(input.canonicalWorkspaceRoot, resolved);
  } catch (error) {
    if (!input.allowNonExistentLeaf || !isErrnoCode(error, "ENOENT")) {
      return { state: "unresolved" };
    }
  }

  // Walk upward to the nearest existing ancestor for non-existent create/rename targets.
  const trailingSegments: string[] = [];
  let cursor = candidate;
  while (cursor.length > 1) {
    const base = posix.basename(cursor);
    const parent = posix.dirname(cursor);
    if (base === "" || base === "." || base === ".." || CONTROL_CHAR_PATTERN.test(base) || base.includes("\\")) {
      return { state: "unresolved" };
    }
    trailingSegments.unshift(base);
    if (parent === cursor) break;
    cursor = parent;
    try {
      const resolvedAncestor = resolver.realpathSync(cursor);
      const combined = posix.join(resolvedAncestor, ...trailingSegments);
      return mapCanonicalPathToWorkspace(input.canonicalWorkspaceRoot, combined);
    } catch (error) {
      if (!isErrnoCode(error, "ENOENT")) {
        return { state: "unresolved" };
      }
    }
  }
  return { state: "unresolved" };
}
