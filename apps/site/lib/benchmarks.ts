import rawSnapshot from "../src/benchmarks/niceeval-eval.json";
import type { Locale } from "./content";

export type BenchmarkFamily = "harness" | "install";

export interface LocalizedText {
  en: string;
  zh: string;
}

export interface EvalCatalogEntry {
  family: BenchmarkFamily;
  domain: string;
  title: LocalizedText;
  description: LocalizedText;
}

export interface DomainScore {
  domain: string;
  evalCount: number;
  passed: number;
  scored: number;
  failed: number;
  errored: number;
  zeroedByGate: number;
  earned: number;
  rawEarned: number;
  possible: number;
  costUSD: number;
}

export interface BenchmarkCell {
  evalId: string;
  domain: string;
  locator: string | null;
  detailFile: string | null;
  verdict: string;
  outcome: string;
  action: string;
  scoreEarned: number | null;
  rawScoreEarned: number | null;
  zeroedByGate: boolean;
  scoreMax: number | null;
  costUSD: number | null;
  durationMs: number | null;
  inputTokens: number | null;
  uncachedInputTokens?: number | null;
  cacheReadTokens?: number | null;
  cacheWriteTokens?: number | null;
  outputTokens: number | null;
  requests: number | null;
  turnCount: number;
  diffFileCount: number;
  assertionSummary: {
    total: number;
    matched: number;
    failed: number;
    gateFailed: number;
    rationaleCount: number;
  };
}

export interface BenchmarkRun {
  runId: string;
  experimentId: string;
  family: BenchmarkFamily;
  label: LocalizedText;
  agent: string;
  model: string;
  reasoningEffort: string | null;
  candidateVersion: string | null;
  tags: string[];
  state: string;
  startedAt: string | null;
  completedAt: string | null;
  denominator: {
    expected: number;
    published: number;
    missing: number;
  };
  coverage: {
    state: string;
    observed: number;
    expected: number;
  };
  verdicts: {
    passed: number;
    failed: number;
    scored: number;
    errored: number;
    skipped: number;
    missing: number;
  };
  score: {
    earned: number;
    rawEarned: number;
    possible: number;
    ratio: number | null;
    rawRatio: number | null;
    zeroedByGateCount: number;
  };
  costUSD: number | null;
  tokens: {
    total?: number;
    input: number;
    uncachedInput?: number;
    cacheRead?: number;
    cacheWrite?: number;
    output: number;
    requests: number;
  };
  totalDurationMs: number;
  domainScores: DomainScore[];
  cells: BenchmarkCell[];
}

export interface BenchmarkSnapshot {
  schemaVersion: number;
  benchmarkId: string;
  title: LocalizedText;
  summary: LocalizedText;
  exportedAt: string;
  source: {
    kind: string;
    sdk: string;
    protocol: string;
    publicationCutoff: {
      revision: number;
      storeGeneration: string;
    } | null;
  };
  evalCatalog: Record<string, EvalCatalogEntry>;
  runs: BenchmarkRun[];
}

export interface AttemptAssertion {
  entryId: string;
  groupPath: string[];
  label: string;
  gate: string;
  result: string;
  reason: string | null;
  earned: number | null;
  points: number | null;
  state: string;
  rationale: string | null;
  citations: string[];
  observedSummary: string | null;
}

export interface AttemptTraceItem {
  itemId: string;
  kind: string;
  role?: string;
  tool?: string;
  toolOccurrenceId?: string | null;
  outcome?: string;
  turnId: string | null;
  sequence: number;
  text?: string;
  inputPreview?: string;
  outputPreview?: string;
  truncated: boolean;
  originalLength?: number;
}

export interface AttemptTimingActivity {
  activityId: string;
  label: string;
  phase: string;
  startOffsetMs: number;
  durationMs: number;
  outcome: string;
  parentActivityId: string | null;
}

export interface AttemptDiffFile {
  changeId: string;
  windowId: string;
  path: string;
  kind: string;
  byteLength: number | null;
  hunks: string | null;
  hunksTruncated: boolean;
  elidedReason: string | null;
}

export interface AttemptDetail {
  schemaVersion: number;
  locator: string;
  evalId: string;
  domain: string;
  family: BenchmarkFamily;
  experimentId: string;
  runId: string;
  candidateVersion: string | null;
  model: string;
  verdict: string;
  outcome: string;
  action: string;
  score: {
    earned: number | null;
    rawEarned: number | null;
    zeroedByGate: boolean;
    possible: number | null;
    state: string;
  };
  costUSD: number | null;
  durationMs: number | null;
  tokens: {
    total?: number | null;
    input: number | null;
    uncachedInput?: number | null;
    cacheRead?: number | null;
    cacheWrite?: number | null;
    output: number | null;
    requests: number | null;
  };
  agentInstall: {
    state: string;
    value?: Array<{
      outcome: string;
      identity: { agent: string; version: string; revision: string };
    }>;
  };
  diagnostics: Array<{
    code: string | null;
    severity: string;
    message: string;
  }>;
  notes: Array<{
    label: string;
    unit: string | null;
    value: unknown;
  }>;
  assertions: AttemptAssertion[];
  trace: {
    turnCount: number;
    totalItemCount: number;
    omittedItemCount: number;
    turns: Array<{ turnId: string; sequence: number; outcome: string }>;
    items: AttemptTraceItem[];
    otlpEventCount: number;
  };
  timing: {
    totalActivityCount: number;
    activities: AttemptTimingActivity[];
  };
  diff: {
    state: string;
    totalFiles: number;
    files: AttemptDiffFile[];
  };
}

export function getNiceEvalBenchmark(): BenchmarkSnapshot {
  return rawSnapshot as unknown as BenchmarkSnapshot;
}

export function pickLocalized(text: LocalizedText, locale: Locale): string {
  return locale === "zh" ? text.zh : text.en;
}

export function formatPct(ratio: number | null): string {
  if (ratio === null || !Number.isFinite(ratio)) return "—";
  return `${(ratio * 100).toFixed(1)}%`;
}

export function formatScore(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  const rounded = Math.round(value * 10) / 10;
  const normalized = Object.is(rounded, -0) ? 0 : rounded;
  return Number.isInteger(normalized) ? String(normalized) : normalized.toFixed(1);
}

export function formatCost(costUSD: number | null): string {
  if (costUSD === null || !Number.isFinite(costUSD)) return "—";
  return costUSD < 0.01 ? `$${costUSD.toFixed(4)}` : `$${costUSD.toFixed(2)}`;
}

export function formatTokens(tokens: number | null): string {
  if (tokens === null || !Number.isFinite(tokens)) return "—";
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`;
  return String(Math.round(tokens));
}

export function formatTokenBreakdown(
  tokens: {
    input?: number | null;
    uncachedInput?: number | null;
    cacheRead?: number | null;
    cacheWrite?: number | null;
    output?: number | null;
  },
  locale: Locale,
): string | undefined {
  const input = tokens.input ?? null;
  const output = tokens.output ?? null;
  if (input === null && output === null) return undefined;

  const isZh = locale === "zh";
  const inputParts: string[] = [];
  if (typeof tokens.uncachedInput === "number" && Number.isFinite(tokens.uncachedInput)) {
    inputParts.push(`${isZh ? "未命中" : "uncached"} ${formatTokens(tokens.uncachedInput)}`);
  }
  if (typeof tokens.cacheWrite === "number" && Number.isFinite(tokens.cacheWrite) && tokens.cacheWrite > 0) {
    inputParts.push(`${isZh ? "缓存写" : "cache write"} ${formatTokens(tokens.cacheWrite)}`);
  }
  if (typeof tokens.cacheRead === "number" && Number.isFinite(tokens.cacheRead) && tokens.cacheRead > 0) {
    inputParts.push(`${isZh ? "缓存读" : "cache read"} ${formatTokens(tokens.cacheRead)}`);
  }

  const segments: string[] = [];
  if (input !== null) {
    const inputLabel = `${isZh ? "输入" : "Input"} ${formatTokens(input)}`;
    segments.push(
      inputParts.length > 0
        ? isZh
          ? `${inputLabel}（${inputParts.join(" · ")}）`
          : `${inputLabel} (${inputParts.join(" · ")})`
        : inputLabel,
    );
  }
  if (output !== null) {
    segments.push(`${isZh ? "输出" : "Output"} ${formatTokens(output)}`);
  }
  return segments.join(" · ");
}

export function formatDuration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const min = sec / 60;
  return `${min.toFixed(1)}m`;
}
