import { cp, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { runHost } from "niceeval/run/host";
import { invokeCli } from "./fixtures/judge-harness/harness.ts";
import { conclusionsOf, createArchiveProject, filesOf, type ArchiveProject } from "./fixtures/run-archive/project.ts";
import { command, makeSequence, RUNS, type Command } from "./fixtures/run-publication/model.ts";

const require = createRequire(new URL("../../packages/niceeval/package.json", import.meta.url));
const { Effect } = require("effect") as typeof import("effect");
const { NodeRecordLive } =
  require("./src/record/index.ts") as typeof import("../../packages/niceeval/src/record/index.ts");
const { convergeRunArchives } =
  require("./src/run/archive/converge.ts") as typeof import("../../packages/niceeval/src/run/archive/converge.ts");

/** Everything but the time of a rewrite, so that a rewritten archive can equal the original. */
const contentOf = async (archive: string) =>
  Object.fromEntries(
    await Promise.all(
      (await readdir(archive, { recursive: true, withFileTypes: true }))
        .filter((entry) => entry.isFile())
        .map(async ({ parentPath, name }) => {
          const path = join(parentPath, name);
          return [path.slice(archive.length + 1), await readFile(path, "base64")];
        }),
    ),
  );

describe("a project whose store is replaced", () => {
  let project: ArchiveProject;
  let original: Awaited<ReturnType<typeof conclusionsOf>>;
  let archived: Record<string, string>;
  const seen: Record<string, Awaited<ReturnType<typeof conclusionsOf>>> = {};
  const rewritten: Record<string, string>[] = [];

  beforeAll(async () => {
    project = await createArchiveProject("niceeval-run-archive");
    const { cli, json, store, archive } = project;
    await cli("exp", "all");
    await cli("exp", "all");
    const scores = (await json("run", "list", "--experiment", "all/scores")).runs[0].runId;
    const accepted = await cli("exp", "accept", "--run", scores, "--to", "other/renamed", "--json");
    expect(accepted.code, accepted.stdout + accepted.stderr).toBe(0);
    original = await conclusionsOf(project);
    archived = await contentOf(archive);
    for (const round of ["first", "second"]) {
      await rm(store);
      seen[`${round}: archives only`] = await conclusionsOf(project);
      // The reuse plan already created a store. Take it away again so that this is a real upgrade.
      await rm(store);
      expect((await cli("run", "upgrade")).stdout).toContain("Loaded 5 runs, 8 attempts from .niceeval/archive");
      seen[`${round}: new store`] = await conclusionsOf(project);
      await rm(archive, { recursive: true });
      // Any command that writes results brings the archives back, even one that then fails.
      expect((await cli("run", "delete", "no-such-run", "--yes")).stderr).toContain("was not found");
      rewritten.push(await contentOf(archive));
    }
  }, 60_000);
  afterAll(() => project?.dispose());

  // @feature docs/feature/result-retention/README.md#archive-roundtrip
  test("keeps selection, Verdicts, Scores, usage, comparison and reuse plan", () => {
    expect(original.runs).toHaveLength(5);
    expect(original.attempts.map(({ verdict }) => verdict).sort()).toEqual(
      ["errored", "errored", "failed", "passed", "scored", "scored", "skipped", "skipped"],
    );
    expect(original.plan).toContain("using earlier results: 4/6");
    for (const [name, conclusions] of Object.entries(seen)) expect(conclusions, name).toEqual(original);
    expect(Object.keys(seen)).toHaveLength(4);
  });

  // @feature docs/feature/result-retention/README.md#archive-roundtrip
  test("archives a loaded Run again byte for byte", () => {
    expect(Object.keys(archived).filter((name) => name.endsWith(".json.gz"))).toHaveLength(1);
    expect(rewritten).toEqual([archived, archived]);
  });
});

describe("archives that differ from the store", () => {
  let project: ArchiveProject;
  let runIds: string[];
  let passed: string;
  let before: Awaited<ReturnType<typeof conclusionsOf>>;
  let after: Awaited<ReturnType<typeof conclusionsOf>>;
  let strangers: readonly unknown[];
  let conversations: { readonly removed: string[]; readonly afterWrite: string[]; readonly loaded: any; readonly plan: string };
  let partial: Record<"listed" | "json" | "write" | "upgraded" | "exported", Awaited<ReturnType<ArchiveProject["cli"]>>>;
  let partialFiles: readonly Record<string, string>[];

  beforeAll(async () => {
    project = await createArchiveProject("niceeval-archive-precedence");
    const { cli, json, store, archive, results } = project;
    await cli("exp", "all");
    runIds = (await json("run", "list")).runs.map(({ runId }: any) => runId);
    before = await conclusionsOf(project);
    passed = before.attempts.find(({ verdict }) => verdict === "passed")!.locator;

    // One archive is damaged, one is gone, and one belongs to a Run that this store never had.
    const [damaged, gone] = runIds.map((runId) => join(archive, runId));
    await writeFile(join(damaged!, "run.json"), "{}");
    await rm(gone!, { recursive: true });
    const foreign = join(archive, "run-first");
    await cp(new URL("fixtures/run-archive/v1/run-first", import.meta.url), foreign, { recursive: true });
    const placed = filesOf(foreign);
    after = await conclusionsOf(project);
    await cli("run", "delete", "no-such-run", "--yes");
    strangers = [placed, filesOf(foreign)];
    await rm(foreign, { recursive: true });

    const files = async () => (await readdir(archive, { recursive: true })).filter((name) => name.endsWith(".gz"));
    for (const name of await files()) await rm(join(archive, name));
    const removed = await files();
    await cli("run", "delete", "no-such-run", "--yes");
    const afterWrite = await files();
    await rm(store);
    const loaded = await json("show", passed);
    conversations = { removed, afterWrite, loaded, plan: (await cli("exp", "all", "--dry")).stdout };

    await rm(store);
    const last = join(archive, runIds[0]!, "run.json");
    await writeFile(last, (await readFile(last, "utf8")).slice(0, -10));
    const untouched = filesOf(results);
    partial = {
      listed: await cli("run", "list"),
      json: await cli("run", "list", "--json"),
      write: await cli("exp", "all"),
      upgraded: await cli("run", "upgrade"),
      exported: await cli("run", "export", "--run", runIds[1]!, "--out", "out.sqlite"),
    };
    partialFiles = [untouched, filesOf(results)];
  }, 60_000);
  afterAll(() => project?.dispose());

  // @feature docs/feature/result-retention/README.md#store-precedence
  test("change no output, identity or reuse plan while the store is there", () => {
    expect(after).toEqual(before);
    expect(strangers[1]).toEqual(strangers[0]);
  });

  // @feature docs/feature/result-retention/README.md#archive-convergence
  test("do not get back a conversation that the user removed, and keep the results without it", () => {
    expect([conversations.removed, conversations.afterWrite]).toEqual([[], []]);
    expect(conversations.loaded.attempt).toMatchObject({ locator: passed, verdict: "passed" });
    expect(conversations.plan).toContain("using earlier results: 4/6");
  });

  // @feature docs/feature/result-retention/README.md#archive-compatibility
  test("are left out of a read with a warning, and refuse every write", () => {
    const [damaged, intact] = runIds;
    for (const { code, stdout, stderr } of [partial.listed, partial.json]) {
      expect(code).toBe(0);
      expect(stdout).toContain(intact);
      expect(stdout).not.toContain(damaged);
      expect(stderr).toContain("archive-invalid");
      expect(stderr).toContain(join("archive", damaged!));
    }
    expect(partial.listed.stdout).toMatch(/^Reading 1 archived runs\. This project has no result store\.\n/u);
    for (const { code, stdout, stderr } of [partial.write, partial.upgraded]) {
      expect(code).toBe(1);
      expect(stdout + stderr).toContain("archive-invalid");
      expect(stdout + stderr).toContain(damaged);
    }
    expect(partialFiles[1]).toEqual(partialFiles[0]);
  });

  // @feature docs/feature/result-retention/README.md#archive-roundtrip
  test("cannot be exported as full evidence", async () => {
    expect(partial.exported).toMatchObject({ code: 1, stdout: "" });
    expect(partial.exported.stderr).toContain(`error: run-archived\n${runIds[1]} was loaded from the archive`);
    expect(await readdir(project.cwd)).not.toContain("out.sqlite");
  });
});

/** Runs in the order a reader sees them, and what each planned position points to. */
async function publishedIn(cwd: string) {
  const listed = await invokeCli(cwd, ["run", "list", "--json"]);
  expect(listed.code, listed.stderr).toBe(0);
  const runIds: string[] = JSON.parse(listed.stdout).runs.map(({ runId }: any) => runId);
  return Promise.all(
    runIds.map(async (runId) => {
      const { run } = await Effect.runPromise(runHost.get({ cwd, runId }));
      const { state, startedAt, completedAt, coverage, slots } = run;
      return {
        runId,
        state,
        startedAt,
        completedAt,
        coverage,
        slots: slots.map(({ publication, ...slot }: any) => {
          // A new store gives every publication a new number, in the same order.
          const { publishedAtRevision: _, bindingRevision: __, ...facts } = publication;
          return { ...slot, publication: facts };
        }),
      };
    }),
  );
}

const explorations = Array.from({ length: Number(process.env.NICEEVAL_PROPERTY_RUNS ?? 2) }, (_, index) => index + 1);

// @feature docs/feature/result-retention/README.md#archive-roundtrip
test.each(explorations)(
  "the archives of two projects load into one with every published result and no deleted Run (%i)",
  { timeout: 60_000 },
  async () => {
    const history = fc.array(command, { minLength: 4, maxLength: 9, size: "max" });
    await fc.assert(
      fc.asyncProperty(history, history, async (...histories) => {
        const root = await mkdtemp(join(tmpdir(), "niceeval-archive-model-"));
        const merged = join(root, "merged");
        try {
          const expected: Awaited<ReturnType<typeof publishedIn>>[] = [];
          for (const [index, commands] of histories.entries()) {
            const cwd = join(root, `project-${index}`);
            const named = (run: string) => `${run}-${index}`;
            const known = await Effect.runPromise(
              Effect.gen(function* () {
                const { runs, apply } = makeSequence(join(cwd, ".niceeval"));
                const start: Command = { kind: "create", run: RUNS[0]!, position: 0, source: 0, sealed: false };
                const steps = [start, ...commands, ...RUNS.map((run): Command => ({ ...start, kind: "recover", run }))];
                for (const step of steps) yield* apply({ ...step, run: named(step.run) });
                // What the next command that writes does first.
                yield* convergeRunArchives(join(cwd, ".niceeval"));
                return [...runs.keys()].sort();
              }).pipe(Effect.scoped, Effect.provide(NodeRecordLive)),
            );
            const published = await publishedIn(cwd);
            expect(published.map(({ runId }) => runId).sort()).toEqual(known);
            expected.push(published);
            await cp(join(cwd, ".niceeval/archive"), join(merged, ".niceeval/archive"), { recursive: true }).catch(
              (cause) => expect([cause.code, known]).toEqual(["ENOENT", []]),
            );
          }
          const upgraded = await invokeCli(merged, ["run", "upgrade"]);
          expect(upgraded.code, upgraded.stderr).toBe(0);
          const published = await publishedIn(merged);
          for (const [index, own] of expected.entries())
            expect(published.filter(({ runId }) => runId.endsWith(`-${index}`))).toEqual(own);
          expect(published).toHaveLength(expected.flat().length);
        } finally {
          await rm(root, { recursive: true, force: true });
        }
      }),
      { numRuns: 1 },
    );
  },
);
