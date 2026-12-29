import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { withInspectionQuery, withInspectionReader } from "../../packages/niceeval/src/inspection/host.ts";
import {
  aggregateTimingBreakdowns,
  pairToolCalls,
  parseShellToolCall,
  summarizeAttemptTimingBreakdown,
  type InspectionTimingBreakdown,
} from "../../packages/niceeval/src/inspection/timing-breakdown.ts";
import { computePlanDigest, mergeInspectionEvalMeta } from "../../packages/niceeval/src/inspection/reader.ts";
import type {
  InspectionAttemptTimingActivity,
  InspectionAttemptTraceItem,
  InspectionEvalMeta,
} from "../../packages/niceeval/src/inspection/reader-types.ts";

const execFileAsync = promisify(execFile);

const SANDBOX_FIXTURE = fileURLToPath(
  new URL("../integration/fixtures/inspection-core/sandbox.ts.txt", import.meta.url),
);
const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const EXPORT_TRANSFER_URL = new URL("../../packages/niceeval/src/run/host/transfer.ts", import.meta.url).href;
const PROJECT_STATE_DB_URL = new URL(
  "../../packages/niceeval/src/record/sqlite/project-state-database.ts",
  import.meta.url,
).href;

describe("timing-breakdown pure helpers", () => {
  test("timing-breakdown.ts is strictly browser-neutral with zero Node imports", async () => {
    const source = await readFile(
      fileURLToPath(new URL("../../packages/niceeval/src/inspection/timing-breakdown.ts", import.meta.url)),
      "utf8",
    );
    expect(source).not.toMatch(/from\s+["']node:/);
    expect(source).not.toMatch(/import\s+["']node:/);
  });

  test("summarizeAttemptTimingBreakdown returns null for empty or invalid timing intervals", () => {
    expect(summarizeAttemptTimingBreakdown([])).toBeNull();
    expect(
      summarizeAttemptTimingBreakdown([
        { activityId: "a1", phase: "agent.send", startOffsetMs: -1, durationMs: 100, parentActivityId: null },
        { activityId: "a2", phase: "agent.send", startOffsetMs: Number.NaN, durationMs: 100, parentActivityId: null },
        {
          activityId: "a3",
          phase: "agent.send",
          startOffsetMs: 0,
          durationMs: Number.POSITIVE_INFINITY,
          parentActivityId: null,
        },
        { activityId: "a4", phase: "agent.send", startOffsetMs: 10, durationMs: -5, parentActivityId: null },
      ]),
    ).toBeNull();
  });

  test("summarizeAttemptTimingBreakdown computes interval unions and matches 4cd473eff execution-root semantics", () => {
    const activities: readonly InspectionAttemptTimingActivity[] = [
      // Overlapping prepare roots (0..120 and 80..250 -> union 250)
      {
        activityId: "r-setup",
        sequence: 1,
        label: "sandbox.create",
        phase: "attempt.before",
        startOffsetMs: 0,
        durationMs: 120,
        outcome: "completed",
        parentActivityId: null,
      },
      {
        activityId: "r-prepare",
        sequence: 2,
        label: "sandbox.prepare",
        phase: "sandbox.prepare",
        startOffsetMs: 80,
        durationMs: 170,
        outcome: "completed",
        parentActivityId: null,
      },
      {
        activityId: "c-prepare-cmd",
        sequence: 3,
        label: "sandbox.command",
        phase: "sandbox.command",
        startOffsetMs: 100,
        durationMs: 100,
        outcome: "completed",
        parentActivityId: "r-prepare",
      },
      {
        activityId: "r-install",
        sequence: 4,
        label: "agent.install",
        phase: "agent.install",
        startOffsetMs: 250,
        durationMs: 50,
        outcome: "completed",
        parentActivityId: null,
      },
      // eval.run root spanning 300..1300 with two disjoint agent.send children (350..700 and 800..1250 -> 800)
      {
        activityId: "r-eval",
        sequence: 5,
        label: "eval.run",
        phase: "eval.run",
        startOffsetMs: 300,
        durationMs: 1_000,
        outcome: "completed",
        parentActivityId: null,
      },
      {
        activityId: "c-turn1",
        sequence: 6,
        label: "turn1",
        phase: "agent.send",
        startOffsetMs: 350,
        durationMs: 350,
        outcome: "completed",
        parentActivityId: "r-eval",
      },
      {
        activityId: "c-turn2",
        sequence: 7,
        label: "turn2",
        phase: "agent.send",
        startOffsetMs: 800,
        durationMs: 450,
        outcome: "completed",
        parentActivityId: "r-eval",
      },
      // Pre-verdict workspace.diff (1300..1350): included in executionMs AND teardownMs
      {
        activityId: "r-diff",
        sequence: 8,
        label: "workspace.diff",
        phase: "attempt.after",
        startOffsetMs: 1_300,
        durationMs: 50,
        outcome: "completed",
        parentActivityId: null,
      },
      // Assertion evaluation (1350..1600) with nested judge child (1360..1550 -> union still 250)
      {
        activityId: "r-assert",
        sequence: 9,
        label: "assertions.evaluate",
        phase: "assertion.evaluate",
        startOffsetMs: 1_350,
        durationMs: 250,
        outcome: "completed",
        parentActivityId: null,
      },
      {
        activityId: "c-judge",
        sequence: 10,
        label: "judge.request",
        phase: "assertion.evaluate",
        startOffsetMs: 1_360,
        durationMs: 190,
        outcome: "completed",
        parentActivityId: "r-assert",
      },
      // Post-verdict closing teardown (1600..1950): excluded from executionMs, included in teardownMs
      {
        activityId: "r-stop",
        sequence: 11,
        label: "sandbox.stop",
        phase: "attempt.after",
        startOffsetMs: 1_600,
        durationMs: 300,
        outcome: "completed",
        parentActivityId: null,
      },
      {
        activityId: "r-telemetry",
        sequence: 12,
        label: "telemetry.collect",
        phase: "attempt.after",
        startOffsetMs: 1_850,
        durationMs: 100,
        outcome: "completed",
        parentActivityId: null,
      },
    ];

    expect(summarizeAttemptTimingBreakdown(activities)).toEqual({
      executionMs: 1_600,
      agentMs: 800,
      prepareMs: 300,
      assertionMs: 250,
      teardownMs: 400, // [1300..1350] (50) + [1600..1950] (350)
    });
  });

  test("summarizeAttemptTimingBreakdown categorizes explicit raw phase names without label", () => {
    const breakdown = summarizeAttemptTimingBreakdown([
      { activityId: "a1", phase: "sandbox.queue", startOffsetMs: 0, durationMs: 20, parentActivityId: null },
      { activityId: "a2", phase: "sandbox.create", startOffsetMs: 20, durationMs: 30, parentActivityId: null },
      { activityId: "a3", phase: "sandbox.prepare.eval", startOffsetMs: 50, durationMs: 40, parentActivityId: null },
      { activityId: "a4", phase: "agent.before", startOffsetMs: 90, durationMs: 10, parentActivityId: null },
      { activityId: "a5", phase: "telemetry.configure", startOffsetMs: 100, durationMs: 10, parentActivityId: null },
      { activityId: "a6", phase: "workspace.baseline", startOffsetMs: 110, durationMs: 10, parentActivityId: null },
      { activityId: "a7", phase: "attempt.setup", startOffsetMs: 120, durationMs: 10, parentActivityId: null },
      { activityId: "a8", phase: "agent.send", startOffsetMs: 130, durationMs: 200, parentActivityId: null },
      { activityId: "a9", phase: "verdict.fold", startOffsetMs: 330, durationMs: 20, parentActivityId: null },
      { activityId: "a10", phase: "sandbox.cleanup", startOffsetMs: 350, durationMs: 50, parentActivityId: null },
      { activityId: "a11", phase: "telemetry.settle", startOffsetMs: 380, durationMs: 40, parentActivityId: null },
    ]);

    expect(breakdown).toEqual({
      executionMs: 350,
      agentMs: 200,
      prepareMs: 130,
      assertionMs: 20,
      teardownMs: 70,
    });
  });

  test("aggregateTimingBreakdowns sums non-null entries and returns null when empty", () => {
    expect(aggregateTimingBreakdowns([])).toBeNull();
    expect(aggregateTimingBreakdowns([null, undefined])).toBeNull();

    const first: InspectionTimingBreakdown = {
      executionMs: 100,
      agentMs: 60,
      prepareMs: 20,
      assertionMs: 15,
      teardownMs: 5,
    };
    const second: InspectionTimingBreakdown = {
      executionMs: 250,
      agentMs: 150,
      prepareMs: 40,
      assertionMs: 50,
      teardownMs: 10,
    };
    expect(aggregateTimingBreakdowns([null, first, undefined, second])).toEqual({
      executionMs: 350,
      agentMs: 210,
      prepareMs: 60,
      assertionMs: 65,
      teardownMs: 15,
    });
  });

  test("parseShellToolCall safely parses shell JSON, plain outputs, and never throws on invalid inputs", () => {
    expect(
      parseShellToolCall(
        { tool: "command_execution", inputPreview: JSON.stringify({ command: "pnpm test" }) },
        { outputPreview: JSON.stringify({ output: "all passed\n", exit_code: 0 }) },
      ),
    ).toEqual({
      command: "pnpm test",
      exitCode: 0,
      output: "all passed\n",
    });

    expect(
      parseShellToolCall(
        { tool: "Bash", inputPreview: JSON.stringify({ cmd: ["bash", "-lc", "ls -la"] }) },
        { outputPreview: "file1.ts\nfile2.ts" },
      ),
    ).toEqual({
      command: "bash -lc ls -la",
      output: "file1.ts\nfile2.ts",
    });

    expect(
      parseShellToolCall(
        { tool: "shell", inputPreview: JSON.stringify({ command: "false" }) },
        { outputPreview: JSON.stringify({ output: null, exitCode: 1 }) },
      ),
    ).toEqual({
      command: "false",
      exitCode: 1,
      output: null,
    });

    expect(parseShellToolCall({ tool: "shell", inputPreview: "echo hi" })).toEqual({
      command: "echo hi",
    });

    expect(parseShellToolCall({ tool: "read_file", inputPreview: JSON.stringify({ path: "a.ts" }) })).toBeNull();
    expect(parseShellToolCall({ tool: "bash", inputPreview: "{invalid truncated json" })).toBeNull();
    expect(parseShellToolCall({ tool: "bash", inputPreview: JSON.stringify({ notACommand: true }) })).toBeNull();
    expect(parseShellToolCall({ tool: "bash", inputPreview: "   " })).toBeNull();
  });

  test("pairToolCalls pairs by toolOccurrenceId, handles concurrent/unpaired calls, and falls back when unkeyed", () => {
    const items: readonly InspectionAttemptTraceItem[] = [
      {
        itemId: "i1",
        kind: "message",
        role: "assistant",
        turnId: "turn_1",
        sequence: 1,
        text: "Running tools",
        truncated: false,
      },
      {
        itemId: "i2",
        kind: "tool-call",
        tool: "command_execution",
        toolOccurrenceId: "tool_a",
        turnId: "turn_1",
        sequence: 2,
        inputPreview: JSON.stringify({ command: "echo first" }),
        truncated: true,
      },
      {
        itemId: "i3",
        kind: "tool-call",
        tool: "read_file",
        toolOccurrenceId: "tool_b",
        turnId: "turn_1",
        sequence: 3,
        inputPreview: JSON.stringify({ path: "README.md" }),
        truncated: false,
      },
      // Result B arrives before Result A (concurrent tool execution)
      {
        itemId: "i4",
        kind: "tool-result",
        toolOccurrenceId: "tool_b",
        outcome: "completed",
        turnId: "turn_1",
        sequence: 4,
        outputPreview: "# Readme",
        truncated: false,
      },
      {
        itemId: "i5",
        kind: "tool-result",
        toolOccurrenceId: "tool_a",
        outcome: "completed",
        turnId: "turn_1",
        sequence: 5,
        outputPreview: JSON.stringify({ output: "first\n", exit_code: 0 }),
        truncated: true,
      },
      // Unpaired shell call
      {
        itemId: "i6",
        kind: "tool-call",
        tool: "bash",
        toolOccurrenceId: "tool_orphan",
        turnId: "turn_2",
        sequence: 6,
        inputPreview: JSON.stringify({ command: "sleep 60" }),
        truncated: false,
      },
      // Unkeyed fallback pair
      {
        itemId: "i7",
        kind: "tool-call",
        tool: "shell",
        toolOccurrenceId: null,
        turnId: "turn_3",
        sequence: 7,
        inputPreview: JSON.stringify({ command: "pwd" }),
        truncated: false,
      },
      {
        itemId: "i8",
        kind: "tool-result",
        toolOccurrenceId: null,
        outcome: "completed",
        turnId: "turn_3",
        sequence: 8,
        outputPreview: "/workspace",
        truncated: false,
      },
    ];

    expect(pairToolCalls(items)).toEqual([
      {
        toolOccurrenceId: "tool_a",
        tool: "command_execution",
        turnId: "turn_1",
        callSequence: 2,
        resultSequence: 5,
        outcome: "completed",
        inputPreview: JSON.stringify({ command: "echo first" }),
        outputPreview: JSON.stringify({ output: "first\n", exit_code: 0 }),
        inputTruncated: true,
        outputTruncated: true,
        shell: { command: "echo first", exitCode: 0, output: "first\n" },
      },
      {
        toolOccurrenceId: "tool_b",
        tool: "read_file",
        turnId: "turn_1",
        callSequence: 3,
        resultSequence: 4,
        outcome: "completed",
        inputPreview: JSON.stringify({ path: "README.md" }),
        outputPreview: "# Readme",
        inputTruncated: false,
        outputTruncated: false,
      },
      {
        toolOccurrenceId: "tool_orphan",
        tool: "bash",
        turnId: "turn_2",
        callSequence: 6,
        resultSequence: null,
        outcome: null,
        inputPreview: JSON.stringify({ command: "sleep 60" }),
        inputTruncated: false,
        outputTruncated: false,
        shell: { command: "sleep 60" },
      },
      {
        toolOccurrenceId: null,
        tool: "shell",
        turnId: "turn_3",
        callSequence: 7,
        resultSequence: 8,
        outcome: "completed",
        inputPreview: JSON.stringify({ command: "pwd" }),
        outputPreview: "/workspace",
        inputTruncated: false,
        outputTruncated: false,
        shell: { command: "pwd", output: "/workspace" },
      },
    ]);
  });
});

describe("planDigest and eval metadata merge helpers", () => {
  test("computePlanDigest is deterministic, sensitive to plan changes, and fails closed on missing digests", () => {
    const evals = {
      alpha: { definitionDigest: "a".repeat(64) },
      beta: { definitionDigest: "b".repeat(64) },
    };
    const cellsOrder1 = [
      { evalId: "beta", attemptOrdinal: 1, scoreMax: 10 },
      { evalId: "alpha", attemptOrdinal: 1, scoreMax: 5 },
    ];
    const cellsOrder2 = [
      { evalId: "alpha", attemptOrdinal: 1, scoreMax: 5 },
      { evalId: "beta", attemptOrdinal: 1, scoreMax: 10 },
    ];

    const digest1 = computePlanDigest(cellsOrder1, evals);
    const digest2 = computePlanDigest(cellsOrder2, evals);
    expect(digest1).toMatch(/^[a-f0-9]{64}$/);
    expect(digest1).toBe(digest2);

    // Changing scoreMax, attemptOrdinal, or definitionDigest alters the digest
    expect(
      computePlanDigest(
        [
          { evalId: "alpha", attemptOrdinal: 1, scoreMax: 6 },
          { evalId: "beta", attemptOrdinal: 1, scoreMax: 10 },
        ],
        evals,
      ),
    ).not.toBe(digest1);
    expect(
      computePlanDigest(cellsOrder1, {
        alpha: { definitionDigest: "c".repeat(64) },
        beta: { definitionDigest: "b".repeat(64) },
      }),
    ).not.toBe(digest1);

    // Empty or incomplete definitionDigest returns null
    expect(computePlanDigest([], evals)).toBeNull();
    expect(
      computePlanDigest(cellsOrder1, {
        alpha: { definitionDigest: "a".repeat(64) },
        beta: { definitionDigest: null },
      }),
    ).toBeNull();
  });

  test("mergeInspectionEvalMeta preserves and backfills optional title and domain cleanly", () => {
    const newer: InspectionEvalMeta = {
      evalId: "alpha",
      title: "Alpha Title",
      description: null,
      tags: ["core"],
      definitionDigest: "d1",
    };
    const older: InspectionEvalMeta = {
      evalId: "alpha",
      title: "Old Title",
      domain: "coding",
      description: "Older desc",
      tags: ["legacy"],
      definitionDigest: "d0",
    };
    expect(mergeInspectionEvalMeta(newer, older)).toEqual({
      evalId: "alpha",
      title: "Alpha Title",
      domain: "coding",
      description: "Older desc",
      tags: ["core"],
      definitionDigest: "d1",
    });
  });
});

describe("InspectionReader SDK upgrades on portable Record and recordBytes", () => {
  let cwd = "";
  let runAId = "";
  let runBId = "";
  let runRevisedId = "";
  let exportedPath = "";
  let recordBytes: Uint8Array;

  const longCommandSuffix = "x".repeat(1_800);
  const longOutputSuffix = "y".repeat(1_800);
  const longMessageSuffix = "m".repeat(1_800);
  const largeOutputPayload = "z".repeat(4_000);

  beforeAll(async () => {
    cwd = await mkdtemp(join(tmpdir(), "niceeval-reader-sdk-test-"));
    await Promise.all(
      ["evals", "experiments", "node_modules"].map((dir) => mkdir(join(cwd, dir), { recursive: true })),
    );
    await symlink(
      dirname(fileURLToPath(import.meta.resolve("effect/package.json"))),
      join(cwd, "node_modules", "effect"),
      "dir",
    );
    await symlink(join(REPO_ROOT, "packages", "niceeval"), join(cwd, "node_modules", "niceeval"), "dir");

    await writeFile(join(cwd, "package.json"), JSON.stringify({ type: "module" }));
    await writeFile(join(cwd, "sandbox.ts"), await readFile(SANDBOX_FIXTURE, "utf8"));
    await writeFile(
      join(cwd, "niceeval.config.ts"),
      `import { defineConfig } from "niceeval";
export default defineConfig({ maxConcurrency: 1 });
`,
    );

    await writeFile(
      join(cwd, "agent.ts"),
      `import { completeEvidenceCoverage, defineSandboxAgent } from "niceeval/adapter";
import { shell } from "niceeval/sandbox";

const LONG_CMD = "echo " + "x".repeat(1800) + " END_CMD_SENTINEL";
const LONG_OUT = "out " + "y".repeat(1800) + " END_OUT_SENTINEL";
const LONG_MSG = "sdk-agent-reply-ok " + "m".repeat(1800) + " END_MSG_SENTINEL";
const LARGE_OUT = "z".repeat(4000) + " END_FILE_SENTINEL";

export const sdkTestAgent = defineSandboxAgent({
  name: "sdk-test-agent",
  evidenceCoverage: completeEvidenceCoverage,
  install: { identity: { agent: "sdk-test-agent", version: "1", revision: "1" }, probe: shell("true") },
  async send(_input, ctx) {
    await ctx.sandbox.writeText("changed-by-agent.txt", "hello from sdk test\\n");
    return {
      status: "completed",
      data: "sdk-agent-reply-ok",
      events: [
        {
          type: "operation.started",
          operationId: "shell-1",
          operation: { kind: "tool", name: "command_execution", input: { command: LONG_CMD } },
        },
        {
          type: "operation.finished",
          operationId: "shell-1",
          kind: "tool",
          output: { output: LONG_OUT, exit_code: 0 },
          status: "completed",
        },
        {
          type: "operation.started",
          operationId: "file-1",
          operation: { kind: "tool", name: "read_file", input: { path: "big.log" } },
        },
        {
          type: "operation.finished",
          operationId: "file-1",
          kind: "tool",
          output: LARGE_OUT,
          status: "completed",
        },
        {
          type: "operation.started",
          operationId: "rec-trunc-1",
          operation: { kind: "tool", name: "grep", input: { pattern: "foo" } },
        },
        {
          type: "operation.finished",
          operationId: "rec-trunc-1",
          kind: "tool",
          output: "partial",
          truncated: [{ path: "output", originalBytes: 500000 }],
          status: "completed",
        },
        {
          type: "message",
          role: "assistant",
          text: LONG_MSG,
        },
      ],
    };
  },
});
`,
    );

    await writeFile(
      join(cwd, "evals", "task.eval.ts"),
      `import { defineScoreEval } from "niceeval";
import { includes } from "niceeval/expect";
import sandbox from "../sandbox.ts";

export default defineScoreEval({
  title: "SDK Reader Task",
  domain: "inspection",
  description: "SDK reader summary and trace test",
  tags: ["sdk"],
  sandbox,
  async test(t) {
    const turn = await t.send("run task");
    t.check(turn.reply, includes("sdk-agent-reply-ok")).score(5).label("reply-ok");
    t.check(turn.reply, includes("missing-token")).score(5).label("reply-miss");
    t.check(turn.reply, includes("sdk-agent")).gate().label("non-scored-pass");
  },
});
`,
    );

    await writeFile(
      join(cwd, "experiments", "exp-a.ts"),
      `import { defineExperiment } from "niceeval";
import { sdkTestAgent } from "../agent.ts";

export default defineExperiment({
  displayName: "Exp A",
  adapter: sdkTestAgent,
  model: "mock-model-a",
});
`,
    );

    await writeFile(
      join(cwd, "experiments", "exp-b.ts"),
      `import { defineExperiment } from "niceeval";
import { sdkTestAgent } from "../agent.ts";

export default defineExperiment({
  displayName: "Exp B",
  adapter: sdkTestAgent,
  model: "mock-model-b",
});
`,
    );

    exportedPath = join(cwd, "portable-sdk.sqlite");
    const driverPath = join(cwd, "run-fixture.mjs");
    await writeFile(
      driverPath,
      `import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";
import { experimentHost } from "niceeval/experiment/host";
import { exportRuns } from ${JSON.stringify(EXPORT_TRANSFER_URL)};
import { ProjectStateDatabaseLive } from ${JSON.stringify(PROJECT_STATE_DB_URL)};

const cwd = process.argv[2];
const outPath = process.argv[3];

async function runExp(selector) {
  const planned = await Effect.runPromise(
    experimentHost.invocation.plan({
      cwd,
      experimentSelector: selector,
      config: { maxConcurrency: 1 },
      overrides: { rerun: "all" },
    }),
  );
  if (planned.status !== "ready") throw new Error("Plan failed: " + JSON.stringify(planned));
  const result = await Effect.runPromise(experimentHost.invocation.run({ plan: planned.plan }));
  return result.receipt.createdRunIds[0];
}

const runAId = await runExp("exp-a");
const runBId = await runExp("exp-b");
const evalPath = join(cwd, "evals", "task.eval.ts");
await writeFile(evalPath, (await readFile(evalPath, "utf8")).replace("run task", "run revised task"));
const runRevisedId = await runExp("exp-b");

await Effect.runPromise(
  Effect.scoped(exportRuns(cwd, [runAId, runBId, runRevisedId], outPath).pipe(Effect.provide(ProjectStateDatabaseLive))),
);
process.stdout.write(JSON.stringify({ runAId, runBId, runRevisedId }));
`,
    );

    const { stdout } = await execFileAsync(
      process.execPath,
      ["--conditions=niceeval-source", driverPath, cwd, exportedPath],
      { cwd: REPO_ROOT },
    );
    const ids = JSON.parse(stdout) as { runAId: string; runBId: string; runRevisedId: string };
    runAId = ids.runAId;
    runBId = ids.runBId;
    runRevisedId = ids.runRevisedId;
    recordBytes = new Uint8Array(await readFile(exportedPath));
  }, 90_000);

  afterAll(async () => {
    if (cwd) await rm(cwd, { recursive: true, force: true });
  });

  test("preserves toolOccurrenceId, truncation flags, maxToolPreviewChars, expandTruncatedTrace, and timingBreakdown", async () => {
    await withInspectionReader({ recordBytes }, async (reader) => {
      const snap = await reader.readRunSnapshot(runAId);
      const cell = snap.cells[0]!;
      expect(cell.locator).not.toBeNull();

      // Default bounded read: tool-result keeps toolOccurrenceId AND truncated flags are accurate
      const defaultDetail = await reader.readAttemptDetail(cell.locator!);
      const shellCall = defaultDetail.trace.items.find(
        (item) => item.kind === "tool-call" && item.tool === "command_execution",
      );
      const shellResult = defaultDetail.trace.items.find(
        (item) => item.kind === "tool-result" && item.toolOccurrenceId === shellCall?.toolOccurrenceId,
      );
      expect(shellCall?.toolOccurrenceId).toBeTruthy();
      expect(shellResult?.toolOccurrenceId).toBe(shellCall?.toolOccurrenceId);
      expect(shellCall?.truncated).toBe(true);
      expect(shellResult?.truncated).toBe(true);

      // maxToolPreviewChars is respected (not hardcoded to Math.min(maxTextChars, 1200))
      const tightDetail = await reader.readAttemptDetail(cell.locator!, { maxToolPreviewChars: 80 });
      const tightCall = tightDetail.trace.items.find(
        (item) => item.kind === "tool-call" && item.tool === "command_execution",
      );
      expect(tightCall?.inputPreview).toContain("[truncated");
      expect(tightCall?.inputPreview?.startsWith('{"command":"echo ')).toBe(true);

      // expandTruncatedTrace: true recovers full >1200-char text when not truncated at recording time
      const expandedDetail = await reader.readAttemptDetail(cell.locator!, { expandTruncatedTrace: true });
      const pairs = pairToolCalls(expandedDetail.trace.items);
      const shellPair = pairs.find((pair) => pair.tool === "command_execution");
      expect(shellPair).toBeDefined();
      expect(shellPair?.toolOccurrenceId).toBe(shellCall?.toolOccurrenceId);
      expect(shellPair?.outcome).toBe("completed");
      expect(shellPair?.inputTruncated).toBe(false);
      expect(shellPair?.outputTruncated).toBe(false);
      expect(shellPair?.inputPreview).toContain("END_CMD_SENTINEL");
      expect(shellPair?.outputPreview).toContain("END_OUT_SENTINEL");
      expect(shellPair?.shell).toEqual({
        command: `echo ${longCommandSuffix} END_CMD_SENTINEL`,
        exitCode: 0,
        output: `out ${longOutputSuffix} END_OUT_SENTINEL`,
      });

      // Non-shell tool call also expands cleanly beyond the 1024-byte attempt.trace preview cap
      const filePair = pairs.find((pair) => pair.tool === "read_file");
      expect(filePair).toBeDefined();
      expect(filePair?.outputTruncated).toBe(false);
      expect(filePair?.outputPreview).toContain(`${largeOutputPayload} END_FILE_SENTINEL`);
      expect(filePair?.shell).toBeUndefined();

      // Recording-time truncated tool result stays truncated: true even with expandTruncatedTrace: true
      const recTruncPair = pairs.find((pair) => pair.tool === "grep");
      expect(recTruncPair).toBeDefined();
      expect(recTruncPair?.outputTruncated).toBe(true);

      // Long assistant message also expands cleanly when expandTruncatedTrace: true
      const expandedMsg = expandedDetail.trace.items.find((item) => item.kind === "message" && item.role === "assistant");
      expect(expandedMsg?.truncated).toBe(false);
      expect(expandedMsg?.text).toBe(`sdk-agent-reply-ok ${longMessageSuffix} END_MSG_SENTINEL`);

      // expandTruncatedTrace: true with explicit maxToolPreviewChars / maxTextChars still bounds output
      const boundedExpanded = await reader.readAttemptDetail(cell.locator!, {
        expandTruncatedTrace: true,
        maxToolPreviewChars: 500,
        maxTextChars: 300,
      });
      const boundedShellCall = boundedExpanded.trace.items.find(
        (item) => item.kind === "tool-call" && item.tool === "command_execution",
      );
      expect(boundedShellCall?.truncated).toBe(true);
      expect(boundedShellCall?.inputPreview).toContain("[truncated");
      const boundedMsg = boundedExpanded.trace.items.find((item) => item.kind === "message" && item.role === "assistant");
      expect(boundedMsg?.truncated).toBe(true);
      expect(boundedMsg?.text).toContain("[truncated");

      // sequence preserved on timing activities and timingBreakdown populated on detail
      expect(defaultDetail.timing.activities.length).toBeGreaterThan(0);
      expect(defaultDetail.timing.activities.every((act) => typeof act.sequence === "number")).toBe(true);
      expect(defaultDetail.timingBreakdown).not.toBeNull();
      expect(defaultDetail.timingBreakdown?.executionMs).toBeGreaterThanOrEqual(0);
      expect(defaultDetail.timingBreakdown).toEqual(cell.timingBreakdown);

      // Cell assertionSummary and diffFileCount agree with attempt detail
      expect(cell.assertionSummary).toEqual({
        total: 3,
        passed: 2,
        failed: 1,
        scored: 2,
        unavailable: 0,
      });
      expect(cell.diffFileCount).toBe(defaultDetail.diff.totalFiles);
      expect(cell.diffFileCount).toBeGreaterThanOrEqual(1);
    });
  });

  test("populates planDigest and aggregated timingBreakdown on RunHeader, RunSnapshot, and ExperimentSnapshot", async () => {
    await withInspectionReader({ recordBytes }, async (reader) => {
      const headers = await reader.listRuns({ includeHistory: true });
      const headerA = headers.find((header) => header.runId === runAId)!;
      const headerB = headers.find((header) => header.runId === runBId)!;
      const headerRevised = headers.find((header) => header.runId === runRevisedId)!;

      expect(headerA.planDigest).toMatch(/^[a-f0-9]{64}$/);
      expect(headerA.planDigest).toBe(headerB.planDigest);
      expect(headerRevised.planDigest).toMatch(/^[a-f0-9]{64}$/);
      expect(headerRevised.planDigest).not.toBe(headerA.planDigest);

      expect(headerA.timingBreakdown).not.toBeNull();
      const expA = await reader.readExperimentSnapshot("exp-a");
      expect(expA.planDigest).toBe(headerA.planDigest);
      expect(expA.timingBreakdown).toEqual(headerA.timingBreakdown);
      expect(expA.evals.task?.title).toBe("SDK Reader Task");
      expect(expA.evals.task?.domain).toBe("inspection");
    });
  });

  test("withInspectionReader and withInspectionQuery support recordBytes, reject conflicting inputs, and clean up temp dirs", async () => {
    const tempDirsBefore = new Set(
      (await readdir(tmpdir())).filter((name) => name.startsWith("niceeval-inspection-bytes-")),
    );

    // Rejects when both recordPath and recordBytes are provided
    await expect(
      withInspectionReader({ cwd, recordPath: exportedPath, recordBytes }, () => "never"),
    ).rejects.toThrow(/recordPath.*recordBytes|both/i);
    await expect(
      withInspectionQuery({ cwd, recordPath: exportedPath, recordBytes }, () => "never"),
    ).rejects.toThrow(/recordPath.*recordBytes|both/i);

    // Works with recordBytes alone (no cwd required)
    const queryRunIds = await withInspectionQuery({ recordBytes }, async (query) => {
      const doc = await query.inspect({ kind: "run.list", includeHistory: true });
      return doc.runs.map((run) => run.runId);
    });
    expect(queryRunIds).toContain(runAId);
    expect(queryRunIds).toContain(runBId);
    expect(queryRunIds).toContain(runRevisedId);

    // Cleans up temp dir even when callback throws
    await expect(
      withInspectionReader({ recordBytes }, async () => {
        throw new Error("boom-inside-callback");
      }),
    ).rejects.toThrow("boom-inside-callback");

    // Cleans up temp dir even when recordBytes are invalid
    await expect(
      withInspectionQuery({ recordBytes: new Uint8Array([1, 2, 3, 4]) }, () => "never"),
    ).rejects.toMatchObject({ code: "inspection-source-invalid" });

    const tempDirsAfter = (await readdir(tmpdir())).filter(
      (name) => name.startsWith("niceeval-inspection-bytes-") && !tempDirsBefore.has(name),
    );
    expect(tempDirsAfter).toEqual([]);
  });
});
