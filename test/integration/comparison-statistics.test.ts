import fc from "fast-check";
import { describe, expect, test } from "vitest";
import { compareEvals, dropGate, type ComparisonOutcome } from "../../packages/niceeval/src/inspection/compare-evals.ts";
import { dropOutcome, neededEvidence, pairedDifference } from "../../packages/niceeval/src/inspection/paired-difference.ts";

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
    return (100 * passed) / design.samples;
  };
  for (let repeat = 0; repeat < repeats; repeat++) {
    const result = pairedDifference(
      Array.from({ length: design.evals }, () => ({
        difference: rate(design.right) - rate(design.left),
        possible: 100,
        leftSamples: design.samples,
        rightSamples: design.samples,
      })),
      "binary",
    )!;
    const truth = 100 * (design.right - design.left);
    if (result.conclusion !== "inconclusive") decided++;
    if (result.interval.lower <= truth && result.interval.upper >= truth) covered++;
  }
  return { decided: decided / repeats, covered: covered / repeats };
}

const attempt = (
  locator: string,
  verdict: "passed" | "failed" | "errored" | "skipped",
  grading: { readonly id: string; readonly order: number } = { id: "FIRST0", order: 1 },
) => ({
  locator: grading.id === "FIRST0" ? locator : `${locator}/${grading.id}`,
  executionId: locator,
  grading: { ...grading, identity: grading.id },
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
        possible: fc.integer({ min: 1, max: 100 }),
        leftSamples: fc.integer({ min: 1, max: 20 }),
        rightSamples: fc.integer({ min: 1, max: 20 }),
      }),
      { minLength: 1, maxLength: 40 },
    );
    fc.assert(
      fc.property(evals, fc.constantFrom("binary" as const, "graded" as const), (cases, outcome) => {
        const values = cases.map((value) => ({ ...value, difference: value.difference * value.possible }));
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
          [[{ difference: 0, possible: 1, leftSamples: 1, rightSamples: 1 }], "binary"],
          [[{ difference: 1, possible: 4, leftSamples: 1, rightSamples: 1 }], "graded"],
          [Array.from({ length: 20 }, () => ({ difference: 0, possible: 100, leftSamples: 1, rightSamples: 1 })), "binary"],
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

  // @feature docs/feature/inspection/architecture.md#paired-eval-difference
  test("two gradings of one execution are never two samples", () => {
    const later = { id: "SECND1", order: 2 };
    const place = (value: ReturnType<typeof attempt>, evalId = "eval"): ComparisonOutcome => ({ stratum: "", evalId, attempt: value });
    // Compared across the sides, the regrade alone would show a rise of 100 points.
    const across = compareEvals([place(attempt("@one", "failed"))], [place(attempt("@one", "passed", later))]);
    expect(across).toMatchObject({
      metrics: [],
      noPairReason: "same-executions",
      excluded: { sharedAttempts: 1 },
      sameExecution: [{ left: { locator: "@one", verdict: "failed" }, right: { locator: "@one/SECND1", verdict: "passed" } }],
    });
    expect(dropGate(across, 100).outcome).toBe("inconclusive");
    // On one side the latest grading stands for the execution, in whatever order the Runs are listed.
    const both = [place(attempt("@one", "failed")), place(attempt("@one", "passed", later))];
    for (const right of [both, both.toReversed()]) {
      const within = compareEvals([place(attempt("@other", "passed"))], right);
      expect(within.evals).toMatchObject([{ leftSamples: 1, rightSamples: 1, leftMean: 100, rightMean: 100 }]);
      expect(within.criteriaChangedEvalIds).toEqual(["eval"]);
    }
    // One other execution on either side is a real comparison again.
    const mixed = compareEvals(
      [place(attempt("@one", "failed")), place(attempt("@two", "passed"))],
      [place(attempt("@one", "passed", later)), place(attempt("@three", "failed"))],
    );
    expect(mixed).toMatchObject({ noPairReason: null, evals: [{ leftSamples: 1, rightSamples: 1, difference: -100 }] });
    expect(mixed.sameExecution).toHaveLength(1);
  });

  // @feature docs/feature/inspection/README.md#comparison-evidence
  test("each evaluation kind is judged alone and the worst outcome wins", () => {
    // Values per side that make one kind pass, regress, stay undecided, or have no paired Eval at a drop of 20.
    const kinds = fc.constantFrom("passed", "regressed", "inconclusive", "unpaired", "absent");
    const side = (kind: string, metric: "pass" | "score", isLeft: boolean): ComparisonOutcome[] => {
      if (kind === "absent" || (kind === "unpaired" && !isLeft)) return [];
      return Array.from({ length: kind === "inconclusive" ? 2 : 40 }, (_, index) => {
        const good = isLeft || kind !== "regressed";
        const locator = `@${metric}-${isLeft}-${index}`;
        return {
          stratum: "",
          evalId: `${metric}-${index}`,
          attempt:
            metric === "pass"
              ? attempt(locator, good ? "passed" : "failed")
              : {
                  ...attempt(locator, "passed"),
                  verdict: "scored" as const,
                  score: { state: "complete" as const, earned: good ? 100 : 0, possible: 100 },
                },
        };
      });
    };
    fc.assert(
      fc.property(kinds, kinds, (pass, score) => {
        const result = dropGate(
          compareEvals(
            [...side(pass, "pass", true), ...side(score, "score", true)],
            [...side(pass, "pass", false), ...side(score, "score", false)],
          ),
          20,
        );
        const present = [pass, score].filter((kind) => kind !== "absent");
        const all = present.length > 0 && present.every((kind) => kind === "passed");
        expect(result.outcome).toBe(present.includes("regressed") ? "regressed" : all ? "passed" : "inconclusive");
        expect(result.metrics).toHaveLength(present.length);
        expect(result.complete).toBe(!present.includes("unpaired"));
      }),
      { seed: 1224, numRuns: 60, examples: [["absent", "absent"], ["regressed", "unpaired"], ["passed", "unpaired"]] },
    );
  });

  // @feature docs/feature/inspection/README.md#comparison-evidence
  test("a candidate with unusable results never passes", () => {
    const EVALS = 20;
    const side = (name: string) =>
      Array.from({ length: EVALS * 3 }, (_, index): ComparisonOutcome => ({
        stratum: "",
        evalId: `eval-${index % EVALS}`,
        attempt: attempt(`@${name}-${index}`, "passed"),
      }));
    const spoil = (outcome: ComparisonOutcome, kind: string): ComparisonOutcome[] => {
      if (kind === "not selected") return [];
      if (kind === "missing") return [{ ...outcome, attempt: undefined }];
      if (kind === "stopped early") return [{ ...outcome, attempt: undefined, stoppedEarly: true }];
      const verdict = kind === "unscored" ? null : (kind as "errored" | "skipped");
      return [{ ...outcome, attempt: { ...outcome.attempt!, verdict } }];
    };
    const base = side("left");
    expect(dropGate(compareEvals(base, side("right")), 20)).toMatchObject({ outcome: "passed", complete: true });

    const kinds = fc.constantFrom("errored", "missing", "skipped", "unscored");
    fc.assert(
      fc.property(fc.uniqueArray(fc.nat(EVALS * 3 - 1), { minLength: 1 }), fc.array(kinds, { minLength: 1 }), (spoiled, how) => {
        const kindOf = new Map(spoiled.map((index, order) => [index, how[order % how.length]!]));
        const candidate = side("right").flatMap((outcome, index) => {
          const kind = kindOf.get(index);
          return kind === undefined ? [outcome] : spoil(outcome, kind);
        });
        const gate = dropGate(compareEvals(base, candidate), 20);
        expect(gate.outcome).toBe("inconclusive");
        const count = (kind: string) => [...kindOf.values()].filter((value) => value === kind).length;
        expect(gate.metrics).toMatchObject([
          {
            candidateGaps: {
              errored: count("errored"),
              missing: count("missing"),
              skipped: count("skipped"),
              unscored: count("unscored"),
            },
          },
        ]);
      }),
      { seed: 1224, numRuns: 100, examples: [[[0], ["errored"]], [[59], ["missing"]], [[7], ["skipped"]], [[7], ["unscored"]]] },
    );

    const half = side("right").flatMap((outcome, index) => (index % EVALS < 10 ? spoil(outcome, "errored") : [outcome]));
    expect(dropGate(compareEvals(base, half), 100).metrics).toMatchObject([
      { outcome: "inconclusive", reason: "candidate-incomplete", candidateGaps: { errored: 30, evalsWithoutResult: 10 } },
    ]);
    const unselected = side("right").filter(({ evalId }) => evalId !== "eval-3");
    expect(dropGate(compareEvals(base, unselected), 20).metrics).toMatchObject([
      { reason: "candidate-incomplete", candidateGaps: { evalsWithoutResult: 1, evalIds: ["eval-3"] } },
    ]);
  });

  // @feature docs/feature/inspection/README.md#comparison-evidence
  test("early exit, reused Attempts, new Evals and baseline errors do not block a candidate", () => {
    const side = (name: string, count = 60) =>
      Array.from({ length: count }, (_, index): ComparisonOutcome => ({
        stratum: "",
        evalId: `eval-${index % 20}`,
        attempt: attempt(`@${name}-${index}`, "passed"),
      }));
    const errored = (evalId: string): ComparisonOutcome => ({ stratum: "", evalId, attempt: attempt("@extra", "errored") });
    const cases: Record<string, [ComparisonOutcome[], ComparisonOutcome[]]> = {
      "stopped early": [side("left"), side("right").map((value, index) => (index < 40 ? value : { ...value, attempt: undefined, stoppedEarly: true }))],
      "reused Attempts": [side("left"), side("right").map((value, index) => (index % 20 === 0 ? side("left")[index]! : value))],
      "new Eval": [side("left"), [...side("right"), errored("new-eval")]],
      "baseline errored": [[...side("left"), errored("eval-0"), { ...errored("old-eval"), attempt: attempt("@old", "errored") }], side("right")],
    };
    for (const [name, [left, right]] of Object.entries(cases))
      expect(dropGate(compareEvals(left, right), 20), name).toMatchObject({
        outcome: "passed",
        metrics: [{ reason: null, candidateGaps: null }],
      });
    // A confirmed regression still wins over missing evidence.
    const failing = side("right").map((value, index) => ({
      ...value,
      attempt: attempt(`@right-${index}`, index === 0 ? "errored" : "failed"),
    }));
    expect(dropGate(compareEvals(side("left"), failing), 20).outcome).toBe("regressed");
  });

  // @feature docs/feature/inspection/README.md#comparison-evidence
  test("the projected evidence settles the gate when results stay the same", () => {
    fc.assert(
      fc.property(fc.integer({ min: 2, max: 30 }), fc.integer({ min: 1, max: 5 }), fc.integer({ min: 5, max: 40 }), (evals, samples, maxDrop) => {
        const design = (count: number, perEval: number) =>
          Array.from({ length: count }, () => ({
            difference: 0,
            possible: 100,
            leftSamples: perEval,
            rightSamples: perEval,
          }));
        const passes = (count: number, perEval: number) =>
          dropOutcome(pairedDifference(design(count, perEval), "binary")!.interval, maxDrop) === "passed";
        fc.pre(!passes(evals, samples));
        const needed = neededEvidence(design(evals, samples), "binary", maxDrop);
        expect(passes(needed.evals!, samples)).toBe(true);
        expect(passes(needed.evals! - 1, samples)).toBe(false);
        expect(passes(evals, needed.samplesPerEval!)).toBe(true);
        expect(passes(evals, needed.samplesPerEval! - 1)).toBe(false);
      }),
      { seed: 1224, numRuns: 60 },
    );
  });
});
