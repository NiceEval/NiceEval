/** Pure, browser-neutral comparison, track inference, and stability analysis helpers for Inspection runs. */

/** Structural cell shape compatible with `InspectionCellSnapshot` and downstream stored run cells. */
export interface ComparableRunCell {
  readonly evalId: string;
  readonly attemptOrdinal: number;
  readonly locator: string | null;
  readonly originRunId?: string | null;
  readonly verdict: string;
  readonly action?: string | null;
  readonly scoreEarned: number | null;
  readonly rawScoreEarned?: number | null;
  readonly scoreMax: number | null;
}

/** Structural Eval metadata shape compatible with `InspectionEvalMeta` and downstream stored run metadata. */
export interface ComparableRunEvalMeta {
  readonly evalId?: string;
  readonly definitionDigest: string | null;
}

/** Structural Run snapshot shape compatible with `InspectionRunSnapshot` and downstream stored run objects. */
export interface ComparableRunLike {
  readonly runId: string;
  readonly experimentId: string;
  readonly state: string;
  readonly planDigest?: string | null;
  readonly labels?: Readonly<Record<string, string | number>>;
  readonly denominator: {
    readonly expected: number;
    readonly published: number;
    readonly missing: number;
  };
  readonly verdicts?: {
    readonly passed: number;
    readonly failed: number;
    readonly scored: number;
    readonly errored: number;
    readonly skipped: number;
    readonly missing: number;
  };
  readonly evals?: Readonly<Record<string, ComparableRunEvalMeta>>;
  readonly cells: readonly ComparableRunCell[];
}

/** A freshly executed (non-carried) cell observation deduplicated by Attempt locator. */
export interface FreshCellObservation<TCell extends ComparableRunCell = ComparableRunCell> {
  readonly runId: string;
  readonly locator: string;
  readonly cell: TCell;
}

/** Summary statistics for a numeric sample distribution. */
export interface StabilityDistribution {
  readonly n: number;
  readonly mean: number;
  readonly sd: number | null;
  readonly min: number;
  readonly max: number;
  /** Normal-approximation 95% confidence interval when `n >= 30 && sd !== null && sd > 0`, otherwise `null`. */
  readonly ci95: readonly [number, number] | null;
}

/** Per-Eval stability statistics across deduplicated fresh cell observations. */
export interface SlotStabilitySummary extends StabilityDistribution {
  readonly evalId: string;
  readonly kind: "pass" | "score";
  readonly scoreMax: number | null;
}

/** Aggregate run-level and per-slot stability statistics computed over fresh executions. */
export interface RunStabilitySummary {
  readonly mode: "earned" | "raw";
  readonly totalRuns: number;
  readonly freshRunCount: number;
  readonly freshRunIds: readonly string[];
  readonly freshCellCount: number;
  readonly runRatio: StabilityDistribution | null;
  readonly slots: readonly SlotStabilitySummary[];
}

/** Options controlling score mode and Eval filtering for `summarizeRunStability`. */
export interface StabilitySummaryOptions {
  /** Select gate-adjusted `"earned"` scores (default) or pre-gate `"raw"` scores for scored Evals. */
  readonly mode?: "earned" | "raw";
  /** Optional predicate selecting which `evalId` entries participate in stability calculations. */
  readonly evalFilter?: (evalId: string) => boolean;
}

const COMPLETE_VERDICTS = new Set(["passed", "failed", "scored"]);
const NORMAL_Z_95 = 1.96;

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function compareCodeUnits(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function slotKey(evalId: string, attemptOrdinal: number): string {
  return `${evalId}\u0000${attemptOrdinal}`;
}

function normalizeDigest(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeLocatorKey(locator: string | null | undefined): string | null {
  if (typeof locator !== "string") return null;
  const stripped = locator.trim().replace(/^@+/, "");
  return stripped.length > 0 ? stripped : null;
}

function cellKind(cell: ComparableRunCell): "pass" | "score" {
  return cell.verdict === "scored" ? "score" : "pass";
}

function summarizeDistribution(values: readonly number[]): StabilityDistribution | null {
  const n = values.length;
  if (n === 0) return null;

  let sum = 0;
  let min = values[0]!;
  let max = values[0]!;
  for (const value of values) {
    sum += value;
    if (value < min) min = value;
    if (value > max) max = value;
  }

  if (min === max) {
    return {
      n,
      mean: min,
      sd: n >= 2 ? 0 : null,
      min,
      max,
      ci95: null,
    };
  }

  const mean = sum / n;

  let sd: number | null = null;
  if (n >= 2) {
    let squaredDiffSum = 0;
    for (const value of values) {
      const diff = value - mean;
      squaredDiffSum += diff * diff;
    }
    const variance = squaredDiffSum / (n - 1);
    sd = variance <= 0 ? 0 : Math.sqrt(variance);
  }

  let ci95: readonly [number, number] | null = null;
  if (n >= 30 && sd !== null && sd > 0) {
    const halfWidth = NORMAL_Z_95 * (sd / Math.sqrt(n));
    ci95 = [mean - halfWidth, mean + halfWidth];
  }

  return { n, mean, sd, min, max, ci95 };
}

function cellMeasurement(
  cell: ComparableRunCell,
  mode: "earned" | "raw",
): {
  readonly earned: number;
  readonly possible: number;
  readonly ratio: number;
  readonly kind: "pass" | "score";
} | null {
  if (cell.verdict === "scored") {
    if (!isFiniteNumber(cell.scoreMax) || cell.scoreMax <= 0) return null;
    const rawValue =
      mode === "raw" ? (cell.rawScoreEarned === undefined ? cell.scoreEarned : cell.rawScoreEarned) : cell.scoreEarned;
    if (!isFiniteNumber(rawValue)) return null;
    return {
      earned: rawValue,
      possible: cell.scoreMax,
      ratio: rawValue / cell.scoreMax,
      kind: "score",
    };
  }
  if (cell.verdict === "passed" || cell.verdict === "failed") {
    const value = cell.verdict === "passed" ? 1 : 0;
    return {
      earned: value,
      possible: 1,
      ratio: value,
      kind: "pass",
    };
  }
  return null;
}

/**
 * Checks whether a Run has complete, well-formed results across all planned slots with no errored,
 * skipped, or missing verdicts, unique `(evalId, attemptOrdinal)` slots, non-null locators, and
 * finite score values for every scored cell.
 */
export function hasCompleteRunResults(run: ComparableRunLike): boolean {
  if (run.state !== "completed") return false;
  if (!Number.isSafeInteger(run.denominator.expected) || run.denominator.expected <= 0) return false;
  if (run.denominator.published !== run.denominator.expected) return false;
  if (run.denominator.missing !== 0) return false;
  if (run.cells.length !== run.denominator.expected) return false;

  if (run.verdicts !== undefined) {
    if (run.verdicts.errored > 0 || run.verdicts.skipped > 0 || run.verdicts.missing > 0) {
      return false;
    }
  }

  const seenSlots = new Set<string>();
  for (const cell of run.cells) {
    if (typeof cell.evalId !== "string" || cell.evalId.length === 0) return false;
    if (!Number.isSafeInteger(cell.attemptOrdinal) || cell.attemptOrdinal < 0) return false;
    const key = slotKey(cell.evalId, cell.attemptOrdinal);
    if (seenSlots.has(key)) return false;
    seenSlots.add(key);

    if (normalizeLocatorKey(cell.locator) === null) return false;
    if (!COMPLETE_VERDICTS.has(cell.verdict)) return false;

    if (cell.verdict === "scored") {
      if (!isFiniteNumber(cell.scoreEarned)) return false;
      if (!isFiniteNumber(cell.rawScoreEarned)) return false;
      if (!isFiniteNumber(cell.scoreMax) || cell.scoreMax <= 0) return false;
    } else if (cell.scoreMax !== null && (!isFiniteNumber(cell.scoreMax) || cell.scoreMax < 0)) {
      return false;
    }
  }

  return true;
}

/**
 * Determines whether two Runs are directly comparable: both must be complete, cover identical
 * `(evalId, attemptOrdinal)` slots with identical pass/score kinds and `scoreMax` scales, and match
 * by `planDigest` when both expose one or by per-Eval `definitionDigest` otherwise. Never falls back
 * to name-only matching.
 */
export function areRunsComparable(a: ComparableRunLike, b: ComparableRunLike): boolean {
  if (!hasCompleteRunResults(a) || !hasCompleteRunResults(b)) return false;
  if (a.cells.length !== b.cells.length) return false;

  const slotsA = new Map<string, ComparableRunCell>();
  const evalIds = new Set<string>();
  for (const cell of a.cells) {
    slotsA.set(slotKey(cell.evalId, cell.attemptOrdinal), cell);
    evalIds.add(cell.evalId);
  }

  for (const cellB of b.cells) {
    const cellA = slotsA.get(slotKey(cellB.evalId, cellB.attemptOrdinal));
    if (cellA === undefined) return false;
    if (cellKind(cellA) !== cellKind(cellB)) return false;
    if (cellA.scoreMax !== cellB.scoreMax) return false;
  }

  const planA = normalizeDigest(a.planDigest);
  const planB = normalizeDigest(b.planDigest);
  if (planA !== null && planB !== null) {
    return planA === planB;
  }

  for (const evalId of evalIds) {
    const digestA = normalizeDigest(a.evals?.[evalId]?.definitionDigest);
    const digestB = normalizeDigest(b.evals?.[evalId]?.definitionDigest);
    if (digestA === null || digestB === null || digestA !== digestB) {
      return false;
    }
  }

  return true;
}

/**
 * Selects the newest Run per `experimentId`, filters to complete Runs, and retains those comparable
 * with the newest complete anchor Run's plan and per-slot score scales.
 */
export function selectCurrentComparableRuns<T extends ComparableRunLike>(
  orderedRunsNewestFirst: readonly T[],
): readonly T[] {
  const latestPerExperiment: T[] = [];
  const seenExperiments = new Set<string>();
  for (const run of orderedRunsNewestFirst) {
    if (seenExperiments.has(run.experimentId)) continue;
    seenExperiments.add(run.experimentId);
    latestPerExperiment.push(run);
  }

  const complete = latestPerExperiment.filter((run) => hasCompleteRunResults(run));
  if (complete.length === 0) return [];

  const anchor = complete[0]!;
  return complete.filter((run) => areRunsComparable(anchor, run));
}

/**
 * Infers a Run's comparison track/suite key:
 * 1. explicit non-empty string `labels.track`, then `labels.suite`;
 * 2. hierarchical `experimentId` prefix before its last `/`;
 * 3. `"default"`.
 */
export function inferRunTrack(run: {
  readonly experimentId: string;
  readonly labels?: Readonly<Record<string, string | number>>;
}): string {
  const explicitTrack = run.labels?.track;
  if (typeof explicitTrack === "string" && explicitTrack.trim().length > 0) {
    return explicitTrack.trim();
  }
  const explicitSuite = run.labels?.suite;
  if (typeof explicitSuite === "string" && explicitSuite.trim().length > 0) {
    return explicitSuite.trim();
  }

  const normalizedId = run.experimentId.trim().replace(/\/+$/, "");
  const slashIndex = normalizedId.lastIndexOf("/");
  if (slashIndex > 0) {
    const prefix = normalizedId.slice(0, slashIndex).trim();
    if (prefix.length > 0) return prefix;
  }

  return "default";
}

/**
 * Extracts freshly executed cells across Runs, excluding carried cells, cells whose `originRunId`
 * differs from the enclosing Run, and null/empty locators, deduplicating by locator stripped of any
 * leading `@`.
 */
export function selectFreshCells<TCell extends ComparableRunCell>(
  runs: readonly { readonly runId: string; readonly cells: readonly TCell[] }[],
): readonly FreshCellObservation<TCell>[] {
  const observations: FreshCellObservation<TCell>[] = [];
  const seenLocators = new Set<string>();

  for (const run of runs) {
    for (const cell of run.cells) {
      if (cell.action === "carried") continue;
      if (cell.originRunId != null && cell.originRunId !== run.runId) continue;
      const locatorKey = normalizeLocatorKey(cell.locator);
      if (locatorKey === null || seenLocators.has(locatorKey)) continue;
      seenLocators.add(locatorKey);
      observations.push({
        runId: run.runId,
        locator: cell.locator!,
        cell,
      });
    }
  }

  return observations;
}

/**
 * Computes independent fresh Run-level ratio statistics and per-Eval stability summaries sorted by
 * standard deviation (`sd`) descending, returning `null` when no valid fresh observations exist.
 */
export function summarizeRunStability<T extends ComparableRunLike>(
  runs: readonly T[],
  options?: StabilitySummaryOptions,
): RunStabilitySummary | null {
  const mode = options?.mode ?? "earned";
  const evalFilter = options?.evalFilter;

  const freshObservations = selectFreshCells(runs).filter((obs) =>
    evalFilter === undefined ? true : evalFilter(obs.cell.evalId),
  );
  if (freshObservations.length === 0) return null;

  const freshByRunAndLocator = new Map<string, Map<string, FreshCellObservation<ComparableRunCell>>>();
  const perEvalRatios = new Map<
    string,
    {
      readonly ratios: number[];
      readonly kinds: Set<"pass" | "score">;
      readonly scoreMaxes: Set<number | null>;
    }
  >();

  let validFreshCellCount = 0;
  for (const obs of freshObservations) {
    const measurement = cellMeasurement(obs.cell, mode);
    if (measurement === null) continue;
    validFreshCellCount += 1;

    const locatorKey = normalizeLocatorKey(obs.locator)!;
    let runMap = freshByRunAndLocator.get(obs.runId);
    if (runMap === undefined) {
      runMap = new Map();
      freshByRunAndLocator.set(obs.runId, runMap);
    }
    runMap.set(locatorKey, obs);

    let bucket = perEvalRatios.get(obs.cell.evalId);
    if (bucket === undefined) {
      bucket = { ratios: [], kinds: new Set(), scoreMaxes: new Set() };
      perEvalRatios.set(obs.cell.evalId, bucket);
    }
    bucket.ratios.push(measurement.ratio);
    bucket.kinds.add(measurement.kind);
    bucket.scoreMaxes.add(obs.cell.scoreMax);
  }

  if (validFreshCellCount === 0) return null;

  const freshRunIds: string[] = [];
  const freshRunRatios: number[] = [];
  for (const run of runs) {
    const targetCells = evalFilter === undefined ? run.cells : run.cells.filter((cell) => evalFilter(cell.evalId));
    if (targetCells.length === 0) continue;

    const runFreshMap = freshByRunAndLocator.get(run.runId);
    if (runFreshMap === undefined) continue;

    let allCellsFreshAndValid = true;
    let totalEarned = 0;
    let totalPossible = 0;
    for (const cell of targetCells) {
      const locatorKey = normalizeLocatorKey(cell.locator);
      if (locatorKey === null || !runFreshMap.has(locatorKey)) {
        allCellsFreshAndValid = false;
        break;
      }
      const measurement = cellMeasurement(cell, mode);
      if (measurement === null) {
        allCellsFreshAndValid = false;
        break;
      }
      totalEarned += measurement.earned;
      totalPossible += measurement.possible;
    }

    if (allCellsFreshAndValid && totalPossible > 0) {
      freshRunIds.push(run.runId);
      freshRunRatios.push(totalEarned / totalPossible);
    }
  }

  const slots: SlotStabilitySummary[] = [];
  for (const [evalId, bucket] of perEvalRatios.entries()) {
    const distribution = summarizeDistribution(bucket.ratios);
    if (distribution === null) continue;
    const kind: "pass" | "score" = bucket.kinds.size === 1 && bucket.kinds.has("score") ? "score" : "pass";
    const scoreMax = bucket.scoreMaxes.size === 1 ? [...bucket.scoreMaxes][0]! : null;
    slots.push({
      evalId,
      kind,
      scoreMax,
      ...distribution,
    });
  }

  slots.sort((left, right) => {
    if (left.sd !== null && right.sd !== null) {
      if (right.sd !== left.sd) return right.sd - left.sd;
    } else if (left.sd !== null) {
      return -1;
    } else if (right.sd !== null) {
      return 1;
    }
    return compareCodeUnits(left.evalId, right.evalId);
  });

  return {
    mode,
    totalRuns: runs.length,
    freshRunCount: freshRunIds.length,
    freshRunIds,
    freshCellCount: validFreshCellCount,
    runRatio: summarizeDistribution(freshRunRatios),
    slots,
  };
}
