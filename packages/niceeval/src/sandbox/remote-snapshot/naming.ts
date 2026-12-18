// @concord-file
// @concord-implements docs/feature/sandbox/architecture/remote-snapshot-cache.md
const MAX_SNAPSHOT_NAME_LENGTH = 63;
const MAX_DESCRIPTION_LENGTH = 240;
const SHORT_ID_LENGTH = 10;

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

function shortArtifactToken(artifactId: string): string {
  const compact = artifactId.toLowerCase().replace(/[^a-z0-9]/gu, "");
  if (compact.length >= SHORT_ID_LENGTH) return compact.slice(0, SHORT_ID_LENGTH);
  if (compact.length > 0) return compact;
  return "artifact";
}

/**
 * Deterministic, provider-safe readable snapshot name (lowercase ASCII `[a-z0-9-]`, <= 63 chars).
 * Uses only public declaration identifiers plus an artifact ID prefix; never includes secrets or commands.
 */
export function buildRemoteSnapshotName(input: {
  readonly artifactId: string;
  readonly declaringOwner: string;
  readonly positions: readonly string[];
}): string {
  const prefix = "niceeval-";
  const suffix = shortArtifactToken(input.artifactId);
  const middleBudget = MAX_SNAPSHOT_NAME_LENGTH - prefix.length - 1 - suffix.length;
  const ownerSlug = buildOwnerSlug(input.declaringOwner);
  const stepSlug = buildStepSlug(input.positions);

  let middle = "";
  if (ownerSlug.length > 0 && stepSlug.length > 0 && ownerSlug !== stepSlug && !ownerSlug.endsWith(`-${stepSlug}`)) {
    const ownerBudget = Math.min(
      ownerSlug.length,
      Math.max(12, Math.min(24, middleBudget - Math.min(stepSlug.length, 16) - 1)),
    );
    const trimmedOwner = truncateSlug(ownerSlug, ownerBudget);
    const stepBudget = middleBudget - trimmedOwner.length - 1;
    const trimmedStep = truncateSlug(stepSlug, stepBudget);
    middle = trimmedStep.length > 0 ? `${trimmedOwner}-${trimmedStep}` : trimmedOwner;
  } else {
    middle = truncateSlug(ownerSlug.length > 0 ? ownerSlug : stepSlug, middleBudget);
  }

  return middle.length > 0 ? `${prefix}${middle}-${suffix}` : `${prefix}${suffix}`;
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
  readonly declaringOwner: string;
  readonly positions: readonly string[];
  readonly baseReference: string;
  readonly beforeCacheKey: string;
}): string {
  const owner = sanitizeField(input.declaringOwner, 72);
  const step = sanitizeField(input.positions.at(-1) ?? "base", 48);
  const base = sanitizeField(input.baseReference, 40);
  const key = sanitizeField(compactKey(input.beforeCacheKey), 32);
  const full = `niceeval before-cache | owner=${owner} | step=${step} (depth=${input.positions.length}) | base=${base} | key=${key}`;
  return sanitizeField(full, MAX_DESCRIPTION_LENGTH);
}
