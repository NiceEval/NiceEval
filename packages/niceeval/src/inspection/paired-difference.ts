// @concord-file
// @concord-implements docs/feature/inspection/architecture.md#paired-eval-difference

/** One Eval measured on both sides. */
export interface PairedEvalDifference {
  /** Candidate mean minus baseline mean, in [-1, 1]. */
  readonly difference: number;
  readonly leftSamples: number;
  readonly rightSamples: number;
}

export interface PairedDifference {
  readonly difference: number;
  readonly interval: { readonly lower: number; readonly upper: number };
  readonly conclusion: "better" | "worse" | "inconclusive";
}

// Two-sided 95% Student t quantiles for 1 to 30 degrees of freedom.
const T_975 = [
  12.706205, 4.302653, 3.182446, 2.776445, 2.570582, 2.446912, 2.364624, 2.306004, 2.262157, 2.228139, 2.200985,
  2.178813, 2.160369, 2.144787, 2.13145, 2.119905, 2.109816, 2.100922, 2.093024, 2.085963, 2.079614, 2.073873, 2.068658,
  2.063899, 2.059539, 2.055529, 2.051831, 2.048407, 2.04523, 2.042272,
] as const;
/** Below this many moved Evals, the observed spread says little about the next one. */
const MINIMUM_MOVED_EVALS = 6;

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
 *
 * One binary sample can move an Eval by 1 / samples, so that is the unseen step for pass rates.
 * Scores have no fixed step. Once enough Evals moved, the largest observed move bounds theirs.
 * That bound needs equal sampling: a side with one sample can look steady next to a side with many.
 */
export function pairedDifference(
  evals: readonly PairedEvalDifference[],
  outcome: "binary" | "graded",
): PairedDifference | undefined {
  if (evals.length === 0) return undefined;
  const differences = evals.map(({ difference }) => difference);
  const step = mean(evals.map(({ leftSamples, rightSamples }) => 1 / Math.min(leftSamples, rightSamples)));
  const balanced = evals.every(({ leftSamples, rightSamples }) => leftSamples === rightSamples);
  const moves = differences.map(Math.abs).filter((move) => move > 1e-9);
  const spreadIsKnown = outcome === "graded" && balanced && moves.length >= MINIMUM_MOVED_EVALS;
  const unseen = spreadIsKnown ? Math.min(step, Math.max(...moves)) : step;
  const lower = Math.max(-1, limit(differences, -unseen));
  const upper = Math.min(1, limit(differences, unseen));
  function conclusion(): PairedDifference["conclusion"] {
    if (lower > 0) return "better";
    return upper < 0 ? "worse" : "inconclusive";
  }
  return { difference: mean(differences), interval: { lower, upper }, conclusion: conclusion() };
}

function limit(differences: readonly number[], unseen: number): number {
  const values = [...differences, unseen];
  const center = mean(values);
  const variance = values.reduce((sum, value) => sum + (value - center) ** 2, 0) / (values.length - 1);
  return center + Math.sign(unseen) * tQuantile975(values.length - 1) * Math.sqrt(variance / values.length);
}
