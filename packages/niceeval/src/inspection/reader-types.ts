/** Pure, browser-neutral types for the high-level Inspection SDK reader. */
import type { InspectionQuery } from "./query.ts";
import type { InspectionTimingBreakdown } from "./timing-breakdown.ts";

export type { InspectionTimingBreakdown } from "./timing-breakdown.ts";

/** Lightweight assertion outcome counts for one Attempt cell (`scored` counts entries with earned score contributions). */
export interface InspectionAssertionSummary {
  readonly total: number;
  readonly passed: number;
  readonly failed: number;
  readonly scored: number;
  readonly unavailable: number;
}

/** Persisted display metadata for one Eval sealed alongside a Run. */
export interface InspectionEvalMeta {
  readonly evalId: string;
  /** Optional display title sealed alongside a Run. */
  readonly title?: string | null;
  /** Optional domain classification sealed alongside a Run. */
  readonly domain?: string | null;
  readonly description: string | null;
  /** Sealed Eval definition across experiments, or null without an identity manifest. */
  readonly definitionDigest: string | null;
  readonly tags: readonly string[];
}

/** Counts of cell verdicts across a Run or merged Experiment snapshot. */
export interface InspectionVerdictCounts {
  readonly passed: number;
  readonly failed: number;
  readonly scored: number;
  readonly errored: number;
  readonly skipped: number;
  readonly missing: number;
}

/** Aggregated score totals, ratios, and gate-to-zero count across cells. */
export interface InspectionScoreSummary {
  readonly earned: number;
  readonly rawEarned: number;
  readonly possible: number;
  readonly ratio: number | null;
  readonly rawRatio: number | null;
  readonly zeroedByGateCount: number;
}

/** Aggregated token and request counts across cells. `input` is total input across mutually exclusive input buckets. */
export interface InspectionTokenTotals {
  readonly input: number;
  readonly uncachedInput?: number;
  readonly cacheRead?: number;
  readonly cacheWrite?: number;
  readonly output: number;
  readonly requests: number;
}

/** Adapter identity recorded in a Run execution context. */
export interface InspectionAdapterSummary {
  readonly name: string;
  readonly contract: string;
  readonly behaviorRevision: string | null;
}

/** Lightweight header summary of one Run, suitable for index tables and filtering without loading Attempt details. */
export interface InspectionRunHeader {
  readonly runId: string;
  readonly experimentId: string;
  readonly displayName: string;
  readonly state: string;
  readonly startedAt: string | null;
  readonly completedAt: string | null;
  readonly adapter: InspectionAdapterSummary | null;
  readonly model: string | null;
  readonly reasoningEffort: string | null;
  readonly flags: Readonly<Record<string, unknown>>;
  readonly labels: Readonly<Record<string, string | number>>;
  readonly denominator: {
    readonly expected: number;
    readonly published: number;
    readonly missing: number;
  };
  readonly coverage: {
    readonly state: string;
    readonly observed: number;
    readonly expected: number;
  };
  readonly verdicts: InspectionVerdictCounts;
  readonly score: InspectionScoreSummary;
  readonly costUSD: number | null;
  readonly tokens: InspectionTokenTotals;
  readonly totalDurationMs: number;
  /**
   * Deterministic SHA-256 hex digest over sorted `(evalId, attemptOrdinal, definitionDigest, scoreMax)`
   * entries for planned cells. Returns `null` when there are no cells or when any cell's Eval lacks
   * a `definitionDigest` so incomplete identity never produces a false match.
   */
  readonly planDigest: string | null;
  /** Aggregated per-category timing breakdown across cells, or `null` when no cell has timing data. */
  readonly timingBreakdown?: InspectionTimingBreakdown | null;
}

/** One Eval × Attempt cell within a Run or merged Experiment snapshot. */
export interface InspectionCellSnapshot {
  readonly evalId: string;
  readonly attemptOrdinal: number;
  readonly locator: string | null;
  readonly originRunId: string | null;
  readonly verdict: string;
  readonly outcome: string;
  readonly action: string;
  readonly scoreEarned: number | null;
  readonly rawScoreEarned: number | null;
  readonly zeroedByGate: boolean;
  readonly scoreMax: number | null;
  readonly costUSD: number | null;
  readonly durationMs: number | null;
  readonly inputTokens: number | null;
  readonly uncachedInputTokens?: number | null;
  readonly cacheReadTokens?: number | null;
  readonly cacheWriteTokens?: number | null;
  readonly outputTokens: number | null;
  readonly requests: number | null;
  readonly turnCount: number;
  /** Per-category timing breakdown for this cell's Attempt, or `null` when unavailable. */
  readonly timingBreakdown?: InspectionTimingBreakdown | null;
  /** Lightweight assertion outcome counts for this cell's Attempt, or `null` when unavailable. */
  readonly assertionSummary?: InspectionAssertionSummary | null;
  /** Total workspace diff file change count recorded for this cell's Attempt, or `null` when unavailable. */
  readonly diffFileCount?: number | null;
  /** First non-empty user message text recorded in this cell's Attempt, or `null` when unavailable. */
  readonly firstUserPrompt?: string | null;
}

/** Complete snapshot of one Run including persisted Eval metadata and planned cells. */
export interface InspectionRunSnapshot extends InspectionRunHeader {
  readonly evals: Readonly<Record<string, InspectionEvalMeta>>;
  readonly cells: readonly InspectionCellSnapshot[];
}

/** Latest recorded Experiment plan with per-cell origin provenance. History is opt-in. */
export interface InspectionExperimentSnapshot {
  readonly experimentId: string;
  readonly displayName: string;
  readonly latestRunId: string;
  readonly sourceRunIds: readonly string[];
  readonly startedAt: string | null;
  readonly completedAt: string | null;
  readonly adapter: InspectionAdapterSummary | null;
  readonly model: string | null;
  readonly reasoningEffort: string | null;
  readonly flags: Readonly<Record<string, unknown>>;
  readonly labels: Readonly<Record<string, string | number>>;
  readonly verdicts: InspectionVerdictCounts;
  readonly score: InspectionScoreSummary;
  readonly costUSD: number | null;
  readonly tokens: InspectionTokenTotals;
  readonly totalDurationMs: number;
  /**
   * Deterministic SHA-256 hex digest over sorted `(evalId, attemptOrdinal, definitionDigest, scoreMax)`
   * entries for merged cells. Returns `null` when there are no cells or when any cell's Eval lacks
   * a `definitionDigest` so incomplete identity never produces a false match.
   */
  readonly planDigest: string | null;
  /** Aggregated per-category timing breakdown across merged cells, or `null` when no cell has timing data. */
  readonly timingBreakdown?: InspectionTimingBreakdown | null;
  readonly evals: Readonly<Record<string, InspectionEvalMeta>>;
  readonly cells: readonly InspectionCellSnapshot[];
}

/** Metadata for a Judge image recorded on an Assertion. */
export interface InspectionAssertionImage {
  readonly imageId: string;
  readonly mediaType: "image/png" | "image/jpeg";
  readonly byteLength: number;
  readonly sha256: string;
  readonly paths: readonly string[];
  readonly label?: string;
}

/** Decoded binary content and metadata for one Judge image recorded on an Assertion. */
export interface InspectionAssertionImageContent {
  readonly imageId: string;
  readonly mediaType: "image/png" | "image/jpeg";
  readonly byteLength: number;
  readonly sha256: string;
  readonly label?: string;
  readonly bytes: Uint8Array;
}

/** Flattened Assertion evaluation result including extracted Judge rationale and citations. */
export interface InspectionAttemptAssertion {
  readonly entryId: string;
  readonly groupPath: readonly string[];
  readonly label: string;
  readonly gate: string;
  readonly result: string;
  readonly reason: string | null;
  readonly earned: number | null;
  readonly points: number | null;
  readonly state: string;
  readonly rationale: string | null;
  readonly citations: readonly string[];
  readonly observedSummary: string | null;
  readonly images?: readonly InspectionAssertionImage[];
}

/** Bounded conversation trace item (message, tool call, tool result, or auxiliary event). */
export interface InspectionAttemptTraceItem {
  readonly itemId: string;
  readonly kind: string;
  readonly role?: string;
  readonly tool?: string;
  readonly toolOccurrenceId?: string | null;
  readonly outcome?: string;
  readonly turnId: string | null;
  readonly sequence: number;
  readonly text?: string;
  readonly inputPreview?: string;
  readonly outputPreview?: string;
  readonly truncated: boolean;
  readonly originalLength?: number;
}

/** Single timing activity span inside an Attempt execution waterfall. */
export interface InspectionAttemptTimingActivity {
  readonly activityId: string;
  /** One-based activity sequence number within the Attempt, when recorded. */
  readonly sequence?: number;
  readonly label: string;
  readonly phase: string;
  readonly startOffsetMs: number;
  readonly durationMs: number;
  readonly outcome: string;
  readonly parentActivityId: string | null;
}

/** Bounded workspace file diff entry inside an Attempt detail snapshot. */
export interface InspectionAttemptDiffFile {
  readonly changeId: string;
  readonly windowId: string;
  readonly path: string;
  readonly kind: string;
  readonly byteLength: number | null;
  readonly hunks: string | null;
  readonly hunksTruncated: boolean;
  readonly elidedReason: string | null;
}

/** Full normalized Attempt detail combining verdict, score, assertions, trace, timing, diff, diagnostics, and notes. */
export interface InspectionAttemptDetail {
  readonly locator: string;
  readonly evalId: string;
  readonly experimentId: string;
  readonly runId: string;
  readonly model: string | null;
  readonly verdict: string;
  readonly outcome: string;
  readonly score: {
    readonly earned: number | null;
    readonly rawEarned: number | null;
    readonly zeroedByGate: boolean;
    readonly possible: number | null;
    readonly state: string;
  };
  readonly costUSD: number | null;
  readonly durationMs: number | null;
  /** Per-category timing breakdown for this Attempt, or `null` when no valid timing activities exist. */
  readonly timingBreakdown?: InspectionTimingBreakdown | null;
  readonly tokens: {
    readonly input: number | null;
    readonly uncachedInput?: number | null;
    readonly cacheRead?: number | null;
    readonly cacheWrite?: number | null;
    readonly output: number | null;
    readonly requests: number | null;
  };
  readonly agentInstall: unknown;
  readonly diagnostics: readonly {
    readonly code: string | null;
    readonly severity: string;
    readonly message: string;
  }[];
  readonly notes: readonly {
    readonly label: string;
    readonly unit: string | null;
    readonly value: unknown;
  }[];
  readonly assertions: readonly InspectionAttemptAssertion[];
  readonly trace: {
    readonly turnCount: number;
    readonly totalItemCount: number;
    readonly omittedItemCount: number;
    readonly turns: readonly { readonly turnId: string; readonly sequence: number; readonly outcome: string }[];
    readonly items: readonly InspectionAttemptTraceItem[];
    readonly otlpEventCount: number;
  };
  readonly timing: {
    readonly totalActivityCount: number;
    readonly activities: readonly InspectionAttemptTimingActivity[];
  };
  readonly diff: {
    readonly state: string;
    readonly totalFiles: number;
    readonly files: readonly InspectionAttemptDiffFile[];
  };
}

/** Bounding options for `InspectionReader.readAttemptDetail`. */
export interface InspectionAttemptDetailOptions {
  readonly maxTraceItems?: number;
  readonly maxTextChars?: number;
  /** Maximum characters retained for `tool-call` input previews and `tool-result` output previews. */
  readonly maxToolPreviewChars?: number;
  /**
   * Expand truncated trace items via `attempt.trace.detail` to recover full recorded text beyond
   * bounded `attempt.trace` previews. When `true` and `maxTextChars` / `maxToolPreviewChars` are not
   * explicitly provided, full expanded text is preserved while keeping recording-time truncation flags accurate.
   */
  readonly expandTruncatedTrace?: boolean;
  readonly maxTimingActivities?: number;
  readonly maxInlinedDiffFiles?: number;
  readonly maxDiffFileBytes?: number;
  /** Skip lockfiles and cache directories when inlining diff hunks. Defaults to `true`. */
  readonly ignoreLockfiles?: boolean;
}

/** By default only the latest recorded plan of each Experiment participates. */
export interface InspectionHistoryOptions {
  /** Include superseded Runs, even when their Evals or attempt counts no longer apply. */
  readonly includeHistory?: boolean;
}

/** Compatibility boundary applied when merging historical Runs of an Experiment. */
export type InspectionHistoryBoundary = "execution-context" | "none";

/** Options for `InspectionReader.readExperimentSnapshot`. */
export interface InspectionExperimentSnapshotOptions extends InspectionHistoryOptions {
  /**
   * Execution-compatibility boundary applied when `includeHistory: true`.
   * - `"execution-context"` (default): only merge older Runs whose sealed `adapter` (`name`,
   *   `contract`, `behaviorRevision`), `model`, `reasoningEffort`, `models`, and `flags` match the
   *   selected latest Run. Runs without a sealed execution context never merge across Runs.
   * - `"none"`: merge cells across all selected historical Runs regardless of execution context.
   */
  readonly historyBoundary?: InspectionHistoryBoundary;
  /** Filter candidate Runs by lifecycle state before selecting the latest Run and merging history. */
  readonly states?: readonly string[];
}

/** Filters are applied after selecting the latest Run per Experiment, unless history is requested. */
export interface InspectionRunFilter extends InspectionHistoryOptions {
  readonly experimentPrefix?: string;
  readonly experimentIds?: readonly string[];
  readonly runIds?: readonly string[];
  readonly labels?: Readonly<Record<string, string | number>>;
  readonly states?: readonly string[];
}

/** High-level, storage-agnostic read facade pinned to a single Record `PublicationCutoff`. */
export interface InspectionReader {
  readonly query: InspectionQuery;
  readonly publicationCutoff: { readonly revision: number; readonly storeGeneration: string } | null;
  listRuns(filter?: InspectionRunFilter): Promise<readonly InspectionRunHeader[]>;
  readRunSnapshot(runId: string): Promise<InspectionRunSnapshot>;
  readExperimentSnapshot(
    experimentId: string,
    options?: InspectionExperimentSnapshotOptions,
  ): Promise<InspectionExperimentSnapshot>;
  readAttemptDetail(locator: string, options?: InspectionAttemptDetailOptions): Promise<InspectionAttemptDetail>;
  readAssertionImage(
    locator: string,
    assertionId: string,
    imageId: string,
  ): Promise<InspectionAssertionImageContent | null>;
}
