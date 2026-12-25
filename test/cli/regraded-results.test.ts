// One execution can have several gradings. Reading must open the named one and never count both as separate samples.
import { rm } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { InspectionSuccessDocumentFor } from "niceeval/inspection";
import { invokeCli, planAndRunExperiment, showJsonDocuments } from "../integration/fixtures/judge-harness/harness.ts";
import { createRegradeProject, publishRegradedRun } from "../integration/fixtures/regrade/project.ts";

describe("results of a regraded Run", () => {
  let cwd: string;
  let original: string;
  let again: string;
  let regraded: string;
  let carried: string;
  let before: InspectionSuccessDocumentFor<"run.get">;
  const flat = (text: string) => text.replace(/\s+/gu, " ");
  const run = async (experiment: string) =>
    (await planAndRunExperiment(cwd, experiment, { rerun: "all" })).receipt!.createdRunIds[0]!;
  const readRun = async (runId: string) =>
    (await showJsonDocuments(cwd, [`run:${runId}`]))[0] as InspectionSuccessDocumentFor<"run.get">;
  const compare = async (left: string, right: string, ...flags: string[]) =>
    invokeCli(cwd, ["compare", `run:${left}`, "--", `run:${right}`, ...flags]);
  const difference = async (left: string, right: string) =>
    (JSON.parse((await compare(left, right, "--json")).stdout) as InspectionSuccessDocumentFor<"runs.compare">).comparison
      .evalDifference;
  const locatorOf = (document: InspectionSuccessDocumentFor<"run.get">, evalId: string) => {
    const { publication } = document.run.plannedAttempts.find((slot) => slot.evalId === evalId)!;
    if (publication.state !== "published") throw new Error(`${evalId} has no result`);
    return publication.attemptLocator;
  };

  beforeAll(async () => {
    cwd = await createRegradeProject();
    const donor = await run("donor");
    original = await run("base");
    again = await run("base");
    before = await readRun(original);
    regraded = await publishRegradedRun(cwd, { sourceRunId: original, donorRunId: donor });
    carried = await publishRegradedRun(cwd, { carriedFrom: regraded });
  }, 60_000);

  afterAll(() => rm(cwd, { recursive: true, force: true }));

  // @feature docs/feature/replayable-grading/cli.md
  test("a locator with a grading ID opens that grading, and the short one the grading made during the execution", async () => {
    const short = locatorOf(await readRun(original), "billing/refund");
    const graded = locatorOf(await readRun(regraded), "billing/refund");
    expect(graded).toMatch(new RegExp(`^${short}/[0-9A-HJKMNP-TV-Z]{6}$`, "u"));
    // A later Run that reuses the regraded result must not print the locator of the old grading.
    expect(locatorOf(await readRun(carried), "billing/refund")).toBe(graded);
    const verdict = async (locator: string) => {
      const [document] = await showJsonDocuments(cwd, [locator]);
      const { attempt } = document as InspectionSuccessDocumentFor<"attempt.get">;
      return [attempt.locator, attempt.verdict];
    };
    expect(await verdict(short)).toEqual([short, "failed"]);
    expect(await verdict(graded)).toEqual([graded, "passed"]);
    const assertions = await invokeCli(cwd, ["show", graded, "assertions"]);
    expect(assertions.stdout).toContain("Currency is named");
    const missing = await invokeCli(cwd, ["show", `${short}/ZZZZZZ`]);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain(`has no grading ZZZZZZ. Recorded gradings: ${short}, ${graded}.`);
  });

  // @feature docs/feature/replayable-grading/cli.md
  test("regrading leaves the JSON of the original Run unchanged", async () => {
    const withoutCutoff = ({ source, publicationCutoff: _cutoff, ...document }: typeof before) => {
      const { publicationCutoffIdentity, ...rest } = source;
      expect(publicationCutoffIdentity).toMatch(/\S/u);
      return JSON.stringify({ ...document, source: rest });
    };
    expect(withoutCutoff(await readRun(original))).toBe(withoutCutoff(before));
  });

  // @feature docs/feature/inspection/architecture.md#paired-eval-difference
  test("compare lists two gradings of one execution apart and never as a difference", async () => {
    const value = await difference(original, regraded);
    expect(value).toMatchObject({
      metrics: [],
      noPairReason: "same-executions",
      excluded: { sharedAttempts: 2 },
      sameExecution: [
        { evalId: "billing/refund", left: { verdict: "failed" }, right: { verdict: "passed" } },
        { evalId: "greeting", left: { verdict: "passed" }, right: { verdict: "passed" } },
      ],
    });
    const gate = await compare(original, regraded, "--max-drop", "100");
    expect(gate.code).toBe(3);
    expect(gate.stderr).toContain("both sides grade the same executions");
    const text = await compare(original, regraded);
    expect(text.stdout).toContain("Same execution, different grading (2)");
    expect(flat(text.stdout)).toContain(`billing/refund failed ${value.sameExecution[0]!.left.locator} passed`);
    // The same grading on both sides stays a plain shared Attempt.
    expect(await difference(regraded, carried)).toMatchObject({ sameExecution: [], excluded: { sharedAttempts: 2 } });
  });

  // @feature docs/feature/inspection/architecture.md#paired-eval-difference
  test("compare counts other executions but says that the criteria differ", async () => {
    const value = await difference(again, regraded);
    expect(value).toMatchObject({
      metrics: [{ metric: "pass-rate", evalCount: 2, difference: 50 }],
      sameExecution: [],
      criteriaChangedEvalIds: ["billing/refund", "greeting"],
    });
    expect(flat((await compare(again, regraded)).stdout)).toContain("graded with different criteria on the two sides");
    expect(await difference(original, again)).toMatchObject({ criteriaChangedEvalIds: [] });
  });

  // @feature docs/feature/replayable-grading/cli.md
  test("a regraded Attempt names its earlier grading, the changed Assertions and the other gradings", async () => {
    const attemptOf = async (locator: string) =>
      ((await showJsonDocuments(cwd, [locator]))[0] as InspectionSuccessDocumentFor<"attempt.get">).attempt;
    const short = locatorOf(await readRun(original), "billing/refund");
    const graded = locatorOf(await readRun(regraded), "billing/refund");
    const later = await attemptOf(graded);
    expect(later.grading).toMatchObject({ runId: regraded, cause: "replayed" });
    // The unlabelled check only got another limit, so it is the same Assertion with the same result.
    expect(later.gradingChange).toMatchObject({
      base: short,
      verdict: { from: "failed", to: "passed" },
      assertions: [
        { title: "Refund amount is correct", change: "changed", from: { result: "failed" }, to: { result: "passed" } },
        { title: "Currency is named", change: "added", from: null, to: { result: "passed" } },
      ],
    });
    expect(later.otherGradings).toMatchObject([{ locator: short, runId: original, cause: "executed", verdict: "failed" }]);
    const first = await attemptOf(short);
    expect(first).toMatchObject({ grading: { cause: "executed", baseGradingId: null }, gradingChange: null });
    expect(first.otherGradings).toMatchObject([{ locator: graded, runId: regraded, cause: "replayed", verdict: "passed" }]);
    const text = flat((await invokeCli(cwd, ["show", graded])).stdout);
    expect(text).toContain("Verdict passed (was failed)");
    expect(text).toContain(`regraded in run:${regraded} by replaying the recorded execution`);
    expect(text).toContain("Refund amount is correct failed -> passed");
    const unchanged = locatorOf(await readRun(regraded), "greeting");
    expect((await invokeCli(cwd, ["show", unchanged])).stdout).not.toContain("(was ");
  });

  // @feature docs/feature/replayable-grading/cli.md
  test("a Run marks its regraded results and names the verdict they replaced", async () => {
    const slot = ({ run: { plannedAttempts } }: typeof before) => plannedAttempts.find(({ evalId }) => evalId === "billing/refund")!;
    const short = locatorOf(await readRun(original), "billing/refund");
    const value = slot(await readRun(regraded));
    expect(value).toMatchObject({
      state: "regraded",
      publication: { action: "regraded", originRunId: original },
      replacedGrading: { locator: short, verdict: "failed" },
    });
    expect(value.publication).toMatchObject({ attemptLocator: `${short}/${(value.publication as { gradingId: string }).gradingId}` });
    const reused = slot(await readRun(carried));
    expect(reused.state).toBe("carried");
    expect(reused.replacedGrading).toBeUndefined();
    const text = flat((await invokeCli(cwd, ["show", `run:${regraded}`])).stdout);
    expect(text).toContain("Verdict passed (was failed)");
  });

  // Nested so that its Runs are written after the tests above, which list every grading.
  describe("with a second regrade in a Run that is still active", () => {
    let middle: string;
    let graded: string;
    let earlier: string;
    const read = async () => flat((await invokeCli(cwd, ["show", graded])).stdout);

    beforeAll(async () => {
      const donorRunId = await run("donor");
      middle = await publishRegradedRun(cwd, { sourceRunId: again, donorRunId });
      const active = await publishRegradedRun(cwd, { sourceRunId: middle, donorRunId, cause: "judge-only", open: true });
      graded = locatorOf(await readRun(active), "billing/refund");
      earlier = locatorOf(await readRun(middle), "billing/refund");
    }, 60_000);

    // @feature docs/feature/replayable-grading/cli.md
    test("the new grading opens before its Run finishes", async () => {
      const text = await read();
      expect(text).toContain("by asking the Judge again");
      expect(text).toContain(`Compared with ${earlier}`);
      expect(text).toContain("Changed assertions (0)");
    });

    describe("and whose earlier grading was deleted", () => {
      beforeAll(async () => {
        const deleted = await invokeCli(cwd, ["run", "delete", middle, "--yes"]);
        expect(deleted.code, deleted.stderr).toBe(0);
      });

      // @feature docs/feature/replayable-grading/cli.md
      test("still opens and names no change", async () => {
        const text = await read();
        expect(text).toContain("Compared with deleted grading");
        expect(text).not.toContain("Changed assertions");
      });
    });
  });
});
