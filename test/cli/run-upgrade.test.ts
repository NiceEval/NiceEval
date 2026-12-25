import { chmod, cp, mkdtemp, readFile, rename, rm, truncate, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { decodeRunDocument } from "niceeval/run";
import { createArchiveProject, filesOf, type ArchiveProject } from "../integration/fixtures/run-archive/project.ts";
import { invokeCli } from "../integration/fixtures/judge-harness/harness.ts";

/** A project that an earlier version left behind: its store under another name, and the archives it wrote. */
let project: ArchiveProject;
let copies = "";
let runIds: string[];

beforeAll(async () => {
  copies = await mkdtemp(join(tmpdir(), "niceeval-run-upgrade-"));
  project = await createArchiveProject("niceeval-run-upgrade");
  expect((await project.cli("exp", "all")).code).toBe(1);
  runIds = (await project.json("run", "list")).runs.map(({ runId }: { runId: string }) => runId);
  await rename(project.store, join(project.results, "record-3.sqlite"));
}, 60_000);
afterAll(() => Promise.all([project?.dispose(), rm(copies, { recursive: true, force: true })]));

async function earlierProject(change?: (results: string) => Promise<unknown>) {
  const cwd = await mkdtemp(join(copies, "project-"));
  const results = join(cwd, ".niceeval");
  await cp(project.results, results, { recursive: true, preserveTimestamps: true });
  await change?.(results);
  return {
    results,
    files: () => filesOf(results),
    run: async (...argv: readonly string[]) => {
      const { code, stdout, stderr } = await invokeCli(cwd, ["run", ...argv]);
      return { code, text: stdout + stderr, stdout, stderr };
    },
  };
}
const documentOf = ({ stdout }: { stdout: string }) => {
  const decoded = decodeRunDocument(JSON.parse(stdout));
  expect(decoded).toEqual({ success: true, value: JSON.parse(stdout) });
  return JSON.parse(stdout);
};

// @feature docs/feature/result-retention/README.md#old-store-untouched
test("creates a store from the archives and changes nothing that was there", async () => {
  const { files, run } = await earlierProject();
  const before = files();
  const preview = await run("upgrade", "--dry");
  expect(preview.code).toBe(0);
  expect(preview.stdout).toContain("Would create .niceeval/record-4.sqlite\nWould load 2 runs, 6 attempts");
  for (const runId of runIds) expect(preview.stdout).toContain(runId);
  expect(files()).toEqual(before);

  const created = await run("upgrade");
  expect(created).toMatchObject({ code: 0, stderr: "" });
  expect(created.stdout).toBe(
    "Created .niceeval/record-4.sqlite\n" +
      "Loaded 2 runs, 6 attempts from .niceeval/archive\n" +
      "Results in .niceeval/record-3.sqlite that were not archived can only be viewed with the NiceEval version that wrote them.\n" +
      "Next  niceeval exp <experiment> --dry   see what would run again\n",
  );
  const { "record-4.sqlite": store, ...others } = files();
  expect(store).toBeDefined();
  expect(others).toEqual(before);

  const again = await run("upgrade");
  expect(again).toMatchObject({ code: 0, stdout: ".niceeval/record-4.sqlite already exists. Nothing was changed.\n" });
  expect(files()).toEqual({ ...before, "record-4.sqlite": store });
});

// @feature docs/feature/result-retention/README.md#old-store-untouched
test("reports the same as JSON", async () => {
  const { run } = await earlierProject();
  const facts = { operation: "run.upgrade", store: ".niceeval/record-4.sqlite", olderStores: [".niceeval/record-3.sqlite"] };
  const runs = expect.arrayContaining([
    { runId: expect.any(String), experimentId: "all/scores", attempts: 2 },
    { runId: expect.any(String), experimentId: "all/verdicts", attempts: 4 },
  ]);
  expect(documentOf(await run("upgrade", "--dry", "--json"))).toEqual({ ...facts, outcome: "would-create", runs });
  expect(documentOf(await run("upgrade", "--json"))).toEqual({ ...facts, outcome: "created", runs });
  expect(documentOf(await run("upgrade", "--json"))).toEqual({ ...facts, outcome: "already-current", runs: [] });
});

describe("a project that cannot be upgraded stays as it is", () => {
  const damage = async (results: string) => {
    const [first, second] = runIds.map((runId) => join(results, "archive", runId, "run.json"));
    await truncate(first!, 100);
    await writeFile(second!, (await readFile(second!, "utf8")).replace(/"digest": ?"./u, (text) => text.slice(0, -1) + "x"));
  };
  test.each([
    ["store-in-use", "record-3.sqlite-wal", (results: string) => writeFile(join(results, "record-3.sqlite-wal"), "x")],
    ["store-newer", "record-5.sqlite", (results: string) => writeFile(join(results, "record-5.sqlite"), "later")],
    ["archive-invalid", "run.json", damage],
  ] as const)("%s", async (code, named, change) => {
    const { files, run } = await earlierProject(change);
    const before = files();
    for (const options of [[], ["--dry"]]) {
      const refused = await run("upgrade", ...options);
      expect(refused).toMatchObject({ code: 1, stdout: "" });
      expect(refused.stderr).toMatch(new RegExp(`^error: ${code}\n`, "u"));
      if (code === "archive-invalid") for (const runId of runIds) expect(refused.stderr).toContain(runId);
      else expect(refused.stderr).toContain(named);
      const { error } = documentOf(await run("upgrade", ...options, "--json"));
      expect(error.code).toBe(code);
      if (code === "archive-invalid")
        expect(error.archives.map(({ runId }: { runId: string }) => runId).sort()).toEqual([...runIds].sort());
    }
    expect(files()).toEqual(before);
  });
});

// @feature docs/feature/result-retention/README.md#old-store-untouched
test("an earlier store without archives, and with an empty journal, starts an empty store beside it", async () => {
  const { results, files, run } = await earlierProject(async (directory) => {
    await rm(join(directory, "archive"), { recursive: true });
    await rename(join(directory, "record-3.sqlite"), join(directory, "record.sqlite"));
    await writeFile(join(directory, "record.sqlite-wal"), "");
  });
  const before = files();
  const listed = await run("list");
  expect(listed.code).toBe(1);
  expect(listed.stderr).toContain("can only be viewed with that version");
  expect(files()).toEqual(before);
  expect((await run("upgrade")).stdout).toBe(
    "Created .niceeval/record-4.sqlite\n" +
      "Loaded 0 runs: .niceeval/archive has no archived runs\n" +
      "Results in .niceeval/record.sqlite can only be viewed with the NiceEval version that wrote them.\n" +
      "Next  niceeval exp <experiment> --dry   see what would run again\n",
  );
  const { "record-4.sqlite": _, ...others } = files();
  expect(others).toEqual(before);
  expect((await run("list")).stdout).toBe("No Runs found.\n");
  expect(existsSync(join(results, "archive"))).toBe(false);
});

// @feature docs/feature/result-retention/README.md#old-store-untouched
test("wrong arguments are refused with exit code 2 before anything is read", async () => {
  const { files, run } = await earlierProject();
  const before = files();
  for (const argv of [["now"], ["--yes"], ["--record", "x"]]) expect((await run("upgrade", ...argv)).code).toBe(2);
  expect(files()).toEqual(before);
});

describe("commands beside an earlier store", () => {
  type Answer = Awaited<ReturnType<ArchiveProject["cli"]>>;
  const writes: Answer[] = [];
  let [listed, plan, shown]: Answer[] = [];
  let files: { readonly before: unknown; readonly after: unknown };

  beforeAll(async () => {
    const { cli, json, results } = project;
    const before = filesOf(results);
    const scores = (await json("run", "list", "--experiment", "all/scores")).runs[0].runId;
    writes.push(await cli("exp", "all"));
    writes.push(await cli("exp", "accept", "--run", scores, "--to", "other/renamed"));
    writes.push(await cli("run", "delete", scores, "--yes"));
    listed = await cli("run", "list");
    plan = await cli("exp", "all", "--dry");
    shown = await cli("show");
    files = { before, after: filesOf(results) };
  }, 60_000);

  // @feature docs/feature/result-retention/README.md#old-store-untouched
  test("a write is refused with the next step", () => {
    expect(writes.map(({ code }) => code)).toEqual([1, 1, 1]);
    for (const { stdout, stderr } of writes) expect(stdout + stderr).toContain("niceeval run upgrade");
  });

  // @feature docs/feature/result-retention/README.md#old-store-untouched
  test("a read and a preview use the archives", () => {
    expect(listed!.stdout).toMatch(
      /^Reading 2 archived runs\. \.niceeval\/record-3\.sqlite was written by an earlier version\.\n/u,
    );
    expect(plan!.stdout).toContain("using earlier results: 4/6");
    expect(shown!.stdout).toContain("1 passed; 1 failed; 2 scored");
  });

  // @feature docs/feature/result-retention/README.md#old-store-untouched
  test("none of them writes", () => expect(files.after).toEqual(files.before));
});

// @feature docs/feature/result-retention/README.md#old-store-untouched
test("an unwritable directory is reported and leaves no part of a store", async () => {
  const { results, files, run } = await earlierProject();
  const before = files();
  await chmod(results, 0o500);
  try {
    const refused = await run("upgrade");
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("EACCES");
  } finally {
    await chmod(results, 0o700);
  }
  expect(files()).toEqual(before);
});
