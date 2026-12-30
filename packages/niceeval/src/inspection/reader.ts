// @concord-file
// @concord-implements docs/feature/inspection/library.md
import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseEnv } from "node:util";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import type * as Scope from "effect/Scope";
import { NiceEvalCurrentRecordAttachments, NiceEvalRecordAttachments } from "../record/family/current.ts";
import { compareCanonicalIdentity } from "../record/model/identifiers.ts";
import type { RunExecutionContext } from "../record/model/run-context.ts";
import type { RunSummary } from "../run/protocol.ts";
import { archivedAttemptOf, archivedConversationOf, archivedGradingOf } from "./archived.ts";
import { projectAttemptAssertionImageIndex } from "./assertions.ts";
import { InspectionSha256, decodeBase64Bytes } from "./bytes.ts";
import { canonicalJsonValue } from "./canonical.ts";
import {
  inspectRunEvalDefinitionDigests,
  inspectRunEvalPresentations,
  type InspectionEvalPresentationEntry,
} from "./eval-presentation.ts";
import {
  attemptAttachment,
  loadSelectedInspectionRuns,
  readInspectionAssertions,
  resolveInspectionAttempt,
  type ResolvedInspectionAttempt,
} from "./facts.ts";
import type { InspectionOperationFor, InspectionOperationId, InspectionSuccessDocumentFor } from "./protocol.ts";
import { decodeInspectionOperation, type InspectionQuery } from "./query.ts";
import type {
  InspectionAdapterSummary,
  InspectionAssertionImage,
  InspectionAssertionImageContent,
  InspectionAssertionSummary,
  InspectionAttemptAssertion,
  InspectionAttemptDetail,
  InspectionAttemptDetailOptions,
  InspectionAttemptDiffFile,
  InspectionAttemptTimingActivity,
  InspectionAttemptTraceItem,
  InspectionCellSnapshot,
  InspectionEvalMeta,
  InspectionExperimentSnapshot,
  InspectionExperimentSnapshotOptions,
  InspectionHistoryOptions,
  InspectionReader,
  InspectionRunFilter,
  InspectionRunHeader,
  InspectionRunSnapshot,
  InspectionScoreSummary,
  InspectionTimingBreakdown,
  InspectionTokenTotals,
  InspectionVerdictCounts,
} from "./reader-types.ts";
import {
  DEFAULT_SECRET_KEY_PATTERN,
  assertNoUnredactedSecrets,
  redactPublicValue,
  type PublicRedactionOptions,
  type PublicRedactionSecret,
} from "./redaction.ts";
import { InspectionOperationError, selectInspectionOperation } from "./select.ts";
import {
  externalInspectionSource,
  openInspectionSource,
  operationalInspectionSource,
  type InspectionSource,
} from "./source.ts";
import { aggregateTimingBreakdowns, summarizeAttemptTimingBreakdown } from "./timing-breakdown.ts";
import { readCurrentAttachment, readInspectionAgentTurns } from "./trace.ts";

/** Options for collecting secret values from `.env` files and environment variables. */
export interface CollectEnvRedactionSecretsOptions {
  readonly cwd?: string;
  readonly envFile?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Include `process.env` when `env` is not explicitly provided. Defaults to `true`. */
  readonly includeProcessEnv?: boolean;
  readonly minLength?: number;
  readonly keyPattern?: RegExp;
}

/** Redaction configuration accepted by `withInspectionReader`. */
export interface InspectionReaderRedactionConfig extends PublicRedactionOptions {
  readonly envFile?: string;
  readonly includeProcessEnv?: boolean;
  readonly extraSecrets?: readonly PublicRedactionSecret[];
}

/** Input options for opening a pinned high-level Inspection reader scope. */
export interface WithInspectionReaderInput {
  /** Project working directory. Defaults to `process.cwd()` when omitted. */
  readonly cwd?: string;
  /** Path to a portable Record SQLite file (mutually exclusive with `recordBytes`). */
  readonly recordPath?: string;
  /** In-memory bytes of a portable Record SQLite file (mutually exclusive with `recordPath`). */
  readonly recordBytes?: Uint8Array;
  readonly redaction?: InspectionReaderRedactionConfig;
}

/**
 * Resolves an Inspection source inside an Effect `Scope`, writing `recordBytes` to a scoped `0o700`
 * temporary directory that is automatically deleted when the scope closes.
 */
export function acquireInspectionSource(input: {
  readonly cwd?: string;
  readonly recordPath?: string;
  readonly recordBytes?: Uint8Array;
}): Effect.Effect<InspectionSource, Error, Scope.Scope> {
  return Effect.gen(function* () {
    if (input.recordPath !== undefined && input.recordBytes !== undefined) {
      return yield* Effect.fail(new Error("Cannot specify both recordPath and recordBytes."));
    }
    const cwd = input.cwd ?? process.cwd();
    if (input.recordBytes !== undefined) {
      const recordBytes = input.recordBytes;
      const tempRecord = yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: async () => {
            const tempDir = await mkdtemp(join(tmpdir(), "niceeval-inspection-bytes-"));
            try {
              await chmod(tempDir, 0o700);
              const filePath = join(tempDir, "record.sqlite");
              await writeFile(filePath, recordBytes, { mode: 0o600 });
              return { tempDir, filePath };
            } catch (cause) {
              await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
              throw cause;
            }
          },
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        }),
        ({ tempDir }) => Effect.promise(() => rm(tempDir, { recursive: true, force: true }).catch(() => undefined)),
      );
      return externalInspectionSource(cwd, tempRecord.filePath);
    }
    return input.recordPath === undefined
      ? operationalInspectionSource(cwd)
      : externalInspectionSource(cwd, input.recordPath);
  });
}

const DEFAULT_MAX_FIRST_USER_PROMPT_CHARS = 2_000;
const DEFAULT_MAX_TOOL_TEXT_CHARS = 2_400;
const DEFAULT_MAX_DIFF_FILE_BYTES = 16_000;
const DEFAULT_MAX_INLINED_DIFF_FILES = 18;
const DEFAULT_MAX_TIMING_ACTIVITIES = 48;
const DEFAULT_MAX_TRACE_ITEMS = 120;

const LOCKFILE_AND_CACHE_PATTERNS: readonly RegExp[] = Object.freeze([
  /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lock|bun\.lockb|uv\.lock|poetry\.lock)$/i,
  /(^|\/)\.ruff_cache\//,
  /(^|\/)node_modules\//,
  /(^|\/)\.venv\//,
  /(^|\/)__pycache__\//,
  /(^|\/)\.niceeval\//,
]);

const PLACEHOLDER_RATIONALES = new Set(["not-declared", "not-recorded", "unavailable", "none", "n/a", "unknown"]);

function stripMatchingQuotes(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/** Collects secret values from an optional `.env` file and process environment for public redaction. */
export function collectEnvRedactionSecrets(
  options: CollectEnvRedactionSecretsOptions = {},
): readonly PublicRedactionSecret[] {
  const minLength = options.minLength ?? 8;
  const keyPattern = options.keyPattern ?? DEFAULT_SECRET_KEY_PATTERN;
  const seen = new Map<string, string>();
  const add = (key: string, raw: string | undefined) => {
    if (raw === undefined) return;
    const value = stripMatchingQuotes(raw);
    if (value.length < minLength) return;
    if (!keyPattern.test(key)) return;
    if (!seen.has(value)) seen.set(value, key);
  };

  if (options.envFile !== undefined) {
    const filePath = resolve(options.cwd ?? process.cwd(), options.envFile);
    if (existsSync(filePath)) {
      for (const [key, value] of Object.entries(parseEnv(readFileSync(filePath, "utf8")))) {
        add(key, value);
      }
    }
  }

  const envSource = options.env ?? (options.includeProcessEnv === false ? {} : process.env);
  for (const [key, value] of Object.entries(envSource)) {
    add(key, value);
  }

  return [...seen.entries()]
    .sort((left, right) => right[0].length - left[0].length)
    .map(([value, key]) => ({ key, value }));
}

function resolveRedactionOptions(
  cwd: string,
  config: InspectionReaderRedactionConfig | undefined,
): PublicRedactionOptions | undefined {
  if (config === undefined) return undefined;
  const fromEnv =
    config.envFile !== undefined || config.includeProcessEnv === true
      ? collectEnvRedactionSecrets({
          cwd,
          ...(config.envFile === undefined ? {} : { envFile: config.envFile }),
          includeProcessEnv: config.includeProcessEnv ?? false,
        })
      : [];
  const combinedSecrets = [...fromEnv, ...(config.secrets ?? []), ...(config.extraSecrets ?? [])];
  return {
    secrets: combinedSecrets,
    ...(config.redactHomePaths === undefined ? {} : { redactHomePaths: config.redactHomePaths }),
    ...(config.extraPatterns === undefined ? {} : { extraPatterns: config.extraPatterns }),
  };
}

function finalizePublicOutput<T>(value: T, redaction: PublicRedactionOptions | undefined, targetLabel: string): T {
  if (redaction === undefined) return value;
  const redacted = redactPublicValue(value, redaction);
  if (redaction.secrets !== undefined && redaction.secrets.length > 0) {
    assertNoUnredactedSecrets(JSON.stringify(redacted), redaction.secrets, targetLabel);
  }
  return redacted;
}

function truncateText(
  input: string,
  maxChars: number,
): { readonly text: string; readonly truncated: boolean; readonly originalLength: number } {
  if (input.length <= maxChars) {
    return { text: input, truncated: false, originalLength: input.length };
  }
  return {
    text: `${input.slice(0, maxChars)}\n... [truncated ${input.length - maxChars} chars]`,
    truncated: true,
    originalLength: input.length,
  };
}

function shouldElideDiffPath(path: string, ignoreLockfiles: boolean): string | null {
  if (!ignoreLockfiles) return null;
  for (const pattern of LOCKFILE_AND_CACHE_PATTERNS) {
    if (pattern.test(path)) return "generated-or-lockfile";
  }
  return null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function extractStructuredField(node: unknown, targetLabel: string): unknown {
  if (!isPlainRecord(node)) return undefined;
  if (node.kind === "fields" && Array.isArray(node.fields)) {
    for (const field of node.fields) {
      if (isPlainRecord(field) && field.label === targetLabel) {
        return field.value;
      }
    }
  }
  return undefined;
}

function unwrapStructuredValue(node: unknown): unknown {
  if (!isPlainRecord(node)) return node;
  if (node.kind === "value" && "value" in node) return node.value;
  if (node.kind === "fields" && Array.isArray(node.fields)) {
    const out: Record<string, unknown> = {};
    for (const field of node.fields) {
      if (isPlainRecord(field) && typeof field.label === "string") {
        out[field.label] = unwrapStructuredValue(field.value);
      }
    }
    return out;
  }
  if (node.kind === "list" && Array.isArray(node.items)) {
    return node.items.map(unwrapStructuredValue);
  }
  return node;
}

function normalizeRationale(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || PLACEHOLDER_RATIONALES.has(trimmed.toLowerCase())) return null;
  return trimmed;
}

function extractAssertionDetails(item: unknown): {
  readonly rationale: string | null;
  readonly citations: readonly string[];
  readonly observedSummary: string | null;
} {
  let rationale: string | null = null;
  let citations: string[] = [];
  let observedSummary: string | null = null;

  if (!isPlainRecord(item)) return { rationale, citations, observedSummary };
  const entry = isPlainRecord(item.entry) ? item.entry : undefined;
  const retained =
    entry !== undefined && isPlainRecord(entry.explanationRetention) ? entry.explanationRetention : undefined;
  if (retained?.state === "retained" && retained.value !== undefined) {
    const unwrapped = unwrapStructuredValue(retained.value);
    if (isPlainRecord(unwrapped)) {
      const rat = unwrapped.rationale;
      if (isPlainRecord(rat) && rat.state === "available") {
        rationale = normalizeRationale(rat.value);
      } else {
        rationale = normalizeRationale(rat);
      }
      const cit = unwrapped.citations;
      if (isPlainRecord(cit) && cit.state === "available" && Array.isArray(cit.value)) {
        citations = cit.value.map((value) => (typeof value === "string" ? value : JSON.stringify(value))).slice(0, 12);
      }
    }
  }

  if (rationale === null && isPlainRecord(item.check) && Array.isArray(item.check.children)) {
    const stack: unknown[] = [...item.check.children];
    while (stack.length > 0 && rationale === null) {
      const current = stack.shift();
      if (!isPlainRecord(current)) continue;
      if (current.label === "rationale") {
        const valNode = extractStructuredField(current.observed, "value");
        const cleaned = normalizeRationale(unwrapStructuredValue(valNode));
        if (cleaned !== null) {
          rationale = cleaned;
          break;
        }
      }
      if (Array.isArray(current.children)) stack.push(...current.children);
    }
  }

  const evaluation = entry !== undefined && isPlainRecord(entry.evaluation) ? entry.evaluation : undefined;
  const obs = unwrapStructuredValue(evaluation?.observed);
  if (typeof obs === "string" || typeof obs === "number" || typeof obs === "boolean") {
    observedSummary = String(obs);
  } else if (isPlainRecord(obs) && "value" in obs) {
    const inner = obs.value;
    if (typeof inner === "string" || typeof inner === "number" || typeof inner === "boolean") {
      observedSummary = String(inner);
    }
  }

  return { rationale, citations, observedSummary };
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

/** Deterministic newest-first Run ordering matching `run-selection.ts` (`startedAt` desc, `runId` asc). */
export function compareRunSummaryOrder(
  left: Pick<RunSummary, "startedAt" | "runId">,
  right: Pick<RunSummary, "startedAt" | "runId">,
): number {
  return compareCanonicalIdentity(right.startedAt, left.startedAt) || compareCanonicalIdentity(left.runId, right.runId);
}

/**
 * Canonical experiment-level execution fingerprint used for `historyBoundary: "execution-context"`.
 * Excludes eval-dependent `plugins` and returns `null` when a Run has no sealed execution context.
 */
export function executionContextBoundaryKey(execution: RunExecutionContext | undefined): string | null {
  if (execution === undefined) return null;
  const extraModels =
    execution.models === undefined
      ? null
      : Object.fromEntries(Object.entries(execution.models).filter(([role]) => role !== "default"));
  const normalized = {
    adapter:
      execution.adapter === null
        ? null
        : {
            name: execution.adapter.name,
            contract: execution.adapter.contract,
            behaviorRevision: execution.adapter.behaviorRevision,
          },
    model: execution.model,
    reasoningEffort: execution.reasoningEffort,
    models: extraModels !== null && Object.keys(extraModels).length > 0 ? extraModels : null,
    flags: execution.flags,
  };
  const encoded = canonicalJsonValue(normalized);
  return Result.isSuccess(encoded) ? encoded.success : null;
}

/** Field-level backfill of Eval presentation metadata without clobbering newer sealed fields. */
export function mergeInspectionEvalMeta(
  existing: InspectionEvalMeta | undefined,
  candidate: InspectionEvalMeta,
): InspectionEvalMeta {
  if (existing === undefined) return candidate;
  const description = existing.description ?? candidate.description;
  const title = existing.title ?? candidate.title;
  const domain = existing.domain ?? candidate.domain;
  const tags = existing.tags.length > 0 ? existing.tags : candidate.tags;
  const definitionDigest = existing.definitionDigest ?? candidate.definitionDigest;
  if (
    description === existing.description &&
    title === existing.title &&
    domain === existing.domain &&
    tags === existing.tags &&
    definitionDigest === existing.definitionDigest
  ) {
    return existing;
  }
  return {
    evalId: existing.evalId,
    ...(title !== undefined ? { title } : {}),
    ...(domain !== undefined ? { domain } : {}),
    description,
    tags,
    definitionDigest,
  };
}

/**
 * Computes a deterministic SHA-256 hex digest over sorted `(evalId, attemptOrdinal, definitionDigest, scoreMax)`
 * tuples for planned or merged cells. Returns `null` when `cells` is empty or when any cell's Eval lacks a
 * `definitionDigest` so incomplete identity never produces a false cross-run plan match.
 */
export function computePlanDigest(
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
  const encoded = canonicalJsonValue(entries);
  if (Result.isFailure(encoded)) return null;
  return new InspectionSha256().update(new TextEncoder().encode(encoded.success)).digestHex();
}

function readResolvedTimingBreakdown(
  resolved: ResolvedInspectionAttempt | undefined,
): InspectionTimingBreakdown | null {
  if (resolved === undefined || archivedAttemptOf(resolved) !== undefined) return null;
  try {
    const attachment = attemptAttachment(resolved, NiceEvalRecordAttachments.runnerActivities.attempt.family);
    const read = readCurrentAttachment(NiceEvalCurrentRecordAttachments.runnerActivities.attempt, attachment);
    if (read.state !== "available") return null;
    return summarizeAttemptTimingBreakdown(read.value.segments);
  } catch {
    return null;
  }
}

function readResolvedAssertionSummary(
  resolved: ResolvedInspectionAttempt | undefined,
): InspectionAssertionSummary | null {
  if (resolved === undefined) return null;
  try {
    const archived = archivedGradingOf(resolved);
    if (archived !== undefined) {
      let passed = 0;
      let failed = 0;
      let scored = 0;
      let unavailable = 0;
      for (const item of archived.assertions) {
        if (item.result === "unavailable" || item.result === "errored") {
          unavailable += 1;
          continue;
        }
        if (item.result === "passed") passed += 1;
        else if (item.result === "failed") failed += 1;
        if (item.points !== undefined) scored += 1;
      }
      return { total: archived.assertions.length, passed, failed, scored, unavailable };
    }

    const read = readInspectionAssertions(resolved);
    if (read.state !== "available") return null;
    let passed = 0;
    let failed = 0;
    let scored = 0;
    let unavailable = 0;
    for (const entry of read.value.entries) {
      const result = entry.decision.result;
      if (
        result === "unavailable" ||
        result === "errored" ||
        result === "not-applicable" ||
        entry.contribution.state === "unavailable"
      ) {
        unavailable += 1;
        continue;
      }
      if (result === "matched") passed += 1;
      else if (result === "mismatched") failed += 1;
      if (entry.contribution.state === "earned") scored += 1;
    }
    return { total: read.value.entries.length, passed, failed, scored, unavailable };
  } catch {
    return null;
  }
}

function readResolvedDiffFileCount(resolved: ResolvedInspectionAttempt | undefined): number | null {
  if (resolved === undefined || archivedAttemptOf(resolved) !== undefined) return null;
  try {
    const attachment = attemptAttachment(resolved, NiceEvalRecordAttachments.fileChanges.family);
    const read = readCurrentAttachment(NiceEvalCurrentRecordAttachments.fileChanges, attachment);
    if (read.state !== "available") return null;
    let count = 0;
    for (const win of read.value.windows) {
      count += win.changes.length;
    }
    return count;
  } catch {
    return null;
  }
}

function boundFirstUserPrompt(raw: string, maxChars: number = DEFAULT_MAX_FIRST_USER_PROMPT_CHARS): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length <= maxChars) return trimmed;
  let cut = maxChars - 1;
  if (cut > 0) {
    const code = trimmed.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
  }
  return `${trimmed.slice(0, cut)}…`;
}

function readResolvedFirstUserPrompt(resolved: ResolvedInspectionAttempt | undefined): string | null {
  if (resolved === undefined) return null;
  try {
    if (archivedAttemptOf(resolved) !== undefined) {
      const archived = archivedConversationOf(resolved);
      if (archived === undefined) return null;
      for (const turn of archived.turns) {
        for (const item of turn.items) {
          if (item.kind !== "message" || item.role !== "user") continue;
          const bounded = boundFirstUserPrompt(item.text);
          if (bounded !== null) return bounded;
        }
      }
      return null;
    }

    const attachment = attemptAttachment(resolved, NiceEvalRecordAttachments.agentTurns.family);
    const read = readInspectionAgentTurns(attachment);
    if (read.state !== "available") return null;
    for (const turn of read.value.segments) {
      for (const item of turn.items) {
        if (item.kind !== "message" || item.role !== "user") continue;
        const bounded = boundFirstUserPrompt(item.text);
        if (bounded !== null) return bounded;
      }
    }
    return null;
  } catch {
    return null;
  }
}

function toIsoTimestamp(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value)) return new Date(value).toISOString();
  if (typeof value === "string" && value.length > 0) return value;
  return null;
}

function extractAvailableNumber(field: unknown): number | null {
  if (!isPlainRecord(field)) return null;
  if (
    (field.state === "available" || field.state === "partial") &&
    typeof field.value === "number" &&
    Number.isFinite(field.value)
  ) {
    return field.value;
  }
  return null;
}

function extractUsdCost(totalCosts: {
  readonly state: "complete" | "partial" | "unavailable";
  readonly values: readonly { readonly currency: string; readonly value: string }[];
}): number | null {
  if (totalCosts.state === "unavailable") return null;
  const usd = totalCosts.values.find((entry) => entry.currency === "USD");
  if (usd === undefined) return null;
  const parsed = Number(usd.value);
  return Number.isFinite(parsed) ? parsed : null;
}

function aggregateCells(cells: readonly InspectionCellSnapshot[]): {
  readonly verdicts: InspectionVerdictCounts;
  readonly score: InspectionScoreSummary;
  readonly costUSD: number | null;
  readonly tokens: InspectionTokenTotals;
  readonly totalDurationMs: number;
  readonly timingBreakdown: InspectionTimingBreakdown | null;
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
    timingBreakdown: aggregateTimingBreakdowns(cells.map((cell) => cell.timingBreakdown)),
  };
}

/**
 * Runs high-level, storage-agnostic Inspection reads against one pinned Node.js Record cutoff
 * and optionally applies fail-closed public redaction before returning results.
 */
export function withInspectionReader<A>(
  input: WithInspectionReaderInput,
  read: (reader: InspectionReader) => A | Promise<A>,
): Promise<A> {
  const cwd = input.cwd ?? process.cwd();
  const redaction = resolveRedactionOptions(cwd, input.redaction);

  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const source = yield* acquireInspectionSource(input);
        const opened = yield* openInspectionSource(source);
        let active = true;

        async function runOperation<Kind extends InspectionOperationId>(
          rawOperation: unknown,
        ): Promise<InspectionSuccessDocumentFor<Kind>> {
          const decoded = decodeInspectionOperation(rawOperation);
          if (Result.isFailure(decoded)) throw decoded.failure;
          if (!active) {
            throw new InspectionOperationError({
              code: "inspection-operation-failed",
              operation: decoded.success.kind,
              reason: "Inspection reader closed when its callback settled.",
            });
          }
          return selectInspectionOperation<Kind>(opened, decoded.success as InspectionOperationFor<Kind>);
        }

        const query: InspectionQuery = {
          async inspect<Kind extends InspectionOperationId>(
            operation: InspectionOperationFor<Kind>,
          ): Promise<InspectionSuccessDocumentFor<Kind>> {
            const doc = await runOperation<Kind>(operation);
            return finalizePublicOutput(doc, redaction, `query:${operation.kind}`);
          },
        };

        const rawCutoff = opened.cutoff();
        const publicationCutoff = {
          revision: Number(rawCutoff.revision),
          storeGeneration: rawCutoff.storeGeneration,
        };

        async function readRawRunSnapshot(runId: string): Promise<InspectionRunSnapshot> {
          const doc = await runOperation<"run.get">({ kind: "run.get", runId });
          const runVal = doc.run.value;
          const execCtx = runVal.context?.execution;
          const presentationSummary = doc.selection.selectedRuns?.find((entry) => entry.runId === runId);
          const displayName = presentationSummary?.displayName ?? runVal.experimentId;

          const loadedRun = loadSelectedInspectionRuns(opened, [runId])[0];
          const evalPresentations = inspectRunEvalPresentations(loadedRun);

          const plannedAttempts = [...doc.run.plannedAttempts].sort(
            (left, right) =>
              compareCanonicalIdentity(left.evalId, right.evalId) || left.attemptOrdinal - right.attemptOrdinal,
          );

          const cells: InspectionCellSnapshot[] = await Promise.all(
            plannedAttempts.map(async (planned) => {
              const locator = planned.publication.state === "published" ? planned.publication.attemptLocator : null;
              const originRunId = planned.publication.state === "published" ? planned.publication.originRunId : null;
              const action = planned.publication.state === "published" ? planned.publication.action : planned.state;

              const scoreEarned =
                planned.score.state === "available" && typeof planned.score.value === "number"
                  ? planned.score.value
                  : null;
              const scoreMax =
                planned.score.state === "available" &&
                planned.score.bounds !== undefined &&
                typeof planned.score.bounds.max === "number"
                  ? planned.score.bounds.max
                  : null;

              let rawScoreEarned: number | null = scoreEarned;
              let zeroedByGate = false;
              if (locator !== null && scoreEarned !== null) {
                const attemptDoc = await runOperation<"attempt.get">({ kind: "attempt.get", locator });
                const attemptScore = attemptDoc.attempt.score;
                if (attemptScore.state === "complete") {
                  if (typeof attemptScore.rawEarned === "number") rawScoreEarned = attemptScore.rawEarned;
                  if (attemptScore.zeroedByGate === true) zeroedByGate = true;
                }
              }

              let resolvedCellAttempt: ResolvedInspectionAttempt | undefined;
              if (locator !== null) {
                try {
                  resolvedCellAttempt = resolveInspectionAttempt(opened, locator);
                } catch {
                  resolvedCellAttempt = undefined;
                }
              }

              const totals = planned.usage.totals;
              const summary = planned.usage.summary;
              return {
                evalId: planned.evalId,
                attemptOrdinal: planned.attemptOrdinal,
                locator,
                originRunId,
                verdict: planned.verdict ?? "missing",
                outcome: planned.outcome ?? planned.state,
                action,
                scoreEarned,
                rawScoreEarned,
                zeroedByGate,
                scoreMax,
                costUSD: extractAvailableNumber(planned.costUSD),
                durationMs: extractAvailableNumber(planned.durationMs),
                inputTokens:
                  extractAvailableNumber(totals.inputTotalTokens) ?? extractAvailableNumber(totals.inputTokens),
                uncachedInputTokens: extractAvailableNumber(totals.inputTokens),
                cacheReadTokens: extractAvailableNumber(totals.cacheReadTokens),
                cacheWriteTokens: extractAvailableNumber(totals.cacheWriteTokens),
                outputTokens: extractAvailableNumber(totals.outputTokens),
                requests: extractAvailableNumber(totals.requests),
                turnCount: isPlainRecord(summary) && typeof summary.turnCount === "number" ? summary.turnCount : 0,
                timingBreakdown: readResolvedTimingBreakdown(resolvedCellAttempt),
                assertionSummary: readResolvedAssertionSummary(resolvedCellAttempt),
                diffFileCount: readResolvedDiffFileCount(resolvedCellAttempt),
                firstUserPrompt: readResolvedFirstUserPrompt(resolvedCellAttempt),
              };
            }),
          );

          const definitions = inspectRunEvalDefinitionDigests(loadedRun);
          const evals: Record<string, InspectionEvalMeta> = {};
          for (const { evalId } of cells) {
            const meta = evalPresentations.get(evalId) as
              | (InspectionEvalPresentationEntry & {
                  readonly title?: string | null;
                  readonly domain?: string | null;
                })
              | undefined;
            const title = meta?.title;
            const domain = meta?.domain;
            evals[evalId] = {
              evalId,
              ...(title !== undefined && title !== null ? { title } : {}),
              ...(domain !== undefined && domain !== null ? { domain } : {}),
              description: meta?.description ?? null,
              tags: meta?.tags ?? [],
              definitionDigest: definitions.get(evalId) ?? null,
            };
          }

          const aggregates = aggregateCells(cells);
          const planDigest = computePlanDigest(cells, evals);
          const adapter: InspectionAdapterSummary | null =
            execCtx === undefined || execCtx.adapter === null
              ? null
              : {
                  name: execCtx.adapter.name,
                  contract: execCtx.adapter.contract,
                  behaviorRevision: execCtx.adapter.behaviorRevision,
                };

          return {
            runId: runVal.runId,
            experimentId: runVal.experimentId,
            displayName,
            state: runVal.state,
            startedAt: toIsoTimestamp(runVal.startedAt),
            completedAt: toIsoTimestamp(runVal.completedAt),
            adapter,
            model: execCtx?.model ?? null,
            reasoningEffort: execCtx?.reasoningEffort ?? null,
            flags: execCtx === undefined ? {} : { ...execCtx.flags },
            labels: runVal.context === undefined ? {} : { ...runVal.context.labels },
            denominator: {
              expected: doc.run.denominator.expected,
              published: doc.run.denominator.published,
              missing: doc.run.denominator.missing,
            },
            coverage: {
              state: doc.run.coverage.state,
              observed: doc.run.coverage.observedMemberCount,
              expected: doc.run.coverage.expectedMemberCount,
            },
            ...aggregates,
            planDigest,
            evals,
            cells,
          };
        }

        async function listRawRunSummaries(options?: InspectionHistoryOptions): Promise<readonly RunSummary[]> {
          const all: RunSummary[] = [];
          let continuation: string | undefined;
          do {
            const page = await runOperation<"run.list">({
              kind: "run.list",
              ...(options?.includeHistory === true ? { includeHistory: true } : {}),
              ...(continuation === undefined ? {} : { continuation }),
            });
            all.push(...page.runs);
            continuation = page.continuation;
          } while (continuation !== undefined);

          // The fixed list has already selected the plan before paging and filtering.
          return all.sort(compareRunSummaryOrder);
        }

        const reader: InspectionReader = {
          query,
          publicationCutoff,

          async listRuns(filter?: InspectionRunFilter): Promise<readonly InspectionRunHeader[]> {
            const summaries = await listRawRunSummaries(filter);
            const runIdFilter = filter?.runIds === undefined ? undefined : new Set(filter.runIds);
            const expIdFilter = filter?.experimentIds === undefined ? undefined : new Set(filter.experimentIds);
            const stateFilter = filter?.states === undefined ? undefined : new Set(filter.states);

            const matchedIds: string[] = [];
            for (const item of summaries) {
              if (runIdFilter !== undefined && !runIdFilter.has(item.runId)) continue;
              if (expIdFilter !== undefined && !expIdFilter.has(item.experimentId)) continue;
              if (
                filter?.experimentPrefix !== undefined &&
                !matchesPrefix(item.experimentId, filter.experimentPrefix)
              ) {
                continue;
              }
              if (stateFilter !== undefined && !stateFilter.has(item.state)) continue;
              if (filter?.labels !== undefined) {
                const loadedLabels = loadSelectedInspectionRuns(opened, [item.runId])[0]?.run.context.labels ?? {};
                if (!matchesLabels(loadedLabels, filter.labels)) continue;
              }
              matchedIds.push(item.runId);
            }

            const headers: InspectionRunHeader[] = [];
            for (const runId of matchedIds) {
              const snapshot = await readRawRunSnapshot(runId);
              const { evals: _evals, cells: _cells, ...header } = snapshot;
              headers.push(header);
            }

            return finalizePublicOutput(headers, redaction, "inspection.listRuns");
          },

          async readRunSnapshot(runId: string): Promise<InspectionRunSnapshot> {
            const snapshot = await readRawRunSnapshot(runId);
            return finalizePublicOutput(snapshot, redaction, `run:${runId}`);
          },

          async readExperimentSnapshot(
            experimentId: string,
            options?: InspectionExperimentSnapshotOptions,
          ): Promise<InspectionExperimentSnapshot> {
            const includeHistory = options?.includeHistory === true;
            const historyBoundary = options?.historyBoundary ?? "execution-context";
            const stateFilter = options?.states === undefined ? undefined : new Set(options.states);

            const listed = (await listRawRunSummaries({ includeHistory })).filter(
              (run) => run.experimentId === experimentId,
            );
            const matchingRuns =
              stateFilter === undefined ? listed : listed.filter((run) => stateFilter.has(run.state));

            if (matchingRuns.length === 0) {
              throw new InspectionOperationError({
                code: "inspection-selection-missing",
                operation: "experiment.get",
                reason: `Experiment ${experimentId} was not found`,
              });
            }

            const latestSummary = matchingRuns[0]!;
            let selectedRunIds: readonly string[];
            if (!includeHistory || matchingRuns.length === 1) {
              selectedRunIds = [latestSummary.runId];
            } else if (historyBoundary === "none") {
              selectedRunIds = matchingRuns.map((run) => run.runId);
            } else {
              const latestExecution = loadSelectedInspectionRuns(opened, [latestSummary.runId])[0]?.run.context
                .execution;
              const latestKey = executionContextBoundaryKey(latestExecution);
              if (latestKey === null) {
                selectedRunIds = [latestSummary.runId];
              } else {
                const compatible: string[] = [latestSummary.runId];
                for (const candidate of matchingRuns.slice(1)) {
                  const candidateExecution = loadSelectedInspectionRuns(opened, [candidate.runId])[0]?.run.context
                    .execution;
                  if (executionContextBoundaryKey(candidateExecution) === latestKey) {
                    compatible.push(candidate.runId);
                  }
                }
                selectedRunIds = compatible;
              }
            }

            const snapshots: InspectionRunSnapshot[] = [];
            for (const runId of selectedRunIds) {
              snapshots.push(await readRawRunSnapshot(runId));
            }
            const latest = snapshots[0]!;
            const cellMap = new Map<string, InspectionCellSnapshot>();
            const evals: Record<string, InspectionEvalMeta> = {};
            const sourceRunIds = new Set<string>([latest.runId]);

            for (const snapshot of snapshots) {
              for (const [evalId, meta] of Object.entries(snapshot.evals)) {
                evals[evalId] = mergeInspectionEvalMeta(evals[evalId], meta);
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
            const aggregates = aggregateCells(mergedCells);
            const planDigest = computePlanDigest(mergedCells, evals);
            const result: InspectionExperimentSnapshot = {
              experimentId,
              displayName: latest.displayName,
              latestRunId: latest.runId,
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
              evals,
              cells: mergedCells,
            };
            return finalizePublicOutput(result, redaction, `exp:${experimentId}`);
          },

          async readAttemptDetail(
            locator: string,
            options?: InspectionAttemptDetailOptions,
          ): Promise<InspectionAttemptDetail> {
            const expandTruncatedTrace = options?.expandTruncatedTrace === true;
            const maxTraceItems = options?.maxTraceItems ?? DEFAULT_MAX_TRACE_ITEMS;
            const maxTextChars =
              options?.maxTextChars ?? (expandTruncatedTrace ? Number.MAX_SAFE_INTEGER : DEFAULT_MAX_TOOL_TEXT_CHARS);
            const maxToolPreviewChars =
              options?.maxToolPreviewChars ??
              (expandTruncatedTrace && options?.maxTextChars === undefined
                ? Number.MAX_SAFE_INTEGER
                : Math.min(maxTextChars, 1_200));
            const maxTimingActivities = options?.maxTimingActivities ?? DEFAULT_MAX_TIMING_ACTIVITIES;
            const maxInlinedDiffFiles = options?.maxInlinedDiffFiles ?? DEFAULT_MAX_INLINED_DIFF_FILES;
            const maxDiffFileBytes = options?.maxDiffFileBytes ?? DEFAULT_MAX_DIFF_FILE_BYTES;
            const ignoreLockfiles = options?.ignoreLockfiles ?? true;

            const [attemptDoc, assertionsDoc, traceDoc, timingDoc, diffDoc, usageDoc] = await Promise.all([
              runOperation<"attempt.get">({ kind: "attempt.get", locator }),
              runOperation<"attempt.assertions">({ kind: "attempt.assertions", locator, projection: "compact" }),
              runOperation<"attempt.trace">({ kind: "attempt.trace", locator }),
              runOperation<"attempt.timing">({ kind: "attempt.timing", locator }),
              runOperation<"attempt.diff">({ kind: "attempt.diff", locator }),
              runOperation<"attempt.usage">({ kind: "attempt.usage", locator }),
            ]);

            const resolvedAttempt = resolveInspectionAttempt(opened, locator);
            const imagesByEntryId: ReadonlyMap<string, readonly InspectionAssertionImage[]> =
              resolvedAttempt === undefined
                ? new Map()
                : projectAttemptAssertionImageIndex(opened, readInspectionAssertions(resolvedAttempt));

            const assertions: InspectionAttemptAssertion[] = [];
            for (const item of assertionsDoc.assertions) {
              if ("failure" in item) {
                assertions.push({
                  entryId: item.entryId,
                  groupPath: [],
                  label: item.entryId,
                  gate: "unknown",
                  result: "unavailable",
                  reason: item.failure.reason,
                  earned: null,
                  points: null,
                  state: "unavailable",
                  rationale: null,
                  citations: [],
                  observedSummary: null,
                });
                continue;
              }
              if ("state" in item) {
                assertions.push({
                  entryId: item.entryId,
                  groupPath: [],
                  label: item.entryId,
                  gate: "unknown",
                  result: "unavailable",
                  reason: item.state,
                  earned: null,
                  points: null,
                  state: item.state,
                  rationale: null,
                  citations: [],
                  observedSummary: null,
                });
                continue;
              }
              const entry = item.entry;
              const { rationale, citations, observedSummary } = extractAssertionDetails(item);
              const contribution = entry.contribution;
              const images = imagesByEntryId.get(item.entryId);
              assertions.push({
                entryId: item.entryId,
                groupPath: [...entry.display.groupPath],
                label: item.check.label,
                gate: entry.decision.gate,
                result: entry.decision.result,
                reason: entry.decision.reason ?? null,
                earned:
                  "earned" in contribution && typeof contribution.earned === "number" ? contribution.earned : null,
                points:
                  "points" in contribution && typeof contribution.points === "number" ? contribution.points : null,
                state: contribution.state,
                rationale,
                citations,
                observedSummary,
                ...(images !== undefined && images.length > 0 ? { images } : {}),
              });
            }

            const conv = traceDoc.trace.conversation;
            const rawTurns = conv?.turns ?? [];
            const rawItems = conv?.items ?? [];
            const slicedItems = rawItems.slice(0, maxTraceItems);

            const recordingTruncationsByItemId = new Map<string, Readonly<Record<string, unknown>>>();
            if (resolvedAttempt !== undefined) {
              try {
                const turnsRead = readInspectionAgentTurns(
                  attemptAttachment(resolvedAttempt, NiceEvalRecordAttachments.agentTurns.family),
                );
                if (turnsRead.state === "available") {
                  for (const turn of turnsRead.value.segments) {
                    for (const item of turn.items) {
                      if (item.textTruncations !== undefined) {
                        recordingTruncationsByItemId.set(item.itemId, item.textTruncations);
                      }
                    }
                  }
                }
              } catch {
                // Recording-time truncation metadata is optional; fall back to trace projection flags.
              }
            }

            const expandedItemDetails = new Map<
              string,
              Extract<InspectionSuccessDocumentFor<"attempt.trace.detail">["detail"], { readonly kind: "item" }>["item"]
            >();
            if (expandTruncatedTrace) {
              const toExpand = slicedItems.filter(
                (it) =>
                  typeof it.itemId === "string" &&
                  it.itemId.length > 0 &&
                  ((it.kind === "message" && Boolean(it.textTruncated)) ||
                    (it.kind === "tool-call" && Boolean(it.inputTruncated)) ||
                    (it.kind === "tool-result" && Boolean(it.outputTruncated))),
              );
              await Promise.all(
                toExpand.map(async (it) => {
                  try {
                    const detailDoc = await runOperation<"attempt.trace.detail">({
                      kind: "attempt.trace.detail",
                      locator,
                      selector: { kind: "item", itemId: it.itemId },
                    });
                    if (detailDoc.detail.kind === "item") {
                      expandedItemDetails.set(it.itemId, detailDoc.detail.item);
                    }
                  } catch (cause) {
                    if (cause instanceof InspectionOperationError && cause.code === "inspection-selection-missing") {
                      return;
                    }
                    throw cause;
                  }
                }),
              );
            }

            const explicitExpandedTextBound = options?.maxTextChars;
            const explicitExpandedToolBound = options?.maxToolPreviewChars ?? options?.maxTextChars;

            const upstreamOmittedItemCount =
              typeof conv?.omittedItemCount === "number" &&
              Number.isFinite(conv.omittedItemCount) &&
              conv.omittedItemCount > 0
                ? conv.omittedItemCount
                : 0;
            const traceItems: InspectionAttemptTraceItem[] = slicedItems.map((it) => {
              const expanded = expandedItemDetails.get(it.itemId);
              const recordingTruncations = recordingTruncationsByItemId.get(it.itemId);
              if (it.kind === "message") {
                const recordedTruncated = recordingTruncations?.text !== undefined;
                if (expanded?.kind === "message") {
                  const fullText = expanded.text;
                  const bounded =
                    explicitExpandedTextBound === undefined
                      ? { text: fullText, truncated: false, originalLength: fullText.length }
                      : truncateText(fullText, explicitExpandedTextBound);
                  return {
                    itemId: it.itemId,
                    kind: "message",
                    role: it.role,
                    turnId: it.turnId,
                    sequence: it.sequence,
                    text: bounded.text,
                    truncated: bounded.truncated || expanded.textTruncation !== undefined || recordedTruncated,
                    originalLength: bounded.originalLength,
                  };
                }
                const truncated = truncateText(String(it.text ?? ""), maxTextChars);
                return {
                  itemId: it.itemId,
                  kind: "message",
                  role: it.role,
                  turnId: it.turnId,
                  sequence: it.sequence,
                  text: truncated.text,
                  truncated: truncated.truncated || Boolean(it.textTruncated) || recordedTruncated,
                  originalLength: truncated.originalLength,
                };
              }
              if (it.kind === "tool-call") {
                const recordedTruncated = recordingTruncations?.inputSummary !== undefined;
                if (expanded?.kind === "tool-call") {
                  const fullInput = expanded.input;
                  const bounded =
                    explicitExpandedToolBound === undefined
                      ? { text: fullInput, truncated: false, originalLength: fullInput.length }
                      : truncateText(fullInput, explicitExpandedToolBound);
                  return {
                    itemId: it.itemId,
                    kind: "tool-call",
                    tool: it.tool,
                    toolOccurrenceId: expanded.toolOccurrenceId ?? it.toolOccurrenceId ?? null,
                    turnId: it.turnId,
                    sequence: it.sequence,
                    inputPreview: bounded.text,
                    truncated: bounded.truncated || expanded.inputTruncation !== undefined || recordedTruncated,
                    originalLength: bounded.originalLength,
                  };
                }
                const rawInput =
                  typeof it.input === "string" ? it.input : it.input !== undefined ? JSON.stringify(it.input) : "";
                const truncated = truncateText(rawInput, maxToolPreviewChars);
                return {
                  itemId: it.itemId,
                  kind: "tool-call",
                  tool: it.tool,
                  toolOccurrenceId: it.toolOccurrenceId ?? null,
                  turnId: it.turnId,
                  sequence: it.sequence,
                  inputPreview: truncated.text,
                  truncated: truncated.truncated || Boolean(it.inputTruncated) || recordedTruncated,
                };
              }
              if (it.kind === "tool-result") {
                const recordedTruncated = recordingTruncations?.outputSummary !== undefined;
                if (expanded?.kind === "tool-result") {
                  const fullOutput = expanded.output;
                  const bounded =
                    explicitExpandedToolBound === undefined
                      ? { text: fullOutput, truncated: false, originalLength: fullOutput.length }
                      : truncateText(fullOutput, explicitExpandedToolBound);
                  return {
                    itemId: it.itemId,
                    kind: "tool-result",
                    toolOccurrenceId: expanded.toolOccurrenceId ?? it.toolOccurrenceId ?? null,
                    outcome: it.outcome,
                    turnId: it.turnId,
                    sequence: it.sequence,
                    outputPreview: bounded.text,
                    truncated: bounded.truncated || expanded.outputTruncation !== undefined || recordedTruncated,
                    originalLength: bounded.originalLength,
                  };
                }
                const rawOut =
                  typeof it.output === "string" ? it.output : it.output !== undefined ? JSON.stringify(it.output) : "";
                const truncated = truncateText(rawOut, maxToolPreviewChars);
                return {
                  itemId: it.itemId,
                  kind: "tool-result",
                  toolOccurrenceId: it.toolOccurrenceId ?? null,
                  outcome: it.outcome,
                  turnId: it.turnId,
                  sequence: it.sequence,
                  outputPreview: truncated.text,
                  truncated: truncated.truncated || Boolean(it.outputTruncated) || recordedTruncated,
                };
              }
              return {
                itemId: it.itemId,
                kind: it.kind,
                turnId: it.turnId ?? null,
                sequence: it.sequence,
                text: truncateText(JSON.stringify(it), 600).text,
                truncated: false,
              };
            });

            const executionTraces =
              traceDoc.trace.execution !== undefined && "traces" in traceDoc.trace.execution
                ? traceDoc.trace.execution.traces
                : [];
            const otlpEventCount = executionTraces.reduce((sum, trace) => sum + trace.eventCount, 0);

            const rawActivities = [...timingDoc.timing.activities];
            const totalActivityCount = rawActivities.length + timingDoc.timing.omittedActivityCount;
            let continuation = timingDoc.timing.continuation;
            while (continuation !== undefined && rawActivities.length < maxTimingActivities) {
              const page = await runOperation<"attempt.timing">({ kind: "attempt.timing", locator, continuation });
              rawActivities.push(...page.timing.activities);
              continuation = page.timing.continuation;
            }
            const activities: InspectionAttemptTimingActivity[] = rawActivities
              .slice(0, maxTimingActivities)
              .map((act) => ({
                activityId: act.activityId,
                ...(typeof act.sequence === "number" ? { sequence: act.sequence } : {}),
                label: act.label,
                phase: act.phase,
                startOffsetMs: act.startOffsetMs,
                durationMs: act.durationMs,
                outcome: act.outcome,
                parentActivityId: act.parentActivityId ?? null,
              }));
            const timingBreakdown =
              readResolvedTimingBreakdown(resolvedAttempt) ?? summarizeAttemptTimingBreakdown(activities);

            const diffFiles: InspectionAttemptDiffFile[] = [];
            let totalFiles = 0;
            let inlinedDiffCount = 0;
            const rawWindows =
              diffDoc.diff.state === "complete" || diffDoc.diff.state === "partial" ? diffDoc.diff.windows : [];
            for (const win of rawWindows) {
              for (const ch of win.changes) {
                totalFiles += 1;
                const afterRev = ch.after.state === "present" ? ch.after.revision : undefined;
                const beforeRev = ch.before.state === "present" ? ch.before.revision : undefined;
                const byteLength =
                  afterRev !== undefined && "byteLength" in afterRev
                    ? afterRev.byteLength
                    : beforeRev !== undefined && "byteLength" in beforeRev
                      ? beforeRev.byteLength
                      : null;
                const isBinary = afterRev?.kind === "elided" || beforeRev?.kind === "elided";

                let hunks: string | null = null;
                let hunksTruncated = false;
                let elidedReason: string | null = null;

                const skipReason = shouldElideDiffPath(ch.path, ignoreLockfiles);
                if (isBinary) {
                  elidedReason = "binary-or-elided";
                } else if (skipReason !== null) {
                  elidedReason = skipReason;
                } else if (inlinedDiffCount >= maxInlinedDiffFiles) {
                  elidedReason = "max-inlined-files-reached";
                } else if (byteLength !== null && byteLength > maxDiffFileBytes * 4) {
                  elidedReason = "file-too-large";
                } else {
                  const fileDiffDoc = await runOperation<"attempt.diff">({
                    kind: "attempt.diff",
                    locator,
                    changeId: ch.changeId,
                  });
                  const rawHunks =
                    fileDiffDoc.diff.state === "complete" || fileDiffDoc.diff.state === "partial"
                      ? fileDiffDoc.diff.detail?.hunks
                      : undefined;
                  if (rawHunks?.state === "available") {
                    const truncated = truncateText(rawHunks.text, maxDiffFileBytes);
                    hunks = truncated.text;
                    hunksTruncated = truncated.truncated || Boolean(rawHunks.truncated);
                    inlinedDiffCount += 1;
                  } else {
                    elidedReason = rawHunks?.state ?? "unavailable";
                  }
                }

                diffFiles.push({
                  changeId: ch.changeId,
                  windowId: win.windowId,
                  path: ch.path,
                  kind: ch.kind,
                  byteLength,
                  hunks,
                  hunksTruncated,
                  elidedReason,
                });
              }
            }

            const attemptScore = attemptDoc.attempt.score;
            const scoreEarned =
              attemptScore.state === "complete" || attemptScore.state === "unavailable" ? attemptScore.earned : null;
            const rawScoreEarned =
              attemptScore.state === "complete" && typeof attemptScore.rawEarned === "number"
                ? attemptScore.rawEarned
                : scoreEarned;
            const zeroedByGate = attemptScore.state === "complete" && attemptScore.zeroedByGate === true;
            const scorePossible =
              attemptScore.state === "complete" || attemptScore.state === "unavailable" ? attemptScore.possible : null;

            const usageTotals = usageDoc.usage.totals;
            const costUSD = extractUsdCost(usageDoc.usage.totalCosts);
            const detail: InspectionAttemptDetail = {
              locator,
              evalId: attemptDoc.attempt.core.evalId,
              experimentId: attemptDoc.attempt.originRun.experimentId,
              runId: attemptDoc.attempt.originRun.runId,
              model: attemptDoc.attempt.originRun.context.execution.model,
              verdict: attemptDoc.attempt.verdict ?? "missing",
              outcome: attemptDoc.attempt.core.outcome,
              score: {
                earned: scoreEarned,
                rawEarned: rawScoreEarned,
                zeroedByGate,
                possible: scorePossible,
                state: attemptScore.state,
              },
              costUSD,
              durationMs: timingDoc.timing.totalDurationMs ?? null,
              timingBreakdown,
              tokens: {
                input:
                  extractAvailableNumber(usageTotals.inputTotalTokens) ??
                  extractAvailableNumber(usageTotals.inputTokens),
                uncachedInput: extractAvailableNumber(usageTotals.inputTokens),
                cacheRead: extractAvailableNumber(usageTotals.cacheReadTokens),
                cacheWrite: extractAvailableNumber(usageTotals.cacheWriteTokens),
                output: extractAvailableNumber(usageTotals.outputTokens),
                requests: extractAvailableNumber(usageTotals.requests),
              },
              agentInstall: attemptDoc.attempt.agentInstall,
              diagnostics: attemptDoc.attempt.diagnostics.items.map((diag) => ({
                code: diag.code,
                severity: diag.kind,
                message: diag.summary,
              })),
              notes: attemptDoc.attempt.notes.map((note) => ({
                label: note.label,
                unit: note.unit ?? null,
                value: note.value,
              })),
              assertions,
              trace: {
                turnCount: rawTurns.length,
                totalItemCount: rawItems.length + upstreamOmittedItemCount,
                omittedItemCount: upstreamOmittedItemCount + Math.max(0, rawItems.length - traceItems.length),
                turns: rawTurns.map((turn) => ({
                  turnId: turn.turnId,
                  sequence: turn.sequence,
                  outcome: turn.outcome,
                })),
                items: traceItems,
                otlpEventCount,
              },
              timing: {
                totalActivityCount,
                activities,
              },
              diff: {
                state: diffDoc.diff.state,
                totalFiles,
                files: diffFiles,
              },
            };

            return finalizePublicOutput(detail, redaction, `attempt:${locator}`);
          },

          async readAssertionImage(
            locator: string,
            assertionId: string,
            imageId: string,
          ): Promise<InspectionAssertionImageContent | null> {
            const chunks: Uint8Array[] = [];
            let totalLength = 0;
            let offset: number | null = 0;
            let metadata:
              | {
                  readonly imageId: string;
                  readonly mediaType: "image/png" | "image/jpeg";
                  readonly byteLength: number;
                  readonly sha256: string;
                  readonly label?: string;
                }
              | undefined;
            while (offset !== null) {
              let doc: InspectionSuccessDocumentFor<"attempt.assertion.image">;
              try {
                doc = await runOperation<"attempt.assertion.image">({
                  kind: "attempt.assertion.image",
                  locator,
                  entryId: assertionId,
                  imageId,
                  offset,
                  limit: 256 * 1024,
                });
              } catch (cause) {
                if (
                  (cause instanceof InspectionOperationError && cause.code === "inspection-selection-missing") ||
                  (typeof cause === "object" &&
                    cause !== null &&
                    Reflect.get(cause, "code") === "inspection-request-invalid")
                ) {
                  return null;
                }
                throw cause;
              }
              if (doc.image.state !== "available") return null;
              if (metadata === undefined) {
                metadata = {
                  imageId: doc.image.imageId,
                  mediaType: doc.image.mediaType,
                  byteLength: doc.image.byteLength,
                  sha256: doc.image.sha256,
                  ...(doc.image.label === undefined ? {} : { label: doc.image.label }),
                };
              }
              const chunk = decodeBase64Bytes(doc.image.base64);
              chunks.push(chunk);
              totalLength += chunk.byteLength;
              if (doc.image.nextOffset !== null && doc.image.nextOffset <= offset) return null;
              offset = doc.image.nextOffset;
            }
            if (metadata === undefined || totalLength !== metadata.byteLength) return null;
            const bytes = new Uint8Array(totalLength);
            let cursor = 0;
            for (const chunk of chunks) {
              bytes.set(chunk, cursor);
              cursor += chunk.byteLength;
            }
            const label =
              metadata.label === undefined
                ? undefined
                : finalizePublicOutput(metadata.label, redaction, `attempt:${locator}:image:${imageId}`);
            return {
              imageId: metadata.imageId,
              mediaType: metadata.mediaType,
              byteLength: metadata.byteLength,
              sha256: metadata.sha256,
              ...(label === undefined ? {} : { label }),
              bytes,
            };
          },
        };

        return yield* Effect.tryPromise({
          try: async () => {
            try {
              return await read(reader);
            } finally {
              active = false;
            }
          },
          catch: (cause) => cause,
        });
      }),
    ),
  );
}
