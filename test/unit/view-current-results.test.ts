import { describe, expect, test } from "vitest";
import type { InspectionSuccessDocumentFor } from "niceeval/inspection";
import { uncountedVerdicts } from "../../packages/niceeval/src/inspection/uncounted-verdicts.ts";
import { experimentEvalLayout } from "../../packages/niceeval/src/view/app/features/insight/results/experiment-table/compute.ts";
import {
  closeOverview,
  currentBlockers,
  currentExperimentRows,
  describeChange,
  overviewData,
} from "../../packages/niceeval/src/view/app/features/insight/results/model.ts";

type Project = InspectionSuccessDocumentFor<"project.get">["project"];
type Verdict = "passed" | "failed" | "scored" | "errored" | "skipped";

const metric = (value: number | null, unit: string) => ({
  value,
  state: value === null ? "unavailable" : "available",
  samples: value === null ? 0 : 1,
  total: 1,
  basis: "planned-attempt",
  issues: [],
  refs: [],
  unit,
  bounds: { min: 0, max: 10 },
});

const aggregate = (tally: Partial<Record<Verdict, number>> = {}) => ({
  evaluationKind: "pass",
  denominator: { expected: 1, observed: 1, classified: 1, missing: 0 },
  verdict: { tally: { passed: 0, failed: 0, scored: 0, errored: 0, skipped: 0, ...tally }, passRate: metric(0, "%") },
  score: metric(null, "points"),
  costUSD: { ...metric(null, "USD"), source: null },
  durationMs: metric(null, "ms"),
  tokens: metric(null, "tokens"),
  coverage: [],
  issues: [],
});

const member = (attemptOrdinal: number, verdict: Verdict, locator: string) => ({
  runId: "run-1",
  plannedAttemptId: `slot-${attemptOrdinal}`,
  evalId: "math",
  attemptOrdinal,
  labels: {},
  publication: { state: "published", action: "executed", attemptLocator: locator },
  verdict,
  score: metric(verdict === "scored" ? 4 : null, "points"),
  costUSD: { ...metric(null, "USD"), source: null },
  durationMs: metric(1200, "ms"),
  tokens: metric(null, "tokens"),
});

const experiment = (experimentId: string) => ({
  experimentId,
  adapter: { state: "mixed" },
  model: { state: "unavailable" },
  labels: {},
  plugins: [],
  groups: [],
  ...aggregate(),
});

describe("View results verdicts", () => {
  // @feature docs/feature/insight/README.md#first-party-review
  test("current rows carry each verdict and put failures first", () => {
    const reuse = (experimentId: string, evalId: string, attemptOrdinal: number, locator: string) => ({
      experimentId,
      evalId,
      attemptOrdinal,
      state: "reuse",
      sourceRunId: "run-1",
      locator,
      relation: "origin",
      action: "executed",
    });
    const gap = (evalId: string, latestAttempt: unknown, reason = "outcome-ineligible") => ({
      experimentId: "mixed",
      evalId,
      attemptOrdinal: 0,
      state: "gap",
      reason,
      issues: [],
      sourceRunId: null,
      previous: null,
      latestAttempt,
    });
    const project = {
      experiments: [experiment("clean"), experiment("mixed")],
      cells: [
        { experimentId: "clean", evalId: "math", groupPath: [], ...aggregate(), members: [member(0, "scored", "@C0")] },
        {
          experimentId: "mixed",
          evalId: "math",
          groupPath: [],
          ...aggregate({ passed: 1, failed: 1 }),
          members: [member(0, "passed", "@M0"), member(1, "failed", "@M1")],
        },
      ],
      plannedAttempts: [
        reuse("clean", "math", 0, "@C0"),
        reuse("mixed", "math", 0, "@M0"),
        reuse("mixed", "math", 1, "@M1"),
        gap("never", null, "no-result"),
        gap("broken", { locator: "@B0", verdict: "errored" }),
      ],
    } as unknown as Project;

    const groups = currentExperimentRows(project);
    expect(groups.map(({ experiment: { experimentId }, failing }) => [experimentId, failing])).toEqual([
      ["mixed", 2],
      ["clean", 0],
    ]);
    expect(groups[0]!.rows.map(({ slot, verdict, locator }) => [slot.evalId, verdict, locator])).toEqual([
      ["math", "failed", "@M1"],
      ["broken", "errored", "@B0"],
      ["math", "passed", "@M0"],
      ["never", null, null],
    ]);
    expect(groups.map(({ attention }) => attention.map(({ slot }) => slot.evalId))).toEqual([
      ["math", "broken", "never"],
      [],
    ]);
    expect(groups[1]!.rows[0]).toMatchObject({ verdict: "scored", score: { value: 4 } });
  });

  // @feature docs/feature/insight/README.md#first-party-review
  test("positions that cannot be compared are not counted as needing a run, and each cause is named once", () => {
    const blocker = { code: "docker-unavailable", summary: "Docker is not running.", actions: ["Start Docker."] };
    const gap = (attemptOrdinal: number, extra: object) => ({
      experimentId: "mixed",
      evalId: "math",
      attemptOrdinal,
      state: "gap",
      issues: [],
      sourceRunId: null,
      previous: null,
      latestAttempt: null,
      ...extra,
    });
    const project = {
      experiments: [experiment("mixed")],
      cells: [],
      plannedAttempts: [
        gap(0, { reason: "applicability-unknown", blocker }),
        gap(1, { reason: "applicability-unknown", blocker: { ...blocker } }),
        gap(2, { reason: "no-result" }),
      ],
    } as unknown as Project;
    expect(currentExperimentRows(project)[0]).toMatchObject({ covered: 0, gaps: 1, unknown: 2 });
    expect(currentBlockers(project)).toEqual([blocker]);
  });

  // @feature docs/feature/insight/README.md#first-party-review
  test("history keeps every verdict when an Eval has several Attempts", () => {
    const overview = closeOverview({
      selection: {},
      overview: {
        totals: aggregate(),
        experiments: [experiment("mixed")],
        cells: [
          {
            experimentId: "mixed",
            evalId: "math",
            groupPath: [],
            ...aggregate({ passed: 1, failed: 1 }),
            members: [member(0, "passed", "@M0"), member(1, "failed", "@M1")],
          },
        ],
      },
    } as unknown as Parameters<typeof closeOverview>[0]);
    const [row] = overviewData(overview, ["mixed"]);
    expect(row!.evalRows[0]!.attempts.map(({ locator, verdict }) => [locator, verdict])).toEqual([
      ["@M0", "passed"],
      ["@M1", "failed"],
    ]);
  });

  // @feature docs/feature/insight/README.md#first-party-review
  test("a changed source names its file without digests, and readable values stay", () => {
    expect(
      describeChange({ kind: "changed", selector: "source:evals/greet.eval.ts", from: "32ebc65d11f6", to: "8a01bc65d1f6" }),
    ).toEqual({ text: "changed", selector: "evals/greet.eval.ts" });
    expect(
      describeChange({ kind: "changed", selector: "config:flags", from: "32ebc65d11f6", to: "8a01bc65d1f6" }),
    ).toEqual({ text: "changed", selector: "config:flags" });
    expect(describeChange({ kind: "changed", selector: "candidateVersion", from: "0.20.1", to: "0.21.0" })).toEqual({
      text: "values",
      selector: "candidateVersion",
      from: "0.20.1",
      to: "0.21.0",
    });
  });

  // @feature docs/feature/insight/README.md#first-party-review
  test("an Eval alone in its directory stays in the hierarchy", () => {
    expect(experimentEvalLayout(["a/x", "b/y", "c"])).toEqual([
      { kind: "leaf", evalId: "a/x" },
      { kind: "leaf", evalId: "b/y" },
      { kind: "leaf", evalId: "c" },
    ]);
  });
});

// @feature docs/feature/insight/README.md#first-party-review
test("verdicts left out of the totals are counted by verdict", () => {
  const gap = (verdict: Verdict | undefined) => ({
    state: "gap",
    reason: "outcome-ineligible",
    latestAttempt: verdict === undefined ? null : { locator: "@LATEST", verdict },
  });
  const plannedAttempts = [gap("errored"), { state: "reuse", locator: "@COUNTED" }, gap(undefined), gap("passed"), gap("errored")];
  expect(uncountedVerdicts({ plannedAttempts } as unknown as Project)).toEqual([
    { verdict: "errored", count: 2 },
    { verdict: "passed", count: 1 },
  ]);
});
