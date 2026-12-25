// 跨进程保证：进程终止与信号——终态 Run 沿用了未收口 Run 的结果时，归档仍能在升级后完整载入
import { cp, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { execa } from "execa";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { invokeCli } from "../integration/fixtures/judge-harness/harness.ts";
import { createRecordProject, openGate } from "../integration/fixtures/record-harness/project.ts";

const cli = fileURLToPath(new URL("../../packages/niceeval/bin/niceeval.js", import.meta.url));
type Answer = Awaited<ReturnType<typeof invokeCli>>;
interface ListedRun {
  readonly runId: string;
  readonly state: string;
  readonly archive?: string;
}

const directories: string[] = [];
afterAll(() => Promise.all(directories.map((path) => rm(path, { recursive: true, force: true }))));

const storeOf = (cwd: string) => join(cwd, ".niceeval", "record-4.sqlite");
const listed = async (cwd: string): Promise<readonly ListedRun[]> =>
  JSON.parse((await invokeCli(cwd, ["run", "list", "--json"])).stdout).runs;
const eventsOf = ({ stdout }: Answer) =>
  stdout.trimEnd().split("\n").map((line) => JSON.parse(line) as Record<string, any>);
/** Any command that opens the store for writing. */
const write = (cwd: string) => invokeCli(cwd, ["run", "delete", "no-such-run", "--yes"]);

function published(cwd: string): number {
  try {
    const database = new DatabaseSync(storeOf(cwd), { readOnly: true });
    try {
      return Number(database.prepare("SELECT count(*) count FROM ne19_attempts WHERE phase='published'").get()!.count);
    } finally {
      database.close();
    }
  } catch {
    // Not created yet.
    return 0;
  }
}

/** A Run in another process that has published `first` and is still executing `held`. */
async function unfinishedRun({ scored = false } = {}) {
  const cwd = await createRecordProject("niceeval-archive-origin-", { held: true });
  directories.push(cwd);
  for (const name of scored ? ["first", "held"] : []) {
    const path = join(cwd, "evals", `${name}.eval.ts`);
    await writeFile(path, (await readFile(path, "utf8")).replace("adapter.defineEval", "adapter.defineScoreEval"));
  }
  const owner = execa(process.execPath, [...process.execArgv, cli, "exp", "runs", "--json"], { cwd, reject: false });
  let exited = false;
  void owner.then(() => { exited = true; });
  while (published(cwd) === 0) {
    if (exited) throw new Error(`exp exited before it published\n${(await owner).stderr}`);
    await delay(50);
  }
  const [origin] = await listed(cwd);
  return {
    cwd,
    origin: origin!.runId,
    kill: async () => (owner.kill("SIGKILL"), void (await owner)),
  };
}

/** The project after a version with another store format was installed. */
async function upgraded(cwd: string) {
  const copy = await mkdtemp(join(await realpath(tmpdir()), "niceeval-archive-origin-copy-"));
  directories.push(copy);
  await cp(cwd, copy, { recursive: true, verbatimSymlinks: true });
  await rename(storeOf(copy), join(copy, ".niceeval", "record-3.sqlite"));
  for (const suffix of ["-wal", "-shm"]) await rm(`${storeOf(copy)}${suffix}`, { force: true });
  return { copy, answer: await invokeCli(copy, ["run", "upgrade"]) };
}

describe("a Run that was killed after another Run could use its results", () => {
  let origin: string;
  let runs: readonly ListedRun[];
  let events: ReturnType<typeof eventsOf>;
  let upgrade: Answer;
  let plan: Answer;
  beforeAll(async () => {
    const project = await unfinishedRun();
    origin = project.origin;
    await project.kill();
    await openGate(project.cwd, "release");
    events = eventsOf(await invokeCli(project.cwd, ["exp", "runs", "--json"]));
    runs = await listed(project.cwd);
    const result = await upgraded(project.cwd);
    upgrade = result.answer;
    plan = await invokeCli(result.copy, ["exp", "runs", "--dry"]);
  }, 60_000);

  // @feature docs/feature/result-retention/README.md#archive-convergence
  test("is recovered and archived with the Run that uses them, without a warning", () => {
    expect(events[0]).toMatchObject({ event: "start", total: 2, reused: 1 });
    expect(events.filter(({ code }) => code === "archive-pending")).toEqual([]);
    expect(runs.map(({ state, archive }) => [state, archive])).toEqual([
      ["completed", "ready"],
      ["interrupted", "ready"],
    ]);
    expect(runs[1]!.runId).toBe(origin);
  });

  // @feature docs/feature/result-retention/README.md#archive-convergence
  test("does not stop an upgrade, and every result can be used again", () => {
    expect(upgrade).toMatchObject({ code: 0, stderr: "" });
    expect(plan.stdout).toContain("using earlier results: 2/2");
  });
});

describe("a Run that is still being written while another Run uses its results", () => {
  let origin: string;
  let used: ReturnType<typeof eventsOf>;
  let states: readonly ListedRun[];
  let upgrade: Record<"running" | "stopped", Answer>;
  let recovered: Record<"exact" | "orphaned", Answer>;
  let settled: readonly ListedRun[];
  beforeAll(async () => {
    const project = await unfinishedRun();
    origin = project.origin;
    try {
      used = eventsOf(await invokeCli(project.cwd, ["exp", "runs", "first", "--json"]));
      states = await listed(project.cwd);
      upgrade = { running: (await upgraded(project.cwd)).answer } as typeof upgrade;
    } finally {
      await project.kill();
    }
    const copyOf = async () => {
      const copy = await mkdtemp(join(await realpath(tmpdir()), "niceeval-archive-origin-copy-"));
      directories.push(copy);
      await cp(project.cwd, copy, { recursive: true, verbatimSymlinks: true });
      return copy;
    };
    recovered = {
      exact: await invokeCli(await copyOf(), ["run", "recover", origin, "--yes", "--json"]),
      orphaned: await invokeCli(await copyOf(), ["run", "recover", "--orphaned", "--yes", "--json"]),
    };
    await write(project.cwd);
    settled = await listed(project.cwd);
    upgrade.stopped = (await upgraded(project.cwd)).answer;
  }, 60_000);

  // @feature docs/feature/result-retention/README.md#archive-convergence
  test("is left alone, and one warning names it and the command that recovers it", () => {
    const warnings = used.filter(({ code }) => code === "archive-pending");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.message).toContain(`Run ${origin} `);
    expect(warnings[0]!.message).toContain(`niceeval run recover ${origin}`);
    expect(states.map(({ state }) => state)).toEqual(["completed", "active"]);
  });

  // @feature docs/feature/result-retention/README.md#archive-convergence
  test("makes an upgrade ask for the recovery instead of for the removal of archives", () => {
    expect(upgrade.running.code).toBe(1);
    expect(upgrade.running.stderr).toContain("error: archive-invalid\n");
    expect(upgrade.running.stderr).toContain(origin);
    expect(upgrade.running.stderr).toContain("run recover --orphaned");
    expect(upgrade.running.stderr).not.toContain("move them");
  });

  // @feature docs/feature/result-retention/README.md#archive-convergence
  test("is recovered and archived by the next command that writes after its owner stopped", () => {
    expect(settled.map(({ state, archive }) => [state, archive])).toEqual([
      ["completed", "ready"],
      ["interrupted", "ready"],
    ]);
    expect(upgrade.stopped).toMatchObject({ code: 0, stderr: "" });
  });

  // @feature docs/feature/run/architecture/lifecycle.md#崩溃与-recovery
  test("can still be recovered by name or together with all others", () => {
    expect(recovered.exact.code, recovered.exact.stderr).toBe(0);
    expect(JSON.parse(recovered.exact.stdout)).toMatchObject({ runId: origin, state: "interrupted" });
    expect(recovered.orphaned.code).toBe(0);
    expect(JSON.parse(recovered.orphaned.stdout).items).toEqual([{ runId: origin, outcome: "recovered" }]);
  });
});

describe("a Run that ended before one of its Score Evals had a result", () => {
  let evals: readonly { readonly evalId: string; readonly evaluationKind?: string }[];
  beforeAll(async () => {
    const { cwd, origin, kill } = await unfinishedRun({ scored: true });
    await kill();
    await invokeCli(cwd, ["run", "recover", origin, "--yes"]);
    ({ evals } = JSON.parse(await readFile(join(cwd, ".niceeval/archive", origin, "run.json"), "utf8")));
  }, 60_000);

  // @feature docs/feature/result-retention/README.md#archive-roundtrip
  test("is archived with the kind that the Eval declared", () => {
    expect(evals.map(({ evalId, evaluationKind }) => [evalId, evaluationKind]).sort()).toEqual([
      ["first", "score"],
      ["held", "score"],
    ]);
  });
});
