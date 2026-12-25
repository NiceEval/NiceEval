// One execution can have several gradings. Reading must open the named one and never count both as separate samples.
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { InspectionSuccessDocumentFor } from "niceeval/inspection";
import { invokeCli, planAndRunExperiment, showJsonDocuments, startHttpServer } from "../integration/fixtures/judge-harness/harness.ts";
import { judgeUsageChatResponse } from "../integration/fixtures/inspection-core/judge-http.ts";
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

describe("the Judge cost of an execution with several gradings", () => {
  type Experiment = InspectionSuccessDocumentFor<"experiment.get">["experiment"];
  interface Seen { readonly experiment: Experiment; readonly refs: readonly string[]; readonly text: string }
  let cwd: string;
  let server: Awaited<ReturnType<typeof startHttpServer>>;
  let archiveOnly = "";
  let transmissions = 0;
  const seen = {} as Record<"originalAndRegraded" | "archived" | "sameAgain" | "oneGrading" | "originalDeleted", Seen>;

  beforeAll(async () => {
    server = await startHttpServer((_request, _body, response) => {
      transmissions++;
      response.writeHead(200, { "Content-Type": "application/json" });
      const usage = { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, cost: 0.02 };
      response.end(JSON.stringify(judgeUsageChatResponse(usage, { screenshot: true })));
    });
    cwd = await createRegradeProject(server.baseUrl);
    const run = async (experiment: string) => {
      const { default: config } = await import(/* @vite-ignore */ join(cwd, "niceeval.config.ts"));
      return (await planAndRunExperiment(cwd, experiment, { rerun: "all", config })).receipt!.createdRunIds[0]!;
    };
    const donorRunId = await run("donor");
    const original = await run("base");
    const regraded = await publishRegradedRun(cwd, { sourceRunId: original, donorRunId, judgeCost: 0.03 });
    const again = await publishRegradedRun(cwd, { sourceRunId: regraded, donorRunId, judgeCost: 0.05 });
    const show = async (root: string): Promise<Seen> => {
      const [document] = await showJsonDocuments(root, ["exp:base", "--include-history"]);
      const { experiment, evidence } = document as InspectionSuccessDocumentFor<"experiment.get">;
      return { experiment, refs: evidence.refs, text: (await invokeCli(root, ["show", "exp:base", "--include-history"])).stdout };
    };
    const read = async (...positions: readonly string[]) => {
      await publishRegradedRun(cwd, { positions, evalId: "greeting" });
      return show(cwd);
    };
    seen.originalAndRegraded = await read(original, regraded);
    // Any command that writes results brings the archives up to date, even one that then fails.
    await invokeCli(cwd, ["run", "delete", "no-such-run", "--yes"]);
    archiveOnly = await mkdtemp(join(tmpdir(), "niceeval-regrade-archive-"));
    await cp(join(cwd, ".niceeval", "archive"), join(archiveOnly, ".niceeval", "archive"), { recursive: true });
    seen.archived = await show(archiveOnly);
    seen.sameAgain = await read(original, regraded);
    seen.oneGrading = await read(regraded, regraded);
    // The second regrade was made from this one, so its base grading is gone.
    const users = (await showJsonDocuments(cwd, ["runs", "--include-history"])) as InspectionSuccessDocumentFor<"run.list">[];
    const keep = new Set([donorRunId, original, again]);
    const removed = users.flatMap(({ runs }) => runs.map(({ runId }) => runId)).filter((runId) => !keep.has(runId));
    // Newest first, because a Run stays while another one uses its results.
    for (const runId of [...removed.filter((id) => id !== regraded), regraded]) {
      const deleted = await invokeCli(cwd, ["run", "delete", runId, "--yes"]);
      if (deleted.code !== 0) throw new Error(deleted.stderr);
    }
    seen.originalDeleted = await read(again, again);
  }, 60_000);

  afterAll(async () => {
    await server?.close();
    for (const directory of [cwd, archiveOnly]) if (directory !== "") await rm(directory, { recursive: true, force: true });
  });

  const greeting = ({ experiment }: Seen) =>
    experiment.modelUsage.attempts.find(({ usage }) => usage.totals.providerCosts?.values.length === 1)!;
  const judgeCost = (usage: ReturnType<typeof greeting>["usage"]["judgeUsage"]) =>
    "totals" in usage ? usage.totals.costs.values[0]?.value : usage.reason;
  const facts = (value: Seen) => {
    const { usage, otherGradings = [] } = greeting(value);
    return {
      application: usage.totals.providerCosts?.values[0]?.value,
      judge: [usage.judgeUsage, ...otherGradings.map((grading) => grading.judgeUsage)].map(judgeCost),
      attemptTotal: usage.totalCosts.values[0]?.value,
      experimentTotal: value.experiment.costSummary.totalCosts.values,
    };
  };
  const usd = (value: string) => [expect.objectContaining({ value, currency: "USD" })];

  // @feature docs/feature/inspection/architecture.md
  test("adds what the original grading and the regrade each paid, and the application once", () => {
    expect(transmissions).toBe(1);
    expect(facts(seen.originalAndRegraded)).toEqual({
      application: "0.25", judge: ["0.02", "0.03"], attemptTotal: "0.3", experimentTotal: usd("0.3"),
    });
    const [other] = greeting(seen.originalAndRegraded).otherGradings!;
    expect(seen.originalAndRegraded.refs).toContain(other!.locator);
    expect(seen.originalAndRegraded.text).toContain(`Judge usage of ${other!.locator}`);
  });

  // @feature docs/feature/result-retention/README.md#archive-roundtrip
  test("adds the same costs when only the archives are left", () => {
    const { attempts } = seen.archived.experiment.modelUsage;
    const [attempt] = attempts.filter(({ otherGradings }) => otherGradings !== undefined);
    expect(seen.archived.text).toMatch(/^Reading \d+ archived runs\./u);
    expect(attempt!.usage.totals.costs!.values).toEqual(usd("0.25"));
    expect(attempt!.usage.totalCosts.values).toEqual(usd("0.3"));
    expect(attempt!.otherGradings).toEqual([
      { locator: greeting(seen.originalAndRegraded).otherGradings![0]!.locator, judgeUsage: { state: "unavailable", reason: "not-archived" } },
    ]);
    expect(seen.archived.experiment.costSummary.totalCosts.values).toEqual(usd("0.3"));
  });

  // @feature docs/feature/inspection/architecture.md
  test("counts a grading once when several Runs or positions use it", () => {
    expect(facts(seen.sameAgain)).toEqual(facts(seen.originalAndRegraded));
    expect(facts(seen.oneGrading)).toEqual({
      application: "0.25", judge: ["0.03"], attemptTotal: "0.28", experimentTotal: usd("0.28"),
    });
  });

  // @feature docs/feature/inspection/architecture.md
  test("counts only its own cost for a regrade whose earlier grading was deleted", () => {
    expect(facts(seen.originalDeleted)).toEqual({
      application: "0.25", judge: ["0.05"], attemptTotal: "0.3", experimentTotal: usd("0.3"),
    });
  });
});
