import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { Effect } from "effect";
import { experimentHost } from "niceeval/experiment/host";
import { decodeInspectionDocument } from "niceeval/inspection";
import { runHost } from "niceeval/run/host";
import { runCliInProcess } from "../../packages/niceeval/src/cli/in-process.ts";

const QUESTIONS = Array.from({ length: 8 }, (_, index) => `question-${index + 1}`);

async function runCli(cwd: string, argv: readonly string[]) {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  stdout.on("data", (chunk: Buffer) => out.push(chunk));
  stderr.on("data", (chunk: Buffer) => err.push(chunk));
  const code = await runCliInProcess({
    argv: [...argv],
    cwd,
    env: { NO_COLOR: "1" },
    stdin: Readable.from([]),
    stdout,
    stderr,
  });
  return { code, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") };
}

function decode(stdout: string) {
  const decoded = decodeInspectionDocument(JSON.parse(stdout.trim().split("\n")[0]!));
  if (!decoded.success) throw new Error(decoded.reason);
  return decoded.value;
}

async function comparison(cwd: string, ...argv: readonly string[]) {
  const result = await runCli(cwd, ["compare", ...argv, "--json"]);
  expect(result.code, result.stderr).toBe(0);
  const document = decode(result.stdout);
  if (document.outcome !== "success" || document.operation !== "runs.compare") throw new Error("Expected compare");
  return document.comparison;
}

async function runExperiment(cwd: string, experimentSelector: string) {
  const planned = await Effect.runPromise(
    experimentHost.invocation.plan({
      cwd,
      experimentSelector,
      config: { maxConcurrency: 4 },
      overrides: { rerun: "all" },
    }),
  );
  if (planned.status !== "ready") throw new Error(JSON.stringify(planned));
  return (await Effect.runPromise(experimentHost.invocation.run({ plan: planned.plan }))).receipt.createdRunIds[0]!;
}

describe("compare evidence and failed Attempt causes", () => {
  let cwd: string;
  const runs: Record<string, string> = {};
  let failedLocator: string;

  beforeAll(async () => {
    cwd = await mkdtemp(join(await realpath(tmpdir()), "niceeval-compare-evidence-"));
    await Promise.all(["evals", "experiments"].map((dir) => mkdir(join(cwd, dir))));
    const experiment = (evals: readonly string[], variant: string, attempts = 2) => `
      import { defineExperiment } from "niceeval";
      import { agent } from "../agent.ts";
      export default defineExperiment({ adapter: agent, evals: ${JSON.stringify(evals)}, attempts: ${attempts}, earlyExit: ${variant === "early"}, flags: { variant: "${variant}" } });`;
    await Promise.all([
      writeFile(join(cwd, "package.json"), '{"type":"module"}'),
      writeFile(join(cwd, "niceeval.config.ts"), "export default { maxConcurrency: 4 };\n"),
      writeFile(
        join(cwd, "agent.ts"),
        `import { completeEvidenceCoverage, defineAgent } from "niceeval/adapter";
         export const agent = defineAgent({ name: "direct", evidenceCoverage: completeEvidenceCoverage,
           send: async () => ({ status: "completed", events: [] }) });`,
      ),
      ...QUESTIONS.map((id, index) =>
        writeFile(
          join(cwd, "evals", `${id}.eval.ts`),
          `import { defineEval } from "niceeval"; import { equals } from "niceeval/expect";
           export default defineEval({ test(t) {
             if (t.flags.variant === "broken" && ${index} < 2) throw new Error("fixture unavailable");
             t.check(t.flags.variant === "worse" ? "wrong" : "right", equals("right")).gate().label("answer");
           } });`,
        ),
      ),
      writeFile(
        join(cwd, "evals", "points.eval.ts"),
        `import { defineScoreEval } from "niceeval"; import { equals } from "niceeval/expect";
         export default defineScoreEval({ test(t) {
           t.check(true, equals(true)).score(1).label("first");
           if (t.flags.variant !== "base") return;
           t.check(true, equals(true)).score(3).label("second");
         } });`,
      ),
      writeFile(
        join(cwd, "evals", "causes.eval.ts"),
        `import { defineEval } from "niceeval"; import { atLeast, equals, includes, satisfies } from "niceeval/expect";
         export default defineEval({ test(t) {
           t.check("ready", equals("ready")).gate().label("passes");
           t.check("wrong answer", equals("right answer")).gate().label("equality");
           t.check("wrong answer", includes("right")).gate().label("inclusion");
           t.check(2, atLeast(5)).gate().label("number");
           t.check(2, satisfies("is even and large", (value: number) => value > 5)).gate().label("predicate");
         } });`,
      ),
      writeFile(join(cwd, "experiments", "base.ts"), experiment(QUESTIONS, "base")),
      writeFile(join(cwd, "experiments", "same.ts"), experiment(QUESTIONS, "same")),
      writeFile(join(cwd, "experiments", "early.ts"), experiment(QUESTIONS, "early", 3)),
      writeFile(join(cwd, "experiments", "worse.ts"), experiment(QUESTIONS, "worse")),
      writeFile(join(cwd, "experiments", "broken.ts"), experiment(QUESTIONS.slice(0, 6), "broken")),
      writeFile(join(cwd, "experiments", "points-base.ts"), experiment(["points"], "base", 1)),
      writeFile(join(cwd, "experiments", "points-next.ts"), experiment(["points"], "next", 1)),
      writeFile(join(cwd, "experiments", "causes.ts"), experiment(["causes"], "base", 1)),
      writeFile(join(cwd, "experiments", "never-run.ts"), experiment(["causes"], "never", 1)),
    ]);
    for (const id of ["base", "same", "early", "worse", "broken", "points-base", "points-next", "causes"])
      runs[id] = await runExperiment(cwd, id);
    const detail = await Effect.runPromise(runHost.get({ cwd, runId: runs.causes! }));
    const publication = detail.run.slots[0]!.publication;
    if (publication.state !== "published") throw new Error("Expected a published Attempt");
    failedLocator = publication.attemptLocator;
  }, 120_000);

  afterAll(async () => {
    if (cwd !== undefined) await rm(cwd, { recursive: true, force: true });
  });

  // @feature docs/feature/inspection/README.md#comparison-evidence
  test("compares Evals as the unit and never claims certainty from equal samples", async () => {
    const same = await comparison(cwd, runs.base!, "--", runs.same!);
    expect(same.evalDifference?.metrics).toMatchObject([
      {
        metric: "pass-rate",
        evalCount: 8,
        samplesPerEval: { left: { min: 2, max: 2 }, right: { min: 2, max: 2 } },
        difference: 0,
        conclusion: "inconclusive",
      },
    ]);
    const { lower, upper } = same.evalDifference!.metrics[0]!.interval;
    expect(lower).toBeLessThan(-5);
    expect(upper).toBeGreaterThan(5);

    const worse = await comparison(cwd, runs.base!, "--", runs.worse!);
    expect(worse.evalDifference?.metrics).toMatchObject([{ difference: -100, conclusion: "worse" }]);
    const better = await comparison(cwd, runs.worse!, "--", runs.base!);
    expect(better.evalDifference?.metrics).toMatchObject([{ difference: 100, conclusion: "better" }]);
    expect(better.gate).toBeNull();
  });

  // @feature docs/feature/inspection/README.md#comparison-evidence
  test("counts errored, missing and shared Attempts apart from failures", async () => {
    const broken = await comparison(cwd, runs.base!, "--", runs.broken!);
    expect(broken.evalDifference).toMatchObject({
      metrics: [{ evalCount: 4, difference: 0 }],
      excluded: {
        left: { errored: 0, skipped: 0, missing: 0 },
        right: { errored: 4, skipped: 0, missing: 0 },
        sharedAttempts: 0,
        evalsWithoutPair: 4,
      },
    });
    const self = await comparison(cwd, runs.base!, "--", runs.base!);
    expect(self.evalDifference).toMatchObject({ metrics: [], excluded: { sharedAttempts: 16, evalsWithoutPair: 8 } });
    const text = await runCli(cwd, ["compare", runs.base!, "--", runs.base!]);
    expect(text.stdout).toContain("insufficient evidence: no Eval has usable samples on both sides");
  });

  // @feature docs/feature/inspection/README.md#comparison-evidence
  test("scores a stopped Attempt against the full points of its Eval", async () => {
    const points = await comparison(cwd, "exp:points-base", "--", "exp:points-next");
    expect(points.evalDifference?.metrics).toMatchObject([{ metric: "score", evalCount: 1, conclusion: "inconclusive" }]);
    expect(points.evalDifference?.evals).toMatchObject([{ evalId: "points", possible: 4, leftMean: 4, rightMean: 1, difference: -3 }]);
  });

  // @feature docs/feature/inspection/README.md#comparison-evidence
  test("--max-drop separates a safe candidate, a regression and insufficient evidence", async () => {
    const cases = [
      { right: "same", maxDrop: "20", code: 0, outcome: "passed", complete: true },
      { right: "same", maxDrop: "10", code: 3, outcome: "inconclusive", complete: true },
      { right: "worse", maxDrop: "20", code: 1, outcome: "regressed", complete: true },
      // Early exit leaves planned positions without an Attempt on purpose.
      { right: "early", maxDrop: "40", code: 0, outcome: "passed", complete: true },
      // A crashing candidate is not a safe one, however large the allowed drop.
      { right: "broken", maxDrop: "100", code: 3, outcome: "inconclusive", complete: false },
      // Every Attempt is shared, so there is nothing to compare; even a full drop allowance cannot pass.
      { right: "base", maxDrop: "100", code: 3, outcome: "inconclusive", complete: false },
    ];
    for (const { right, maxDrop, code, ...gate } of cases) {
      const argv = ["compare", runs.base!, "--", runs[right]!, "--max-drop", maxDrop, "--json"];
      const result = await runCli(cwd, argv);
      expect(result.code, `${right} ${maxDrop} ${result.stderr}`).toBe(code);
      const document = decode(result.stdout);
      if (document.outcome !== "success" || document.operation !== "runs.compare") throw new Error("Expected compare");
      expect(document.comparison.gate).toMatchObject({ ...gate, maxDrop: Number(maxDrop) });
    }
  });

  // @feature docs/feature/inspection/README.md#comparison-evidence
  test("--max-drop text says what evidence is missing and lists changed Evals", async () => {
    const flat = (text: string) => text.replace(/\s+/gu, " ");
    const weak = await runCli(cwd, ["compare", runs.base!, "--", runs.same!, "--max-drop", "10"]);
    expect(weak.code).toBe(3);
    expect(flat(weak.stdout)).toMatch(/insufficient evidence: .* about \d+ samples per Eval or \d+ Evals would settle it/u);
    expect(flat(weak.stdout)).toContain("Changed 0 Unchanged 8;");
    expect(weak.stderr).toContain("Drop gate undecided: Pass rate insufficient evidence");

    const worse = await runCli(cwd, ["compare", runs.base!, "--", runs.worse!, "--max-drop", "5"]);
    expect(worse.code).toBe(1);
    expect(worse.stderr).toContain("Drop gate failed: Pass rate regressed");
    for (const id of QUESTIONS) expect(worse.stdout).toContain(id);
    expect(worse.stdout).toContain("-100.0");
    expect(worse.stdout).toContain(`-- run:${runs.worse} --max-drop 5 --json`);
  });

  // @feature docs/feature/inspection/README.md#comparison-evidence
  test("--max-drop text marks a passing comparison that left results out", async () => {
    const flat = (text: string) => text.replace(/\s+/gu, " ");
    const recovered = await runCli(cwd, ["compare", runs.broken!, "--", runs.base!, "--max-drop", "100"]);
    expect(recovered.code, recovered.stderr).toBe(0);
    expect(flat(recovered.stdout)).toContain("incomplete: some Attempts or Evals were not compared");
    expect(recovered.stdout).toContain("2 errored");
  });

  // @feature docs/feature/inspection/README.md#comparison-evidence
  test("--max-drop text counts what the candidate did not deliver", async () => {
    const broken = await runCli(cwd, ["compare", runs.base!, "--", runs.broken!, "--max-drop", "100"]);
    expect(broken.code).toBe(3);
    expect(broken.stderr).toContain("the candidate has no usable result for 4 Evals");
    expect(broken.stderr).toContain("4 errored");
    expect(broken.stderr).toContain("question-1, question-2, question-7, question-8");
  });

  // @feature docs/feature/inspection/README.md#comparison-evidence
  test("compare rejects invalid drops and the removed options", async () => {
    for (const flags of [["--max-drop", "abc"], ["--max-drop=-1"], ["--max-regressions", "0"], ["--mode", "exact"]]) {
      const result = await runCli(cwd, ["compare", runs.base!, "--", runs.same!, ...flags]);
      expect(result.code, flags.join(" ")).toBe(1);
      expect(result.stdout).toBe("");
    }
  });

  // @feature docs/feature/inspection/README.md#exact-read-and-comparison
  test("compare exp:<id> reads the Runs that show exp:<id> selects", async () => {
    const byExperiment = await comparison(cwd, "exp:base", "--", "exp:worse");
    const byRun = await comparison(cwd, `run:${runs.base}`, "--", runs.worse!);
    expect(byExperiment).toEqual({
      ...byRun,
      left: { ...byRun.left, experimentIds: ["base"] },
      right: { ...byRun.right, experimentIds: ["worse"] },
    });
  });

  // @feature docs/feature/inspection/README.md#exact-read-and-comparison
  test("compare mixes a Run and an Experiment", async () => {
    const byRun = await comparison(cwd, runs.base!, "--", runs.worse!);
    const mixed = await comparison(cwd, runs.base!, "--", "exp:worse");
    expect(mixed.evalDifference).toEqual(byRun.evalDifference);
  });

  // @feature docs/feature/inspection/README.md#exact-read-and-comparison
  test("compare prints the Runs behind each Experiment", async () => {
    const text = await runCli(cwd, ["compare", "exp:base", "--", "exp:worse"]);
    expect(text.stdout).toContain(`run:${runs.base}`);
    expect(text.stdout).toContain(`run:${runs.worse}`);
    expect(text.stdout).toContain("niceeval compare exp:base -- exp:worse --json");
    expect(text.stdout).toContain("candidate is worse");

    const shown = await runCli(cwd, ["show", "exp:base", "--json"]);
    const document = decode(shown.stdout);
    if (document.outcome !== "success" || document.operation !== "experiment.get") throw new Error("Expected show");
    expect(document.selection.selectedRunIds).toEqual([runs.base]);
  });

  // @feature docs/feature/inspection/README.md#exact-read-and-comparison
  test("compare names an Experiment without usable results", async () => {
    for (const id of ["never-run", "absent"]) {
      const text = await runCli(cwd, ["compare", "exp:base", "--", `exp:${id}`]);
      expect(text.code).not.toBe(0);
      expect(text.stdout).toBe("");
      expect(text.stderr).toContain(id);
    }
  });

  // @feature docs/feature/inspection/README.md#exact-read-and-comparison
  test("compare --json names an Experiment without usable results", async () => {
    const json = await runCli(cwd, ["compare", "exp:base", "--", "exp:never-run", "--json"]);
    expect(json.code).not.toBe(0);
    expect(decode(json.stdout)).toMatchObject({
      outcome: "failure",
      failure: { code: "inspection-selection-missing", reason: expect.stringContaining("exp:never-run") },
    });
  });

  // @feature docs/feature/inspection/README.md#exact-read-and-comparison
  test("compare exp:<id> drops results that the current Eval no longer supports", async () => {
    const path = join(cwd, "evals", "points.eval.ts");
    const source = await readFile(path, "utf8");
    try {
      await writeFile(path, source.replace("score(3)", "score(4)"));
      const current = await runCli(cwd, ["compare", "exp:points-base", "--", "exp:points-next"]);
      expect(current.code).not.toBe(0);
      expect(current.stderr).toContain("exp:points-base has no usable results");
      const recorded = await comparison(cwd, runs["points-base"]!, "--", runs["points-next"]!);
      expect(recorded.evalDifference?.metrics).toHaveLength(1);
    } finally {
      await writeFile(path, source);
    }
  });

  // @feature docs/feature/inspection/README.md#verdict-causes
  test("a failed Attempt opens with its failed gates, operands and evidence commands", async () => {
    const json = await runCli(cwd, ["show", failedLocator, "--json"]);
    const document = decode(json.stdout);
    if (document.outcome !== "success" || document.operation !== "attempt.get") throw new Error("Expected Attempt");
    expect(document.attempt.verdict).toBe("failed");
    const causes = document.attempt.failedGates!;
    expect(causes).toMatchObject({ total: 4, omittedCount: 0 });
    expect(causes.items.map((item) => item.label)).toEqual(["equality", "inclusion", "number", "predicate"]);
    expect(causes.items).toMatchObject([
      { expected: '"right answer"', actual: '"wrong answer"' },
      { expected: expect.stringContaining("right") },
      { expected: "at-least 5", actual: "2" },
      { expected: expect.stringContaining("is even and large") },
    ]);

    const text = (await runCli(cwd, ["show", failedLocator])).stdout;
    const cost = text.search(/Total costs|Known subtotal/u);
    expect(cost).toBeGreaterThan(0);
    for (const fragment of ["equality", '"right answer"', '"wrong answer"', `niceeval show ${failedLocator} ${causes.items[0]!.entryId} --full`]) {
      expect(text.indexOf(fragment), fragment).toBeGreaterThanOrEqual(0);
      expect(text.indexOf(fragment), fragment).toBeLessThan(cost);
    }
    expect(text.slice(0, cost)).not.toContain("passes");
  });
});
