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
});
