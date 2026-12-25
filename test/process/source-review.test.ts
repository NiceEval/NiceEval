// 跨进程保证：文件与锁——独立 CLI 进程之间确认摘要可重用，预览后文件改变时旧摘要必须失效且不发布 Run
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { execa } from "execa";
import { expect, test } from "vitest";
import { Effect, Result } from "effect";
import { experimentHost } from "niceeval/experiment/host";
import { runHost } from "niceeval/run/host";
import { runCliInProcess } from "../../packages/niceeval/src/cli/in-process.ts";

const cli = fileURLToPath(new URL("../../packages/niceeval/bin/niceeval.js", import.meta.url));

function runCli(cwd: string, argv: string[]) {
  return execa(process.execPath, [...process.execArgv, cli, ...argv], { cwd, reject: false });
}

async function runShowInProcess(cwd: string) {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const exitCode = await runCliInProcess({
    cwd,
    argv: ["show"],
    env: { NO_COLOR: "1" },
    stdin: Readable.from([]),
    stdout,
    stderr,
  });
  return {
    exitCode,
    stdout: stdout.read()?.toString() ?? "",
    stderr: stderr.read()?.toString() ?? "",
  };
}

// @feature docs/feature/experiments/README.md#exact-adoption
// @feature docs/feature/inspection/README.md#latest-recorded-results
test.each(["run", "locator"])("source review binds the selected %s and survives a carried reference", async (scope) => {
  const cwd = await mkdtemp(join(await realpath(tmpdir()), "niceeval-source-review-"));
  try {
    await Promise.all(["evals", "experiments"].map((dir) => mkdir(join(cwd, dir))));
    const helper = join(cwd, "support.ts");
    const exp = join(cwd, "experiments", "read.ts");
    const declaration = `import { defineExperiment } from "niceeval";
      import { defineAgent, completeEvidenceCoverage } from "niceeval/adapter";
      const adapter = defineAgent({ name: "reader", evidenceCoverage: completeEvidenceCoverage,
        send: async () => ({ status: "completed", events: [] }) });
      export default defineExperiment({ adapter, evals: "*", async before() {}, async after() {} });`;
    await writeFile(join(cwd, "niceeval.config.ts"), "export default {};");
    await writeFile(join(cwd, "package.json"), JSON.stringify({ type: "module" }));
    await writeFile(exp, declaration);
    await writeFile(helper, "export const points = 7;");
    await writeFile(join(cwd, "evals", "one.eval.ts"), `import { defineScoreEval } from "niceeval";
      import { points } from "../support.ts";
      export default defineScoreEval({ test(t) { t.score(points); } });`);
    const plan = await Effect.runPromise(experimentHost.invocation.plan({ cwd, experimentSelector: "read", config: {} }));
    if (plan.status !== "ready") throw new Error("Missing plan");
    const execution = await Effect.runPromise(experimentHost.invocation.run({ plan: plan.plan }));
    const runId = execution.receipt.createdRunIds[0]!;
    const origin = (await Effect.runPromise(runHost.get({ cwd, runId }))).run.slots[0]!.publication;
    if (origin.state !== "published") throw new Error("Missing Attempt");
    const locator = origin.attemptLocator;
    const selection = scope === "run" ? ["--run", runId] : [locator];
    const preview = async () => {
      const result = await runCli(cwd, ["exp", "accept", ...selection, "--dry"]);
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stdout).toContain("support.ts");
      const key = /--confirm-source ([a-f0-9]{64})/u.exec(result.stdout)?.[1];
      if (!key) throw new Error(result.stdout);
      return key;
    };
    const current = async () => {
      const result = await Effect.runPromise(experimentHost.invocation.plan({ cwd, experimentSelector: "read", config: {}, preview: true }));
      if (result.status !== "ready" || !result.dry) throw new Error("Missing preview");
      const slot = result.dry.slots[0]!;
      if (slot.state === "gap") return slot;
      expect(slot.source.originRunId).toBe(runId);
      const source = (await Effect.runPromise(runHost.get({cwd, runId: slot.source.sourceRunId}))).run.slots[0]!.publication;
      return { state: slot.state, source };
    };
    await writeFile(join(cwd, "unrelated.ts"), "export const toc = true;");
    expect(await current()).toMatchObject({ state: "reuse", source: { attemptLocator: locator } });
    await writeFile(helper, "const value = 7; export { value as points };");
    expect(await current()).toMatchObject({ state: "gap", reason: "grading-identity-mismatch" });
    const key = await preview();
    const request = { cwd, config: {}, runId };
    const locators = { cwd, config: {}, locators: [locator] };
    const preflight = () => scope === "run" ? experimentHost.acceptRun.plan(request) : experimentHost.planAccept(locators);
    const apply = (confirmSource?: string) => scope === "run" ? experimentHost.acceptRun.apply({...request, confirmSource}) : experimentHost.accept({...locators, confirmSource});
    expect(Result.isFailure(await Effect.runPromise(Effect.result(apply())))).toBe(true);
    await writeFile(helper, "const score = 7; export { score as points };");
    expect((await runCli(cwd, ["exp", "accept", ...selection, "--confirm-source", key])).exitCode).not.toBe(0);
    const reviewed = (await Effect.runPromise(preflight())).sourceConfirmation!;
    expect(reviewed).toMatch(/^[a-f0-9]{64}$/u);
    expect(reviewed).not.toBe(key);
    await writeFile(exp, declaration.replace('evals: "*"', 'evals: "*", flags: { alpha: "new" }'));
    expect(Result.isFailure(await Effect.runPromise(Effect.result(preflight())))).toBe(true);
    await writeFile(exp, declaration);
    const list = await Effect.runPromise(runHost.list({ cwd }));
    expect(list.runs).toMatchObject([{ runId }]);
    const result = await runCli(cwd, ["exp", "accept", ...selection, "--confirm-source", reviewed]);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(await current()).toMatchObject({ state: "reuse", source: { action: "accepted", attemptLocator: locator } });
    const shownAfterAccept = await runShowInProcess(cwd);
    expect(shownAfterAccept.exitCode, shownAfterAccept.stderr).toBe(0);
    expect(shownAfterAccept.stdout).toContain("Source-reviewed");
    expect(shownAfterAccept.stdout).toContain("1 source-reviewed");
    const carry = await Effect.runPromise(experimentHost.invocation.plan({ cwd, experimentSelector: "read", config: {} }));
    if (carry.status !== "ready") throw new Error("Missing carry plan");
    await Effect.runPromise(experimentHost.invocation.run({ plan: carry.plan }));
    expect(await current()).toMatchObject({ state: "reuse", source: { action: "carried", attemptLocator: locator } });
    const shownAfterCarry = await runShowInProcess(cwd);
    expect(shownAfterCarry.exitCode, shownAfterCarry.stderr).toBe(0);
    expect(shownAfterCarry.stdout).toContain("Source-reviewed");
    await writeFile(helper, "export const points = 8;");
    expect(await current()).toMatchObject({ state: "gap", reason: "grading-identity-mismatch" });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}, 30000);
