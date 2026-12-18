// @concord-file
// @concord-implements docs/feature/sandbox/architecture/remote-snapshot-cache.md
const MAX_RESOURCE_NAME_LENGTH = 63;
const MAX_DESCRIPTION_LENGTH = 240;
const SHORT_ID_WITH_PROJECT_LENGTH = 8;
const SHORT_ID_DEFAULT_LENGTH = 10;

function slugify(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
}

function truncateSlug(slug: string, maxLength: number): string {
  if (maxLength <= 0 || slug.length === 0) return "";
  if (slug.length <= maxLength) return slug;
  return slug.slice(0, maxLength).replace(/-+$/gu, "");
}

/** Strip redundant leading `niceeval-` so project `niceeval-eval` yields `niceeval-eval-...` instead of `niceeval-niceeval-eval-...`. */
export function normalizeProjectNameSegment(projectName: string | undefined): string {
  if (projectName === undefined) return "";
  const slug = slugify(projectName);
  if (slug.length === 0) return "";
  const deduped = slug.startsWith("niceeval-") ? slug.slice("niceeval-".length) : slug;
  return truncateSlug(deduped.length > 0 ? deduped : slug, 18);
}

function ownerSegmentSlug(part: string): string {
  const withoutKind = part.replace(/^(?:experiment|eval-group|eval|agent):/u, "");
  const segments = withoutKind
    .split("/")
    .map((segment) => slugify(segment))
    .filter((segment) => segment.length > 0);
  if (segments.length === 0) return "";
  const last = segments.at(-1)!;
  if (segments.length >= 2 && last.length <= 8) {
    const previous = segments.at(-2)!;
    if (previous !== last) return `${previous}-${last}`;
  }
  return last;
}

function buildOwnerSlug(declaringOwner: string): string {
  const parts = declaringOwner
    .split(">")
    .map((part) => ownerSegmentSlug(part.trim()))
    .filter((part) => part.length > 0);
  const combined: string[] = [];
  for (const part of parts) {
    const previous = combined.at(-1);
    if (previous !== undefined && (previous === part || previous.endsWith(`-${part}`))) continue;
    combined.push(part);
  }
  return combined.join("-");
}

function buildStepSlug(positions: readonly string[]): string {
  const terminal = positions.at(-1);
  if (terminal === undefined) return "";
  const stripped = terminal.replace(/^niceeval[._-]/iu, "");
  return slugify(stripped.length > 0 ? stripped : terminal);
}

function shortToken(rawId: string, length: number, fallback: string): string {
  const compact = rawId.toLowerCase().replace(/[^a-z0-9]/gu, "");
  if (compact.length >= length) return compact.slice(0, length);
  if (compact.length > 0) return compact;
  return fallback;
}

/**
 * Deterministic, provider-safe readable snapshot name (lowercase ASCII `[a-z0-9-]`, <= 63 chars).
 * Groups by project first when available (`niceeval-<project>-<owner>-<step>-<short8>`),
 * and falls back to `niceeval-<owner>-<step>-<short10>` when project context is absent.
 * Uses only public declaration identifiers plus an artifact ID prefix; never includes secrets or commands.
 */
export function buildRemoteSnapshotName(input: {
  readonly artifactId: string;
  readonly declaringOwner: string;
  readonly positions: readonly string[];
  readonly projectName?: string | undefined;
}): string {
  const prefix = "niceeval-";
  const projectSlug = normalizeProjectNameSegment(input.projectName);
  const suffix = shortToken(
    input.artifactId,
    projectSlug.length > 0 ? SHORT_ID_WITH_PROJECT_LENGTH : SHORT_ID_DEFAULT_LENGTH,
    "artifact",
  );
  const fixedHead = projectSlug.length > 0 ? `${prefix}${projectSlug}-` : prefix;
  const middleBudget = MAX_RESOURCE_NAME_LENGTH - fixedHead.length - 1 - suffix.length;
  const ownerSlug = buildOwnerSlug(input.declaringOwner);
  const stepSlug = buildStepSlug(input.positions);

  let middle = "";
  if (ownerSlug.length > 0 && stepSlug.length > 0 && ownerSlug !== stepSlug && !ownerSlug.endsWith(`-${stepSlug}`)) {
    const ownerMax = projectSlug.length > 0 ? 18 : 24;
    const ownerBudget = Math.min(
      ownerSlug.length,
      Math.max(10, Math.min(ownerMax, middleBudget - Math.min(stepSlug.length, 14) - 1)),
    );
    const trimmedOwner = truncateSlug(ownerSlug, ownerBudget);
    const stepBudget = middleBudget - trimmedOwner.length - 1;
    const trimmedStep = truncateSlug(stepSlug, stepBudget);
    middle = trimmedStep.length > 0 ? `${trimmedOwner}-${trimmedStep}` : trimmedOwner;
  } else {
    middle = truncateSlug(ownerSlug.length > 0 ? ownerSlug : stepSlug, middleBudget);
  }

  return middle.length > 0 ? `${fixedHead}${middle}-${suffix}` : `${fixedHead}${suffix}`;
}

/**
 * Readable, provider-safe runtime sandbox instance name (`[a-z0-9-]`, <= 63 chars) for cloud providers
 * such as Instabox. Respects `run-only` privacy mode by omitting eval identifiers.
 */
export function buildSandboxInstanceName(input: {
  readonly idempotencyKey: string;
  readonly projectName?: string | undefined;
  readonly evalId?: string | undefined;
  readonly purpose: "attempt" | "staging" | "run-only";
}): string {
  const prefix = "niceeval-";
  const projectSlug = normalizeProjectNameSegment(input.projectName);
  const suffix = shortToken(input.idempotencyKey, SHORT_ID_WITH_PROJECT_LENGTH, "sandbox");
  const headParts = [prefix.slice(0, -1)];
  if (projectSlug.length > 0) headParts.push(projectSlug);
  if (input.purpose === "staging") headParts.push("prep");
  else if (input.purpose === "run-only") headParts.push("run");
  const head = `${headParts.join("-")}-`;
  const remaining = MAX_RESOURCE_NAME_LENGTH - head.length - 1 - suffix.length;

  if (input.purpose === "run-only" || input.evalId === undefined) {
    return `${head}${suffix}`;
  }
  const evalSlug = truncateSlug(ownerSegmentSlug(input.evalId), remaining);
  return evalSlug.length > 0 ? `${head}${evalSlug}-${suffix}` : `${head}${suffix}`;
}

/** Match a snapshot against a user-supplied `--project` filter using its name prefix or description metadata. */
export function snapshotMatchesProject(
  snapshot: { readonly snapshotName: string; readonly description?: string | null | undefined },
  projectFilter: string,
): boolean {
  const rawSlug = slugify(projectFilter);
  const normalized = normalizeProjectNameSegment(projectFilter);
  if (rawSlug.length === 0 || normalized.length === 0) return false;
  const lowerName = snapshot.snapshotName.toLowerCase();
  if (lowerName.startsWith(`niceeval-${normalized}-`) || lowerName.startsWith(`niceeval-${rawSlug}-`)) {
    return true;
  }
  if (snapshot.description) {
    const match = /\bproject=([^|\n]+)/iu.exec(snapshot.description);
    if (match !== null) {
      const descProject = slugify(match[1]!.trim());
      if (descProject === rawSlug || normalizeProjectNameSegment(descProject) === normalized) return true;
    }
  }
  return false;
}

function sanitizeField(raw: string, maxLength: number): string {
  const cleaned = raw
    .replace(/[\p{Cc}\p{Cf}]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (cleaned.length <= maxLength) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxLength - 1))}…`;
}

function compactKey(beforeCacheKey: string): string {
  const colon = beforeCacheKey.indexOf(":");
  if (colon === -1) return beforeCacheKey.slice(0, 12);
  return `${beforeCacheKey.slice(0, colon + 1)}${beforeCacheKey.slice(colon + 1, colon + 13)}`;
}

/** Concise single-line metadata for providers that support snapshot descriptions (e.g. Instabox). */
export function buildRemoteSnapshotDescription(input: {
  readonly projectName?: string | undefined;
  readonly declaringOwner: string;
  readonly positions: readonly string[];
  readonly baseReference: string;
  readonly beforeCacheKey: string;
}): string {
  const parts: string[] = ["niceeval before-cache"];
  if (input.projectName !== undefined && input.projectName.trim().length > 0) {
    parts.push(`project=${sanitizeField(input.projectName, 36)}`);
  }
  parts.push(`owner=${sanitizeField(input.declaringOwner, 64)}`);
  parts.push(`step=${sanitizeField(input.positions.at(-1) ?? "base", 40)} (depth=${input.positions.length})`);
  parts.push(`base=${sanitizeField(input.baseReference, 32)}`);
  parts.push(`key=${sanitizeField(compactKey(input.beforeCacheKey), 28)}`);
  return sanitizeField(parts.join(" | "), MAX_DESCRIPTION_LENGTH);
}
