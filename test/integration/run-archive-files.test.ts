import { createHash } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { Effect, Result } from "effect";
import fc from "fast-check";
import { expect, test as base } from "vitest";
import {
  decodeArchivedRun,
  encodeArchivedRun,
  isRunArchiveReady,
  listRunArchives,
  planArchiveLoad,
  readRunArchive,
  removeRunArchive,
  removeUnfinishedRunArchives,
  restoreRunArchive,
  placeNewStore,
  placeRunArchive,
  type RunArchiveFileError,
  withdrawRunArchive,
  writeRunArchive,
  type ArchivedConversation,
  type ArchivedRun,
  type ArchivedRunContent,
} from "../../packages/niceeval/src/run/archive/index.ts";

const test = base.extend<{ root: string }>({
  root: async ({}, use) => {
    const directory = await mkdtemp(join(tmpdir(), "niceeval-run-archive-"));
    await use(join(directory, "archive"));
    await chmod(join(directory, "archive"), 0o700).catch(() => {});
    await rm(directory, { recursive: true, force: true });
  },
});

const hex = (text: string) => createHash("sha256").update(text).digest("hex");

const gradingOf = (runId: string, index: number) => hex(`${runId}/${index}`).slice(0, 6).toUpperCase();
const SECOND = "SECND1";

/** One Run whose Slots cover an executed, a skipped, a carried and a missing position. */
function content(runId: string, options: { created?: number; origin?: string; text?: string } = {}) {
  const created = options.created ?? 1;
  const origin = options.origin;
  const slot = (index: number) => ({
    slotId: `${runId}-slot-${index}`,
    evalId: "question",
    attemptOrdinal: index,
    executionIdentityDigest: hex("execution"),
    gradingIdentityDigest: hex("grading"),
  });
  const own = (index: number, verdict: "passed" | "skipped") => ({
    attempt: {
      attemptId: `${runId}-attempt-${index}`,
      locator: `@1${hex(`${runId}${index}`).slice(0, 12).toUpperCase()}`,
      slotId: `${runId}-slot-${index}`,
      outcome: "completed" as const,
      durationMs: 1200,
      inputTokens: 10,
      outputTokens: null,
      costs: [{ currency: "USD", amount: 0.25, basis: "reported" as const }],
      costComplete: true,
    },
    grading: {
      gradingId: gradingOf(runId, index),
      originRunId: runId,
      attemptId: `${runId}-attempt-${index}`,
      cause: "executed" as const,
      verdict,
      ...(verdict === "skipped" ? { skip: { reason: "no network", truncated: false } } : {}),
      judgeCosts: [],
      judgeCostComplete: true,
      assertions: [{ entryId: "entry-1", label: "equals", result: "passed" as const, gate: true }],
    },
  });
  const executed = own(0, "passed");
  const skipped = own(1, "skipped");
  const run: ArchivedRunContent = {
    niceevalVersion: "0.24.0",
    runId,
    invocationId: "invocation",
    experimentId: "experiment",
    startedAt: "2026-12-24T10:00:00.000Z",
    completedAt: "2026-12-24T10:05:00.000Z",
    state: "completed",
    createdRevision: created,
    closeRevision: created + 9,
    conditions: { labels: { team: "a" }, adapter: { name: "codex", contract: "agent" }, flags: { z: 1, a: { d: [1, null], c: true } } },
    evals: [{ evalId: "question", evaluationKind: "pass", identityManifest: { source: {}, config: {} } }],
    slots: [
      ...[executed, skipped].map(({ attempt, grading }, index) => ({
        ...slot(index),
        result: {
          action: "executed" as const,
          originRunId: runId,
          attemptId: attempt.attemptId,
          gradingId: grading.gradingId,
          revision: created + 1 + index,
        },
      })),
      {
        ...slot(2),
        result:
          origin === undefined
            ? { absenceReason: "early-exit-satisfied" as const }
            : {
                action: "carried" as const,
                originRunId: origin,
                attemptId: `${origin}-attempt-0`,
                gradingId: gradingOf(origin, 0),
                revision: created + 3,
              },
      },
    ],
    attempts: [executed.attempt, skipped.attempt],
    gradings: [executed.grading, skipped.grading],
  };
  return run;
}

const talk = (text: string): ArchivedConversation => ({
  coverage: "complete",
  turns: [
    {
      session: "main",
      status: "completed",
      items: [
        { kind: "message", role: "user", text },
        { kind: "tool", name: "shell", outcome: "failed", inputSummary: "ls", outputSummary: "none" },
        { kind: "other", type: "compaction", summary: "short" },
      ],
    },
  ],
});

/** What the result store does inside a transaction for a Run that exists. */
const placeIn = (root: string, runId: string) => (stage: string) =>
  Effect.try({
    try: () => (placeRunArchive(root, runId, stage), "placed" as const),
    catch: (cause) => cause as RunArchiveFileError,
  });

const write = (root: string, run: ArchivedRunContent, text = "hello") =>
  Effect.runPromise(
    Effect.result(
      writeRunArchive(
        root,
        run,
        (attemptId) => Effect.succeed(attemptId.endsWith("-0") ? talk(text) : undefined),
        placeIn(root, run.runId),
      ),
    ),
  );

const written = async (root: string, run: ArchivedRunContent, text?: string) => {
  const result = await write(root, run, text);
  if (Result.isFailure(result)) throw result.failure;
};

const reason = (root: string, runId: string) => {
  const result = readRunArchive(root, runId);
  return Result.isFailure(result) ? result.failure.reason : "ready";
};

/** Changes run.json and signs it again, as a hostile author would. */
async function resign(root: string, runId: string, change: (run: Record<string, any>) => void) {
  const path = join(root, runId, "run.json");
  const { digest: _, ...run } = JSON.parse(await readFile(path, "utf8"));
  change(run);
  await writeFile(path, JSON.stringify({ ...run, digest: hex(canonical(run)) }));
}

/** An independent canonical JSON, so that the digest rule is checked against its documented definition. */
function canonical(value: any): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  const keys = Object.keys(value).sort((left, right) => (left < right ? -1 : 1));
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
}

// @feature docs/feature/result-retention/README.md#archive-roundtrip
test("an archive gives back every fact and the whole conversation", async ({ root }) => {
  await fc.assert(
    fc.asyncProperty(fc.string({ unit: "binary", maxLength: 200 }), fc.jsonValue(), async (text, flag) => {
      const run = { ...content("run-1") };
      const flags = { flag: JSON.parse(JSON.stringify(flag)) };
      const input = { ...run, conditions: { ...run.conditions, flags } };
      await rm(root, { recursive: true, force: true });
      await written(root, input, text);
      const read = Result.getOrThrow(readRunArchive(root, "run-1"));
      const { digest, archiveVersion, attempts, ...facts } = read.run;
      expect(archiveVersion).toBe(1);
      expect(facts).toEqual({ ...input, attempts: undefined });
      expect(attempts.map(({ conversation: _, ...attempt }) => attempt)).toEqual(input.attempts);
      expect(read.conversations.get("run-1-attempt-0")?.value).toEqual(talk(text));
      expect(read.conversations.has("run-1-attempt-1")).toBe(false);
      expect(digest).toHaveLength(64);
    }),
    { numRuns: 10 },
  );
});

// @feature docs/feature/result-retention/README.md#archive-compatibility
test("the digest follows the documented rule and key order does not depend on the writer", async ({ root }) => {
  const run = content("run-1");
  await written(root, run);
  const text = await readFile(join(root, "run-1", "run.json"), "utf8");
  const { digest, ...rest } = JSON.parse(text);
  expect(digest).toBe(hex(canonical(rest)));
  expect(Object.keys(JSON.parse(text)).slice(0, 4)).toEqual([
    "archiveVersion",
    "niceevalVersion",
    "runId",
    "invocationId",
  ]);
  const shuffle = (value: any): any =>
    Array.isArray(value)
      ? value.map(shuffle)
      : value !== null && typeof value === "object"
        ? Object.fromEntries(
            Object.entries(value)
              .reverse()
              .map(([key, item]) => [key, shuffle(item)]),
          )
        : value;
  const again = Result.getOrThrow(encodeArchivedRun(shuffle(run)));
  const plain = Result.getOrThrow(encodeArchivedRun(run));
  expect(Buffer.from(again).toString()).toBe(Buffer.from(plain).toString());
});

// @feature docs/feature/result-retention/README.md#archive-compatibility
test("unknown fields are readable but still protected by the digest", async ({ root }) => {
  await written(root, content("run-1"));
  await resign(root, "run-1", (run) => {
    run.later = { value: 1 };
    run.attempts[0].later = "new";
  });
  expect(reason(root, "run-1")).toBe("ready");
  const path = join(root, "run-1", "run.json");
  await writeFile(path, (await readFile(path, "utf8")).replace('"value":1', '"value":2'));
  expect(reason(root, "run-1")).toBe("digest-mismatch");
});

// @feature docs/feature/result-retention/README.md#archive-compatibility
test("any changed or removed byte of run.json is rejected or changes nothing", async () => {
  const bytes = Result.getOrThrow(encodeArchivedRun(content("run-1")));
  const original = Result.getOrThrow(decodeArchivedRun("run-1", bytes));
  fc.assert(
    fc.property(fc.nat(bytes.length - 1), fc.integer({ min: 1, max: 255 }), fc.boolean(), (at, by, cut) => {
      const changed = cut ? bytes.slice(0, at) : Uint8Array.from(bytes);
      if (!cut) changed[at] = changed[at]! ^ by;
      const result = decodeArchivedRun("run-1", changed);
      if (Result.isSuccess(result)) expect(result.success).toEqual(original);
    }),
    { numRuns: 500 },
  );
});

// @feature docs/feature/result-retention/README.md#archive-compatibility
test("a correctly signed file with contradicting contents is rejected", async ({ root }) => {
  const cases: Record<string, [(run: Record<string, any>) => void, string]> = {
    version: [(run) => (run.archiveVersion = 2), "version-unsupported"],
    "another Run": [(run) => (run.runId = "run-2"), "shape-invalid"],
    "path in an ID": [(run) => (run.attempts[0].attemptId = "../../escape"), "shape-invalid"],
    "unknown enum": [(run) => (run.state = "paused"), "shape-invalid"],
    "unknown Eval": [(run) => (run.slots[0].evalId = "other"), "shape-invalid"],
    "unbound Attempt": [(run) => run.slots.shift(), "shape-invalid"],
    "address of a grading as the locator": [
      (run) => (run.attempts[0].locator += `/${run.gradings[0].gradingId}`),
      "shape-invalid",
    ],
    "locator of another scheme": [
      (run) => (run.attempts[0].locator = run.attempts[0].locator.replace("@1", "@2")),
      "shape-invalid",
    ],
    "malformed grading ID": [
      (run) => {
        run.slots[0].result.gradingId = run.gradings[0].gradingId = "grading-1";
      },
      "shape-invalid",
    ],
    "gradings of two Attempts with one ID": [
      (run) => {
        run.slots[1].result.gradingId = run.gradings[1].gradingId = run.gradings[0].gradingId;
      },
      "ready",
    ],
    "missing grading": [(run) => run.gradings.shift(), "shape-invalid"],
    "duplicate Slot": [(run) => run.slots.push(run.slots[2]), "shape-invalid"],
    "revision after close": [(run) => (run.slots[0].result.revision = 99), "shape-invalid"],
    "skip next to a failure": [
      (run) => {
        run.gradings[1].verdict = "failed";
      },
      "ready",
    ],
    "conversation above the limit": [
      (run) => (run.attempts[0].conversation.bytes = 2 ** 40),
      "shape-invalid",
    ],
  };
  for (const [name, [change, expected]] of Object.entries(cases)) {
    await rm(root, { recursive: true, force: true });
    await written(root, content("run-1"));
    await resign(root, "run-1", change);
    expect(reason(root, "run-1"), name).toBe(expected);
  }
  const path = join(root, "run-1", "run.json");
  await writeFile(path, `${"[".repeat(100_000)}${"]".repeat(100_000)}`);
  expect(reason(root, "run-1")).toBe("not-json");
});

// @feature docs/feature/result-retention/README.md#archive-compatibility
test("a missing conversation keeps the results, a different one invalidates the archive", async ({ root }) => {
  await written(root, content("run-1"));
  const path = join(root, "run-1", "conversations", "run-1-attempt-0.json.gz");
  const compressed = await readFile(path);
  const plain = gunzipSync(compressed);
  expect(JSON.parse(plain.toString())).toEqual(talk("hello"));

  await writeFile(path, gzipSync(plain.toString().replace("hello", "jello")));
  expect(reason(root, "run-1")).toBe("conversation-mismatch");
  await writeFile(path, compressed.subarray(0, compressed.length - 9));
  expect(reason(root, "run-1")).toBe("conversation-mismatch");
  await writeFile(path, Buffer.alloc(1024 * 1024));
  expect(reason(root, "run-1")).toBe("too-large");

  // 64 MiB of zeros in a file of plausible size. Reading must stop at the size run.json declares.
  await written(root, content("run-1"), "x".repeat(80 * 1024));
  await writeFile(path, gzipSync(Buffer.alloc(64 * 1024 * 1024)));
  const before = process.memoryUsage().arrayBuffers;
  expect(reason(root, "run-1")).toBe("conversation-mismatch");
  expect(process.memoryUsage().arrayBuffers - before).toBeLessThan(8 * 1024 * 1024);

  await rm(path);
  const read = Result.getOrThrow(readRunArchive(root, "run-1"));
  expect(read.run.gradings).toHaveLength(2);
  expect(read.conversations.size).toBe(0);
});

// @feature docs/feature/result-retention/README.md#archive-compatibility
test("links and special files are never followed", async ({ root }) => {
  await written(root, content("run-1"));
  const outside = join(root, "..", "outside");
  await rename(join(root, "run-1"), outside);
  await symlink(outside, join(root, "run-1"));
  expect(listRunArchives(root)).toEqual(["run-1"]);
  expect(reason(root, "run-1")).toBe("not-regular-file");
  // Removing the archive removes the link, not the directory behind it.
  await Effect.runPromise(removeRunArchive(root, "run-1"));
  expect(await readdir(outside)).toContain("run.json");

  await written(root, content("run-1"));
  const runJson = join(root, "run-1", "run.json");
  await rm(runJson);
  await symlink(join(outside, "run.json"), runJson);
  expect(reason(root, "run-1")).toBe("not-regular-file");
});

// @feature docs/feature/result-retention/README.md#archive-convergence
test("only the current user can read an archive, and rewriting replaces a damaged one", async ({ root }) => {
  await written(root, content("run-1"));
  const mode = async (...path: string[]) => (await stat(join(root, ...path))).mode & 0o777;
  expect(await mode("run-1")).toBe(0o700);
  expect(await mode("run-1", "conversations")).toBe(0o700);
  expect(await mode("run-1", "run.json")).toBe(0o600);
  expect(await mode("run-1", "conversations", "run-1-attempt-0.json.gz")).toBe(0o600);

  const intact = await lstat(join(root, "run-1", "run.json"));
  await written(root, content("run-1"));
  expect((await lstat(join(root, "run-1", "run.json"))).ino).toBe(intact.ino);

  await truncate(join(root, "run-1", "run.json"), 40);
  await mkdir(join(root, ".run-1~interrupted"));
  await written(root, content("run-1"));
  expect(reason(root, "run-1")).toBe("ready");
  await writeFile(join(root, "run-1", "conversations", "run-1-attempt-0.json.gz"), "damaged");
  await written(root, content("run-1"));
  expect(reason(root, "run-1")).toBe("ready");
  expect(await readdir(root)).toEqual(["run-1"]);
});

// @feature docs/feature/result-retention/README.md#archive-roundtrip
test("a conversation above the size limit is left out and reported, the results are kept", async ({ root }) => {
  const run = content("run-1");
  const receipt = await Effect.runPromise(
    writeRunArchive(
      root,
      run,
      (id) => Effect.succeed(talk(id.endsWith("-0") ? "x".repeat(4096) : "short")),
      placeIn(root, "run-1"),
      { maximumConversationBytes: 4096 },
    ),
  );
  expect(receipt.omittedConversations).toEqual(["run-1-attempt-0"]);
  const read = Result.getOrThrow(readRunArchive(root, "run-1"));
  expect(read.run.attempts.map((attempt) => attempt.conversationOmitted)).toEqual(["too-large", undefined]);
  expect([...read.conversations.keys()]).toEqual(["run-1-attempt-1"]);
  await resign(root, "run-1", (value) => {
    value.attempts[1].conversationOmitted = "too-large";
  });
  expect(reason(root, "run-1")).toBe("shape-invalid");
});

// @feature docs/feature/result-retention/README.md#archive-roundtrip
test("an unknown evaluation kind stays unknown", async ({ root }) => {
  const run = content("run-1");
  const evals = run.evals.map(({ evaluationKind: _, ...entry }) => entry);
  await written(root, { ...run, evals });
  expect(Result.getOrThrow(readRunArchive(root, "run-1")).run.evals).toEqual(evals);
});

// @feature docs/feature/result-retention/README.md#archive-convergence
test("a loaded archive is written again from its own bytes, unknown fields included", async ({ root }) => {
  await written(root, content("run-1"));
  await resign(root, "run-1", (run) => {
    run.later = "kept";
  });
  const before = await readFile(join(root, "run-1", "run.json"));
  const read = Result.getOrThrow(readRunArchive(root, "run-1"));
  await rm(root, { recursive: true });
  await Effect.runPromise(restoreRunArchive(root, read, placeIn(root, "run-1")));
  expect(await readFile(join(root, "run-1", "run.json"))).toEqual(before);
  expect(Result.getOrThrow(readRunArchive(root, "run-1"))).toEqual(read);
});

// @feature docs/feature/result-retention/README.md#archive-convergence
test("the write-open check reads only run.json and never asks for a removed conversation", async ({ root }) => {
  await written(root, content("run-1"));
  await mkdir(join(root, ".run-1~interrupted"));
  const file = join(root, "run-1", "conversations", "run-1-attempt-0.json.gz");
  await writeFile(file, "damaged");
  expect(isRunArchiveReady(root, "run-1")).toBe(true);
  const damaged = readRunArchive(root, "run-1");
  expect(Result.isFailure(damaged) && damaged.failure.message).toMatch(
    /run-1-attempt-0\.json\.gz.*Delete this file to keep the results/u,
  );
  await rm(file);
  expect(isRunArchiveReady(root, "run-1")).toBe(true);
  await Effect.runPromise(removeUnfinishedRunArchives(root, "run-1"));
  expect(await readdir(root)).toEqual(["run-1"]);
  expect(await readdir(join(root, "run-1", "conversations"))).toEqual([]);

  await mkdir(join(root, ".run-1~interrupted"));
  await truncate(join(root, "run-1", "run.json"), 40);
  expect(isRunArchiveReady(root, "run-1")).toBe(false);
  // Without a valid archive the unfinished directory can still belong to a running writer.
  await Effect.runPromise(removeUnfinishedRunArchives(root, "run-1"));
  expect((await readdir(root)).sort()).toEqual([".run-1~interrupted", "run-1"]);
});

// @feature docs/feature/result-retention/README.md#archive-convergence
test("concurrent writers of one Run leave one valid archive", async ({ root }) => {
  const results = await Promise.all(Array.from({ length: 6 }, () => write(root, content("run-1"))));
  expect(results.filter(Result.isFailure)).toEqual([]);
  expect(reason(root, "run-1")).toBe("ready");
  expect(await readdir(root)).toEqual(["run-1"]);
});

// @feature docs/feature/result-retention/README.md#archive-convergence
test("a failed write reports the file system error and leaves no partial archive", async ({ root }) => {
  await mkdir(root, { mode: 0o500 });
  const denied = await write(root, content("run-1"));
  expect(Result.isFailure(denied) && denied.failure).toMatchObject({ runId: "run-1", code: "EACCES" });
  await chmod(root, 0o700);
  expect(await readdir(root)).toEqual([]);

  const failing = await Effect.runPromise(
    Effect.exit(
      writeRunArchive(
        root,
        content("run-1"),
        () => Effect.die("conversation reader stopped"),
        placeIn(root, "run-1"),
      ),
    ),
  );
  expect(failing._tag).toBe("Failure");
  expect(await readdir(root)).toEqual([]);
  await written(root, content("run-1"));
  expect(reason(root, "run-1")).toBe("ready");
});

// @feature docs/feature/result-retention/README.md#archive-convergence
test("removal deletes run.json first, takes interrupted writes along and can be repeated", async ({ root }) => {
  await written(root, content("run-1"));
  await written(root, content("run-10"));
  await mkdir(join(root, ".run-1~interrupted"));
  await writeFile(join(root, ".run-1~interrupted", "conversation"), "private");
  const conversations = join(root, "run-1", "conversations");
  await chmod(conversations, 0o500);
  const denied = await Effect.runPromise(Effect.result(removeRunArchive(root, "run-1")));
  expect(Result.isFailure(denied) && denied.failure).toMatchObject({ runId: "run-1", code: "EACCES" });
  // Without run.json the rest is not an archive and cannot be loaded.
  expect(listRunArchives(root)).toEqual(["run-10"]);
  await chmod(conversations, 0o700);
  await Effect.runPromise(removeRunArchive(root, "run-1"));
  await Effect.runPromise(removeRunArchive(root, "run-1"));
  expect(await readdir(root)).toEqual(["run-10"]);
});

// @feature docs/feature/result-retention/README.md#archive-convergence
test("a withdrawn archive cannot be loaded, and comes back only when the deletion fails", async ({ root }) => {
  await written(root, content("run-1"));
  await mkdir(join(root, ".run-1~interrupted"));
  const bytes = await readFile(join(root, "run-1", "run.json"));
  const { restore } = withdrawRunArchive(root, "run-1");
  expect(listRunArchives(root)).toEqual([]);
  restore();
  expect(listRunArchives(root)).toEqual(["run-1"]);
  expect(await readFile(join(root, "run-1", "run.json"))).toEqual(bytes);

  await chmod(root, 0o500);
  expect(() => withdrawRunArchive(root, "run-1")).toThrow(
    expect.objectContaining({ _tag: "RunArchiveFileError", operation: "delete", code: "EACCES" }),
  );
  await chmod(root, 0o700);
  expect(isRunArchiveReady(root, "run-1")).toBe(true);

  // The process stops before the deletion commits: the Run is still there and its archive is written again.
  withdrawRunArchive(root, "run-1");
  expect(isRunArchiveReady(root, "run-1")).toBe(false);
  await written(root, content("run-1"));
  expect(await readdir(root)).toEqual(["run-1"]);

  withdrawRunArchive(root, "run-1");
  await Effect.runPromise(removeRunArchive(root, "run-1"));
  expect(await readdir(root)).toEqual([]);
  // A Run without an archive is deleted the same way.
  withdrawRunArchive(root, "run-1").restore();
  expect(await readdir(root)).toEqual([]);
});

// @feature docs/feature/result-retention/README.md#old-store-untouched
test("a new store never replaces one that is already there", async ({ root }) => {
  await mkdir(root);
  const [fresh, other, store] = [join(root, "fresh"), join(root, "other"), join(root, "record-4.sqlite")];
  await writeFile(fresh, "first");
  await writeFile(other, "second");
  expect(placeNewStore(fresh, store)).toBe("placed");
  expect(placeNewStore(other, store)).toBe("already-exists");
  expect(await readFile(store, "utf8")).toBe("first");
  expect(() => placeNewStore(join(root, "missing"), join(root, "record-5.sqlite"))).toThrow("ENOENT");
  expect((await readdir(root)).sort()).toEqual(["fresh", "other", "record-4.sqlite"]);
});

// @feature docs/feature/result-retention/README.md#archive-roundtrip
test("loading order puts referenced Runs first and rejects Runs whose source is missing", async () => {
  const decoded = (run: ArchivedRunContent): ArchivedRun =>
    Result.getOrThrow(decodeArchivedRun(run.runId, Result.getOrThrow(encodeArchivedRun(run))));
  const runs = [
    decoded(content("b-late", { created: 40, origin: "a-first" })),
    decoded(content("a-first", { created: 20 })),
    decoded(content("other-project", { created: 20 })),
    decoded(content("orphan", { created: 50, origin: "gone" })),
    decoded(content("orphan-user", { created: 60, origin: "orphan" })),
  ];
  const plan = planArchiveLoad(runs);
  expect(plan.runs.map((run) => run.runId)).toEqual(["a-first", "other-project", "b-late"]);
  expect(plan.invalid.map(({ runId, reason: why }) => [runId, why])).toEqual([
    ["orphan", "reference-missing"],
    ["orphan-user", "reference-missing"],
  ]);
  expect(planArchiveLoad([...runs].reverse())).toEqual(plan);
});

// @feature docs/feature/result-retention/README.md#archive-roundtrip
test("a Run that reuses a regraded result needs the Run that published the grading", () => {
  const base = content("origin", { created: 10 });
  const reference = { originRunId: "origin", attemptId: "origin-attempt-0" };
  /** A Run without Attempts of its own that points to the first Attempt of `origin`. */
  const pointing = (runId: string, created: number, action: "regraded" | "carried", gradingId: string) =>
    ({
      ...base,
      runId,
      createdRevision: created,
      closeRevision: created + 5,
      slots: [{ ...base.slots[0]!, slotId: `${runId}-slot`, result: { ...reference, action, gradingId, revision: created + 1 } }],
      attempts: [],
      gradings:
        action === "regraded"
          ? [{ ...base.gradings[0]!, gradingId, cause: "replayed", baseGradingId: gradingOf("origin", 0), verdict: "failed" }]
          : [],
    }) satisfies ArchivedRunContent;
  const decoded = (run: ArchivedRunContent) =>
    Result.getOrThrow(decodeArchivedRun(run.runId, Result.getOrThrow(encodeArchivedRun(run))));
  const origin = decoded(base);
  const regrade = decoded(pointing("regrade", 20, "regraded", SECOND));
  const carried = decoded(pointing("carried", 30, "carried", SECOND));
  expect(planArchiveLoad([carried, regrade, origin]).runs.map((run) => run.runId)).toEqual([
    "origin",
    "regrade",
    "carried",
  ]);
  const incomplete = planArchiveLoad([carried, origin]);
  expect(incomplete.runs.map((run) => run.runId)).toEqual(["origin"]);
  expect(incomplete.invalid[0]).toMatchObject({ runId: "carried", reason: "reference-missing" });
});
