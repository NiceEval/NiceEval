import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Result } from "effect";
import { expect, test } from "vitest";
import { invokeCli } from "./fixtures/judge-harness/harness.ts";
import {
  listRunArchives,
  planArchiveLoad,
  readRunArchive,
} from "../../packages/niceeval/src/run/archive/index.ts";

/**
 * Files written by released versions. Add a directory for a new archiveVersion
 * and never write these again: their bytes are what users have on disk.
 */
const samples = fileURLToPath(new URL("./fixtures/run-archive/v1", import.meta.url));
const read = (root: string, runId: string) => Result.getOrThrow(readRunArchive(root, runId));

// @feature docs/feature/result-retention/README.md#archive-compatibility
test("version 1 samples keep their Verdicts, Scores, usage and identities", () => {
  expect(listRunArchives(samples)).toEqual(["run-first", "run-second"]);
  const first = read(samples, "run-first").run;
  const second = read(samples, "run-second").run;
  expect(planArchiveLoad([second, first])).toMatchObject({
    runs: [{ runId: "run-first" }, { runId: "run-second" }],
    invalid: [],
  });
  expect(first.digest).toBe("fcb7a06f22f0fb6be5e04e65312c9bb62926865db7da229ffb985ddbe71a3a66");
  expect(second.digest).toBe("d70a6f7f08fef09c234a2cf3401e69918cfe7cf664221c75210a5a2ef493be72");

  expect(first.gradings.map(({ verdict, score, rawScore, zeroedByGate }) => [verdict, score, rawScore, zeroedByGate])).toEqual([
    ["passed", undefined, undefined, undefined],
    ["errored", undefined, undefined, undefined],
    ["scored", 0, 7.5, true],
    ["skipped", undefined, undefined, undefined],
  ]);
  expect(first.gradings[3]!.skip).toEqual({ reason: "no network", truncated: false });
  expect(first.attempts.map(({ durationMs, inputTokens, outputTokens }) => [durationMs, inputTokens, outputTokens])).toEqual([
    [1500.5, 1200, 340],
    [null, null, null],
    [1500.5, 1200, 340],
    [1500.5, 1200, 340],
  ]);
  expect(first.attempts[0]!.costs).toEqual([{ currency: "USD", amount: 0.0125, basis: "reported" }]);
  expect(first.slots[0]).toMatchObject({
    evalId: "files/rename",
    executionIdentityDigest: "dfb2700ae795d846bddb7541b9617adaa8377d816844053abda131f9a7facfb0",
    gradingIdentityDigest: "7d4270facdc819c42a559668a1a7b9b0d83fd760b52c7cc787c0b91c8e1fecc3",
  });
  expect(first.conditions).toMatchObject({
    displayName: "Codex 基线",
    adapter: { name: "codex", contract: "agent", behaviorRevision: "7" },
    models: { default: { model: "gpt-5", reasoningEffort: "high" }, reviewer: { model: "gpt-5-mini" } },
    model: "gpt-5",
  });
  expect(second.conditions).toEqual({ labels: {}, flags: {} });
  expect(second.slots.map(({ result }) => ("action" in result ? result.action : result.absenceReason))).toEqual([
    "carried",
    "regraded",
    "interrupted-before-publication",
  ]);
  expect(second.gradings).toMatchObject([{ cause: "judge-only", baseGradingId: "GRADE3", score: 7.5 }]);
});

// @feature docs/feature/result-retention/README.md#archive-compatibility
test("version 1 samples tell apart kept, partial, omitted and uncollected conversations", () => {
  const { run, conversations } = read(samples, "run-first");
  expect([...conversations.keys()]).toEqual(["attempt-1", "attempt-2"]);
  expect(conversations.get("attempt-1")!.value.turns[0]!.items).toEqual([
    { kind: "message", role: "user", text: "把 a.txt 改名为 b.txt 🙂" },
    { kind: "tool", name: "shell", outcome: "completed", inputSummary: "mv a.txt b.txt", outputSummary: "" },
    { kind: "other", type: "thinking-summary", summary: "rename" },
    { kind: "message", role: "assistant", text: "Done.\n" },
  ]);
  expect(conversations.get("attempt-2")!.value.coverage).toBe("partial");
  const [, , uncollected, omitted] = run.attempts;
  expect([uncollected!.conversation, uncollected!.conversationOmitted]).toEqual([undefined, undefined]);
  expect([omitted!.conversation, omitted!.conversationOmitted]).toEqual([undefined, "too-large"]);
});

// @feature docs/feature/result-retention/README.md#archive-compatibility
test("damaged samples are refused, and a sample without conversations keeps its results", async () => {
  const root = await mkdtemp(join(tmpdir(), "niceeval-run-archive-samples-"));
  const file = join(root, "run-first", "run.json");
  const reason = () => {
    const result = readRunArchive(root, "run-first");
    return Result.isFailure(result) ? result.failure.reason : "ready";
  };
  try {
    await cp(samples, root, { recursive: true });
    const text = await readFile(file, "utf8");
    await writeFile(file, text.replace('"score": 0,', '"score": 9,'));
    expect(reason()).toBe("digest-mismatch");
    await writeFile(file, text.slice(0, -20));
    expect(reason()).toBe("not-json");
    await writeFile(file, text.replace('"archiveVersion": 1', '"archiveVersion": 2'));
    expect(reason()).toBe("version-unsupported");
    await writeFile(file, text);
    await writeFile(join(root, "run-first", "conversations", "attempt-1.json.gz"), "");
    expect(reason()).toBe("conversation-mismatch");
    await rm(join(root, "run-first", "conversations"), { recursive: true });
    expect(read(root, "run-first").run).toEqual(read(samples, "run-first").run);
    expect(read(root, "run-first").conversations.size).toBe(0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// @feature docs/feature/result-retention/README.md#archive-compatibility
test("version 1 samples load into a new store", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "niceeval-run-archive-samples-"));
  try {
    await cp(samples, join(cwd, ".niceeval", "archive"), { recursive: true });
    const upgraded = await invokeCli(cwd, ["run", "upgrade"]);
    expect(upgraded.stderr).toBe("");
    expect(upgraded.stdout).toContain("Loaded 2 runs, 4 attempts from .niceeval/archive");
    const shown = await invokeCli(cwd, ["show", "run:run-second", "--json"]);
    expect(shown.code, shown.stderr).toBe(0);
    expect(JSON.parse(shown.stdout).run.members).toMatchObject([
      { action: "carried", attempt: { originRunId: "run-first" } },
      { action: "regraded", attempt: { originRunId: "run-first" }, grading: { runId: "run-second" } },
      { action: "interrupted" },
    ]);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
