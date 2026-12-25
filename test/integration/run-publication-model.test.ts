import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { runHost } from "niceeval/run/host";
import { invokeCli } from "./fixtures/judge-harness/harness.ts";
import { AT, codeOf, command, deadWriter, makeSequence, RUNS, slotsOf, type Command } from "./fixtures/run-publication/model.ts";
import type { PublicationCutoff, ReadableRunResource } from "../../packages/niceeval/src/run/storage/types.ts";

const packageRoot = new URL("../../packages/niceeval/", import.meta.url);
const require = createRequire(new URL("package.json", packageRoot));
const { Effect } = require("effect") as typeof import("effect");
const { NodeRecordLive } =
  require("./src/record/index.ts") as typeof import("../../packages/niceeval/src/record/index.ts");
// No public command stops between two storage steps, so the sequences drive the storage contract directly.
const storage = require("./src/run/storage/sqlite.ts") as typeof import("../../packages/niceeval/src/run/storage/sqlite.ts");
const { runSealDigest, verifyAllClosedRuns } =
  require("./src/record/sqlite/closure.ts") as typeof import("../../packages/niceeval/src/record/sqlite/closure.ts");
const { closeRecordDatabase, openRecordReader } =
  require("./src/record/sqlite/database.ts") as typeof import("../../packages/niceeval/src/record/sqlite/database.ts");

/** Applies the commands and checks after each one what the current and every earlier cutoff can see. */
const follow = Effect.fn(function* (rootPath: string, commands: readonly Command[]) {
  const { runs, apply } = makeSequence(rootPath);
  const read = (cutoff: PublicationCutoff) =>
    Effect.forEach(RUNS, (runId) => storage.readRunResource(rootPath, runId, cutoff));
  let observed: { readonly cutoff: PublicationCutoff; readonly runs: readonly (ReadableRunResource | undefined)[] }[] = [];
  for (const next of commands) {
    const removed = yield* apply(next);
    if (removed) {
      // An earlier cutoff could see the deleted rows, so it must refuse instead of answering without them.
      for (const { cutoff } of observed)
        expect(codeOf(yield* Effect.result(read(cutoff)))).toBe("publication-cutoff-restart-required");
      observed = [];
    }
    for (const earlier of observed) expect(yield* read(earlier.cutoff)).toEqual(earlier.runs);
    const cutoff = yield* storage.currentPublicationCutoff(rootPath);
    const current = yield* read(cutoff);
    expect(
      current.map((run) => run && [run.state, run.slots.map(({ publication }) => {
        if (publication.state !== "published") return publication.state;
        const { action, originRunId, attemptId, gradingRunId, gradingId } = publication;
        return { action, originRunId, attemptId, gradingRunId, gradingId };
      })]),
    ).toEqual(
      RUNS.map((runId) => {
        const run = runs.get(runId);
        // Whatever was abandoned shows as pending, then as absent.
        return run && [run.state, slotsOf(runId).map(({ slotId }) =>
          run.bindings.get(slotId) ?? (run.state === "active" ? "pending" : "absent"))];
      }),
    );
    observed.push({ cutoff, runs: current });
  }
});

const project = () => mkdtemp(join(tmpdir(), "niceeval-publication-model-"));
const store = (steps: ReturnType<typeof follow>) =>
  Effect.runPromise(steps.pipe(Effect.scoped, Effect.provide(NodeRecordLive)));

async function run(commands: readonly Command[]): Promise<void> {
  const cwd = await project();
  try {
    await store(follow(join(cwd, ".niceeval"), commands));
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

function query(path: string, sql: string) {
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    return database.prepare(sql).all();
  } finally {
    database.close();
  }
}

const step = (kind: Command["kind"], runId: string, sealed = false): Command =>
  ({ kind, run: runId, position: 0, source: 0, sealed });

const explorations = Array.from({ length: Number(process.env.NICEEVAL_PROPERTY_RUNS ?? 3) }, (_, index) => index + 1);

// @feature docs/feature/run/README.md#interrupt-recovery
test.each(explorations)(
  "every cutoff keeps its view while results are published, abandoned, recovered and deleted (%i)",
  { timeout: 60_000 },
  async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(command, { minLength: 8, maxLength: 24, size: "max" }), (commands) => run([step("create", "run-a"), ...commands])),
      { numRuns: 1 },
    );
  },
);

// @feature docs/feature/run/README.md#interrupt-recovery
test.each([false, true])("an unfinished regrade keeps its source Run until recovery discards it (sealed: %s)", async (sealed) => {
  await run([
    step("create", "run-a"), step("execute", "run-a"), step("close", "run-a"),
    step("create", "run-b"), step("abandon-regrade", "run-b", sealed),
    step("close", "run-b"), step("delete", "run-a"),
    step("recover", "run-b"), step("delete", "run-a"), step("delete", "run-a"), step("create", "run-a"),
  ]);
});

describe("a regraded Run and its source imported into a store that already has a Run", () => {
  let from = "";
  let into = "";
  let before: ReturnType<typeof stored>;
  let after: ReturnType<typeof stored>;
  let repeated: ReturnType<typeof stored>;
  let source: ReturnType<typeof stored>;

  function stored(cwd: string) {
    const record = join(cwd, ".niceeval", "record-4.sqlite");
    return {
      protections: query(record, "SELECT name,sql FROM sqlite_schema WHERE type='trigger' ORDER BY name"),
      seals: query(record, "SELECT run_id,seal_digest FROM ne19_runs ORDER BY run_id"),
      bindings: query(record, "SELECT * FROM ne19_bindings ORDER BY run_id"),
    };
  }
  async function invoke(cwd: string, args: readonly string[]) {
    const result = await invokeCli(cwd, ["run", ...args, "--json"]);
    expect(result.code, result.stderr || result.stdout).toBe(0);
  }

  beforeAll(async () => {
    [from, into] = await Promise.all([project(), project()]);
    // The regrading Run sorts before the Run whose Attempt it grades.
    await store(follow(join(from, ".niceeval"), [
      step("create", "run-c"), step("execute", "run-c"), step("close", "run-c"),
      step("create", "run-a"), step("regrade", "run-a"), step("close", "run-a"),
    ]));
    await store(follow(join(into, ".niceeval"), [
      step("create", "run-b"), step("execute", "run-b"), step("close", "run-b"),
    ]));
    source = stored(from);
    before = stored(into);
    const portable = join(from, "portable.sqlite");
    await invoke(from, ["export", "--run", "run-a", "--out", portable]);
    await invoke(into, ["import", portable]);
    after = stored(into);
    await invoke(into, ["import", portable]);
    repeated = stored(into);
  }, 60_000);

  afterAll(() => Promise.all([from, into].map((cwd) => rm(cwd, { recursive: true, force: true }))));

  // @feature docs/feature/run/architecture/README.md
  test("keeps every seal, every binding and the store's own write protections", () => {
    expect(after.seals).toEqual(
      [...source.seals, ...before.seals].sort((a, b) => String(a.run_id).localeCompare(String(b.run_id))),
    );
    expect(after.bindings).toHaveLength(3);
    expect(after.protections).toEqual(before.protections);
    expect(repeated).toEqual(after);
  });

  // @feature docs/feature/run/architecture/README.md
  test("shows the same regraded and executed results in both projects", async () => {
    const [here, there] = await Promise.all([from, into].map((cwd) =>
      Promise.all(["run-a", "run-c"].map(async (runId) => (await Effect.runPromise(runHost.get({ cwd, runId }))).run))));
    expect(there!.map(({ state, coverage, slots }) => ({ state, coverage, slots })))
      .toEqual(here!.map(({ state, coverage, slots }) => ({ state, coverage, slots })));
    expect(there!.map(({ slots }) => slots[0]!.publication)).toMatchObject([{ action: "regraded" }, { action: "executed" }]);
  });
});

// @feature docs/feature/run/architecture/README.md
test("a grading made under another identity than its planned position cannot be published", async () => {
  const cwd = await project();
  try {
    const rootPath = join(cwd, ".niceeval");
    const outcome = await Effect.runPromise(Effect.gen(function* () {
      const { apply, execute } = makeSequence(rootPath);
      yield* apply(step("create", "run-a"));
      const published = yield* Effect.result(execute("run-a", "run-a-first", { gradingIdentityDigest: "1".repeat(64) }));
      return { published, resource: yield* storage.readRunResource(rootPath, "run-a") };
    }).pipe(Effect.scoped, Effect.provide(NodeRecordLive)));
    expect(codeOf(outcome.published)).toBe("run-storage-invalid");
    expect(outcome.resource?.published).toBe(0);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

// @feature docs/feature/run/architecture/README.md
test("the store itself refuses to change or drop the plan and bindings of an active Run", async () => {
  const cwd = await project();
  try {
    await store(follow(join(cwd, ".niceeval"), [step("create", "run-a"), step("execute", "run-a")]));
    const database = new DatabaseSync(join(cwd, ".niceeval", "record-4.sqlite"));
    try {
      for (const table of ["ne19_bindings", "ne19_planned_attempts"]) {
        expect(() => database.exec(`UPDATE ${table} SET slot_id='other'`)).toThrow(/immutable/u);
        expect(() => database.exec(`DELETE FROM ${table}`)).toThrow(/immutable/u);
      }
      // The model plans every position to run its Agent, and that fact never goes back.
      expect(() => database.exec("UPDATE ne19_planned_attempts SET runs_agent=0")).toThrow(/immutable/u);
      expect(() => database.exec("DELETE FROM ne19_runs")).toThrow(/tombstone|immutable/u);
    } finally {
      database.close();
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

describe("importing a store whose Runs cannot all be copied", () => {
  const record = (cwd: string) => join(cwd, ".niceeval", "record-4.sqlite");
  const cwds: string[] = [];
  afterAll(() => Promise.all(cwds.map((cwd) => rm(cwd, { recursive: true, force: true }))));

  async function storeWith(steps: readonly Command[]) {
    const cwd = await project();
    cwds.push(cwd);
    if (steps.length > 0) await append(cwd, steps);
    return cwd;
  }
  const append = (cwd: string, steps: readonly Command[]) =>
    Effect.runPromise(Effect.gen(function* () {
      const { apply } = makeSequence(join(cwd, ".niceeval"));
      for (const next of steps) yield* apply(next);
    }).pipe(Effect.scoped, Effect.provide(NodeRecordLive)));
  const executed = (runId: string) => [step("create", runId), step("execute", runId), step("close", runId)];
  /** `source` picks among the results of other Runs, in creation order. */
  const using = (kind: "carry" | "regrade", runId: string, source: number) =>
    [step("create", runId), { ...step(kind, runId), source }, step("close", runId)];

  /** Edits rows the store protects, as only `run upgrade` or damage would leave them. */
  function rewrite(cwd: string, edit: (database: DatabaseSync) => void) {
    const database = new DatabaseSync(record(cwd));
    try {
      const triggers = database.prepare("SELECT name,sql FROM sqlite_schema WHERE type='trigger'").all();
      for (const { name } of triggers) database.exec(`DROP TRIGGER "${String(name)}"`);
      edit(database);
      for (const trigger of triggers) database.exec(String(trigger.sql));
    } finally {
      database.close();
    }
  }
  function archive(cwd: string, runId: string) {
    rewrite(cwd, (database) => database.prepare(
      "UPDATE ne19_runs SET source='archive',writer_generation=NULL,initial_writer_generation=NULL WHERE run_id=?",
    ).run(runId));
    const reader = openRecordReader(record(cwd));
    const seal = runSealDigest(reader, runId, { state: "completed", completedAt: AT });
    closeRecordDatabase(reader);
    rewrite(cwd, (database) => database.prepare("UPDATE ne19_runs SET seal_digest=? WHERE run_id=?").run(seal, runId));
  }

  const chain = [...executed("run-a"), ...using("regrade", "run-b", 0), ...using("carry", "run-c", 1), ...executed("run-d")];
  const unfinished = [
    step("create", "run-p"), step("execute", "run-p"), ...using("carry", "run-q", 0), ...executed("run-n"),
  ];
  const plans = {
    archived: chain, empty: [], repeated: [], holdingA: executed("run-a"),
    unfinished, unfinishedTarget: [],
    usesDamaged: [step("create", "run-p"), step("execute", "run-p"), ...using("carry", "run-q", 0)], onlyActive: [step("create", "run-p")], untouched: [],
    conflictSource: [...executed("run-a"), ...executed("run-d")],
    damagedSource: [...executed("run-a"), ...executed("run-d")], conflicting: executed("run-d"),
    deleted: [...executed("run-d"), step("delete", "run-d")], other: executed("run-n"),
    busy: executed("run-a"), busyTarget: [],
  } satisfies Record<string, readonly Command[]>;
  let at: Record<keyof typeof plans, string>;
  beforeAll(async () => {
    at = Object.fromEntries(await Promise.all(
      Object.entries(plans).map(async ([name, steps]) => [name, await storeWith(steps)]),
    )) as typeof at;
    archive(at.archived, "run-a");
    archive(at.conflictSource, "run-a");
    archive(at.damagedSource, "run-a");
    rewrite(at.damagedSource, (database) =>
      database.exec("UPDATE ne19_runs SET completed_at='2000-01-01T00:00:00.000Z' WHERE run_id='run-d'"));
  });

  async function importInto(cwd: string, from: string) {
    const result = await invokeCli(cwd, ["run", "import", record(from), "--json"]);
    return { ...result, document: result.stdout === "" ? undefined : JSON.parse(result.stdout) };
  }
  const contents = (cwd: string) => [
    query(record(cwd), "SELECT * FROM ne19_runs ORDER BY run_id"),
    query(record(cwd), "SELECT * FROM ne19_bindings ORDER BY run_id"),
    query(record(cwd), "SELECT * FROM ne19_run_publication_clock"),
  ];
  function expectSound(cwd: string) {
    const reader = openRecordReader(record(cwd));
    try {
      expect(() => verifyAllClosedRuns(reader)).not.toThrow();
    } finally {
      closeRecordDatabase(reader);
    }
  }

  // @feature docs/feature/run/architecture/storage.md
  test.each(["empty", "holdingA"] as const)("skips an archive and everything that refers to it (target: %s)", async (target) => {
    const { archived: from, [target]: into } = at;
    const skipped = [
      { runId: "run-a", reason: "archived" },
      { runId: "run-b", reason: "references-skipped", because: ["run-a"] },
      { runId: "run-c", reason: "references-skipped", because: ["run-a", "run-b"] },
    ];
    const result = await importInto(into, from);
    expect(result.code, result.stderr).toBe(0);
    expect(result.document).toEqual({
      operation: "run.import",
      outcome: "imported",
      counts: { imported: 1, alreadyPresent: 0, skipped: 3 },
      imported: ["run-d"],
      alreadyPresent: [],
      skipped,
    });
    expectSound(into);
  });

  describe("after a first import", () => {
    let complete: ReturnType<typeof contents>;
    beforeAll(async () => {
      await importInto(at.repeated, at.archived);
      complete = contents(at.repeated);
    });

    // @feature docs/feature/run/cli.md
    test("changes nothing when repeated, and says why it still skips", async () => {
      const { archived: from, repeated: into } = at;
      const human = await invokeCli(into, ["run", "import", record(from)]);
      expect(human.code).toBe(0);
      expect(human.stdout).toContain("Imported 0 Runs; already present 1; skipped 3.");
      expect(human.stdout).toContain("run-c  references-skipped (run-a, run-b)");
      expect(human.stdout).toContain("Keep the source Record.");
      expect(contents(into)).toEqual(complete);
    });
  });

  describe("from a store with an unfinished Run", () => {
    let whileActive: Awaited<ReturnType<typeof importInto>>;
    beforeAll(async () => {
      const { unfinished: from, unfinishedTarget: into } = at;
      whileActive = await importInto(into, from);
      await Effect.runPromise(storage.closeRun(join(from, ".niceeval"), {
        runId: "run-p", writerGeneration: deadWriter, deadlineEpochMs: Date.now() + 30_000,
        state: "completed", completedAt: AT, absences: [{ slotId: "run-p-second", reason: "early-exit-satisfied" }],
      }).pipe(Effect.scoped, Effect.provide(NodeRecordLive)));
    });

    // @feature docs/feature/run/architecture/storage.md
    test("skips the unfinished Run and its dependents", () => {
      expect(whileActive.document).toMatchObject({
        imported: ["run-n"],
        skipped: [
          { runId: "run-p", reason: "active" },
          { runId: "run-q", reason: "references-skipped", because: ["run-p"] },
        ],
      });
    });

    // @feature docs/feature/run/architecture/storage.md
    test("copies them once the Run has closed", async () => {
      const { unfinished: from, unfinishedTarget: into } = at;
      expect((await importInto(into, from)).document).toMatchObject({
        imported: ["run-p", "run-q"], alreadyPresent: ["run-n"], skipped: [],
      });
      expectSound(into);
    });
  });

  // @feature docs/feature/run/cli.md
  test("fails when it leaves the target without any Run of the source", async () => {
    const { onlyActive, untouched: into } = at;
    const result = await importInto(into, onlyActive);
    expect(result.code).toBe(1);
    expect(result.document).toMatchObject({ outcome: "nothing-imported", counts: { imported: 0, skipped: 1 } });
  });

  // @feature docs/feature/run/cli.md
  test("says so when no Run was imported", async () => {
    const { onlyActive, untouched: into } = at;
    expect((await invokeCli(into, ["run", "import", record(onlyActive)])).stdout).toContain("No Runs were imported.");
  });

  // @feature docs/feature/run/architecture/storage.md
  test.each([
    ["conflictSource", "conflicting", "run-id-collision"],
    ["conflictSource", "deleted", "run-id-collision"],
    ["damagedSource", "other", "record-seal-incomplete"],
  ] as const)("a skipped Run does not hide that the import must fail (%s into %s)", async (source, target, code) => {
    const { [source]: from, [target]: into } = at;
    const before = contents(into);
    const refused = await importInto(into, from);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain(code);
    expect(contents(into)).toEqual(before);
  });

  // @feature docs/feature/run/cli.md
  test("asks the user to finish the source's own writes first", async () => {
    const { busy: from, busyTarget: into } = at;
    const writer = new DatabaseSync(record(from));
    try {
      writer.exec("PRAGMA journal_mode=WAL; BEGIN; PRAGMA user_version=0; COMMIT");
      const refused = await importInto(into, from);
      expect(refused.code).toBe(1);
      expect(refused.stderr).toMatch(/^import-source-in-use: /u);
      expect(refused.stderr).toContain("niceeval run recover --orphaned");
    } finally {
      writer.close();
    }
  });

  describe("deleting a damaged Run whose result another Run uses", () => {
    const remove = (runId: string) => invokeCli(at.usesDamaged, ["run", "delete", runId, "--yes", "--json"]);
    let attachments: ReturnType<typeof query>;
    let before: ReturnType<typeof contents>;
    let after: ReturnType<typeof contents>;
    let refused: Awaited<ReturnType<typeof remove>>;
    beforeAll(async () => {
      const { usesDamaged: cwd } = at;
      attachments = query(record(cwd), "SELECT attachment_id FROM ne19_attachments LIMIT 1");
      rewrite(cwd, (database) => {
        const payload = Buffer.from("{}");
        const digest = createHash("sha256").update(payload).digest("hex");
        database.prepare(`INSERT INTO ne19_attachments(attachment_id,owner_kind,run_id,family,canonical_payload,canonical_digest)
          VALUES ('holder','run','run-p','holder',?,?)`).run(payload, digest);
        database.prepare("INSERT INTO ne19_attachment_references VALUES ('holder',0,'run','lost',?,?)").run(payload, digest);
      });
      before = contents(cwd);
      refused = await remove("run-p");
      after = contents(cwd);
    });

    // @feature docs/feature/run/architecture/lifecycle.md
    test("is refused, and names the Run to delete first", () => {
      expect(attachments).toEqual([]);
      expect(refused.stderr).toMatch(/^run-referenced: .*run-q/mu);
      // The archive of run-q cannot be loaded without run-p, and nothing can close run-p.
      expect(refused.stderr).toMatch(/^warning: archive-pending\n.*run-p .*run-q.*niceeval run delete run-p/u);
      expect(after).toEqual(before);
    });

    // @feature docs/feature/run/architecture/lifecycle.md
    test("succeeds after that Run is deleted", async () => {
      for (const runId of ["run-q", "run-p"]) {
        const deleted = await remove(runId);
        expect(deleted.code, deleted.stderr).toBe(0);
      }
      expect(query(record(at.usesDamaged), "SELECT run_id FROM ne19_runs")).toEqual([]);
    });
  });
});
