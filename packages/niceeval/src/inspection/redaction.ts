/** Pure, browser-safe public redaction utilities for Inspection SDK consumers. */

/** Explicit secret value paired with its environment variable or label name for public redaction. */
export interface PublicRedactionSecret {
  readonly key: string;
  readonly value: string;
}

/** Custom regular-expression replacement rule applied during public text redaction. */
export interface PublicRedactionPattern {
  readonly pattern: RegExp;
  readonly replacement: string;
}

/** Options controlling public text and value redaction for external consumers. */
export interface PublicRedactionOptions {
  readonly secrets?: readonly PublicRedactionSecret[];
  /** Replace `/home/<user>/`, `/Users/<user>/`, and Windows `<drive>:/Users/<user>/` paths. Defaults to `true`. */
  readonly redactHomePaths?: boolean;
  readonly extraPatterns?: readonly PublicRedactionPattern[];
  /**
   * When set, normalize built-in `[redacted]`, `[redacted-key]`, `[redacted-private-key]`,
   * `[redacted-cf-access-id]`, and `[redacted-<secret>]` placeholders to this string.
   */
  readonly placeholder?: string;
}

/** Named regular-expression check rejected fail-closed by `assertPublicTextSafe`. */
export interface PublicForbiddenPattern {
  readonly name: string;
  readonly pattern: RegExp;
}

/** Options controlling fail-closed leak verification in `assertPublicTextSafe`. */
export interface AssertPublicTextSafeOptions {
  readonly secrets?: readonly PublicRedactionSecret[];
  /** Reject residual credential patterns (private keys, API keys, auth headers, CF Access). Defaults to `true`. */
  readonly checkCredentialPatterns?: boolean;
  /** Reject unredacted Unix (`/Users/...`, `/home/...`) and Windows (`<drive>:/Users/...`) home paths. Defaults to `true`. */
  readonly checkHomePaths?: boolean;
  readonly extraForbiddenPatterns?: readonly PublicForbiddenPattern[];
  readonly targetLabel?: string;
  /** Custom placeholder accepted in place of `[redacted]` for auth header and Cloudflare Access checks. */
  readonly placeholder?: string;
}

/** Machine-readable leak category reported by `PublicLeakError`. */
export type PublicLeakErrorCode =
  | "unredacted-credential-detected"
  | "unredacted-home-path-detected"
  | "forbidden-pattern-detected";

/** Fail-closed error raised when a configured secret survives public serialization. */
export class PublicRedactionError extends Error {
  readonly _tag = "PublicRedactionError";
  readonly code = "unredacted-secret-detected" as const;
  readonly secretKey: string;
  readonly targetLabel: string | undefined;

  constructor(secretKey: string, targetLabel?: string) {
    super(
      targetLabel === undefined
        ? `Refusing to deliver public data: detected unredacted secret (${secretKey}).`
        : `Refusing to deliver ${targetLabel}: detected unredacted secret (${secretKey}).`,
    );
    this.name = "PublicRedactionError";
    this.secretKey = secretKey;
    this.targetLabel = targetLabel;
  }
}

/** Fail-closed error raised when residual credentials, host home paths, or forbidden patterns survive serialization. */
export class PublicLeakError extends Error {
  readonly _tag = "PublicLeakError";
  readonly code: PublicLeakErrorCode;
  readonly patternName: string;
  readonly targetLabel: string | undefined;

  constructor(code: PublicLeakErrorCode, patternName: string, targetLabel?: string) {
    super(
      targetLabel === undefined
        ? `Refusing to deliver public data: detected unredacted ${patternName}.`
        : `Refusing to deliver ${targetLabel}: detected unredacted ${patternName}.`,
    );
    this.name = "PublicLeakError";
    this.code = code;
    this.patternName = patternName;
    this.targetLabel = targetLabel;
  }
}

/** Default environment variable name matcher used to select secret values for redaction. */
export const DEFAULT_SECRET_KEY_PATTERN = /(KEY|SECRET|TOKEN|PASSWORD|CLIENT_ID)/i;

const BUILTIN_CREDENTIAL_PATTERNS: readonly PublicRedactionPattern[] = Object.freeze([
  {
    pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
    replacement: "[redacted-private-key]",
  },
  { pattern: /(?<![a-z0-9+.-])https?:\/\/[^/\s?#"'<>@]+@/gi, replacement: "https://[redacted]@" },
  { pattern: /(?<![a-z0-9+.-])([a-z][a-z0-9+.-]*:\/\/)[^/\s?#"'<>@]+@/gi, replacement: "$1[redacted]@" },
  { pattern: /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, replacement: "$1 [redacted]" },
  { pattern: /(\b(?:set-cookie|cookie)\s*:\s*)(?!\s*\[redacted\b)[^\r\n]+/gi, replacement: "$1[redacted]" },
  {
    pattern: /(\b(?:set-cookie|cookie)["']?\s*[:=]\s*["'])(?!\s*\[redacted\b)[^"'\r\n]+/gi,
    replacement: "$1[redacted]",
  },
  {
    pattern: /\b(authorization\s*:\s*)(?!\s*(?:\[redacted\b|(?:Bearer|Basic)\s+\[redacted\b))[^\r\n"',;}\]]+/gi,
    replacement: "$1[redacted]",
  },
  {
    pattern: /\b(authorization["']?\s*[:=]\s*["'])(?!\s*(?:\[redacted\b|(?:Bearer|Basic)\s+\[redacted\b))[^"'\r\n]+/gi,
    replacement: "$1[redacted]",
  },
  { pattern: /\b(?:sk|pk)-[A-Za-z0-9_-]{8,}\b/g, replacement: "[redacted-key]" },
  { pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b/g, replacement: "[redacted-key]" },
  { pattern: /\bgithub_pat_[A-Za-z0-9_]{16,}\b/g, replacement: "[redacted-key]" },
  { pattern: /\bAKIA[A-Z0-9]{16}\b/g, replacement: "[redacted-key]" },
  { pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, replacement: "[redacted-key]" },
  { pattern: /\bAIza[0-9A-Za-z_-]{20,}\b/g, replacement: "[redacted-key]" },
  {
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?![A-Za-z0-9_-])/g,
    replacement: "[redacted-key]",
  },
  { pattern: /\b[0-9a-f]{32}\.access\b/gi, replacement: "[redacted-cf-access-id]" },
  {
    pattern: /(CF-Access-Client-(?:Id|Secret))(["']?\s*[:=]\s*["']?)(?!\s*\[redacted\b)[^\s"'`,;}\\]+/gi,
    replacement: "$1$2[redacted]",
  },
  {
    pattern:
      /\b([A-Z0-9_]*(?:API_KEY|SECRET|TOKEN|PASSWORD|ACCESS_CLIENT_ID|ACCESS_CLIENT_SECRET))(["']?\s*[:=]\s*["']?)(?!\s*\[redacted\b)[^\s"'`,;}{\[\]\\]+/g,
    replacement: "$1$2[redacted]",
  },
  {
    pattern:
      /(--[a-z0-9_-]{0,32}(?:api[-_]?key|access[-_]?key|secret[-_]?key|private[-_]?key|secret|token|password|passwd|authorization|credential|session[-_]?id|auth|pwd|sig)(?:\s*=\s*|\s+))"(?!\s*(?:\[redacted\b|[{[]))(?:\\.|[^"\\])*"/gi,
    replacement: '$1"[redacted]"',
  },
  {
    pattern:
      /(--[a-z0-9_-]{0,32}(?:api[-_]?key|access[-_]?key|secret[-_]?key|private[-_]?key|secret|token|password|passwd|authorization|credential|session[-_]?id|auth|pwd|sig)(?:\s*=\s*|\s+))'(?!\s*(?:\[redacted\b|[{[]))(?:\\.|[^'\\])*'/gi,
    replacement: "$1'[redacted]'",
  },
  {
    pattern:
      /(--[a-z0-9_-]{0,32}(?:api[-_]?key|access[-_]?key|secret[-_]?key|private[-_]?key|secret|token|password|passwd|authorization|credential|session[-_]?id|auth|pwd|sig)(?:\s*=\s*["']?(?!\s*(?:\[redacted\b|[{[]))|\s+["']?(?!\s*(?:\[redacted\b|-|[{[]))))[^\s"'`,;}{\[\]\\]+/gi,
    replacement: "$1[redacted]",
  },
  {
    pattern:
      /\b([A-Za-z0-9_-]{0,32}(?:api[-_]?key|access[-_]?key|secret[-_]?key|private[-_]?key|secret|token|password|passwd|authorization|credential|session[-_]?id)|auth|pwd|sig)(["']?\s*[:=]\s*)"(?!\s*(?:\[redacted\b|(?:Bearer|Basic)\s+\[redacted\b|[{[]))(?:\\.|[^"\\])*"/gi,
    replacement: '$1$2"[redacted]"',
  },
  {
    pattern:
      /\b([A-Za-z0-9_-]{0,32}(?:api[-_]?key|access[-_]?key|secret[-_]?key|private[-_]?key|secret|token|password|passwd|authorization|credential|session[-_]?id)|auth|pwd|sig)(["']?\s*[:=]\s*)'(?!\s*(?:\[redacted\b|(?:Bearer|Basic)\s+\[redacted\b|[{[]))(?:\\.|[^'\\])*'/gi,
    replacement: "$1$2'[redacted]'",
  },
  {
    pattern:
      /\b([A-Za-z0-9_-]{0,32}(?:api[-_]?key|access[-_]?key|secret[-_]?key|private[-_]?key|secret|token|password|passwd|authorization|credential|session[-_]?id)|auth|pwd|sig)(["']?\s*[:=]\s*["']?)(?!\s*(?:\[redacted\b|(?:Bearer|Basic)\s+\[redacted\b|[{[]))[^\s"'`,;}{\[\]\\]+/gi,
    replacement: "$1$2[redacted]",
  },
]);

const HOME_PATH_PATTERNS: readonly PublicRedactionPattern[] = Object.freeze([
  { pattern: /\/home\/[A-Za-z0-9._-]+\//g, replacement: "/home/[user]/" },
  { pattern: /\/Users\/[A-Za-z0-9._-]+\//g, replacement: "/Users/[user]/" },
  { pattern: /[A-Za-z]:[\\/]+Users[\\/]+[^\\/\s"'<>]+[\\/]/gi, replacement: "C:/Users/[user]/" },
]);

const PLACEHOLDER_NORMALIZE_PATTERN = /\[redacted(?:-[a-z0-9_.-]+)?\]/g;

const STATIC_RESIDUAL_CREDENTIAL_PATTERNS: readonly PublicForbiddenPattern[] = Object.freeze([
  { name: "private-key", pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: "api-key-prefix", pattern: /\b(?:sk|pk)-[A-Za-z0-9_-]{8,}\b/ },
  {
    name: "github-token",
    pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b|\bgithub_pat_[A-Za-z0-9_]{16,}\b/,
  },
  { name: "aws-access-key", pattern: /\bAKIA[A-Z0-9]{16}\b/ },
  { name: "google-api-key", pattern: /\bAIza[0-9A-Za-z_-]{20,}\b/ },
  { name: "slack-token", pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  {
    name: "jwt",
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?![A-Za-z0-9_-])/,
  },
  { name: "cf-access-id", pattern: /\b[0-9a-f]{32}\.access\b/i },
]);

const RESIDUAL_HOME_PATH_PATTERNS: readonly PublicForbiddenPattern[] = Object.freeze([
  { name: "unix-home-path", pattern: /\/(?:Users|home)\/(?!\[user\]\/)[A-Za-z0-9._-]+\// },
  {
    name: "windows-home-path",
    pattern: /(?<![A-Za-z])[A-Za-z]:[\\/]+Users[\\/]+(?!\[user\][\\/])[^\\/\s"'<>]+[\\/]/i,
  },
]);

function escapeRegExpLiteral(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildAuthHeaderLeakPattern(placeholder: string | undefined): RegExp {
  const allowed =
    placeholder !== undefined && placeholder.length > 0
      ? `\\[redacted\\b|${escapeRegExpLiteral(placeholder)}(?![A-Za-z0-9._~+/=-])`
      : "\\[redacted\\b";
  return new RegExp(`\\b(?:Bearer|Basic)\\s+(?!${allowed})[A-Za-z0-9._~+/=-]{8,}`, "i");
}

function buildCfAccessSecretLeakPattern(placeholder: string | undefined): RegExp {
  const allowed =
    placeholder !== undefined && placeholder.length > 0
      ? `\\[redacted\\b|${escapeRegExpLiteral(placeholder)}(?=$|[\\s"'\`,;}\\\\])`
      : "\\[redacted\\b";
  return new RegExp(
    `\\bCF-Access-Client-Secret(?:\\\\?["']?\\s*[:=]\\s*\\\\?["']?)(?!\\s*(?:${allowed}))[^\\s"'\`,;}\\\\]+`,
    "i",
  );
}

function testStatelessPattern(pattern: RegExp, input: string): boolean {
  const flags = pattern.flags.replace(/[gy]/g, "");
  return new RegExp(pattern.source, flags).test(input);
}

function normalizeSecrets(secrets: readonly PublicRedactionSecret[] | undefined): readonly PublicRedactionSecret[] {
  if (secrets === undefined || secrets.length === 0) return [];
  const seen = new Map<string, string>();
  for (const entry of secrets) {
    const value = entry.value.trim();
    if (value.length === 0) continue;
    if (!seen.has(value)) seen.set(value, entry.key);
  }
  return [...seen.entries()]
    .sort((left, right) => right[0].length - left[0].length)
    .map(([value, key]) => ({ key, value }));
}

function applyPattern(input: string, entry: PublicRedactionPattern): string {
  const flags = entry.pattern.flags.includes("g") ? entry.pattern.flags : `${entry.pattern.flags}g`;
  const regex = new RegExp(entry.pattern.source, flags);
  return input.replaceAll(regex, entry.replacement);
}

/** Redacts credential patterns, host home paths, and explicit secrets from public text. */
export function redactPublicText(input: string, options?: PublicRedactionOptions): string {
  const placeholder = options?.placeholder;
  let out = input;
  if (placeholder !== undefined && placeholder.length > 0) {
    const authPlaceholder = new RegExp(
      `\\b(Bearer|Basic)(\\s+)${escapeRegExpLiteral(placeholder)}(?=$|[\\s"'\`,;}\\]])`,
      "gi",
    );
    out = out.replaceAll(authPlaceholder, "$1$2[redacted]");
  }
  for (const entry of BUILTIN_CREDENTIAL_PATTERNS) {
    out = applyPattern(out, entry);
  }
  if (options?.redactHomePaths !== false) {
    for (const entry of HOME_PATH_PATTERNS) {
      out = applyPattern(out, entry);
    }
  }
  if (options?.extraPatterns !== undefined) {
    for (const entry of options.extraPatterns) {
      out = applyPattern(out, entry);
    }
  }
  for (const secret of normalizeSecrets(options?.secrets)) {
    if (out.includes(secret.value)) {
      const replacement = placeholder ?? `[redacted-${secret.key.toLowerCase()}]`;
      out = out.replaceAll(secret.value, () => replacement);
    }
  }
  if (placeholder !== undefined) {
    out = out.replaceAll(PLACEHOLDER_NORMALIZE_PATTERN, () => placeholder);
  }
  return out;
}

/** Recursively redacts all string leaves inside plain JSON-like values without mutating the input. */
export function redactPublicValue<T>(value: T, options?: PublicRedactionOptions): T {
  const normalizedOptions =
    options === undefined
      ? undefined
      : {
          ...options,
          secrets: normalizeSecrets(options.secrets),
        };
  const visit = (current: unknown): unknown => {
    if (typeof current === "string") return redactPublicText(current, normalizedOptions);
    if (Array.isArray(current)) return current.map(visit);
    if (current !== null && typeof current === "object") {
      const out: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(current)) {
        out[key] = visit(entry);
      }
      return out;
    }
    return current;
  };
  return visit(value) as T;
}

/** Fail-closed check ensuring none of the configured secret values remain in serialized public output. */
export function assertNoUnredactedSecrets(
  serialized: string,
  secrets: readonly PublicRedactionSecret[],
  targetLabel?: string,
): void {
  for (const secret of normalizeSecrets(secrets)) {
    if (serialized.includes(secret.value)) {
      throw new PublicRedactionError(secret.key, targetLabel);
    }
  }
}

/**
 * Fail-closed gate verifying serialized public output contains no configured secrets,
 * residual credential patterns, unredacted host home paths, or caller-specified forbidden patterns.
 */
export function assertPublicTextSafe(serialized: string, options?: AssertPublicTextSafeOptions): void {
  const targetLabel = options?.targetLabel;
  if (options?.secrets !== undefined && options.secrets.length > 0) {
    assertNoUnredactedSecrets(serialized, options.secrets, targetLabel);
  }

  if (options?.checkCredentialPatterns !== false) {
    for (const entry of STATIC_RESIDUAL_CREDENTIAL_PATTERNS) {
      if (entry.pattern.test(serialized)) {
        throw new PublicLeakError("unredacted-credential-detected", entry.name, targetLabel);
      }
    }
    if (buildAuthHeaderLeakPattern(options?.placeholder).test(serialized)) {
      throw new PublicLeakError("unredacted-credential-detected", "auth-header", targetLabel);
    }
    if (buildCfAccessSecretLeakPattern(options?.placeholder).test(serialized)) {
      throw new PublicLeakError("unredacted-credential-detected", "cf-access-secret", targetLabel);
    }
  }

  if (options?.checkHomePaths !== false) {
    for (const entry of RESIDUAL_HOME_PATH_PATTERNS) {
      if (entry.pattern.test(serialized)) {
        throw new PublicLeakError("unredacted-home-path-detected", entry.name, targetLabel);
      }
    }
  }

  if (options?.extraForbiddenPatterns !== undefined) {
    for (const entry of options.extraForbiddenPatterns) {
      if (testStatelessPattern(entry.pattern, serialized)) {
        throw new PublicLeakError("forbidden-pattern-detected", entry.name, targetLabel);
      }
    }
  }
}
