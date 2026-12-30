/** Pure, browser-neutral portable exchange bundle (`niceeval.inspection-bundle/v1`) codec and reader. */
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { compareCanonicalIdentity } from "../record/model/identifiers.ts";
import { InspectionSha256 } from "./bytes.ts";
import type {
  InspectionAttemptDetail,
  InspectionAttemptDetailOptions,
  InspectionAttemptDiffFile,
  InspectionAttemptTraceItem,
  InspectionCellSnapshot,
  InspectionEvalMeta,
  InspectionExperimentSnapshot,
  InspectionExperimentSnapshotOptions,
  InspectionReader,
  InspectionRunFilter,
  InspectionRunHeader,
  InspectionRunSnapshot,
  InspectionScoreSummary,
  InspectionTokenTotals,
  InspectionVerdictCounts,
} from "./reader-types.ts";
import {
  assertNoUnredactedSecrets,
  redactPublicValue,
  type PublicRedactionOptions,
  type PublicRedactionSecret,
} from "./redaction.ts";

/** Canonical schema version identifier for SQLite-independent portable Inspection bundles. */
export const INSPECTION_BUNDLE_SCHEMA_VERSION = "niceeval.inspection-bundle/v1" as const;

/** Versioned, SQLite-independent portable exchange format for Inspection Run snapshots and Attempt details. */
export interface InspectionBundleV1 {
  readonly schemaVersion: typeof INSPECTION_BUNDLE_SCHEMA_VERSION;
  readonly exportedAt: string;
  readonly niceevalVersion?: string | null;
  readonly runs: readonly InspectionRunSnapshot[];
  readonly attempts: Readonly<Record<string, InspectionAttemptDetail>>;
}

/** Error codes distinguishing JSON parse errors, unsupported bundle versions, and schema violations. */
export type InspectionBundleDecodeErrorCode = "invalid-json" | "unsupported-schema-version" | "invalid-bundle-schema";

/** Descriptive error thrown when decoding or validating an Inspection bundle fails. */
export class InspectionBundleDecodeError extends Error {
  readonly _tag = "InspectionBundleDecodeError";
  readonly code: InspectionBundleDecodeErrorCode;
  readonly foundSchemaVersion: string | undefined;

  constructor(code: InspectionBundleDecodeErrorCode, message: string, foundSchemaVersion?: string) {
    super(message);
    this.name = "InspectionBundleDecodeError";
    this.code = code;
    this.foundSchemaVersion = foundSchemaVersion;
  }
}

/** Options controlling deterministic serialization and optional public redaction in `encodeInspectionBundle`. */
export interface EncodeInspectionBundleOptions {
  /** Optional public redaction policy applied before deterministic JSON serialization. */
  readonly redaction?: PublicRedactionOptions;
  /** Additional explicit secrets verified fail-closed against the serialized bundle JSON. */
  readonly secrets?: readonly PublicRedactionSecret[];
  /** Target label reported if fail-closed secret verification detects an unredacted secret. */
  readonly targetLabel?: string;
}

/** Browser-neutral subset of `InspectionReader` backed purely by an in-memory `InspectionBundleV1`. */
export type BundleInspectionReader = Omit<InspectionReader, "query" | "publicationCutoff" | "readAssertionImage">;

const TimingBreakdownSchema = Schema.Struct({
  executionMs: Schema.Finite,
  agentMs: Schema.Finite,
  prepareMs: Schema.Finite,
  assertionMs: Schema.Finite,
  teardownMs: Schema.Finite,
});

const AssertionSummarySchema = Schema.Struct({
  total: Schema.Finite,
  passed: Schema.Finite,
  failed: Schema.Finite,
  scored: Schema.Finite,
  unavailable: Schema.Finite,
});

const AdapterSummarySchema = Schema.Struct({
  name: Schema.String,
  contract: Schema.String,
  behaviorRevision: Schema.NullOr(Schema.String),
});

const LabelValueSchema = Schema.Union([Schema.String, Schema.Finite]);

const VerdictCountsSchema = Schema.Struct({
  passed: Schema.Finite,
  failed: Schema.Finite,
  scored: Schema.Finite,
  errored: Schema.Finite,
  skipped: Schema.Finite,
  missing: Schema.Finite,
});

const ScoreSummarySchema = Schema.Struct({
  earned: Schema.Finite,
  rawEarned: Schema.Finite,
  possible: Schema.Finite,
  ratio: Schema.NullOr(Schema.Finite),
  rawRatio: Schema.NullOr(Schema.Finite),
  zeroedByGateCount: Schema.Finite,
});

const TokenTotalsSchema = Schema.Struct({
  input: Schema.Finite,
  uncachedInput: Schema.optionalKey(Schema.Finite),
  cacheRead: Schema.optionalKey(Schema.Finite),
  cacheWrite: Schema.optionalKey(Schema.Finite),
  output: Schema.Finite,
  requests: Schema.Finite,
});

const EvalMetaSchema = Schema.Struct({
  evalId: Schema.String,
  title: Schema.optionalKey(Schema.NullOr(Schema.String)),
  domain: Schema.optionalKey(Schema.NullOr(Schema.String)),
  description: Schema.NullOr(Schema.String),
  definitionDigest: Schema.NullOr(Schema.String),
  tags: Schema.Array(Schema.String),
});

const CellSnapshotSchema = Schema.Struct({
  evalId: Schema.String,
  attemptOrdinal: Schema.Finite,
  locator: Schema.NullOr(Schema.String),
  originRunId: Schema.NullOr(Schema.String),
  verdict: Schema.String,
  outcome: Schema.String,
  action: Schema.String,
  scoreEarned: Schema.NullOr(Schema.Finite),
  rawScoreEarned: Schema.NullOr(Schema.Finite),
  zeroedByGate: Schema.Boolean,
  scoreMax: Schema.NullOr(Schema.Finite),
  costUSD: Schema.NullOr(Schema.Finite),
  durationMs: Schema.NullOr(Schema.Finite),
  inputTokens: Schema.NullOr(Schema.Finite),
  uncachedInputTokens: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
  cacheReadTokens: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
  cacheWriteTokens: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
  outputTokens: Schema.NullOr(Schema.Finite),
  requests: Schema.NullOr(Schema.Finite),
  turnCount: Schema.Finite,
  timingBreakdown: Schema.optionalKey(Schema.NullOr(TimingBreakdownSchema)),
  assertionSummary: Schema.optionalKey(Schema.NullOr(AssertionSummarySchema)),
  diffFileCount: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
  firstUserPrompt: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

const RunSnapshotSchema = Schema.Struct({
  runId: Schema.String,
  experimentId: Schema.String,
  displayName: Schema.String,
  state: Schema.String,
  startedAt: Schema.NullOr(Schema.String),
  completedAt: Schema.NullOr(Schema.String),
  adapter: Schema.NullOr(AdapterSummarySchema),
  model: Schema.NullOr(Schema.String),
  reasoningEffort: Schema.NullOr(Schema.String),
  flags: Schema.Record(Schema.String, Schema.Unknown),
  labels: Schema.Record(Schema.String, LabelValueSchema),
  denominator: Schema.Struct({
    expected: Schema.Finite,
    published: Schema.Finite,
    missing: Schema.Finite,
  }),
  coverage: Schema.Struct({
    state: Schema.String,
    observed: Schema.Finite,
    expected: Schema.Finite,
  }),
  verdicts: VerdictCountsSchema,
  score: ScoreSummarySchema,
  costUSD: Schema.NullOr(Schema.Finite),
  tokens: TokenTotalsSchema,
  totalDurationMs: Schema.Finite,
  planDigest: Schema.optionalKey(Schema.NullOr(Schema.String)),
  timingBreakdown: Schema.optionalKey(Schema.NullOr(TimingBreakdownSchema)),
  evals: Schema.Record(Schema.String, EvalMetaSchema),
  cells: Schema.Array(CellSnapshotSchema),
});

const AssertionImageSchema = Schema.Struct({
  imageId: Schema.String,
  mediaType: Schema.Literals(["image/png", "image/jpeg"]),
  byteLength: Schema.Finite,
  sha256: Schema.String,
  paths: Schema.Array(Schema.String),
  label: Schema.optionalKey(Schema.String),
});

const AttemptAssertionSchema = Schema.Struct({
  entryId: Schema.String,
  groupPath: Schema.Array(Schema.String),
  label: Schema.String,
  gate: Schema.String,
  result: Schema.String,
  reason: Schema.NullOr(Schema.String),
  earned: Schema.NullOr(Schema.Finite),
  points: Schema.NullOr(Schema.Finite),
  state: Schema.String,
  rationale: Schema.NullOr(Schema.String),
  citations: Schema.Array(Schema.String),
  observedSummary: Schema.NullOr(Schema.String),
  images: Schema.optionalKey(Schema.Array(AssertionImageSchema)),
});

const AttemptTraceItemSchema = Schema.Struct({
  itemId: Schema.String,
  kind: Schema.String,
  role: Schema.optionalKey(Schema.String),
  tool: Schema.optionalKey(Schema.String),
  toolOccurrenceId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  outcome: Schema.optionalKey(Schema.String),
  turnId: Schema.NullOr(Schema.String),
  sequence: Schema.Finite,
  text: Schema.optionalKey(Schema.String),
  inputPreview: Schema.optionalKey(Schema.String),
  outputPreview: Schema.optionalKey(Schema.String),
  truncated: Schema.Boolean,
  originalLength: Schema.optionalKey(Schema.Finite),
});

const AttemptTimingActivitySchema = Schema.Struct({
  activityId: Schema.String,
  label: Schema.String,
  phase: Schema.String,
  sequence: Schema.optionalKey(Schema.Finite),
  startOffsetMs: Schema.Finite,
  durationMs: Schema.Finite,
  outcome: Schema.String,
  parentActivityId: Schema.NullOr(Schema.String),
});

const AttemptDiffFileSchema = Schema.Struct({
  changeId: Schema.String,
  windowId: Schema.String,
  path: Schema.String,
  kind: Schema.String,
  byteLength: Schema.NullOr(Schema.Finite),
  hunks: Schema.NullOr(Schema.String),
  hunksTruncated: Schema.Boolean,
  elidedReason: Schema.NullOr(Schema.String),
});

const AttemptDetailSchema = Schema.Struct({
  locator: Schema.String,
  evalId: Schema.String,
  experimentId: Schema.String,
  runId: Schema.String,
  model: Schema.NullOr(Schema.String),
  verdict: Schema.String,
  outcome: Schema.String,
  score: Schema.Struct({
    earned: Schema.NullOr(Schema.Finite),
    rawEarned: Schema.NullOr(Schema.Finite),
    zeroedByGate: Schema.Boolean,
    possible: Schema.NullOr(Schema.Finite),
    state: Schema.String,
  }),
  costUSD: Schema.NullOr(Schema.Finite),
  durationMs: Schema.NullOr(Schema.Finite),
  tokens: Schema.Struct({
    input: Schema.NullOr(Schema.Finite),
    uncachedInput: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
    cacheRead: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
    cacheWrite: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
    output: Schema.NullOr(Schema.Finite),
    requests: Schema.NullOr(Schema.Finite),
  }),
  agentInstall: Schema.Unknown,
  diagnostics: Schema.Array(
    Schema.Struct({
      code: Schema.NullOr(Schema.String),
      severity: Schema.String,
      message: Schema.String,
    }),
  ),
  notes: Schema.Array(
    Schema.Struct({
      label: Schema.String,
      unit: Schema.NullOr(Schema.String),
      value: Schema.Unknown,
    }),
  ),
  assertions: Schema.Array(AttemptAssertionSchema),
  trace: Schema.Struct({
    turnCount: Schema.Finite,
    totalItemCount: Schema.Finite,
    omittedItemCount: Schema.Finite,
    turns: Schema.Array(
      Schema.Struct({
        turnId: Schema.String,
        sequence: Schema.Finite,
        outcome: Schema.String,
      }),
    ),
    items: Schema.Array(AttemptTraceItemSchema),
    otlpEventCount: Schema.Finite,
  }),
  timing: Schema.Struct({
    totalActivityCount: Schema.Finite,
    activities: Schema.Array(AttemptTimingActivitySchema),
  }),
  timingBreakdown: Schema.optionalKey(Schema.NullOr(TimingBreakdownSchema)),
  diff: Schema.Struct({
    state: Schema.String,
    totalFiles: Schema.Finite,
    files: Schema.Array(AttemptDiffFileSchema),
  }),
});

/** Effect v4 runtime schema validating `niceeval.inspection-bundle/v1` payloads. */
export const InspectionBundleV1Schema = Schema.Struct({
  schemaVersion: Schema.Literal(INSPECTION_BUNDLE_SCHEMA_VERSION),
  exportedAt: Schema.String.check(Schema.isNonEmpty()),
  niceevalVersion: Schema.optionalKey(Schema.NullOr(Schema.String)),
  runs: Schema.Array(RunSnapshotSchema),
  attempts: Schema.Record(Schema.String, AttemptDetailSchema),
});

const LOCKFILE_AND_CACHE_PATTERNS: readonly RegExp[] = Object.freeze([
  /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lock|bun\.lockb|uv\.lock|poetry\.lock)$/i,
  /(^|\/)\.ruff_cache\//,
  /(^|\/)node_modules\//,
  /(^|\/)\.venv\//,
  /(^|\/)__pycache__\//,
  /(^|\/)\.niceeval\//,
]);

function encodeDeterministicJson(value: unknown, seen = new Set<object>()): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new InspectionBundleDecodeError(
        "invalid-bundle-schema",
        "Cannot encode Inspection bundle containing a non-finite number.",
        INSPECTION_BUNDLE_SCHEMA_VERSION,
      );
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) {
      throw new InspectionBundleDecodeError(
        "invalid-bundle-schema",
        "Cannot encode Inspection bundle containing a cyclic array.",
        INSPECTION_BUNDLE_SCHEMA_VERSION,
      );
    }
    seen.add(value);
    const items = value.map((item) => (item === undefined ? "null" : encodeDeterministicJson(item, seen)));
    seen.delete(value);
    return `[${items.join(",")}]`;
  }
  if (typeof value === "object") {
    if (seen.has(value)) {
      throw new InspectionBundleDecodeError(
        "invalid-bundle-schema",
        "Cannot encode Inspection bundle containing a cyclic object.",
        INSPECTION_BUNDLE_SCHEMA_VERSION,
      );
    }
    seen.add(value);
    const keys = Object.keys(value).sort(compareCanonicalIdentity);
    const entries: string[] = [];
    for (const key of keys) {
      const entry = Reflect.get(value, key);
      if (entry === undefined) continue;
      entries.push(`${JSON.stringify(key)}:${encodeDeterministicJson(entry, seen)}`);
    }
    seen.delete(value);
    return `{${entries.join(",")}}`;
  }
  throw new InspectionBundleDecodeError(
    "invalid-bundle-schema",
    `Cannot encode Inspection bundle value of unsupported type "${typeof value}".`,
    INSPECTION_BUNDLE_SCHEMA_VERSION,
  );
}

/**
 * Validates and encodes an `InspectionBundleV1` into a deterministic canonical JSON string.
 * When `options.redaction` or `options.secrets` are provided, applies redaction and/or fail-closed
 * secret verification before returning.
 */
export function encodeInspectionBundle(bundle: InspectionBundleV1, options?: EncodeInspectionBundleOptions): string {
  const prepared = options?.redaction === undefined ? bundle : redactPublicValue(bundle, options.redaction);
  const validated = decodeInspectionBundle(prepared);
  const encoded = encodeDeterministicJson(validated);

  const secrets: PublicRedactionSecret[] = [...(options?.redaction?.secrets ?? []), ...(options?.secrets ?? [])];
  if (secrets.length > 0) {
    assertNoUnredactedSecrets(encoded, secrets, options?.targetLabel ?? "inspection-bundle");
  }
  return encoded;
}

/**
 * Decodes and strictly validates an `InspectionBundleV1` from either a parsed object or a JSON string.
 * Throws a descriptive `InspectionBundleDecodeError` on malformed JSON, version mismatch, or invalid fields.
 */
export function decodeInspectionBundle(raw: unknown): InspectionBundleV1 {
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch (cause) {
      const detail = cause instanceof Error ? cause.message : String(cause);
      throw new InspectionBundleDecodeError("invalid-json", `Invalid Inspection bundle JSON: ${detail}`);
    }
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new InspectionBundleDecodeError(
      "invalid-bundle-schema",
      "Invalid Inspection bundle: expected a top-level JSON object.",
    );
  }

  const rawVersion = Reflect.get(parsed, "schemaVersion");
  if (typeof rawVersion !== "string") {
    throw new InspectionBundleDecodeError(
      "unsupported-schema-version",
      `Invalid Inspection bundle: missing or non-string schemaVersion (expected "${INSPECTION_BUNDLE_SCHEMA_VERSION}").`,
    );
  }
  if (rawVersion !== INSPECTION_BUNDLE_SCHEMA_VERSION) {
    throw new InspectionBundleDecodeError(
      "unsupported-schema-version",
      `Unsupported Inspection bundle schemaVersion "${rawVersion}" (expected "${INSPECTION_BUNDLE_SCHEMA_VERSION}").`,
      rawVersion,
    );
  }

  const decoded = Schema.decodeUnknownResult(InspectionBundleV1Schema, {
    errors: "all",
    onExcessProperty: "ignore",
  })(parsed);
  if (Result.isFailure(decoded)) {
    throw new InspectionBundleDecodeError(
      "invalid-bundle-schema",
      `Invalid Inspection bundle (${INSPECTION_BUNDLE_SCHEMA_VERSION}): ${String(decoded.failure)}`,
      INSPECTION_BUNDLE_SCHEMA_VERSION,
    );
  }

  const normalizedRuns = decoded.success.runs.map((run) =>
    run.planDigest === undefined ? { ...run, planDigest: null } : run,
  );
  return {
    ...decoded.success,
    runs: normalizedRuns,
  } as unknown as InspectionBundleV1;
}

function compareRunOrder(left: InspectionRunSnapshot, right: InspectionRunSnapshot): number {
  const leftStarted = left.startedAt ?? "";
  const rightStarted = right.startedAt ?? "";
  return compareCanonicalIdentity(rightStarted, leftStarted) || compareCanonicalIdentity(left.runId, right.runId);
}

function matchesPrefix(experimentId: string, prefix: string): boolean {
  const normalized = prefix.replace(/\/+$/, "");
  return experimentId === normalized || experimentId.startsWith(`${normalized}/`);
}

function matchesLabels(
  actual: Readonly<Record<string, string | number>>,
  required: Readonly<Record<string, string | number>>,
): boolean {
  for (const [key, value] of Object.entries(required)) {
    if (actual[key] !== value) return false;
  }
  return true;
}

function bundleExecutionContextKey(run: InspectionRunSnapshot): string {
  return encodeDeterministicJson({
    adapter:
      run.adapter === null
        ? null
        : {
            name: run.adapter.name,
            contract: run.adapter.contract,
            behaviorRevision: run.adapter.behaviorRevision,
          },
    model: run.model,
    reasoningEffort: run.reasoningEffort,
    flags: run.flags,
  });
}

function mergeEvalMeta(existing: InspectionEvalMeta | undefined, candidate: InspectionEvalMeta): InspectionEvalMeta {
  if (existing === undefined) return candidate;
  const description = existing.description ?? candidate.description;
  const tags = existing.tags.length > 0 ? existing.tags : candidate.tags;
  const definitionDigest = existing.definitionDigest ?? candidate.definitionDigest;
  const existingRecord = existing as unknown as Record<string, unknown>;
  const candidateRecord = candidate as unknown as Record<string, unknown>;
  const title = existingRecord.title ?? candidateRecord.title;
  const domain = existingRecord.domain ?? candidateRecord.domain;
  return {
    ...existing,
    evalId: existing.evalId,
    description,
    tags,
    definitionDigest,
    ...(title === undefined ? {} : { title }),
    ...(domain === undefined ? {} : { domain }),
  } as InspectionEvalMeta;
}

function aggregateBundleCells(cells: readonly InspectionCellSnapshot[]): {
  readonly verdicts: InspectionVerdictCounts;
  readonly score: InspectionScoreSummary;
  readonly costUSD: number | null;
  readonly tokens: InspectionTokenTotals;
  readonly totalDurationMs: number;
} {
  let passed = 0;
  let failed = 0;
  let scored = 0;
  let errored = 0;
  let skipped = 0;
  let missing = 0;
  let earned = 0;
  let rawEarned = 0;
  let possible = 0;
  let zeroedByGateCount = 0;
  let totalCostUSD = 0;
  let costSamples = 0;
  let input = 0;
  let uncachedInput = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let output = 0;
  let requests = 0;
  let totalDurationMs = 0;

  for (const cell of cells) {
    switch (cell.verdict) {
      case "passed":
        passed += 1;
        break;
      case "failed":
        failed += 1;
        break;
      case "scored":
        scored += 1;
        break;
      case "errored":
        errored += 1;
        break;
      case "skipped":
        skipped += 1;
        break;
      default:
        missing += 1;
        break;
    }
    if (cell.scoreEarned !== null) earned += cell.scoreEarned;
    if (cell.rawScoreEarned !== null) rawEarned += cell.rawScoreEarned;
    if (cell.scoreMax !== null) possible += cell.scoreMax;
    if (cell.zeroedByGate) zeroedByGateCount += 1;
    if (cell.costUSD !== null) {
      totalCostUSD += cell.costUSD;
      costSamples += 1;
    }
    if (cell.inputTokens !== null) input += cell.inputTokens;
    if (cell.uncachedInputTokens != null) uncachedInput += cell.uncachedInputTokens;
    if (cell.cacheReadTokens != null) cacheRead += cell.cacheReadTokens;
    if (cell.cacheWriteTokens != null) cacheWrite += cell.cacheWriteTokens;
    if (cell.outputTokens !== null) output += cell.outputTokens;
    if (cell.requests !== null) requests += cell.requests;
    if (cell.durationMs !== null) totalDurationMs += cell.durationMs;
  }

  return {
    verdicts: { passed, failed, scored, errored, skipped, missing },
    score: {
      earned,
      rawEarned,
      possible,
      ratio: possible > 0 ? Number((earned / possible).toFixed(4)) : null,
      rawRatio: possible > 0 ? Number((rawEarned / possible).toFixed(4)) : null,
      zeroedByGateCount,
    },
    costUSD: costSamples > 0 ? Number(totalCostUSD.toFixed(4)) : null,
    tokens: { input, uncachedInput, cacheRead, cacheWrite, output, requests },
    totalDurationMs,
  };
}

interface RawTimingBreakdown {
  readonly executionMs: number;
  readonly agentMs: number;
  readonly prepareMs: number;
  readonly assertionMs: number;
  readonly teardownMs: number;
}

function computeBundlePlanDigest(
  cells: readonly Pick<InspectionCellSnapshot, "evalId" | "attemptOrdinal" | "scoreMax">[],
  evals: Readonly<Record<string, Pick<InspectionEvalMeta, "definitionDigest">>>,
): string | null {
  if (cells.length === 0) return null;
  const sorted = [...cells].sort(
    (left, right) => compareCanonicalIdentity(left.evalId, right.evalId) || left.attemptOrdinal - right.attemptOrdinal,
  );
  const entries: {
    readonly evalId: string;
    readonly attemptOrdinal: number;
    readonly definitionDigest: string;
    readonly scoreMax: number | null;
  }[] = [];
  for (const cell of sorted) {
    const definitionDigest = evals[cell.evalId]?.definitionDigest ?? null;
    if (definitionDigest === null) return null;
    entries.push({
      evalId: cell.evalId,
      attemptOrdinal: cell.attemptOrdinal,
      definitionDigest,
      scoreMax: cell.scoreMax,
    });
  }
  const canonical = `${encodeDeterministicJson(entries)}\n`;
  return new InspectionSha256().update(new TextEncoder().encode(canonical)).digestHex();
}

function aggregateOptionalTimingBreakdowns(
  cells: readonly InspectionCellSnapshot[],
): RawTimingBreakdown | null | undefined {
  let sawField = false;
  let count = 0;
  let executionMs = 0;
  let agentMs = 0;
  let prepareMs = 0;
  let assertionMs = 0;
  let teardownMs = 0;

  for (const cell of cells) {
    const raw = (cell as unknown as { readonly timingBreakdown?: RawTimingBreakdown | null }).timingBreakdown;
    if (raw === undefined) continue;
    sawField = true;
    if (raw === null) continue;
    count += 1;
    executionMs += raw.executionMs;
    agentMs += raw.agentMs;
    prepareMs += raw.prepareMs;
    assertionMs += raw.assertionMs;
    teardownMs += raw.teardownMs;
  }

  if (!sawField) return undefined;
  return count === 0 ? null : { executionMs, agentMs, prepareMs, assertionMs, teardownMs };
}

function selectionMissingError(message: string): Error {
  return Object.assign(new Error(message), { code: "inspection-selection-missing" as const });
}

function truncateText(input: string, maxChars: number): { readonly text: string; readonly truncated: boolean } {
  if (input.length <= maxChars) return { text: input, truncated: false };
  return {
    text: `${input.slice(0, maxChars)}\n... [truncated ${input.length - maxChars} chars]`,
    truncated: true,
  };
}

function shouldElideDiffPath(path: string, ignoreLockfiles: boolean): string | null {
  if (!ignoreLockfiles) return null;
  for (const pattern of LOCKFILE_AND_CACHE_PATTERNS) {
    if (pattern.test(path)) return "generated-or-lockfile";
  }
  return null;
}

function applyAttemptDetailOptions(
  detail: InspectionAttemptDetail,
  options?: InspectionAttemptDetailOptions,
): InspectionAttemptDetail {
  if (options === undefined) return detail;

  const maxTraceItems = options.maxTraceItems;
  const maxTextChars = options.maxTextChars;
  const maxToolPreviewChars = options.maxToolPreviewChars ?? maxTextChars;
  const maxTimingActivities = options.maxTimingActivities;
  const maxInlinedDiffFiles = options.maxInlinedDiffFiles;
  const maxDiffFileBytes = options.maxDiffFileBytes;
  const ignoreLockfiles = options.ignoreLockfiles;

  let items: readonly InspectionAttemptTraceItem[] = detail.trace.items;
  if (maxTraceItems !== undefined && items.length > maxTraceItems) {
    items = items.slice(0, Math.max(0, maxTraceItems));
  }
  if (maxTextChars !== undefined || maxToolPreviewChars !== undefined) {
    items = items.map((item) => {
      let next = item;
      if (maxTextChars !== undefined && item.text !== undefined) {
        const res = truncateText(item.text, maxTextChars);
        next = { ...next, text: res.text, truncated: next.truncated || res.truncated };
      }
      if (maxToolPreviewChars !== undefined && item.inputPreview !== undefined) {
        const res = truncateText(item.inputPreview, maxToolPreviewChars);
        next = { ...next, inputPreview: res.text, truncated: next.truncated || res.truncated };
      }
      if (maxToolPreviewChars !== undefined && item.outputPreview !== undefined) {
        const res = truncateText(item.outputPreview, maxToolPreviewChars);
        next = { ...next, outputPreview: res.text, truncated: next.truncated || res.truncated };
      }
      return next;
    });
  }

  const activities =
    maxTimingActivities !== undefined && detail.timing.activities.length > maxTimingActivities
      ? detail.timing.activities.slice(0, Math.max(0, maxTimingActivities))
      : detail.timing.activities;

  let files: readonly InspectionAttemptDiffFile[] = detail.diff.files;
  if (maxInlinedDiffFiles !== undefined || maxDiffFileBytes !== undefined || ignoreLockfiles !== undefined) {
    let inlinedCount = 0;
    files = detail.diff.files.map((file) => {
      if (file.hunks === null) return file;
      const skipReason = ignoreLockfiles !== undefined ? shouldElideDiffPath(file.path, ignoreLockfiles) : null;
      if (skipReason !== null) {
        return { ...file, hunks: null, hunksTruncated: false, elidedReason: skipReason };
      }
      if (maxInlinedDiffFiles !== undefined && inlinedCount >= maxInlinedDiffFiles) {
        return { ...file, hunks: null, hunksTruncated: false, elidedReason: "max-inlined-files-reached" };
      }
      if (maxDiffFileBytes !== undefined && file.byteLength !== null && file.byteLength > maxDiffFileBytes * 4) {
        return { ...file, hunks: null, hunksTruncated: false, elidedReason: "file-too-large" };
      }
      inlinedCount += 1;
      if (maxDiffFileBytes !== undefined) {
        const res = truncateText(file.hunks, maxDiffFileBytes);
        return { ...file, hunks: res.text, hunksTruncated: file.hunksTruncated || res.truncated };
      }
      return file;
    });
  }

  return {
    ...detail,
    trace: {
      ...detail.trace,
      items,
      omittedItemCount: Math.max(detail.trace.omittedItemCount, detail.trace.totalItemCount - items.length),
    },
    timing: {
      ...detail.timing,
      activities,
    },
    diff: {
      ...detail.diff,
      files,
    },
  };
}

/**
 * Creates a pure, browser-neutral `InspectionReader` facade over an in-memory `InspectionBundleV1`,
 * matching newest-first Run ordering, latest-plan filtering, and `historyBoundary` merge semantics.
 */
export function createBundleInspectionReader(bundle: InspectionBundleV1): BundleInspectionReader {
  const orderedRuns = [...bundle.runs].sort(compareRunOrder);
  const runsById = new Map<string, InspectionRunSnapshot>();
  const latestRuns: InspectionRunSnapshot[] = [];
  const seenExperiments = new Set<string>();

  for (const run of orderedRuns) {
    if (!runsById.has(run.runId)) {
      runsById.set(run.runId, run);
    }
    if (!seenExperiments.has(run.experimentId)) {
      seenExperiments.add(run.experimentId);
      latestRuns.push(run);
    }
  }

  const attemptsByNormalizedLocator = new Map<string, InspectionAttemptDetail>();
  for (const [key, detail] of Object.entries(bundle.attempts)) {
    const normalizedKey = key.trim().replace(/^@+/, "");
    if (normalizedKey.length > 0 && !attemptsByNormalizedLocator.has(normalizedKey)) {
      attemptsByNormalizedLocator.set(normalizedKey, detail);
    }
    const normalizedDetail = detail.locator.trim().replace(/^@+/, "");
    if (normalizedDetail.length > 0 && !attemptsByNormalizedLocator.has(normalizedDetail)) {
      attemptsByNormalizedLocator.set(normalizedDetail, detail);
    }
  }

  return {
    async listRuns(filter?: InspectionRunFilter): Promise<readonly InspectionRunHeader[]> {
      const candidates = filter?.includeHistory === true ? orderedRuns : latestRuns;
      const runIdFilter = filter?.runIds === undefined ? undefined : new Set(filter.runIds);
      const expIdFilter = filter?.experimentIds === undefined ? undefined : new Set(filter.experimentIds);
      const stateFilter = filter?.states === undefined ? undefined : new Set(filter.states);

      const headers: InspectionRunHeader[] = [];
      for (const run of candidates) {
        if (runIdFilter !== undefined && !runIdFilter.has(run.runId)) continue;
        if (expIdFilter !== undefined && !expIdFilter.has(run.experimentId)) continue;
        if (filter?.experimentPrefix !== undefined && !matchesPrefix(run.experimentId, filter.experimentPrefix)) {
          continue;
        }
        if (stateFilter !== undefined && !stateFilter.has(run.state)) continue;
        if (filter?.labels !== undefined && !matchesLabels(run.labels, filter.labels)) continue;
        const { evals: _evals, cells: _cells, ...header } = run;
        headers.push(header);
      }
      return headers;
    },

    async readRunSnapshot(runId: string): Promise<InspectionRunSnapshot> {
      const found = runsById.get(runId);
      if (found === undefined) {
        throw selectionMissingError(`Run ${runId} was not found`);
      }
      return found;
    },

    async readExperimentSnapshot(
      experimentId: string,
      options?: InspectionExperimentSnapshotOptions,
    ): Promise<InspectionExperimentSnapshot> {
      const includeHistory = options?.includeHistory === true;
      const historyBoundary = options?.historyBoundary ?? "execution-context";
      const stateFilter = options?.states === undefined ? undefined : new Set(options.states);

      const listed = (includeHistory ? orderedRuns : latestRuns).filter((run) => run.experimentId === experimentId);
      const matchingRuns = stateFilter === undefined ? listed : listed.filter((run) => stateFilter.has(run.state));

      if (matchingRuns.length === 0) {
        throw selectionMissingError(`Experiment ${experimentId} was not found`);
      }

      const latest = matchingRuns[0]!;
      let selectedSnapshots: readonly InspectionRunSnapshot[];
      if (!includeHistory || matchingRuns.length === 1) {
        selectedSnapshots = [latest];
      } else if (historyBoundary === "none") {
        selectedSnapshots = matchingRuns;
      } else {
        const latestKey = bundleExecutionContextKey(latest);
        const compatible: InspectionRunSnapshot[] = [latest];
        for (const candidate of matchingRuns.slice(1)) {
          if (bundleExecutionContextKey(candidate) === latestKey) {
            compatible.push(candidate);
          }
        }
        selectedSnapshots = compatible;
      }

      const cellMap = new Map<string, InspectionCellSnapshot>();
      const evals: Record<string, InspectionEvalMeta> = {};
      const sourceRunIds = new Set<string>([latest.runId]);

      for (const snapshot of selectedSnapshots) {
        for (const [evalId, meta] of Object.entries(snapshot.evals)) {
          evals[evalId] = mergeEvalMeta(evals[evalId], meta);
        }
        for (const cell of snapshot.cells) {
          const key = `${cell.evalId}\u0000${cell.attemptOrdinal}`;
          const existing = cellMap.get(key);
          if (existing === undefined) {
            cellMap.set(key, cell);
            sourceRunIds.add(snapshot.runId);
          } else if (existing.locator === null && cell.locator !== null) {
            cellMap.set(key, cell);
            sourceRunIds.add(snapshot.runId);
          }
        }
      }

      const mergedCells = [...cellMap.values()].sort(
        (left, right) =>
          compareCanonicalIdentity(left.evalId, right.evalId) || left.attemptOrdinal - right.attemptOrdinal,
      );
      const aggregates = aggregateBundleCells(mergedCells);
      const mergedTimingBreakdown = aggregateOptionalTimingBreakdowns(mergedCells);
      const planDigest =
        selectedSnapshots.length === 1
          ? (latest.planDigest ?? computeBundlePlanDigest(mergedCells, evals))
          : computeBundlePlanDigest(mergedCells, evals);

      const {
        evals: _evals,
        cells: _cells,
        runId: latestRunId,
        state: _state,
        denominator: _denominator,
        coverage: _coverage,
        ...sharedHeader
      } = latest;

      return {
        ...sharedHeader,
        experimentId,
        displayName: latest.displayName,
        latestRunId,
        sourceRunIds: [...sourceRunIds],
        startedAt: latest.startedAt,
        completedAt: latest.completedAt,
        adapter: latest.adapter,
        model: latest.model,
        reasoningEffort: latest.reasoningEffort,
        flags: latest.flags,
        labels: latest.labels,
        ...aggregates,
        planDigest,
        ...(mergedTimingBreakdown === undefined ? {} : { timingBreakdown: mergedTimingBreakdown }),
        evals,
        cells: mergedCells,
      };
    },

    async readAttemptDetail(
      locator: string,
      options?: InspectionAttemptDetailOptions,
    ): Promise<InspectionAttemptDetail> {
      const exact = Object.hasOwn(bundle.attempts, locator) ? bundle.attempts[locator] : undefined;
      const normalized = locator.trim().replace(/^@+/, "");
      const found = exact ?? attemptsByNormalizedLocator.get(normalized);
      if (found === undefined) {
        throw selectionMissingError(`Attempt ${locator} was not found`);
      }
      return applyAttemptDetailOptions(found, options);
    },
  };
}
