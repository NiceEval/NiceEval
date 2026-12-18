import { readFileSync } from "node:fs";
import { basename, join } from "node:path";

function stripPackageScope(name: string): string {
  const trimmed = name.trim();
  if (!trimmed.startsWith("@")) return trimmed;
  const slash = trimmed.indexOf("/");
  return slash === -1 ? trimmed.slice(1) : trimmed.slice(slash + 1);
}

/**
 * Best-effort project display name derived once per invocation from package.json
 * name (without npm scope) or project root directory basename. Purely operational
 * metadata; never participates in cache or result identity.
 */
export function resolveProjectDisplayName(projectRoot: string | undefined): string | undefined {
  if (projectRoot === undefined || projectRoot.trim() === "") return undefined;
  try {
    const raw = readFileSync(join(projectRoot, "package.json"), "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === "object" && parsed !== null && "name" in parsed && typeof parsed.name === "string") {
      const stripped = stripPackageScope(parsed.name);
      if (stripped.length > 0) return stripped;
    }
  } catch {
    // Fall back to directory basename when package.json is absent or unreadable.
  }
  const base = basename(projectRoot).trim();
  return base.length > 0 ? base : undefined;
}
