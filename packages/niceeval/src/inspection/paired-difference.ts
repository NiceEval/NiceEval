// @concord-file
// @concord-implements docs/feature/inspection/architecture.md#paired-eval-difference

/** One Eval measured on both sides. */
export interface PairedEvalDifference {
  /** Candidate mean minus baseline mean, in [-possible, possible]. */
  readonly difference: number;
  /** Largest value one sample can take: 100 percentage points, or the full points of a Score Eval. */
  readonly possible: number;
  readonly leftSamples: number;
  readonly rightSamples: number;
}

export interface PairedDifference {
  readonly difference: number;
  readonly interval: { readonly lower: number; readonly upper: number };
  readonly conclusion: "better" | "worse" | "inconclusive";
}

export type DropOutcome = "passed" | "regressed" | "inconclusive";
/** Smallest single change that would settle the gate, or null when none within reach would. */
export interface NeededEvidence {
  readonly evals: number | null;
  readonly samplesPerEval: number | null;
}

// Two-sided 95% Student t quantiles for 1 to 30 degrees of freedom.
const T_975 = [
  12.706205, 4.302653, 3.182446, 2.776445, 2.570582, 2.446912, 2.364624, 2.306004, 2.262157, 2.228139, 2.200985,
  2.178813, 2.160369, 2.144787, 2.13145, 2.119905, 2.109816, 2.100922, 2.093024, 2.085963, 2.079614, 2.073873, 2.068658,
  2.063899, 2.059539, 2.055529, 2.051831, 2.048407, 2.04523, 2.042272,
] as const;
/** Below this many moved Evals, the observed spread says little about the next one. */
const MINIMUM_MOVED_EVALS = 6;
/** Projections stop here; larger designs are not useful advice. */
const LARGEST_PROJECTION = 1_000;
const TOLERANCE = 1e-9;

function tQuantile975(degreesOfFreedom: number): number {
  const exact = T_975[degreesOfFreedom - 1];
  if (exact !== undefined) return exact;
  // Cornish-Fisher expansion around the normal quantile; error is below 1e-5 above 30 degrees.
  const z = 1.959963985;
  const v = degreesOfFreedom;
  return z + (z ** 3 + z) / (4 * v) + (5 * z ** 5 + 16 * z ** 3 + 3 * z) / (96 * v ** 2);
}

export function mean(values: readonly number[]): number {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

/**
 * Estimates the mean difference with Evals as the independent unit.
 *
 * Each limit is a Student t limit over the Eval differences plus one unseen Eval that moves
 * against that limit. The extra Eval keeps the interval open when every observed difference is
 * equal, where a plain t interval or a bootstrap would collapse to zero width.
 */
export function pairedDifference(
  evals: readonly PairedEvalDifference[],
  outcome: "binary" | "graded",
): PairedDifference | undefined {
  if (evals.length === 0) return undefined;
  const summary = summarize(evals, outcome);
  // A mean difference cannot leave the range that the points allow.
  const range = mean(evals.map(({ possible }) => possible));
  const lower = Math.max(-range, limit(summary, -1));
  const upper = Math.min(range, limit(summary, 1));
  function conclusion(): PairedDifference["conclusion"] {
    if (lower > 0) return "better";
    return upper < 0 ? "worse" : "inconclusive";
  }
  return { difference: summary.difference, interval: { lower, upper }, conclusion: conclusion() };
}

/** Passes only when the whole interval stays within the allowed drop; fails only when all of it is beyond. */
export function dropOutcome(interval: PairedDifference["interval"], maxDrop: number): DropOutcome {
  if (interval.lower >= -maxDrop - TOLERANCE) return "passed";
  return interval.upper < -maxDrop - TOLERANCE ? "regressed" : "inconclusive";
}

/** Projects how many Evals, or how many samples of the same Evals, would settle the gate if results stay similar. */
export function neededEvidence(
  evals: readonly PairedEvalDifference[],
  outcome: "binary" | "graded",
  maxDrop: number,
): NeededEvidence {
  const summary = summarize(evals, outcome);
  const settles = (projected: Summary) =>
    dropOutcome({ lower: limit(projected, -1), upper: limit(projected, 1) }, maxDrop) !== "inconclusive";
  const first = (from: number, project: (value: number) => Summary) => {
    for (let value = Math.floor(from) + 1; value <= LARGEST_PROJECTION; value++)
      if (settles(project(value))) return value;
    return null;
  };
  const samples = 1 / meanSampleStep(evals);
  return {
    evals: first(evals.length, (count) => ({ ...summary, count })),
    samplesPerEval: first(samples, (count) => ({
      ...summary,
      variance: (summary.variance * samples) / count,
      unseen: (summary.unseen * samples) / count,
    })),
  };
}

interface Summary {
  readonly count: number;
  readonly difference: number;
  /** Mean squared distance of the Eval differences from their mean. */
  readonly variance: number;
  /** How far the unseen Eval moves. */
  readonly unseen: number;
}

function meanSampleStep(evals: readonly PairedEvalDifference[]): number {
  return mean(evals.map(({ leftSamples, rightSamples }) => 1 / Math.min(leftSamples, rightSamples)));
}

/**
 * One binary sample can move an Eval by possible / samples, so that is the unseen move for pass rates.
 * Scores have no fixed step. Once enough Evals moved, the largest observed move bounds theirs.
 * That bound needs equal sampling: a side with one sample can look steady next to a side with many.
 * The unseen Eval uses the largest possible points, because Evals worth more can move the mean more.
 */
function summarize(evals: readonly PairedEvalDifference[], outcome: "binary" | "graded"): Summary {
  const difference = mean(evals.map((value) => value.difference));
  const step = meanSampleStep(evals);
  const balanced = evals.every(({ leftSamples, rightSamples }) => leftSamples === rightSamples);
  const moves = evals.map((value) => Math.abs(value.difference) / value.possible).filter((move) => move > TOLERANCE);
  const spreadIsKnown = outcome === "graded" && balanced && moves.length >= MINIMUM_MOVED_EVALS;
  return {
    count: evals.length,
    difference,
    variance: mean(evals.map((value) => (value.difference - difference) ** 2)),
    unseen:
      Math.max(...evals.map(({ possible }) => possible)) * (spreadIsKnown ? Math.min(step, Math.max(...moves)) : step),
  };
}

/** The t limit over `count` Eval differences and one unseen Eval, from their summary. */
function limit({ count, difference, variance, unseen }: Summary, direction: -1 | 1): number {
  const gap = direction * unseen - difference;
  const center = difference + gap / (count + 1);
  const squares = count * variance + (count / (count + 1)) * gap ** 2;
  return center + direction * tQuantile975(count) * Math.sqrt(squares / count / (count + 1));
}
