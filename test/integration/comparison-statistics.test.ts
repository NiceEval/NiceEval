import fc from "fast-check";
import { describe, expect, test } from "vitest";
import { compareEvals, type ComparisonOutcome } from "../../packages/niceeval/src/inspection/compare-evals.ts";
import { pairedDifference } from "../../packages/niceeval/src/inspection/paired-difference.ts";

function generator(seed: number) {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

/** Repeats one experiment design and counts decided conclusions and intervals that hold the true difference. */
function simulate(design: { evals: number; samples: number; left: number; right: number }) {
  const random = generator(20261224);
  const repeats = 1_500;
  let decided = 0;
  let covered = 0;
  const rate = (probability: number) => {
    let passed = 0;
    for (let index = 0; index < design.samples; index++) if (random() < probability) passed++;
    return passed / design.samples;
  };
  for (let repeat = 0; repeat < repeats; repeat++) {
    const result = pairedDifference(
      Array.from({ length: design.evals }, () => ({
        difference: rate(design.right) - rate(design.left),
        leftSamples: design.samples,
        rightSamples: design.samples,
      })),
      "binary",
    )!;
    const truth = design.right - design.left;
    if (result.conclusion !== "inconclusive") decided++;
    if (result.interval.lower <= truth && result.interval.upper >= truth) covered++;
  }
  return { decided: decided / repeats, covered: covered / repeats };
}

const attempt = (locator: string, verdict: "passed" | "failed" | "errored" | "skipped") => ({
  locator,
  verdict,
  score: { state: "not-scored" as const },
});

describe("comparison statistics", () => {
  // @feature docs/feature/inspection/README.md#comparison-evidence
  test("identical Agents are rarely called different", () => {
    for (const design of [
      { evals: 5, samples: 3 },
      { evals: 20, samples: 1 },
      { evals: 20, samples: 5 },
      { evals: 100, samples: 3 },
    ]) {
      const { decided, covered } = simulate({ ...design, left: 0.9, right: 0.9 });
      expect(decided, JSON.stringify(design)).toBeLessThanOrEqual(0.06);
      expect(covered, JSON.stringify(design)).toBeGreaterThanOrEqual(0.94);
    }
  });

  // @feature docs/feature/inspection/README.md#comparison-evidence
  test("a real drop stays inside the interval and is found with enough Evals", () => {
    const small = simulate({ evals: 20, samples: 1, left: 1, right: 0.9 });
    expect(small.covered).toBeGreaterThanOrEqual(0.94);
    const large = simulate({ evals: 100, samples: 3, left: 0.9, right: 0.75 });
    expect(large.covered).toBeGreaterThanOrEqual(0.94);
    expect(large.decided).toBeGreaterThan(0.95);
  });

  // @feature docs/feature/inspection/README.md#comparison-evidence
  test("every interval has width, holds the estimate and mirrors when the sides swap", () => {
    const evals = fc.array(
      fc.record({
        difference: fc.constantFrom(-1, -0.5, 0, 0.25, 1),
        leftSamples: fc.integer({ min: 1, max: 20 }),
        rightSamples: fc.integer({ min: 1, max: 20 }),
      }),
      { minLength: 1, maxLength: 40 },
    );
    fc.assert(
      fc.property(evals, fc.constantFrom("binary" as const, "graded" as const), (values, outcome) => {
        const result = pairedDifference(values, outcome)!;
        const { lower, upper } = result.interval;
        expect(upper - lower).toBeGreaterThan(0);
        expect(lower).toBeLessThanOrEqual(result.difference + 1e-12);
        expect(upper).toBeGreaterThanOrEqual(result.difference - 1e-12);
        const swapped = pairedDifference(
          values.map((value) => ({ ...value, difference: -value.difference })),
          outcome,
        )!;
        expect(swapped.interval.lower).toBeCloseTo(-upper, 12);
        expect(swapped.interval.upper).toBeCloseTo(-lower, 12);
      }),
      {
        seed: 1224,
        numRuns: 200,
        examples: [
          [[{ difference: 0, leftSamples: 1, rightSamples: 1 }], "binary"],
          [[{ difference: 1, leftSamples: 1, rightSamples: 1 }], "graded"],
          [Array.from({ length: 20 }, () => ({ difference: 0, leftSamples: 1, rightSamples: 1 })), "binary"],
        ],
      },
    );
  });

  // @feature docs/feature/inspection/README.md#comparison-evidence
  test("only passed and failed Attempts move the pass rate", () => {
    const outcome = fc.constantFrom("errored" as const, "skipped" as const, "missing" as const);
    fc.assert(
      fc.property(fc.array(outcome, { maxLength: 12 }), (extra) => {
        const base: ComparisonOutcome[] = [0, 1, 2].map((index) => ({
          stratum: "",
          evalId: `eval-${index}`,
          attempt: attempt(`@left-${index}`, "passed"),
        }));
        const candidate: ComparisonOutcome[] = [0, 1, 2].map((index) => ({
          stratum: "",
          evalId: `eval-${index}`,
          attempt: attempt(`@right-${index}`, index === 0 ? "failed" : "passed"),
        }));
        const added: ComparisonOutcome[] = extra.map((verdict, index) => ({
          stratum: "",
          evalId: `eval-${index % 3}`,
          attempt: verdict === "missing" ? undefined : attempt(`@extra-${index}`, verdict),
        }));
        const plain = compareEvals(base, candidate);
        const result = compareEvals(base, [...candidate, ...added]);
        expect(result.metrics).toEqual(plain.metrics);
        const count = (verdict: string) => extra.filter((value) => value === verdict).length;
        expect(result.excluded.right).toEqual({
          errored: count("errored"),
          skipped: count("skipped"),
          missing: count("missing"),
          unscored: 0,
        });
      }),
      { seed: 1224, numRuns: 50 },
    );
  });
});
