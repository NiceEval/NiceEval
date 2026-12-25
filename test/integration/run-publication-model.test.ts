import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { runHost } from "niceeval/run/host";
import { invokeCli } from "./fixtures/judge-harness/harness.ts";
import type { PublicationCutoff, ReadableRunResource } from "../../packages/niceeval/src/run/storage/types.ts";

const packageRoot = new URL("../../packages/niceeval/", import.meta.url);
const require = createRequire(new URL("package.json", packageRoot));
const { Effect, Result, Schema } = require("effect") as typeof import("effect");
const { makeRecordHost, makeRecordRoot, NodeRecordLive } =
  require("./src/record/index.ts") as typeof import("../../packages/niceeval/src/record/index.ts");
const { AttemptIdSchema, ExperimentIdSchema, GradingIdSchema, RunIdSchema, SlotIdSchema } =
  require("./src/record/codec/identifiers.ts") as typeof import("../../packages/niceeval/src/record/codec/identifiers.ts");
// No public command stops between two storage steps, so the sequences drive the storage contract directly.
const storage = require("./src/run/storage/sqlite.ts") as typeof import("../../packages/niceeval/src/run/storage/sqlite.ts");
const { observeRunWriterTermination } =
  require("./src/run/storage/owner-identity.ts") as typeof import("../../packages/niceeval/src/run/storage/owner-identity.ts");

const RUNS = ["run-a", "run-b", "run-c"];
const EVALS = ["first", "second"];
const DIGEST = "0".repeat(64);
const AT = new Date(1_000).toISOString();
const host = makeRecordHost({ records: [] });
const experimentId = Schema.decodeUnknownSync(ExperimentIdSchema)("model");
const slotsOf = (runId: string) => EVALS.map((evalId) => ({ slotId: `${runId}-${evalId}`, evalId }));

const command = fc.record({
  kind: fc.constantFrom(
    ...(["create", "execute", "regrade", "delete"] as const),
    ...(["create", "execute", "regrade", "delete"] as const),
    ...(["abandon-execution", "abandon-regrade", "carry", "close", "recover"] as const),
  ),
  run: fc.constantFrom(...RUNS),
  position: fc.nat(EVALS.length - 1),
  source: fc.nat(20),
  /** An abandoned result stops either while it is being written or after it was sealed. */
  sealed: fc.boolean(),
});
type Command = typeof command extends import("fast-check").Arbitrary<infer Value> ? Value : never;

interface Binding {
  readonly action: "executed" | "regraded" | "carried";
  readonly originRunId: string;
  readonly attemptId: string;
  readonly gradingRunId: string;
  readonly gradingId: string;
}
interface ModelRun {
  state: "active" | "completed" | "interrupted";
  readonly bindings: Map<string, Binding>;
  /** Results written but never published. A regrade names the Run whose Attempt it was grading. */
  abandoned: { readonly regradedRunId?: string }[];
}

let deadWriter: string;

beforeAll(() => {
  // Recovery only accepts a writer whose process has exited.
  const identity = fileURLToPath(new URL("src/run/storage/owner-identity.ts", packageRoot));
  deadWriter = execFileSync(process.execPath, [
    "--input-type=module", "-e",
    `import { createRunWriterGeneration } from ${JSON.stringify(identity)}; process.stdout.write(createRunWriterGeneration("model"));`,
  ], { encoding: "utf8" });
});

const codeOf = (result: import("effect").Result.Result<unknown, unknown>) =>
  Result.isFailure(result) ? (result.failure as { readonly code?: string }).code : "succeeded";

function makeSequence(rootPath: string) {
  const root = Result.getOrThrow(makeRecordRoot(rootPath));
  const runs = new Map<string, ModelRun>();
  const deleted = new Set<string>();
  const fence = (runId: string) => ({ runId, writerGeneration: deadWriter, deadlineEpochMs: Date.now() + 30_000 });
  const openWriter = (runId: string) =>
    host.openRunWriter({ root, runId: Schema.decodeUnknownSync(RunIdSchema)(runId), writerGeneration: deadWriter });

  const create = Effect.fn(function* (runId: string) {
    const created = yield* Effect.result(storage.createRun(rootPath, {
      ...fence(runId),
      invocationId: `invocation-${runId}`,
      experimentId: "model",
      startedAt: AT,
      context: { experimentId, execution: { adapter: null, model: null, reasoningEffort: null, flags: {} }, labels: {} },
      plannedAttempts: slotsOf(runId).map((slot) => ({
        ...slot, attemptOrdinal: 0, executionIdentityDigest: DIGEST, gradingIdentityDigest: DIGEST,
      })),
    }));
    expect(codeOf(created)).toBe(deleted.has(runId) ? "run-id-collision" : "succeeded");
    if (Result.isSuccess(created)) runs.set(runId, { state: "active", bindings: new Map(), abandoned: [] });
  });

  const execute = Effect.fn(function* (
    runId: string, slotId: string,
    { abandon, gradingIdentityDigest = DIGEST }: { abandon?: "writing" | "sealed"; gradingIdentityDigest?: string } = {},
  ) {
    const run = runs.get(runId)!;
    const attempt = yield* (yield* openWriter(runId)).createAttempt({
      slotId: Schema.decodeUnknownSync(SlotIdSchema)(slotId),
    });
    const grading = yield* attempt.createGrading({ gradingIdentityDigest });
    if (abandon !== undefined) run.abandoned.push({});
    if (abandon === "writing") return;
    const attemptClosure = yield* attempt.complete({ outcome: "completed" });
    const gradingClosure = yield* grading.complete();
    if (abandon === "sealed") return;
    yield* storage.publishExecution(rootPath, {
      ...fence(runId),
      slotId,
      attemptId: attempt.attemptId,
      attemptClosureDigest: attemptClosure.closureDigest,
      gradingId: grading.gradingId,
      gradingClosureDigest: gradingClosure.closureDigest,
    });
    run.bindings.set(slotId, {
      action: "executed",
      originRunId: runId,
      attemptId: attempt.attemptId,
      gradingRunId: runId,
      gradingId: grading.gradingId,
    });
  });

  const regrade = Effect.fn(function* (
    runId: string, run: ModelRun, slotId: string, source: Binding, abandon?: "writing" | "sealed",
  ) {
    const { originRunId, attemptId } = source;
    const grading = yield* (yield* openWriter(runId)).createRegrade({
      attemptId: Schema.decodeUnknownSync(AttemptIdSchema)(attemptId),
      baseGradingId: Schema.decodeUnknownSync(GradingIdSchema)(source.gradingId),
      cause: "replayed",
      gradingIdentityDigest: DIGEST,
    });
    if (abandon !== undefined) run.abandoned.push({ regradedRunId: originRunId });
    if (abandon === "writing") return;
    const { closureDigest } = yield* grading.complete();
    if (abandon === "sealed") return;
    const { gradingId } = grading;
    yield* storage.publishRegrade(rootPath, {
      ...fence(runId), slotId, originRunId, attemptId, gradingId, gradingClosureDigest: closureDigest,
    });
    run.bindings.set(slotId, { action: "regraded", originRunId, attemptId, gradingRunId: runId, gradingId });
  });

  const close = Effect.fn(function* (runId: string, run: ModelRun) {
    const closed = yield* Effect.result(storage.closeRun(rootPath, {
      ...fence(runId),
      state: "completed",
      completedAt: AT,
      absences: slotsOf(runId).filter(({ slotId }) => !run.bindings.has(slotId))
        .map(({ slotId }) => ({ slotId, reason: "interrupted-before-publication" as const })),
    }));
    expect(codeOf(closed)).toBe(run.abandoned.length > 0 ? "record-seal-incomplete" : "succeeded");
    if (Result.isSuccess(closed)) run.state = "completed";
  });

  const recover = Effect.fn(function* (runId: string, run: ModelRun) {
    const observation = observeRunWriterTermination(deadWriter);
    if (observation.state !== "terminated") throw new Error("Expected an exited writer process");
    yield* storage.recoverRun(rootPath, {
      runId,
      mode: "active",
      expectedWriterGeneration: deadWriter,
      recoveryWriterGeneration: storage.recoveryWriterGeneration(`proof-${runId}`),
      evidence: { kind: observation.evidenceKind, identity: observation.evidenceIdentity, observedAt: AT },
      completedAt: AT,
      deadlineEpochMs: Date.now() + 30_000,
    });
    run.state = "interrupted";
    run.abandoned = [];
  });

  /** Returns true when rows left the store. */
  const remove = Effect.fn(function* (runId: string) {
    const result = yield* Effect.result(
      storage.deleteRun(rootPath, { runId, deadlineEpochMs: Date.now() + 30_000 }),
    );
    const run = runs.get(runId);
    const dependents = [...runs].filter(([id, other]) => id !== runId && (
      other.abandoned.some(({ regradedRunId }) => regradedRunId === runId) ||
      [...other.bindings.values()].some((bound) => bound.originRunId === runId || bound.gradingRunId === runId)
    )).map(([id]) => id);
    if (run === undefined) {
      expect(codeOf(result)).toBe(deleted.has(runId) ? "succeeded" : "run-not-found");
      return false;
    }
    if (run.state === "active") {
      expect(codeOf(result)).toBe("run-not-active");
      return false;
    }
    if (dependents.length > 0) {
      expect(codeOf(result)).toBe("run-delete-reference-conflict");
      expect(result).toMatchObject({
        failure: { dependencies: expect.arrayContaining(dependents.map((id) => expect.objectContaining({ dependentRunId: id }))) },
      });
      return false;
    }
    expect(codeOf(result)).toBe("succeeded");
    runs.delete(runId);
    deleted.add(runId);
    return true;
  });

  const apply = Effect.fn(function* ({ kind, run: runId, position, source: pick, sealed }: Command) {
    if (kind === "delete") return yield* remove(runId);
    const run = runs.get(runId);
    if (kind === "create") {
      if (run === undefined) yield* create(runId);
      return false;
    }
    if (run?.state !== "active") return false;
    if (kind === "close") yield* close(runId, run);
    else if (kind === "recover") yield* recover(runId, run);
    else {
      const { slotId } = slotsOf(runId)[position]!;
      if (run.bindings.has(slotId)) return false;
      const abandon = sealed ? "sealed" : "writing";
      if (kind === "execute" || kind === "abandon-execution") {
        yield* execute(runId, slotId, kind === "execute" ? {} : { abandon });
        return false;
      }
      const sources = [...runs].flatMap(([id, other]) => (id === runId ? [] : [...other.bindings.values()]))
        .filter((bound) => bound.originRunId !== runId && bound.gradingRunId !== runId);
      if (sources.length === 0) return false;
      const source = sources[pick % sources.length]!;
      if (kind === "carry") {
        const { action: _action, ...reference } = source;
        yield* storage.bindReference(rootPath, { ...fence(runId), slotId, action: "carried", reference });
        run.bindings.set(slotId, { ...reference, action: "carried" });
      } else yield* regrade(runId, run, slotId, source, kind === "regrade" ? undefined : abandon);
    }
    return false;
  });

  return { runs, apply, execute };
}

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
      expect(() => database.exec("DELETE FROM ne19_runs")).toThrow(/tombstone|immutable/u);
    } finally {
      database.close();
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
