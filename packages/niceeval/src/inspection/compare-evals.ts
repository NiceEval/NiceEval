// @concord-file
// @concord-implements docs/feature/inspection/architecture.md#paired-eval-difference
import { Schema } from "effect";
import { mean, pairedDifference } from "./paired-difference.ts";
import type { InspectionAttemptResult } from "./results.ts";

const ExcludedAttemptsSchema = Schema.Struct({
  errored: Schema.Number,
  skipped: Schema.Number,
  /** Planned positions without a published Attempt. */
  missing: Schema.Number,
  /** Attempts without a Verdict or a complete score. */
  unscored: Schema.Number,
});
const MetricNameSchema = Schema.Literals(["pass-rate", "score"]);
const SampleRangeSchema = Schema.Struct({ min: Schema.Number, max: Schema.Number });

export const EvalDifferenceSchema = Schema.Struct({
  method: Schema.Literal("paired-eval-t"),
  confidence: Schema.Literal(0.95),
  metrics: Schema.Array(
    Schema.Struct({
      metric: MetricNameSchema,
      evalCount: Schema.Number,
      samplesPerEval: Schema.Struct({ left: SampleRangeSchema, right: SampleRangeSchema }),
      difference: Schema.Number,
      interval: Schema.Struct({ lower: Schema.Number, upper: Schema.Number }),
      conclusion: Schema.Literals(["better", "worse", "inconclusive"]),
    }),
  ),
  evals: Schema.Array(
    Schema.Struct({
      evalId: Schema.String,
      metric: MetricNameSchema,
      leftSamples: Schema.Number,
      rightSamples: Schema.Number,
      leftMean: Schema.Number,
      rightMean: Schema.Number,
      difference: Schema.Number,
    }),
  ),
  excluded: Schema.Struct({
    left: ExcludedAttemptsSchema,
    right: ExcludedAttemptsSchema,
    /** Attempts reused by both sides; one execution cannot show a difference from itself. */
    sharedAttempts: Schema.Number,
    /** Evals without a usable sample of the same metric on both sides. */
    evalsWithoutPair: Schema.Number,
  }),
});
export type EvalDifference = Schema.Schema.Type<typeof EvalDifferenceSchema>;
type Metric = EvalDifference["metrics"][number]["metric"];

/** One planned position on one side. */
export interface ComparisonOutcome {
  /** Experiment that must match on both sides, or an empty string when two Experiments are compared. */
  readonly stratum: string;
  readonly evalId: string;
  readonly attempt: ({ readonly locator: string } & Pick<InspectionAttemptResult, "verdict" | "score">) | undefined;
}

interface Sample {
  readonly evalId: string;
  readonly stratum: string;
  readonly metric: Metric;
  readonly value: number;
  readonly possible: number;
}

export function compareEvals(left: readonly ComparisonOutcome[], right: readonly ComparisonOutcome[]): EvalDifference {
  const rightLocators = new Set(right.flatMap(({ attempt }) => (attempt === undefined ? [] : [attempt.locator])));
  const shared = new Set(
    left.flatMap(({ attempt }) =>
      attempt !== undefined && rightLocators.has(attempt.locator) ? [attempt.locator] : [],
    ),
  );
  const sides = { left: collectSamples(left, shared), right: collectSamples(right, shared) };
  const evals = [...new Set([...left, ...right].map(({ evalId }) => evalId))].sort().flatMap((evalId) =>
    (["pass-rate", "score"] as const).flatMap((metric) => {
      const row = compareEval(evalId, metric, sides.left.samples, sides.right.samples);
      return row === undefined ? [] : [row];
    }),
  );
  const paired = new Set(evals.map(({ evalId }) => evalId));
  return {
    method: "paired-eval-t",
    confidence: 0.95,
    metrics: (["pass-rate", "score"] as const).flatMap((metric) => {
      const rows = evals.filter((row) => row.metric === metric);
      const estimate = pairedDifference(rows, metric === "pass-rate" ? "binary" : "graded");
      if (estimate === undefined) return [];
      return [
        {
          metric,
          evalCount: rows.length,
          samplesPerEval: {
            left: range(rows.map(({ leftSamples }) => leftSamples)),
            right: range(rows.map(({ rightSamples }) => rightSamples)),
          },
          ...estimate,
        },
      ];
    }),
    evals,
    excluded: {
      left: sides.left.excluded,
      right: sides.right.excluded,
      sharedAttempts: shared.size,
      evalsWithoutPair: new Set([...left, ...right].map(({ evalId }) => evalId).filter((id) => !paired.has(id))).size,
    },
  };
}

function range(values: readonly number[]) {
  return { min: Math.min(...values), max: Math.max(...values) };
}

function collectSamples(outcomes: readonly ComparisonOutcome[], shared: ReadonlySet<string>) {
  const excluded = { errored: 0, skipped: 0, missing: 0, unscored: 0 };
  const samples = new Map<string, Sample[]>();
  const seen = new Set<string>();
  for (const { stratum, evalId, attempt } of outcomes) {
    if (attempt === undefined) {
      excluded.missing++;
      continue;
    }
    // Several Runs on one side can reuse one Attempt; it is still one sample.
    if (shared.has(attempt.locator) || seen.has(attempt.locator)) continue;
    seen.add(attempt.locator);
    const { verdict, score } = attempt;
    if (verdict === "errored" || verdict === "skipped") {
      excluded[verdict]++;
      continue;
    }
    let sample: Pick<Sample, "metric" | "value" | "possible">;
    if (verdict === "passed" || verdict === "failed")
      sample = { metric: "pass-rate", value: verdict === "passed" ? 1 : 0, possible: 1 };
    else if (verdict === "scored" && score.state === "complete" && score.possible > 0)
      sample = { metric: "score", value: score.earned, possible: score.possible };
    else {
      excluded.unscored++;
      continue;
    }
    const list = samples.get(evalId) ?? [];
    list.push({ stratum, evalId, ...sample });
    samples.set(evalId, list);
  }
  return { samples, excluded };
}

function compareEval(
  evalId: string,
  metric: Metric,
  leftSamples: ReadonlyMap<string, readonly Sample[]>,
  rightSamples: ReadonlyMap<string, readonly Sample[]>,
): EvalDifference["evals"][number] | undefined {
  const left = (leftSamples.get(evalId) ?? []).filter((sample) => sample.metric === metric);
  const right = (rightSamples.get(evalId) ?? []).filter((sample) => sample.metric === metric);
  const strata = [...new Set(left.map(({ stratum }) => stratum))].filter((stratum) =>
    right.some((sample) => sample.stratum === stratum),
  );
  if (strata.length === 0) return undefined;
  const usedLeft = left.filter(({ stratum }) => strata.includes(stratum));
  const usedRight = right.filter(({ stratum }) => strata.includes(stratum));
  // An Attempt that stopped early records fewer possible points, so both sides share the largest total.
  const possible = Math.max(...[...usedLeft, ...usedRight].map((sample) => sample.possible));
  // The same Eval in several Experiments stays one unit; each Experiment carries equal weight.
  const average = (samples: readonly Sample[]) =>
    mean(
      strata.map((stratum) =>
        mean(samples.filter((sample) => sample.stratum === stratum).map(({ value }) => value / possible)),
      ),
    );
  const leftMean = average(usedLeft);
  const rightMean = average(usedRight);
  return {
    evalId,
    metric,
    leftSamples: usedLeft.length,
    rightSamples: usedRight.length,
    leftMean,
    rightMean,
    difference: rightMean - leftMean,
  };
}
