import { cp, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { withInspectionReader } from "niceeval/inspection/host";
import { runHost } from "niceeval/run/host";
import { createFixtureProject, type FixtureProject } from "./fixtures/adapter-trace-usage-harness/harness.ts";
import { invokeCli } from "./fixtures/judge-harness/harness.ts";
import { conclusionsOf, createArchiveProject, filesOf, type ArchiveProject } from "./fixtures/run-archive/project.ts";
import { command, makeSequence, RUNS, type Command } from "./fixtures/run-publication/model.ts";

const require = createRequire(new URL("../../packages/niceeval/package.json", import.meta.url));
const { Clock, Effect } = require("effect") as typeof import("effect");
const { NodeRecordLive } =
  require("./src/record/index.ts") as typeof import("../../packages/niceeval/src/record/index.ts");
const { convergeRunArchives, RunArchiveWait } =
  require("./src/run/archive/converge.ts") as typeof import("../../packages/niceeval/src/run/archive/converge.ts");
const { RunArchiveNotices } =
  require("./src/run/archive/notices.ts") as typeof import("../../packages/niceeval/src/run/archive/notices.ts");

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

describe.each(explorations)("two projects whose archives are put together (%i)", () => {
  let outcome: fc.RunDetails<[Command[], Command[]]>;

  beforeAll(async () => {
    const history = fc.array(command, { minLength: 4, maxLength: 9, size: "max" });
    outcome = await fc.check(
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
  }, 60_000);

  // @feature docs/feature/result-retention/README.md#archive-roundtrip
  test("load into one with every published result and no deleted Run", () => {
    expect(outcome.numRuns).toBeGreaterThan(0);
    expect(outcome.failed, fc.defaultReportMessage(outcome)).toBe(false);
  });
});

describe("Runs of one Experiment under changing conditions", () => {
  let project: FixtureProject;
  const files = {
    contract: (name: string) => `
      import { defineAdapterContract } from "niceeval";
      export default defineAdapterContract({ name: ${JSON.stringify(name)} });
    `,
    adapter: (revision: string) => `
      import contract from "./contract.ts";
      export default contract.implement({ name: "app", behaviorRevision: ${JSON.stringify(revision)}, create: () => ({}) });
    `,
    experiment: (reviewer: string) => `
      import { defineExperiment } from "niceeval";
      import adapter from "../adapter.ts";
      export default defineExperiment({
        adapter,
        models: { default: { model: "m" }, reviewer: { model: ${JSON.stringify(reviewer)}, reasoningEffort: "high" } },
      });
    `,
    evaluation: `
      import { equals } from "niceeval/expect";
      import contract from "../contract.ts";
      export default contract.defineEval({ test(t) { t.check(1, equals(1)); } });
    `,
  };
  const names = ["same", "contract", "revision", "models"] as const;
  type Name = (typeof names)[number];
  interface Seen {
    /** Evals that the history of the latest conditions covers, oldest conditions first. */
    readonly evals: readonly string[];
    readonly adapter: unknown;
  }
  const seen: Record<"before" | "after" | "continued", Record<Name, Seen>> = {} as never;
  let shown: Record<"before" | "after", string>;

  beforeAll(async () => {
    project = await createFixtureProject("niceeval-archive-conditions", {
      "niceeval.config.ts": `import { defineConfig } from "niceeval"; export default defineConfig({ maxConcurrency: 1 });`,
      "contract.ts": files.contract("first-contract"),
      "adapter.ts": files.adapter("1"),
      "evals/a.eval.ts": files.evaluation,
      "evals/b.eval.ts": files.evaluation,
      ...Object.fromEntries(names.map((name) => [`experiments/${name}.ts`, files.experiment("one")])),
    });
    const { cwd } = project;
    const cli = async (...argv: readonly string[]) => {
      const result = await invokeCli(cwd, argv);
      expect(result.code, `${argv.join(" ")}\n${result.stdout}${result.stderr}`).toBe(0);
      return result.stdout;
    };
    const read = async () =>
      Object.fromEntries(
        await withInspectionReader({ cwd }, (reader) =>
          Promise.all(
            names.map(async (name) => {
              const { cells, adapter } = await reader.readExperimentSnapshot(name, { includeHistory: true });
              return [name, { evals: cells.map(({ evalId }) => evalId), adapter }];
            }),
          ),
        ),
      ) as Record<Name, Seen>;
    const again = async (name: Name, path: string, changed: string, original: string) => {
      await writeFile(join(cwd, path), changed);
      await cli("exp", name, "a", "--rerun", "all");
      await writeFile(join(cwd, path), original);
    };

    for (const name of names) await cli("exp", name);
    await cli("exp", "same", "a", "--rerun", "all");
    await again("contract", "contract.ts", files.contract("second-contract"), files.contract("first-contract"));
    await again("revision", "adapter.ts", files.adapter("2"), files.adapter("1"));
    await again("models", "experiments/models.ts", files.experiment("two"), files.experiment("one"));
    seen.before = await read();
    // Usage of single models is not archived, so only the lines about the Adapter are compared.
    const { runId } = JSON.parse(await cli("run", "list", "--experiment", "same", "--json")).runs[0];
    const show = async () =>
      (await cli("show", `run:${runId}`)).split("\n").filter((line) => line.includes("app (")).join();
    shown = { before: await show(), after: "" };
    await rename(join(cwd, ".niceeval/record-4.sqlite"), join(cwd, ".niceeval/record-3.sqlite"));
    await cli("run", "upgrade");
    seen.after = await read();
    shown.after = await show();
    await cli("exp", "same", "a", "--rerun", "all");
    seen.continued = await read();
  }, 60_000);
  afterAll(() => project?.dispose());

  // @feature docs/feature/result-retention/README.md#archive-roundtrip
  test("keep the same history after an upgrade: neither joined nor cut by what the archive leaves out", () => {
    expect(Object.fromEntries(names.map((name) => [name, seen.before[name].evals]))).toEqual({
      same: ["a", "b"],
      contract: ["a"],
      revision: ["a"],
      models: ["a"],
    });
    expect(seen.after).toEqual(seen.before);
    expect(seen.continued).toEqual(seen.before);
  });

  // @feature docs/feature/result-retention/README.md#archive-roundtrip
  test("show the Adapter as it was declared", () => {
    expect(seen.after.same.adapter).toMatchObject({ name: "app", contract: "first-contract", behaviorRevision: "1" });
    expect(shown.before).toContain("app (first-contract; revision 1)");
    expect(shown.after).toBe(shown.before);
  });
});

describe("a command that first catches up on archives for longer than its own write may take", () => {
  let project: ArchiveProject;
  let notices: string[];
  let states: string[];
  beforeAll(async () => {
    project = await createArchiveProject("niceeval-archive-slow");
    const { cwd, cli, json, archive } = project;
    await cli("exp", "all/scores");
    const { runId } = (await json("run", "list")).runs[0];
    await rm(archive, { recursive: true });
    notices = [];
    // The command starts 31 seconds ago. The archive fails for that reason, and its notice ends the delay.
    let late = 31_000;
    const now = () => Date.now() - late;
    const deleted = await Effect.runPromise(
      runHost.delete({ cwd, runId }).pipe(
        Effect.provideService(RunArchiveNotices, ({ code }) =>
          Effect.sync(() => {
            late = 0;
            notices.push(code);
          }),
        ),
        Effect.updateService(Clock.Clock, (clock) =>
          Object.assign(Object.create(clock), {
            currentTimeMillisUnsafe: now,
            currentTimeMillis: Effect.sync(now),
          }),
        ),
      ),
    );
    states = [deleted.state];
  }, 60_000);
  afterAll(() => project?.dispose());

  // @feature docs/feature/result-retention/README.md#archive-convergence
  test("still has its full time to write", () => {
    expect(notices).toEqual(["archive-pending"]);
    expect(states).toEqual(["deleted"]);
  });
});

describe("a store that another process keeps writing to", () => {
  let project: ArchiveProject;
  let reported: { code: string; runId?: string }[];
  let runIds: string[];
  let waited: number;
  let ready: readonly unknown[];
  beforeAll(async () => {
    project = await createArchiveProject("niceeval-archive-busy");
    const { cwd, cli, json, archive, store } = project;
    for (let run = 0; run < 3; run++) await cli("exp", "all/scores", "--rerun", "all");
    runIds = (await json("run", "list")).runs.map(({ runId }: any) => runId);
    await rm(archive, { recursive: true });
    const converge = () =>
      Effect.runPromise(
        convergeRunArchives(join(cwd, ".niceeval")).pipe(
          Effect.provideService(RunArchiveNotices, ({ code, runId }) =>
            Effect.sync(() => void reported.push(runId === undefined ? { code } : { code, runId })),
          ),
          Effect.provideService(RunArchiveWait, { limitMs: 1_000, noticeAfterMs: 200 }),
          Effect.provide(NodeRecordLive),
        ),
      );
    const other = new DatabaseSync(store);
    other.exec("BEGIN IMMEDIATE");
    reported = [];
    const started = Date.now();
    await converge();
    waited = Date.now() - started;
    other.exec("ROLLBACK");
    other.close();
    const during = reported;
    reported = [];
    await converge();
    ready = [reported, (await json("run", "list")).runs.map((run: any) => run.archive)];
    reported = during;
  }, 60_000);
  afterAll(() => project?.dispose());

  // @feature docs/feature/result-retention/README.md#archive-convergence
  test("delays a command once, not once for each Run, and says so", () => {
    expect(reported[0]).toEqual({ code: "archive-waiting" });
    expect(reported.slice(1).map(({ code }) => code)).toEqual(["archive-pending", "archive-pending", "archive-pending"]);
    expect(reported.slice(1).map(({ runId }) => runId).sort()).toEqual([...runIds].sort());
    expect(waited).toBeGreaterThanOrEqual(1_000);
    expect(waited).toBeLessThan(2_000);
    expect(ready).toEqual([[], ["ready", "ready", "ready"]]);
  });
});
