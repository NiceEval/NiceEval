// 跨进程保证：进程终止与信号——真实 CLI 因存储传输失败退出后，stderr 中的恢复命令能在新进程里收口 Run
import { copyFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execa } from "execa";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createRecordProject, openGate, waitForGate } from "../integration/fixtures/record-harness/project.ts";

const cli = fileURLToPath(new URL("../../packages/niceeval/bin/niceeval.js", import.meta.url));
const directories: string[] = [];
afterAll(() => Promise.all(directories.map((path) => rm(path, { recursive: true, force: true }))));

/** Fails one message to the storage worker, before it leaves the CLI. `nth` counts messages of that kind. */
const failing = (operation: string, nth = 1) =>
  `data:text/javascript,${encodeURIComponent(`
    import { Worker } from "node:worker_threads";
    const { postMessage } = Worker.prototype;
    let seen = 0;
    Worker.prototype.postMessage = function (message, ...rest) {
      if ([message?.operation, message?.command?._tag].includes(${JSON.stringify(operation)}) && ++seen === ${nth})
        throw Object.assign(new Error("fixture transport EIO"), { code: "EIO" });
      return Reflect.apply(postMessage, this, [message, ...rest]);
    };
  `)}`;

const niceeval = (cwd: string, args: readonly string[], preload: readonly string[] = []) =>
  execa(process.execPath, [...process.execArgv, ...preload.flatMap((url) => ["--import", url]), cli, ...args], {
    cwd,
    env: { NO_COLOR: "1" },
    reject: false,
  });

async function runWithFault(operation: string, { nth = 1, experiments = ["runs"] } = {}) {
  const cwd = await createRecordProject("niceeval-storage-failure-", { held: false });
  directories.push(cwd);
  for (const name of experiments.slice(1))
    await copyFile(join(cwd, "experiments/runs.ts"), join(cwd, `experiments/${name}.ts`));
  const failed = await niceeval(cwd, ["exp", "--json"], [failing(operation, nth)]);
  const commands = [...failed.stderr.matchAll(/niceeval (run recover ([0-9a-f-]{36}) --yes)/gu)];
  const recovered = [];
  for (const [, command] of commands) recovered.push(await niceeval(cwd, command!.split(" ")));
  const { runs } = JSON.parse((await niceeval(cwd, ["run", "list", "--json"])).stdout);
  return { failed, recovered, runs, recoverable: commands.map((match) => match[2]) };
}
type Outcome = Awaited<ReturnType<typeof runWithFault>>;

describe.each(["seal-attempt", "seal-grading", "run-publish-execution", "run-close", "invocation-close"])(
  "a storage transport that fails at %s",
  (operation) => {
    let outcome: Outcome;
    beforeAll(async () => {
      outcome = await runWithFault(operation);
    }, 60_000);

    // @feature docs/feature/run/architecture/lifecycle.md#storage-failure
    test("names the reason, the operation and the Run", () => {
      const { failed, runs } = outcome;
      expect(failed.exitCode).toBe(1);
      expect(failed.stderr).toContain("fixture transport EIO");
      expect(failed.stderr).toContain(`operation: ${operation}`);
      expect(runs).toHaveLength(1);
      expect(failed.stderr).toContain(runs[0].runId);
    });

    // @feature docs/feature/run/architecture/lifecycle.md#storage-failure
    test("gives a command that closes the Run", () => {
      const { recovered, recoverable, runs } = outcome;
      expect(recoverable).toEqual([runs[0].runId]);
      expect(recovered.map(({ exitCode, stderr }) => [exitCode, stderr])).toEqual([[0, ""]]);
      expect(runs[0].state).toBe(operation === "invocation-close" ? "completed" : "interrupted");
    });
  },
);

describe.each(["admit-grading", "seal-grading", "run-publish-regrade"])(
  "a storage transport that fails at %s while an earlier result is graded again",
  (operation) => {
    let failed: Awaited<ReturnType<typeof niceeval>>;
    let recovered: typeof failed;
    let retried: typeof failed;
    let runs: { runId: string; state: string }[];
    beforeAll(async () => {
      const cwd = await createRecordProject("niceeval-storage-regrade-", { held: false });
      directories.push(cwd);
      const entry = join(cwd, "evals/first.eval.ts");
      const writeEval = (expected: string) =>
        writeFile(
          entry,
          `import { defineEval } from "niceeval";
import { equals } from "niceeval/expect";
export default defineEval({ async test(t) {
  const turn = await t.send("go");
  t.check(turn.reply === ${JSON.stringify(expected)}, equals(${expected === "did go"}));
} });`,
        );
      await writeFile(
        join(cwd, "adapter.ts"),
        `import { completeEvidenceCoverage, defineAgent } from "niceeval/adapter";
export default defineAgent({ name: "scripted", behaviorRevision: "1", evidenceCoverage: completeEvidenceCoverage,
  send: async () => ({ status: "completed", events: [{ type: "message", role: "assistant", text: "did go" }] }) });`,
      );
      await rm(join(cwd, "evals/held.eval.ts"));
      await writeEval("did go");
      const first = await niceeval(cwd, ["exp"]);
      if (first.exitCode !== 0) throw new Error(first.stdout + first.stderr);
      await writeEval("did nothing");
      failed = await niceeval(cwd, ["exp", "--regrade", "only", "--json"], [failing(operation)]);
      const command = /niceeval (run recover [0-9a-f-]{36} --yes)/u.exec(failed.stderr)?.[1] ?? "run recover none --yes";
      recovered = await niceeval(cwd, command.split(" "));
      runs = JSON.parse((await niceeval(cwd, ["run", "list", "--json"])).stdout).runs;
      retried = await niceeval(cwd, ["exp", "--regrade", "only"]);
    }, 60_000);

    // @feature docs/feature/run/architecture/lifecycle.md#storage-failure
    test("names the reason, the operation and a command that closes the Run", () => {
      expect(failed.exitCode).toBe(1);
      expect(failed.stderr).toContain("fixture transport EIO");
      expect(failed.stderr).toContain(`operation: ${operation}`);
      expect([recovered.exitCode, recovered.stderr]).toEqual([0, ""]);
      expect(runs.map(({ state }) => state).sort()).toEqual(["completed", "interrupted"]);
    });

    // @feature docs/feature/replayable-grading/README.md#regrade-no-agent
    test("leaves the earlier execution available for the next regrade", () => {
      expect(retried.exitCode, retried.stdout + retried.stderr).toBe(0);
      expect(retried.stdout).toContain("1 passed");
    });
  },
);

describe("a storage failure while only some of the Runs are closed", () => {
  let outcome: Outcome;
  beforeAll(async () => {
    outcome = await runWithFault("run-close", { nth: 2, experiments: ["runs", "second"] });
  }, 60_000);

  // @feature docs/feature/run/architecture/lifecycle.md#storage-failure
  test("names every Run, and gives the command only for those that need it", () => {
    const { failed, recovered, recoverable, runs } = outcome;
    for (const { runId } of runs) expect(failed.stderr).toContain(runId);
    expect(recoverable).toHaveLength(1);
    expect(recovered.map(({ exitCode }) => exitCode)).toEqual([0]);
    expect(runs.map(({ state }: { state: string }) => state).sort()).toEqual(["completed", "interrupted"]);
  });
});

describe("a storage failure while an interrupted Invocation closes its Runs", () => {
  let run: Awaited<ReturnType<typeof niceeval>>;
  let recovered: typeof run;
  let runId: string | undefined;
  beforeAll(async () => {
    const cwd = await createRecordProject("niceeval-storage-interrupted-", { held: true });
    directories.push(cwd);
    const child = niceeval(cwd, ["exp", "--json"], [failing("run-close")]);
    await waitForGate(cwd, "entered");
    child.kill("SIGINT");
    await openGate(cwd, "release");
    run = await child;
    runId = /niceeval run recover ([0-9a-f-]{36}) --yes/u.exec(run.stdout + run.stderr)?.[1];
    recovered = await niceeval(cwd, ["run", "recover", runId ?? "none", "--yes"]);
  }, 60_000);

  // @feature docs/feature/run/architecture/lifecycle.md#storage-failure
  test("names the reason, the operation and a command that closes the Run", () => {
    expect(run.exitCode).toBe(130);
    const reported = run.stdout.split("\n").filter((line) => line.includes('"run-unfinished"'));
    expect(reported).toHaveLength(1);
    expect(reported[0]).toContain("fixture transport EIO");
    expect(reported[0]).toContain("operation: run-close");
    expect([recovered.exitCode, recovered.stderr]).toEqual([0, ""]);
  });
});

describe("a storage failure after every Run is closed", () => {
  let cutoff: Outcome;
  let archive: Outcome;
  beforeAll(async () => {
    cutoff = await runWithFault("run-cutoff");
    archive = await runWithFault("run-archive-place");
  }, 60_000);

  // @feature docs/feature/run/architecture/lifecycle.md#storage-failure
  test("names the reason and the Run, and offers no recovery that would be refused", () => {
    const { failed, recoverable, runs } = cutoff;
    expect(failed.exitCode).toBe(1);
    expect(failed.stderr).toContain("fixture transport EIO");
    expect(failed.stderr).toContain("operation: run-cutoff");
    expect(failed.stderr).toContain(runs[0].runId);
    expect(recoverable).toEqual([]);
    expect(runs[0].state).toBe("completed");
  });

  // @feature docs/feature/result-retention/architecture.md#写入失败
  test("only warns when just the archive is missing, and the next writing command adds it", () => {
    const { failed, runs } = archive;
    expect(failed.exitCode).toBe(0);
    const warnings = failed.stdout.split("\n").filter((line) => line.includes('"archive-pending"'));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("fixture transport EIO");
    expect(warnings[0]).toContain(runs[0].runId);
    expect(runs[0].state).toBe("completed");
  });
});
