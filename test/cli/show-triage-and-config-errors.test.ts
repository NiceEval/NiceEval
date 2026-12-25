import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { invokeCli } from "../integration/fixtures/judge-harness/harness.ts";
import { createRecordProject } from "../integration/fixtures/record-harness/project.ts";

describe("CLI config error surface, verdict diagnosis, and compare triage", () => {
  let cwd: string;
  let brokenConfigDir: string;
  let baseRunId: string;
  let candRunId: string;
  let passBaseRunId: string;
  let passCandRunId: string;
  let crossExpRunId: string;
  let scoredBelowMaxLocator: string;
  let zeroedGateLocator: string;
  let passFailedLocator: string;
  let erroredLocator: string;

  beforeAll(async () => {
    brokenConfigDir = await mkdtemp(join(tmpdir(), "niceeval-broken-config-"));
    await writeFile(
      join(brokenConfigDir, "niceeval.config.ts"),
      `throw new Error("Missing NICEEVAL_HOME; Bearer secret-token-value");\n`,
    );

    cwd = await createRecordProject("niceeval-show-triage-", { held: false });
    await Promise.all([
      writeFile(join(cwd, "phase.txt"), "base"),
      writeFile(
        join(cwd, "experiments", "nightly.ts"),
        `import { readFileSync } from "node:fs";
         import { resolve } from "node:path";
         import { defineExperiment } from "niceeval";
         import adapter from "../adapter.ts";
         const phase = readFileSync(resolve(import.meta.dirname, "../phase.txt"), "utf8").trim();
         export default defineExperiment({
           adapter,
           flags: { phase },
           evals: ["scored-partial", "regress-case", "persistent-fail", "recover-case", "error-case"],
         });`,
      ),
      writeFile(
        join(cwd, "experiments", "candidate.ts"),
        `import { defineExperiment } from "niceeval";
         import adapter from "../adapter.ts";
         export default defineExperiment({
           adapter,
           flags: { phase: "cand" },
           evals: ["scored-partial", "regress-case", "persistent-fail", "recover-case", "error-case"],
         });`,
      ),
      writeFile(
        join(cwd, "evals", "scored-partial.eval.ts"),
        `import { equals } from "niceeval/expect";
         import adapter from "../adapter.ts";
         export default adapter.defineScoreEval({
           test(t) {
             t.check(1, equals(1)).score(2).label("met criterion");
             t.check(t.flags.phase === "cand" ? 1 : 0, equals(1)).score(1).label("optional criterion");
           },
         });`,
      ),
      writeFile(
        join(cwd, "evals", "regress-case.eval.ts"),
        `import { equals } from "niceeval/expect";
         import adapter from "../adapter.ts";
         export default adapter.defineScoreEval({
           test(t) {
             t.check(t.flags.phase === "base", equals(true)).gate().score(1).label("stays healthy");
           },
         });`,
      ),
      writeFile(
        join(cwd, "evals", "persistent-fail.eval.ts"),
        `import { equals } from "niceeval/expect";
         import adapter from "../adapter.ts";
         export default adapter.defineScoreEval({
           test(t) {
             t.check(false, equals(true)).gate().score(1).label("always fails");
           },
         });`,
      ),
      writeFile(
        join(cwd, "evals", "recover-case.eval.ts"),
        `import { equals } from "niceeval/expect";
         import adapter from "../adapter.ts";
         export default adapter.defineScoreEval({
           test(t) {
             t.check(t.flags.phase === "cand", equals(true)).gate().score(1).label("fixed in cand");
           },
         });`,
      ),
      writeFile(
        join(cwd, "experiments", "pass-nightly.ts"),
        `import { readFileSync } from "node:fs";
         import { resolve } from "node:path";
         import { defineExperiment } from "niceeval";
         import adapter from "../adapter.ts";
         const phase = readFileSync(resolve(import.meta.dirname, "../phase.txt"), "utf8").trim();
         export default defineExperiment({
           adapter,
           flags: { phase },
           evals: ["pass-regress", "pass-persistent-fail", "pass-recover", "pass-error"],
         });`,
      ),
      writeFile(
        join(cwd, "evals", "pass-regress.eval.ts"),
        `import { equals } from "niceeval/expect";
         import adapter from "../adapter.ts";
         export default adapter.defineEval({
           test(t) {
             t.check(t.flags.phase === "base", equals(true)).label("stays healthy");
           },
         });`,
      ),
      writeFile(
        join(cwd, "evals", "pass-persistent-fail.eval.ts"),
        `import { equals } from "niceeval/expect";
         import adapter from "../adapter.ts";
         export default adapter.defineEval({
           test(t) {
             t.check(false, equals(true)).label("always fails");
           },
         });`,
      ),
      writeFile(
        join(cwd, "evals", "pass-recover.eval.ts"),
        `import { equals } from "niceeval/expect";
         import adapter from "../adapter.ts";
         export default adapter.defineEval({
           test(t) {
             t.check(t.flags.phase === "cand", equals(true)).label("fixed in cand");
           },
         });`,
      ),
      writeFile(
        join(cwd, "evals", "pass-error.eval.ts"),
        `import { equals } from "niceeval/expect";
         import adapter from "../adapter.ts";
         export default adapter.defineEval({
           test(t) {
             if (t.flags.phase === "cand") throw new Error("upstream service 503");
             t.check(true, equals(true)).label("ok");
           },
         });`,
      ),
      writeFile(
        join(cwd, "evals", "error-case.eval.ts"),
        `import adapter from "../adapter.ts";
         export default adapter.defineScoreEval({
           test(t) {
             if (t.flags.phase === "cand") throw new Error("upstream service 503");
             t.score(1).label("ok");
           },
         });`,
      ),
    ]);

    const runOne = async (experimentId: string, phase: "base" | "cand") => {
      await writeFile(join(cwd, "phase.txt"), phase);
      const res = await invokeCli(cwd, ["exp", experimentId, "--rerun", "all", "--json"]);
      const lines = res.stdout.trim().split("\n").filter(Boolean);
      const last = JSON.parse(lines.at(-1) ?? "{}") as { receipt?: { createdRunIds?: string[] } };
      const runId = last.receipt?.createdRunIds?.[0];
      if (!runId) throw new Error(`Missing runId for ${experimentId}/${phase}: ${res.stderr || res.stdout}`);
      return runId;
    };

    baseRunId = await runOne("nightly", "base");
    candRunId = await runOne("nightly", "cand");
    passBaseRunId = await runOne("pass-nightly", "base");
    passCandRunId = await runOne("pass-nightly", "cand");
    const crossRes = await invokeCli(cwd, ["exp", "candidate", "--rerun", "all", "--json"]);
    const crossLast = JSON.parse(crossRes.stdout.trim().split("\n").filter(Boolean).at(-1) ?? "{}") as {
      receipt?: { createdRunIds?: string[] };
    };
    crossExpRunId = crossLast.receipt?.createdRunIds?.[0] ?? "";
    if (!crossExpRunId) throw new Error(`Missing crossExpRunId: ${crossRes.stderr || crossRes.stdout}`);

    const baseJson = await invokeCli(cwd, ["show", `run:${baseRunId}`, "--json"]);
    const baseDoc = JSON.parse(baseJson.stdout) as {
      run: { plannedAttempts: { evalId: string; publication?: { attemptLocator?: string } }[] };
    };
    scoredBelowMaxLocator = baseDoc.run.plannedAttempts.find((a) => a.evalId === "scored-partial")!.publication!.attemptLocator!;
    zeroedGateLocator = baseDoc.run.plannedAttempts.find((a) => a.evalId === "persistent-fail")!.publication!.attemptLocator!;

    const passCandJson = await invokeCli(cwd, ["show", `run:${passCandRunId}`, "--json"]);
    const passCandDoc = JSON.parse(passCandJson.stdout) as {
      run: { plannedAttempts: { evalId: string; publication?: { attemptLocator?: string } }[] };
    };
    passFailedLocator = passCandDoc.run.plannedAttempts.find((a) => a.evalId === "pass-persistent-fail")!.publication!.attemptLocator!;

    const candJson = await invokeCli(cwd, ["show", `run:${candRunId}`, "--json"]);
    const candDoc = JSON.parse(candJson.stdout) as {
      run: { plannedAttempts: { evalId: string; publication?: { attemptLocator?: string } }[] };
    };
    erroredLocator = candDoc.run.plannedAttempts.find((a) => a.evalId === "error-case")!.publication!.attemptLocator!;
  }, 30_000);

  afterAll(async () => {
    await Promise.all([
      rm(cwd, { recursive: true, force: true }),
      rm(brokenConfigDir, { recursive: true, force: true }),
    ]);
  });

  test("config module load failure surfaces sanitized root cause instead of bare operation name", async () => {
    const result = await invokeCli(brokenConfigDir, ["exp", "list", "--evals"]);
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("Missing NICEEVAL_HOME");
    expect(result.stderr).toContain("Bearer <redacted>");
    expect(result.stderr).not.toContain("secret-token-value");
  });

  test("show run and show attempt distinguish assertion failure, execution error, zeroed gate, and below-max scored", async () => {
    const scoreRunResult = await invokeCli(cwd, ["show", `run:${candRunId}`]);
    expect(scoreRunResult.code).toBe(0);
    expect(scoreRunResult.stdout).toMatch(/Verdicts\s+4 scored; 1 errored \(execution\/env\)/u);

    const passRunResult = await invokeCli(cwd, ["show", `run:${passCandRunId}`]);
    expect(passRunResult.code).toBe(0);
    expect(passRunResult.stdout).toMatch(/Verdicts\s+1 passed; 2 failed \(assertion\); 1 errored \(execution\/env\)/u);

    const scoredResult = await invokeCli(cwd, ["show", scoredBelowMaxLocator]);
    expect(scoredResult.code).toBe(0);
    expect(scoredResult.stdout).toContain("2/3 (complete; scored; below max)");

    const zeroedResult = await invokeCli(cwd, ["show", zeroedGateLocator]);
    expect(zeroedResult.code).toBe(0);
    expect(zeroedResult.stdout).toMatch(/Verdict kind\s+scored \(zeroed by gate\)/u);

    const failedResult = await invokeCli(cwd, ["show", passFailedLocator]);
    expect(failedResult.code).toBe(0);
    expect(failedResult.stdout).toMatch(/Verdict kind\s+assertion failure/u);

    const erroredResult = await invokeCli(cwd, ["show", erroredLocator]);
    expect(erroredResult.code).toBe(0);
    expect(erroredResult.stdout).toMatch(/Verdict kind\s+execution\/environment error \(not a product assertion failure\)/u);
  });

  test("compare renders an upfront eval-level triage table separating regressions, errors, persistent failures, recoveries, and score changes", async () => {
    const passCompare = await invokeCli(cwd, ["compare", `run:${passBaseRunId}`, "--", `run:${passCandRunId}`, "--mode", "paired"]);
    expect(passCompare.code).toBe(0);
    expect(passCompare.stdout).toContain("Triage by eval");
    expect(passCompare.stdout).toContain("Errored (execution/env)");
    expect(passCompare.stdout).toContain("execution-error");
    expect(passCompare.stdout).toContain("pass-error");
    expect(passCompare.stdout).toContain("regressed");
    expect(passCompare.stdout).toContain("pass-regress");
    expect(passCompare.stdout).toContain("persistent-failed");
    expect(passCompare.stdout).toContain("pass-persistent-fail");
    expect(passCompare.stdout).toContain("recovered");
    expect(passCompare.stdout).toContain("pass-recover");

    const scoreCompare = await invokeCli(cwd, ["compare", `run:${baseRunId}`, "--", `run:${candRunId}`, "--mode", "paired"]);
    expect(scoreCompare.code).toBe(0);
    expect(scoreCompare.stdout).toContain("Triage by eval");
    expect(scoreCompare.stdout).toContain("execution-error");
    expect(scoreCompare.stdout).toContain("error-case");
    expect(scoreCompare.stdout).toContain("score-changed");
    expect(scoreCompare.stdout).toContain("scored-partial");
    expect(scoreCompare.stdout).toContain("regress-case");
    expect(scoreCompare.stdout).toContain("recover-case");
    expect(scoreCompare.stdout.indexOf("Triage by eval")).toBeLessThan(scoreCompare.stdout.indexOf("scored-partial · 0"));
  });

  test("show assertions --unmet filters out met assertions and show run --compact renders a single table", async () => {
    const unmetResult = await invokeCli(cwd, ["show", scoredBelowMaxLocator, "assertions", "--unmet"]);
    expect(unmetResult.code).toBe(0);
    expect(unmetResult.stdout).toContain("optional criterion");
    expect(unmetResult.stdout).not.toContain("met criterion");
    expect(unmetResult.stdout).toContain("Omitted 1 met assertions (--unmet)");

    const compactRun = await invokeCli(cwd, ["show", `run:${candRunId}`, "--compact"]);
    expect(compactRun.code).toBe(0);
    expect(compactRun.stdout).toContain("Planned attempts (5)");
    expect(compactRun.stdout).toContain("scored-partial");
    expect(compactRun.stdout).not.toContain("Planned attempt slot-");
  });

  test("compare pairs single-experiment runs across different experimentIds by evalId and ordinal", async () => {
    const result = await invokeCli(cwd, ["compare", `run:${baseRunId}`, "--", `run:${crossExpRunId}`, "--mode", "paired"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(/Paired\s+5/u);
    expect(result.stdout).toContain("Triage by eval");
    expect(result.stdout).toContain("regress-case");
    expect(result.stdout).toContain("error-case");
  });
});
