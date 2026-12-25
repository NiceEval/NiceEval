// 跨进程保证：进程终止与信号——在归档的任意一步终止后，下一次写命令使归档与结果库一致
import { chmod, cp, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { execa } from "execa";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { decodeRunDocument } from "niceeval/run";
import { invokeCli } from "../integration/fixtures/judge-harness/harness.ts";
import { createArchiveProject, type ArchiveProject } from "../integration/fixtures/run-archive/project.ts";

const cli = fileURLToPath(new URL("../../packages/niceeval/bin/niceeval.js", import.meta.url));
const killer = new URL("../integration/fixtures/run-archive/kill-at.mjs", import.meta.url).href;

let origin: ArchiveProject;
let copies = "";
beforeAll(async () => {
  copies = await mkdtemp(join(tmpdir(), "niceeval-archive-convergence-"));
  origin = await createArchiveProject("niceeval-archive-convergence");
  expect((await origin.cli("exp", "all/scores")).code).toBe(0);
}, 60_000);
afterAll(() => Promise.all([origin?.dispose(), rm(copies, { recursive: true, force: true })]));

async function copyProject() {
  const cwd = await mkdtemp(join(copies, "project-"));
  await cp(origin.cwd, cwd, { recursive: true, verbatimSymlinks: true });
  const results = join(cwd, ".niceeval");
  const list = async () => {
    const listed = await invokeCli(cwd, ["run", "list", "--json"]);
    expect(listed.code, listed.stderr).toBe(0);
    return JSON.parse(listed.stdout).runs as { runId: string; state: string; archive?: string }[];
  };
  return {
    cwd,
    store: join(results, "record-4.sqlite"),
    archive: join(results, "archive"),
    list,
    archived: async () => (await readdir(join(results, "archive"))).sort(),
    /** Any command that opens the store for writing. */
    write: () => invokeCli(cwd, ["run", "delete", "no-such-run", "--yes"]),
    run: (argv: readonly string[]) => execa(process.execPath, [...process.execArgv, cli, ...argv], { cwd, reject: false }),
    /** Runs the CLI in its own process, and `other` in a second one while the first waits at the given call. */
    interleave: (at: string, other: readonly string[], argv: readonly string[], killAt?: string) =>
      execa(process.execPath, [...process.execArgv, "--import", killer, cli, ...argv], {
        cwd,
        reject: false,
        env: {
          NICEEVAL_TEST_RUN_AT: at,
          NICEEVAL_TEST_RUN: JSON.stringify(other),
          ...(killAt === undefined ? {} : { NICEEVAL_TEST_KILL_AT: killAt }),
        },
      }),
    /** Runs the CLI in its own process, which kills itself at the given call. */
    kill: async (at: string, argv: readonly string[]) => {
      const child = await execa(process.execPath, [...process.execArgv, "--import", killer, cli, ...argv], {
        cwd,
        reject: false,
        env: { NICEEVAL_TEST_KILL_AT: at },
      });
      expect(child.signal, child.stderr).toBe("SIGKILL");
    },
  };
}
type Project = Awaited<ReturnType<typeof copyProject>>;

describe.each([
  ["after the Run closed, before its archive was started", "promises.mkdir before ~", "pending"],
  ["before the archive got its name", "fs.renameSync before ~", "pending"],
  ["after the archive got its name", "fs.renameSync after ~", "ready"],
])("a process that ends %s", (_, at, state) => {
  let project: Project;
  let ended: Awaited<ReturnType<Project["list"]>>;
  beforeAll(async () => {
    project = await copyProject();
    await project.kill(at, ["exp", "all/scores", "--rerun", "all"]);
    ended = await project.list();
    await project.write();
  }, 60_000);

  // @feature docs/feature/result-retention/README.md#archive-convergence
  test("keeps the Run, and the next command that writes archives it", async () => {
    expect(ended.map((run) => [run.state, run.archive])).toEqual([
      ["completed", state],
      ["completed", "ready"],
    ]);
    expect((await project.list()).map(({ archive }) => archive)).toEqual(["ready", "ready"]);
    expect(await project.archived()).toEqual(ended.map(({ runId }) => runId).sort());
  });
});

describe.each([
  ["before the archive was taken away", "fs.renameSync before /archive/", true],
  ["between taking the archive away and the commit", "fs.renameSync after /archive/", true],
  ["after the commit, before the files were removed", "promises.rm before /archive/", false],
])("a deletion that ends %s", (_, at, survives) => {
  let project: Project;
  let runId: string;
  let fromArchives: readonly string[];
  let kept: readonly string[];
  let reloaded: readonly string[];
  beforeAll(async () => {
    project = await copyProject();
    runId = (await project.list())[0]!.runId;
    await project.kill(at, ["run", "delete", runId, "--yes"]);
    // What an upgrade right after the crash would find.
    const upgraded = await mkdtemp(join(copies, "upgraded-"));
    await cp(project.archive, join(upgraded, ".niceeval", "archive"), { recursive: true });
    await invokeCli(upgraded, ["run", "upgrade"]);
    fromArchives = JSON.parse((await invokeCli(upgraded, ["run", "list", "--json"])).stdout).runs.map(
      (run: { runId: string }) => run.runId,
    );
    await project.write();
    kept = (await project.list()).map((run) => run.runId);
    await rm(project.store);
    await invokeCli(project.cwd, ["run", "upgrade"]);
    reloaded = (await project.list()).map((run) => run.runId);
  }, 60_000);

  // @feature docs/feature/result-retention/README.md#archive-convergence
  test("leaves the Run and its archive together, or neither", async () => {
    const expected = survives ? [runId] : [];
    expect(kept).toEqual(expected);
    expect(await project.archived()).toEqual(expected);
    expect(reloaded).toEqual(expected);
    if (!survives) expect(fromArchives).toEqual([]);
  });
});

describe("two processes that write the archive of one Run", () => {
  let project: Project;
  let slower: Awaited<ReturnType<Project["interleave"]>>;
  beforeAll(async () => {
    project = await copyProject();
    // The other process opens the store, writes the missing archive and removes every unfinished one.
    const other = ["run", "delete", "no-such-run", "--yes"];
    slower = await project.interleave("promises.open before ~", other, ["exp", "all/scores", "--rerun", "all", "--json"]);
  }, 60_000);

  // @feature docs/feature/result-retention/README.md#archive-convergence
  test("both succeed when the first one removes the files of the second", async () => {
    expect(slower.exitCode, slower.stderr).toBe(0);
    expect(slower.stdout + slower.stderr).not.toContain("archive-pending");
    const runs = await project.list();
    expect(runs.map(({ archive }) => archive)).toEqual(["ready", "ready"]);
    expect(await project.archived()).toEqual(runs.map(({ runId }) => runId).sort());
  });
});

describe("a Run that is deleted while another process writes its archive", () => {
  let project: Project;
  let writer: Awaited<ReturnType<Project["interleave"]>>;
  let runs: Awaited<ReturnType<Project["list"]>>;
  beforeAll(async () => {
    project = await copyProject();
    await rm(project.archive, { recursive: true });
    // The writer has read the Run, and would end as soon as the archive has its name.
    writer = await project.interleave(
      "promises.mkdir before ~",
      ["run", "delete", "{run}", "--yes"],
      ["run", "delete", "no-such-run", "--yes"],
      "fs.renameSync after ~",
    );
    runs = await project.list();
  }, 60_000);

  // @feature docs/feature/result-retention/README.md#archive-convergence
  test("gets no archive that an upgrade could load, even if the writer ends at once", async () => {
    expect(runs).toEqual([]);
    expect(await project.archived()).toEqual([]);
    expect(writer.signal).toBeUndefined();
    // Only the answer to the command itself, no warning about the archive.
    expect(writer.stderr).toBe("Run no-such-run was not found.");
  });
});

describe.each([
  ["before the new store got its name", "fs.linkSync before record-4.sqlite", "Created .niceeval/record-4.sqlite"],
  ["after the new store got its name", "fs.linkSync after record-4.sqlite", "already exists. Nothing was changed."],
])("an upgrade that ends %s", (_, at, answer) => {
  let project: Project;
  let repeated: Awaited<ReturnType<typeof invokeCli>>;
  beforeAll(async () => {
    project = await copyProject();
    await rm(project.store);
    await project.kill(at, ["run", "upgrade"]);
    repeated = await invokeCli(project.cwd, ["run", "upgrade"]);
  }, 60_000);

  // @feature docs/feature/result-retention/README.md#archive-convergence
  test("can be repeated", async () => {
    expect(repeated).toMatchObject({ code: 0, stderr: "" });
    expect(repeated.stdout).toContain(answer);
    expect((await project.list()).map(({ archive }) => archive)).toEqual(["ready"]);
  });
});

describe("the first command that writes in a project with archives but no store", () => {
  let first: Awaited<ReturnType<Project["run"]>>;
  beforeAll(async () => {
    const project = await copyProject();
    await rm(project.store);
    first = await project.run(["exp", "all/scores", "--json"]);
  }, 60_000);

  // @feature docs/feature/result-retention/README.md#archive-roundtrip
  test("loads the archives, reuses them and says so outside the JSON events", () => {
    expect(first).toMatchObject({ exitCode: 0, stderr: "Loaded 1 runs from .niceeval/archive" });
    expect(JSON.parse(first.stdout.split("\n")[0]!)).toMatchObject({ event: "start", total: 2, reused: 2 });
  });
});

describe("an archive directory that cannot be written", () => {
  let project: Project;
  let writable: Awaited<ReturnType<typeof invokeCli>>;
  let denied: Awaited<ReturnType<typeof invokeCli>>;
  let listed: Awaited<ReturnType<typeof invokeCli>>;
  let repeated: Awaited<ReturnType<typeof invokeCli>>;
  let refused: Record<"text" | "json", Awaited<ReturnType<typeof invokeCli>>>;
  let pending: Awaited<ReturnType<Project["list"]>>;
  let repaired: Awaited<ReturnType<Project["list"]>>;
  let reloaded: Awaited<ReturnType<Project["list"]>>;
  let archivedRunId: string;
  beforeAll(async () => {
    writable = await invokeCli((await copyProject()).cwd, ["exp", "all/scores", "--rerun", "all"]);
    project = await copyProject();
    archivedRunId = (await project.list())[0]!.runId;
    await chmod(project.archive, 0o500);
    try {
      denied = await invokeCli(project.cwd, ["exp", "all/scores", "--rerun", "all"]);
      listed = await invokeCli(project.cwd, ["run", "list"]);
      pending = await project.list();
      repeated = await invokeCli(project.cwd, ["exp", "all/scores", "--json"]);
      refused = {
        text: await invokeCli(project.cwd, ["run", "delete", archivedRunId, "--yes"]),
        json: await invokeCli(project.cwd, ["run", "delete", archivedRunId, "--yes", "--json"]),
      };
    } finally {
      await chmod(project.archive, 0o700);
    }
    await project.write();
    repaired = await project.list();
    await rm(project.store);
    await invokeCli(project.cwd, ["run", "upgrade"]);
    reloaded = await project.list();
  }, 60_000);

  // @feature docs/feature/result-retention/README.md#archive-convergence
  test("changes neither the result nor the exit code, and is reported", () => {
    expect([denied.code, denied.stdout.match(/\d+ scored/u)?.[0]]).toEqual([0, writable.stdout.match(/\d+ scored/u)?.[0]]);
    expect(writable.code).toBe(0);
    expect(pending.map(({ state, archive }) => [state, archive])).toEqual([
      ["completed", "pending"],
      ["completed", "ready"],
    ]);
    expect(listed.stdout.split("\n").map((line) => line.endsWith("archive pending"))).toEqual([true, false, false]);
  });

  // @feature docs/feature/result-retention/README.md#archive-convergence
  test("is reported for every Run without an archive, including those of earlier commands", () => {
    const events = repeated.stdout.trimEnd().split("\n").map((line) => JSON.parse(line));
    const warned = events.filter(({ code }) => code === "archive-pending").map(({ message }) => message);
    expect(warned).toHaveLength(2);
    expect(warned[0]).toContain(pending[0]!.runId);
    expect(events[0].event).toBe("start");
  });

  // @feature docs/feature/result-retention/README.md#archive-convergence
  test("keeps a Run whose archive cannot be removed", () => {
    expect(refused.text).toMatchObject({ code: 1, stdout: "" });
    expect(refused.text.stderr).toContain(
      `error: run-archive-delete-failed\n${archivedRunId} was not deleted because its archive could not be removed:\n` +
        `  .niceeval/archive/${archivedRunId}: EACCES\n` +
        `Fix the directory permissions, then run: niceeval run delete ${archivedRunId}\n`,
    );
    expect(refused.json.code).toBe(1);
    expect(JSON.parse(refused.json.stdout)).toEqual({
      operation: "run.delete",
      outcome: "failed",
      error: {
        code: "run-archive-delete-failed",
        runId: archivedRunId,
        path: `.niceeval/archive/${archivedRunId}`,
        cause: "EACCES",
      },
    });
    expect(repaired.map(({ runId }) => runId)).toContain(archivedRunId);
  });

  // @feature docs/feature/result-retention/README.md#archive-convergence
  test("is caught up once it can be written, so an upgrade loses nothing", () => {
    expect(repaired.map(({ archive }) => archive)).toEqual(["ready", "ready", "ready"]);
    expect(reloaded).toEqual(repaired);
  });
});

describe("a command that fails before its feedback starts", () => {
  let runIds: readonly string[];
  const failed = {} as Record<"text" | "json", Awaited<ReturnType<typeof invokeCli>>>;
  beforeAll(async () => {
    const project = await copyProject();
    expect((await invokeCli(project.cwd, ["exp", "all/scores", "--rerun", "all"])).code).toBe(0);
    runIds = (await project.list()).map(({ runId }) => runId);
    await rm(project.archive, { recursive: true });
    await mkdir(project.archive, { mode: 0o500 });
    // The store can be read, but it has no revision left for a new Run.
    const database = new DatabaseSync(project.store);
    database.exec(`UPDATE ne19_run_publication_clock SET revision=${Number.MAX_SAFE_INTEGER}`);
    database.close();
    failed.text = await invokeCli(project.cwd, ["exp", "all/scores"]);
    failed.json = await invokeCli(project.cwd, ["exp", "all/scores", "--json"]);
    await chmod(project.archive, 0o700);
  }, 60_000);

  // @feature docs/feature/result-retention/README.md#archive-convergence
  test("still says once for each Run that its archive is missing", () => {
    expect(runIds).toHaveLength(2);
    for (const { code, stdout, stderr } of [failed.text, failed.json]) {
      expect(code).toBe(1);
      expect(stderr).toMatch(/revision/u);
      for (const runId of runIds)
        expect((stdout + stderr).split(`archive of Run ${runId} was not written`)).toHaveLength(2);
    }
    const events = failed.json.stdout.trimEnd().split("\n").map((line) => JSON.parse(line));
    const warning = expect.objectContaining({ event: "warning", code: "archive-pending", level: "warning" });
    expect(events).toEqual([warning, warning]);
  });
});

describe("a deleted Run whose conversations cannot be removed yet", () => {
  let project: Project;
  let runId: string;
  let deleted: Awaited<ReturnType<typeof invokeCli>>;
  let left: readonly string[];
  let upgraded: readonly string[];
  beforeAll(async () => {
    project = await copyProject();
    await invokeCli(project.cwd, ["exp", "all/verdicts"]);
    runId = (await project.list())[0]!.runId;
    await chmod(join(project.archive, runId, "conversations"), 0o500);
    deleted = await invokeCli(project.cwd, ["run", "delete", runId, "--yes", "--json"]);
    left = await project.archived();
    for (const name of left) await chmod(join(project.archive, name, "conversations"), 0o700);
    await project.write();
    await rm(project.store);
    await invokeCli(project.cwd, ["run", "upgrade"]);
    upgraded = (await project.list()).map((run) => run.runId);
  }, 60_000);

  // @feature docs/feature/result-retention/README.md#archive-convergence
  test("is reported as deleted with a warning, and the next command that writes removes them", async () => {
    expect(deleted.code).toBe(0);
    expect(deleted.stderr).toContain("warning: archive-cleanup-pending\n");
    expect(decodeRunDocument(JSON.parse(deleted.stdout))).toMatchObject({
      success: true,
      value: { operation: "run.delete", runId, state: "deleted", warnings: [{ code: "archive-cleanup-pending", runId }] },
    });
    expect(left).toHaveLength(2);
    expect(left[0]).toMatch(new RegExp(`^\\.${runId}~`, "u"));
    expect(upgraded).not.toContain(runId);
    expect(await project.archived()).toEqual(upgraded);
  });
});
