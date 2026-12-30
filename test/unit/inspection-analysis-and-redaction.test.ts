import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import fc from "fast-check";
import { describe, expect, test } from "vitest";
import { withInspectionReader } from "../../packages/niceeval/src/inspection/host.ts";
import {
  areRunsComparable,
  hasCompleteRunResults,
  inferRunTrack,
  selectCurrentComparableRuns,
  selectFreshCells,
  summarizeRunStability,
  type ComparableRunCell,
  type ComparableRunLike,
} from "../../packages/niceeval/src/inspection/analysis.ts";
import {
  INSPECTION_BUNDLE_SCHEMA_VERSION,
  InspectionBundleDecodeError,
  createBundleInspectionReader,
  decodeInspectionBundle,
  encodeInspectionBundle,
  type InspectionBundleV1,
} from "../../packages/niceeval/src/inspection/bundle.ts";
import type {
  InspectionAttemptDetail,
  InspectionCellSnapshot,
  InspectionRunSnapshot,
} from "../../packages/niceeval/src/inspection/reader-types.ts";
import {
  PublicLeakError,
  PublicRedactionError,
  assertNoUnredactedSecrets,
  assertPublicTextSafe,
  redactPublicText,
  redactPublicValue,
} from "../../packages/niceeval/src/inspection/redaction.ts";
import {
  EvalIdSchema,
  ExperimentIdSchema,
  RunIdSchema,
  Sha256DigestSchema,
  SlotIdSchema,
} from "../../packages/niceeval/src/record/codec/identifiers.ts";
import { NiceEvalRecordAttachments } from "../../packages/niceeval/src/record/family/current.ts";
import { makeRecordRoot, NodeRecordLive, recordHost } from "../../packages/niceeval/src/record/index.ts";
import { ProjectStateDatabaseLive } from "../../packages/niceeval/src/record/sqlite/project-state-database.ts";
import { exportRuns } from "../../packages/niceeval/src/run/host/transfer.ts";
import { closeRun, createRun, publishExecution } from "../../packages/niceeval/src/run/storage/sqlite.ts";

function makeCell(overrides: Partial<InspectionCellSnapshot> = {}): InspectionCellSnapshot {
  return {
    evalId: "alpha",
    attemptOrdinal: 1,
    locator: "@loc-alpha-1",
    originRunId: "run-1",
    verdict: "scored",
    outcome: "completed",
    action: "executed",
    scoreEarned: 8,
    rawScoreEarned: 8,
    zeroedByGate: false,
    scoreMax: 10,
    costUSD: 0.01,
    durationMs: 1200,
    inputTokens: 100,
    uncachedInputTokens: 80,
    cacheReadTokens: 20,
    cacheWriteTokens: 0,
    outputTokens: 50,
    requests: 1,
    turnCount: 1,
    ...overrides,
  };
}

function makeRunSnapshot(overrides: Partial<InspectionRunSnapshot> = {}): InspectionRunSnapshot {
  const runId = overrides.runId ?? "run-1";
  const cells = overrides.cells ?? [
    makeCell({ evalId: "alpha", locator: `@${runId}-alpha-1`, originRunId: runId, scoreEarned: 8, rawScoreEarned: 8, scoreMax: 10 }),
    makeCell({ evalId: "beta", locator: `@${runId}-beta-1`, originRunId: runId, scoreEarned: 6, rawScoreEarned: 6, scoreMax: 10 }),
  ];
  const earned = cells.reduce((sum, cell) => sum + (cell.scoreEarned ?? 0), 0);
  const rawEarned = cells.reduce((sum, cell) => sum + (cell.rawScoreEarned ?? 0), 0);
  const possible = cells.reduce((sum, cell) => sum + (cell.scoreMax ?? 0), 0);
  const base: InspectionRunSnapshot = {
    runId,
    experimentId: "core/model-a",
    displayName: "Model A",
    state: "completed",
    startedAt: "2026-12-29T10:00:00.000Z",
    completedAt: "2026-12-29T10:01:00.000Z",
    adapter: { name: "mock-agent", contract: "v1", behaviorRevision: "1" },
    model: "model-a",
    reasoningEffort: "medium",
    flags: { variant: "base" },
    labels: { track: "core" },
    denominator: { expected: cells.length, published: cells.length, missing: 0 },
    coverage: { state: "complete", observed: cells.length, expected: cells.length },
    verdicts: {
      passed: cells.filter((c) => c.verdict === "passed").length,
      failed: cells.filter((c) => c.verdict === "failed").length,
      scored: cells.filter((c) => c.verdict === "scored").length,
      errored: cells.filter((c) => c.verdict === "errored").length,
      skipped: cells.filter((c) => c.verdict === "skipped").length,
      missing: cells.filter((c) => c.verdict === "missing").length,
    },
    score: {
      earned,
      rawEarned,
      possible,
      ratio: possible > 0 ? Number((earned / possible).toFixed(4)) : null,
      rawRatio: possible > 0 ? Number((rawEarned / possible).toFixed(4)) : null,
      zeroedByGateCount: cells.filter((c) => c.zeroedByGate).length,
    },
    costUSD: 0.02,
    tokens: { input: 200, uncachedInput: 160, cacheRead: 40, cacheWrite: 0, output: 100, requests: 2 },
    totalDurationMs: 2400,
    planDigest: null,
    evals: {
      alpha: { evalId: "alpha", description: "Alpha eval", definitionDigest: "a".repeat(64), tags: ["core"] },
      beta: { evalId: "beta", description: "Beta eval", definitionDigest: "b".repeat(64), tags: ["core"] },
    },
    cells,
    ...overrides,
  };
  return base;
}

function makeAttemptDetail(overrides: Partial<InspectionAttemptDetail> = {}): InspectionAttemptDetail {
  return {
    locator: "@run-1-alpha-1",
    evalId: "alpha",
    experimentId: "core/model-a",
    runId: "run-1",
    model: "model-a",
    verdict: "scored",
    outcome: "completed",
    score: { earned: 8, rawEarned: 8, zeroedByGate: false, possible: 10, state: "complete" },
    costUSD: 0.01,
    durationMs: 1200,
    tokens: { input: 100, uncachedInput: 80, cacheRead: 20, cacheWrite: 0, output: 50, requests: 1 },
    agentInstall: null,
    diagnostics: [],
    notes: [{ label: "latency", unit: "ms", value: 1200 }],
    assertions: [
      {
        entryId: "entry-1",
        groupPath: ["quality"],
        label: "accuracy",
        gate: "passed",
        result: "matched",
        reason: null,
        earned: 8,
        points: 10,
        state: "earned",
        rationale: "Accurate output",
        citations: [],
        observedSummary: "good",
      },
    ],
    trace: {
      turnCount: 1,
      totalItemCount: 2,
      omittedItemCount: 0,
      turns: [{ turnId: "turn-1", sequence: 1, outcome: "completed" }],
      items: [
        {
          itemId: "item-1",
          kind: "message",
          role: "assistant",
          turnId: "turn-1",
          sequence: 1,
          text: "First assistant message with plenty of characters to test truncation",
          truncated: false,
          originalLength: 68,
        },
        {
          itemId: "item-2",
          kind: "tool-call",
          tool: "bash",
          toolOccurrenceId: "occ-1",
          turnId: "turn-1",
          sequence: 2,
          inputPreview: "echo hello world",
          truncated: false,
        },
      ],
      otlpEventCount: 0,
    },
    timing: {
      totalActivityCount: 2,
      activities: [
        {
          activityId: "act-1",
          label: "prepare",
          phase: "sandbox.prepare",
          startOffsetMs: 0,
          durationMs: 200,
          outcome: "completed",
          parentActivityId: null,
        },
        {
          activityId: "act-2",
          label: "agent",
          phase: "agent.send",
          startOffsetMs: 200,
          durationMs: 1000,
          outcome: "completed",
          parentActivityId: null,
        },
      ],
    },
    diff: {
      state: "complete",
      totalFiles: 2,
      files: [
        {
          changeId: "chg-1",
          windowId: "win-1",
          path: "src/index.ts",
          kind: "modified",
          byteLength: 120,
          hunks: "@@ -1 +1 @@\n-old\n+new line with extra text",
          hunksTruncated: false,
          elidedReason: null,
        },
        {
          changeId: "chg-2",
          windowId: "win-1",
          path: "pnpm-lock.yaml",
          kind: "modified",
          byteLength: 500,
          hunks: "@@ -1 +1 @@\n-lock1\n+lock2",
          hunksTruncated: false,
          elidedReason: null,
        },
      ],
    },
    ...overrides,
  };
}

describe("browser-neutrality of analysis, bundle, and redaction modules", () => {
  test("analysis.ts, bundle.ts, and redaction.ts have zero Node imports and zero root effect barrel imports", async () => {
    const root = resolve(process.cwd(), "packages/niceeval/src/inspection");
    for (const filename of ["analysis.ts", "bundle.ts", "redaction.ts"]) {
      const source = await readFile(join(root, filename), "utf8");
      expect(source, `${filename} must not import node:*`).not.toMatch(/from\s+["']node:/);
      expect(source, `${filename} must not import root "effect" barrel`).not.toMatch(/from\s+["']effect["']/);
    }
  });
});

describe("inspection analysis helpers", () => {
  test("hasCompleteRunResults validates state, denominator, verdicts, unique slots, locators, and finite scores", () => {
    expect(hasCompleteRunResults(makeRunSnapshot())).toBe(true);

    // Complete pass/fail run
    const passRun = makeRunSnapshot({
      cells: [
        makeCell({ evalId: "p1", verdict: "passed", scoreEarned: null, rawScoreEarned: null, scoreMax: null }),
        makeCell({ evalId: "p2", verdict: "failed", scoreEarned: null, rawScoreEarned: null, scoreMax: null }),
      ],
    });
    expect(hasCompleteRunResults(passRun)).toBe(true);

    // Non-completed state
    expect(hasCompleteRunResults(makeRunSnapshot({ state: "running" }))).toBe(false);
    // Zero expected
    expect(
      hasCompleteRunResults(makeRunSnapshot({ cells: [], denominator: { expected: 0, published: 0, missing: 0 } })),
    ).toBe(false);
    // Missing or mismatched denominator
    expect(hasCompleteRunResults(makeRunSnapshot({ denominator: { expected: 2, published: 1, missing: 1 } }))).toBe(false);
    expect(hasCompleteRunResults(makeRunSnapshot({ denominator: { expected: 3, published: 3, missing: 0 } }))).toBe(false);
    // Errored / skipped / missing verdict
    expect(
      hasCompleteRunResults(
        makeRunSnapshot({
          cells: [
            makeCell({ evalId: "alpha", verdict: "scored" }),
            makeCell({ evalId: "beta", verdict: "errored" }),
          ],
        }),
      ),
    ).toBe(false);
    expect(
      hasCompleteRunResults(
        makeRunSnapshot({
          cells: [
            makeCell({ evalId: "alpha", verdict: "scored" }),
            makeCell({ evalId: "beta", verdict: "skipped" }),
          ],
        }),
      ),
    ).toBe(false);
    // Duplicate (evalId, attemptOrdinal)
    expect(
      hasCompleteRunResults(
        makeRunSnapshot({
          cells: [
            makeCell({ evalId: "alpha", attemptOrdinal: 1, locator: "@l1" }),
            makeCell({ evalId: "alpha", attemptOrdinal: 1, locator: "@l2" }),
          ],
        }),
      ),
    ).toBe(false);
    // Null locator
    expect(
      hasCompleteRunResults(
        makeRunSnapshot({
          cells: [makeCell({ evalId: "alpha", locator: null })],
        }),
      ),
    ).toBe(false);
    // Scored cell with invalid scoreEarned, rawScoreEarned, or non-positive scoreMax
    expect(
      hasCompleteRunResults(
        makeRunSnapshot({
          cells: [makeCell({ evalId: "alpha", scoreEarned: Number.NaN })],
        }),
      ),
    ).toBe(false);
    expect(
      hasCompleteRunResults(
        makeRunSnapshot({
          cells: [makeCell({ evalId: "alpha", rawScoreEarned: null })],
        }),
      ),
    ).toBe(false);
    expect(
      hasCompleteRunResults(
        makeRunSnapshot({
          cells: [makeCell({ evalId: "alpha", scoreMax: 0 })],
        }),
      ),
    ).toBe(false);
  });

  test("areRunsComparable requires matching slots, scales, kinds, and planDigest or definitionDigest without name-only fallback", () => {
    const a = makeRunSnapshot({ runId: "run-a", experimentId: "core/a", planDigest: "p".repeat(64) });
    const b = makeRunSnapshot({ runId: "run-b", experimentId: "core/b", planDigest: "p".repeat(64) });
    expect(areRunsComparable(a, b)).toBe(true);

    // Mismatched planDigest
    const diffPlan = makeRunSnapshot({ runId: "run-c", experimentId: "core/c", planDigest: "q".repeat(64) });
    expect(areRunsComparable(a, diffPlan)).toBe(false);

    // One lacks planDigest -> falls back to per-eval definitionDigest match
    const noPlanSameDef = makeRunSnapshot({ runId: "run-d", experimentId: "core/d", planDigest: null });
    expect(areRunsComparable(a, noPlanSameDef)).toBe(true);

    // Different definitionDigest when planDigest absent
    const diffDef = makeRunSnapshot({
      runId: "run-e",
      experimentId: "core/e",
      planDigest: null,
      evals: {
        alpha: { evalId: "alpha", description: null, definitionDigest: "a".repeat(64), tags: [] },
        beta: { evalId: "beta", description: null, definitionDigest: "c".repeat(64), tags: [] },
      },
    });
    expect(areRunsComparable(noPlanSameDef, diffDef)).toBe(false);

    // Never falls back to name-only matching when both lack planDigest and definitionDigest
    const nameOnly1 = makeRunSnapshot({
      runId: "run-n1",
      planDigest: null,
      evals: {
        alpha: { evalId: "alpha", description: null, definitionDigest: null, tags: [] },
        beta: { evalId: "beta", description: null, definitionDigest: null, tags: [] },
      },
    });
    const nameOnly2 = makeRunSnapshot({
      runId: "run-n2",
      planDigest: null,
      evals: {
        alpha: { evalId: "alpha", description: null, definitionDigest: null, tags: [] },
        beta: { evalId: "beta", description: null, definitionDigest: null, tags: [] },
      },
    });
    expect(areRunsComparable(nameOnly1, nameOnly2)).toBe(false);

    // Different scoreMax on same slot
    const diffScale = makeRunSnapshot({
      runId: "run-s",
      planDigest: "p".repeat(64),
      cells: [
        makeCell({ evalId: "alpha", locator: "@s-a", originRunId: "run-s", scoreMax: 10 }),
        makeCell({ evalId: "beta", locator: "@s-b", originRunId: "run-s", scoreMax: 20 }),
      ],
    });
    expect(areRunsComparable(a, diffScale)).toBe(false);

    // Different pass vs score kind on same slot
    const passKind = makeRunSnapshot({
      runId: "run-p",
      planDigest: "p".repeat(64),
      cells: [
        makeCell({ evalId: "alpha", locator: "@p-a", originRunId: "run-p", verdict: "passed", scoreEarned: null, rawScoreEarned: null, scoreMax: null }),
        makeCell({ evalId: "beta", locator: "@p-b", originRunId: "run-p", scoreMax: 10 }),
      ],
    });
    expect(areRunsComparable(a, passKind)).toBe(false);
  });

  test("selectCurrentComparableRuns picks newest per experiment, drops incomplete/non-comparable, and preserves newest-first order", () => {
    const expANew = makeRunSnapshot({ runId: "a-new", experimentId: "core/a", planDigest: "1".repeat(64) });
    const expAOld = makeRunSnapshot({ runId: "a-old", experimentId: "core/a", planDigest: "1".repeat(64) });
    const expBNew = makeRunSnapshot({ runId: "b-new", experimentId: "core/b", planDigest: "1".repeat(64) });
    const expCIncomplete = makeRunSnapshot({ runId: "c-new", experimentId: "core/c", state: "running", planDigest: "1".repeat(64) });
    const expCOldComplete = makeRunSnapshot({ runId: "c-old", experimentId: "core/c", planDigest: "1".repeat(64) });
    const expDOldPlan = makeRunSnapshot({ runId: "d-new", experimentId: "core/d", planDigest: "2".repeat(64) });

    const selected = selectCurrentComparableRuns([
      expANew,
      expCIncomplete,
      expBNew,
      expDOldPlan,
      expAOld,
      expCOldComplete,
    ]);
    expect(selected.map((r) => r.runId)).toEqual(["a-new", "b-new"]);
  });

  test("inferRunTrack prefers labels.track, then labels.suite, then experimentId prefix, then default", () => {
    expect(inferRunTrack({ experimentId: "core/v1/opus", labels: { track: "custom-track", suite: "main" } })).toBe(
      "custom-track",
    );
    expect(inferRunTrack({ experimentId: "core/v1/opus", labels: { track: "   ", suite: "main-suite" } })).toBe(
      "main-suite",
    );
    expect(inferRunTrack({ experimentId: "core/v1/opus", labels: { track: 42, suite: "main-suite" } })).toBe(
      "main-suite",
    );
    expect(inferRunTrack({ experimentId: "core/v1/opus" })).toBe("core/v1");
    expect(inferRunTrack({ experimentId: "core/opus" })).toBe("core");
    expect(inferRunTrack({ experimentId: "opus" })).toBe("default");
    expect(inferRunTrack({ experimentId: "/opus" })).toBe("default");
  });

  test("selectFreshCells filters carried, foreign originRunId, null locators, and deduplicates by stripped locator", () => {
    const runs = [
      {
        runId: "r1",
        cells: [
          makeCell({ evalId: "a", locator: "@loc-1", originRunId: "r1", action: "executed" }),
          makeCell({ evalId: "b", locator: null, originRunId: "r1", action: "executed" }),
        ],
      },
      {
        runId: "r2",
        cells: [
          makeCell({ evalId: "a", locator: "loc-1", originRunId: "r2", action: "executed" }), // duplicate of @loc-1
          makeCell({ evalId: "b", locator: "@loc-2", originRunId: "r1", action: "executed" }), // foreign originRunId
          makeCell({ evalId: "c", locator: "@loc-3", originRunId: "r2", action: "carried" }), // carried action
          makeCell({ evalId: "d", locator: "@loc-4", originRunId: "r2", action: "executed" }), // fresh
        ],
      },
    ];

    const fresh = selectFreshCells(runs);
    expect(fresh.map((obs) => [obs.runId, obs.cell.evalId, obs.locator])).toEqual([
      ["r1", "a", "@loc-1"],
      ["r2", "d", "@loc-4"],
    ]);
  });

  test("summarizeRunStability computes earned/raw modes, evalFilter, sd-desc slot order, and n>=30 ci95", () => {
    expect(summarizeRunStability([])).toBeNull();

    // 2 fresh runs + 1 partially carried run
    const r1 = makeRunSnapshot({
      runId: "r1",
      cells: [
        makeCell({ evalId: "volatile", locator: "@v1", originRunId: "r1", scoreEarned: 0, rawScoreEarned: 10, zeroedByGate: true, scoreMax: 10 }),
        makeCell({ evalId: "steady", locator: "@s1", originRunId: "r1", scoreEarned: 8, rawScoreEarned: 8, scoreMax: 10 }),
      ],
    });
    const r2 = makeRunSnapshot({
      runId: "r2",
      cells: [
        makeCell({ evalId: "volatile", locator: "@v2", originRunId: "r2", scoreEarned: 10, rawScoreEarned: 10, scoreMax: 10 }),
        makeCell({ evalId: "steady", locator: "@s2", originRunId: "r2", scoreEarned: 8, rawScoreEarned: 8, scoreMax: 10 }),
      ],
    });
    const r3Carried = makeRunSnapshot({
      runId: "r3",
      cells: [
        makeCell({ evalId: "volatile", locator: "@v2", originRunId: "r2", action: "carried", scoreEarned: 10, rawScoreEarned: 10, scoreMax: 10 }),
        makeCell({ evalId: "steady", locator: "@s3", originRunId: "r3", scoreEarned: 8, rawScoreEarned: 8, scoreMax: 10 }),
      ],
    });

    const earned = summarizeRunStability([r1, r2, r3Carried], { mode: "earned" })!;
    expect(earned.freshRunIds).toEqual(["r1", "r2"]);
    expect(earned.freshRunCount).toBe(2);
    expect(earned.freshCellCount).toBe(5);
    expect(earned.runRatio?.n).toBe(2);
    expect(earned.runRatio?.mean).toBeCloseTo(0.65, 6);
    expect(earned.runRatio?.ci95).toBeNull();
    // volatile has sd > 0, steady has sd = 0 -> volatile comes first
    expect(earned.slots.map((s) => s.evalId)).toEqual(["volatile", "steady"]);
    expect(earned.slots[0]?.sd).toBeGreaterThan(0);
    expect(earned.slots[1]?.sd).toBe(0);

    // Raw mode uses rawScoreEarned (volatile is 10/10 in both runs -> sd = 0)
    const raw = summarizeRunStability([r1, r2], { mode: "raw" })!;
    expect(raw.slots.find((s) => s.evalId === "volatile")?.mean).toBe(1);
    expect(raw.slots.find((s) => s.evalId === "volatile")?.sd).toBe(0);

    // evalFilter narrows both slots and runRatio
    const filtered = summarizeRunStability([r1, r2], { evalFilter: (id) => id === "steady" })!;
    expect(filtered.slots.map((s) => s.evalId)).toEqual(["steady"]);
    expect(filtered.runRatio?.mean).toBeCloseTo(0.8, 6);

    // 95% CI activates only when n >= 30 && sd > 0
    const makeSeriesRuns = (count: number, varying: boolean) =>
      Array.from({ length: count }, (_, idx) =>
        makeRunSnapshot({
          runId: `ser-${idx}`,
          cells: [
            makeCell({
              evalId: "alpha",
              locator: `@ser-${idx}-a`,
              originRunId: `ser-${idx}`,
              scoreEarned: varying ? (idx % 2 === 0 ? 6 : 10) : 8,
              rawScoreEarned: varying ? (idx % 2 === 0 ? 6 : 10) : 8,
              scoreMax: 10,
            }),
          ],
        }),
      );

    expect(summarizeRunStability(makeSeriesRuns(29, true))?.runRatio?.ci95).toBeNull();
    expect(summarizeRunStability(makeSeriesRuns(30, false))?.runRatio?.ci95).toBeNull();
    const ci30 = summarizeRunStability(makeSeriesRuns(30, true))!;
    expect(ci30.runRatio?.n).toBe(30);
    expect(ci30.runRatio?.ci95).not.toBeNull();
    expect(ci30.runRatio!.ci95![0]).toBeLessThan(ci30.runRatio!.mean);
    expect(ci30.runRatio!.ci95![1]).toBeGreaterThan(ci30.runRatio!.mean);
    expect(ci30.slots[0]?.ci95).not.toBeNull();
  });

  test("property: selectFreshCells never leaks carried cells or duplicate locators", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            runId: fc.constantFrom("r1", "r2", "r3"),
            cells: fc.array(
              fc.record({
                evalId: fc.constantFrom("e1", "e2"),
                attemptOrdinal: fc.integer({ min: 1, max: 3 }),
                locator: fc.option(fc.constantFrom("@l1", "l1", "@l2", "l3"), { nil: null }),
                originRunId: fc.constantFrom("r1", "r2", "r3", null),
                verdict: fc.constantFrom("scored", "passed"),
                action: fc.constantFrom("executed", "carried", "regraded"),
                scoreEarned: fc.constant(5),
                rawScoreEarned: fc.constant(5),
                scoreMax: fc.constant(10),
              }),
              { maxLength: 5 },
            ),
          }),
          { maxLength: 4 },
        ),
        (runs) => {
          const fresh = selectFreshCells<ComparableRunCell>(runs);
          const keys = fresh.map((item) => item.locator.replace(/^@+/, ""));
          expect(new Set(keys).size).toBe(keys.length);
          for (const item of fresh) {
            expect(item.cell.action).not.toBe("carried");
            if (item.cell.originRunId != null) {
              expect(item.cell.originRunId).toBe(item.runId);
            }
          }
        },
      ),
      { numRuns: 40 },
    );
  });
});

describe("inspection portable bundle codec and browser-neutral reader", () => {
  test("encodeInspectionBundle / decodeInspectionBundle round-trips deterministically, redacts, and rejects invalid versions", () => {
    const run1 = makeRunSnapshot({
      runId: "run-1",
      experimentId: "study/exp-a",
      startedAt: "2026-12-29T10:00:00.000Z",
      labels: { b: 2, a: "one" },
    });
    const run1ReorderedKeys = makeRunSnapshot({
      runId: "run-1",
      experimentId: "study/exp-a",
      startedAt: "2026-12-29T10:00:00.000Z",
      labels: { a: "one", b: 2 },
    });
    const detail = makeAttemptDetail({
      locator: "@run-1-alpha-1",
      trace: {
        ...makeAttemptDetail().trace,
        items: [
          {
            itemId: "item-1",
            kind: "message",
            role: "assistant",
            turnId: "turn-1",
            sequence: 1,
            text: "Secret token-value-99999 at /home/alice/repo",
            truncated: false,
          },
        ],
      },
    });

    const bundleA: InspectionBundleV1 = {
      schemaVersion: INSPECTION_BUNDLE_SCHEMA_VERSION,
      exportedAt: "2026-12-29T12:00:00.000Z",
      niceevalVersion: "0.25.0",
      runs: [run1],
      attempts: { "@run-1-alpha-1": detail },
    };
    const bundleB: InspectionBundleV1 = {
      attempts: { "@run-1-alpha-1": detail },
      runs: [run1ReorderedKeys],
      niceevalVersion: "0.25.0",
      exportedAt: "2026-12-29T12:00:00.000Z",
      schemaVersion: INSPECTION_BUNDLE_SCHEMA_VERSION,
    };

    const jsonA = encodeInspectionBundle(bundleA);
    const jsonB = encodeInspectionBundle(bundleB);
    expect(jsonA).toBe(jsonB);
    expect(decodeInspectionBundle(jsonA)).toEqual(bundleA);
    expect(decodeInspectionBundle(JSON.parse(jsonA))).toEqual(bundleA);

    // Redaction + fail-closed secret verification
    const secrets = [{ key: "TEST_SECRET", value: "token-value-99999" }];
    expect(() => encodeInspectionBundle(bundleA, { secrets })).toThrow(PublicRedactionError);
    const redactedJson = encodeInspectionBundle(bundleA, { redaction: { secrets } });
    expect(redactedJson).not.toContain("token-value-99999");
    expect(redactedJson).not.toContain("/home/alice/");
    expect(redactedJson).toContain("[redacted-test_secret]");

    // Error handling: invalid JSON, missing version, wrong version, invalid schema
    expect(() => decodeInspectionBundle("{not-json")).toThrow(InspectionBundleDecodeError);
    try {
      decodeInspectionBundle({ schemaVersion: "niceeval.inspection-bundle/v99", exportedAt: "2026-01-01", runs: [], attempts: {} });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(InspectionBundleDecodeError);
      expect((error as InspectionBundleDecodeError).code).toBe("unsupported-schema-version");
      expect((error as InspectionBundleDecodeError).foundSchemaVersion).toBe("niceeval.inspection-bundle/v99");
    }
    try {
      decodeInspectionBundle({ schemaVersion: INSPECTION_BUNDLE_SCHEMA_VERSION, exportedAt: "", runs: "bad", attempts: {} });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(InspectionBundleDecodeError);
      expect((error as InspectionBundleDecodeError).code).toBe("invalid-bundle-schema");
    }
  });

  test("createBundleInspectionReader implements newest-first, latest-plan filtering, historyBoundary, and attempt bounds", async () => {
    const olderSameCtx = makeRunSnapshot({
      runId: "run-1",
      experimentId: "study/exp-a",
      startedAt: "2026-12-29T08:00:00.000Z",
      model: "model-v2",
      flags: { variant: "v2" },
      labels: { study: "ab", track: "main" },
      cells: [
        makeCell({ evalId: "alpha", locator: "@run-1-alpha-1", originRunId: "run-1", scoreEarned: 7, rawScoreEarned: 7, scoreMax: 10 }),
        makeCell({ evalId: "beta", locator: "@run-1-beta-1", originRunId: "run-1", scoreEarned: 9, rawScoreEarned: 9, scoreMax: 10 }),
      ],
      evals: {
        alpha: { evalId: "alpha", description: "Old alpha desc", definitionDigest: "a".repeat(64), tags: ["old"] },
        beta: { evalId: "beta", description: "Beta desc", definitionDigest: "b".repeat(64), tags: ["beta"] },
      },
    });
    const olderDiffCtx = makeRunSnapshot({
      runId: "run-0",
      experimentId: "study/exp-a",
      startedAt: "2026-12-29T07:00:00.000Z",
      model: "model-v1",
      flags: { variant: "v1" },
      labels: { study: "ab", track: "main" },
      cells: [
        makeCell({ evalId: "gamma", locator: "@run-0-gamma-1", originRunId: "run-0", scoreEarned: 5, rawScoreEarned: 5, scoreMax: 10 }),
      ],
      evals: {
        gamma: { evalId: "gamma", description: "Gamma desc", definitionDigest: "g".repeat(64), tags: ["gamma"] },
      },
    });
    const latestPartial = makeRunSnapshot({
      runId: "run-2",
      experimentId: "study/exp-a",
      startedAt: "2026-12-29T09:00:00.000Z",
      model: "model-v2",
      flags: { variant: "v2" },
      labels: { study: "ab", track: "main" },
      cells: [
        makeCell({ evalId: "alpha", locator: "@run-2-alpha-1", originRunId: "run-2", scoreEarned: 10, rawScoreEarned: 10, scoreMax: 10 }),
      ],
      evals: {
        alpha: { evalId: "alpha", description: "New alpha desc", definitionDigest: "a".repeat(64), tags: ["new"] },
      },
    });
    const otherExp = makeRunSnapshot({
      runId: "run-3",
      experimentId: "other/exp-b",
      startedAt: "2026-12-29T10:00:00.000Z",
      labels: { study: "other" },
    });

    const bundle: InspectionBundleV1 = {
      schemaVersion: INSPECTION_BUNDLE_SCHEMA_VERSION,
      exportedAt: "2026-12-29T12:00:00.000Z",
      runs: [olderDiffCtx, olderSameCtx, otherExp, latestPartial],
      attempts: {
        "@run-2-alpha-1": makeAttemptDetail({ locator: "@run-2-alpha-1", runId: "run-2" }),
      },
    };

    const reader = createBundleInspectionReader(bundle);

    // Default listRuns: newest-first, latest per experiment, never resurrects superseded run via runIds filter
    expect((await reader.listRuns()).map((r) => r.runId)).toEqual(["run-3", "run-2"]);
    expect((await reader.listRuns({ runIds: ["run-1"] })).map((r) => r.runId)).toEqual([]);
    expect((await reader.listRuns({ includeHistory: true, runIds: ["run-1"] })).map((r) => r.runId)).toEqual(["run-1"]);
    expect((await reader.listRuns({ experimentPrefix: "study", labels: { study: "ab" } })).map((r) => r.runId)).toEqual([
      "run-2",
    ]);

    // readRunSnapshot
    expect((await reader.readRunSnapshot("run-1")).score.earned).toBe(16);
    await expect(reader.readRunSnapshot("missing-run")).rejects.toThrow(/was not found/);

    // readExperimentSnapshot: default latest only
    const current = await reader.readExperimentSnapshot("study/exp-a");
    expect(current.latestRunId).toBe("run-2");
    expect(current.sourceRunIds).toEqual(["run-2"]);
    expect(current.cells.map((c) => c.evalId)).toEqual(["alpha"]);

    // includeHistory with default execution-context boundary merges run-1 (same model/flags), excludes run-0 (different model)
    const bounded = await reader.readExperimentSnapshot("study/exp-a", { includeHistory: true });
    expect(bounded.sourceRunIds).toEqual(["run-2", "run-1"]);
    expect(bounded.cells.map((c) => [c.evalId, c.originRunId])).toEqual([
      ["alpha", "run-2"],
      ["beta", "run-1"],
    ]);
    expect(bounded.evals["alpha"]?.description).toBe("New alpha desc");
    expect(bounded.evals["beta"]?.description).toBe("Beta desc");
    expect(bounded.score.earned).toBe(19);
    expect(bounded.score.possible).toBe(20);
    expect(bounded.planDigest).toMatch(/^[a-f0-9]{64}$/);

    // historyBoundary: "none" merges across execution context changes
    const unbounded = await reader.readExperimentSnapshot("study/exp-a", {
      includeHistory: true,
      historyBoundary: "none",
    });
    expect(unbounded.sourceRunIds).toEqual(["run-2", "run-1", "run-0"]);
    expect(unbounded.cells.map((c) => c.evalId)).toEqual(["alpha", "beta", "gamma"]);

    // readAttemptDetail supports with/without @ prefix and bounding options
    const detail = await reader.readAttemptDetail("run-2-alpha-1", {
      maxTraceItems: 1,
      maxTextChars: 12,
      maxTimingActivities: 1,
      ignoreLockfiles: true,
    });
    expect(detail.trace.items).toHaveLength(1);
    expect(detail.trace.items[0]?.truncated).toBe(true);
    expect(detail.trace.omittedItemCount).toBe(1);
    expect(detail.timing.activities).toHaveLength(1);
    expect(detail.diff.files.find((f) => f.path === "pnpm-lock.yaml")?.hunks).toBeNull();
    expect(detail.diff.files.find((f) => f.path === "pnpm-lock.yaml")?.elidedReason).toBe("generated-or-lockfile");
    await expect(reader.readAttemptDetail("@nonexistent")).rejects.toThrow(/was not found/);
  });
});

describe("hardened public redaction patterns", () => {
  test("redacts PEM private keys, Basic/Bearer auth, cookies, generic URI userinfo, tokens, CLI flags, case-insensitive keys, and Windows paths", () => {
    const pemFull = [
      "before",
      "-----BEGIN RSA PRIVATE KEY-----",
      "MIIEpAIBAAKCAQEAnFakeSecretLine1",
      "MIIEpAIBAAKCAQEAnFakeSecretLine2",
      "-----END RSA PRIVATE KEY-----",
      "after",
    ].join("\n");
    expect(redactPublicText(pemFull)).toBe("before\n[redacted-private-key]\nafter");

    const pemTruncated = "key:\n-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAA==";
    expect(redactPublicText(pemTruncated)).toBe("key:\n[redacted-private-key]");

    // Basic & Bearer auth including base64 trailing padding `==`
    expect(redactPublicText("Authorization: Basic dXNlcjpwYXNz==")).toBe("Authorization: Basic [redacted]");
    expect(redactPublicText("Authorization: Bearer tok_abcdefgh12345")).toBe("Authorization: Bearer [redacted]");
    expect(redactPublicText("Authorization: Token raw_custom_secret_123\nHost: api.test")).toBe(
      "Authorization: [redacted]\nHost: api.test",
    );
    expect(redactPublicText('{"authorization": "Token raw_custom_secret_123", "ok": true}')).toBe(
      '{"authorization": "[redacted]", "ok": true}',
    );

    // Cookie and Set-Cookie headers
    expect(redactPublicText("Cookie: sid=abc123; csrf=xyz\r\nHost: example.com")).toBe(
      "Cookie: [redacted]\r\nHost: example.com",
    );
    expect(redactPublicText("Set-Cookie: session=supersecret; HttpOnly; Secure")).toBe("Set-Cookie: [redacted]");

    // Generic URI userinfo while preserving https://[redacted]@ and ignoring query emails
    expect(redactPublicText("https://alice:secret@example.com/v1")).toBe("https://[redacted]@example.com/v1");
    expect(redactPublicText("http://alice:secret@example.com/v1")).toBe("https://[redacted]@example.com/v1");
    expect(redactPublicText("https://token123@github.com/org/repo.git")).toBe("https://[redacted]@github.com/org/repo.git");
    expect(redactPublicText("postgres://admin:p4ss@db.internal:5432/prod")).toBe(
      "postgres://[redacted]@db.internal:5432/prod",
    );
    expect(redactPublicText("redis://:mysecret@cache.local:6379/0")).toBe("redis://[redacted]@cache.local:6379/0");
    expect(redactPublicText("ssh://deploy@host.internal/srv")).toBe("ssh://[redacted]@host.internal/srv");
    expect(redactPublicText("https://example.com/help?contact=alice@example.com")).toBe(
      "https://example.com/help?contact=alice@example.com",
    );

    // GitHub fine-grained PAT, AWS AKIA, JWT
    expect(redactPublicText("pat=github_pat_11ABCDEFGH0123456789_xyz")).toBe("pat=[redacted-key]");
    expect(redactPublicText("aws AKIAIOSFODNN7EXAMPLE here")).toBe("aws [redacted-key] here");
    expect(
      redactPublicText("jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c"),
    ).toBe("jwt [redacted-key]");

    // Uppercase & case-insensitive key=value and CLI --flag patterns
    expect(redactPublicText("OPENAI_API_KEY=customval123")).toBe("OPENAI_API_KEY=[redacted]");
    expect(redactPublicText("api_key=lowerval123 token=tokval456 passwd=hunter2 session_id=sess789")).toBe(
      "api_key=[redacted] token=[redacted] passwd=[redacted] session_id=[redacted]",
    );
    expect(redactPublicText('{"access_key":"acc123","credential":"cred456","password":"pw789"}')).toBe(
      '{"access_key":"[redacted]","credential":"[redacted]","password":"[redacted]"}',
    );
    expect(
      redactPublicText('cli --api-key mykey123 --token=mytok456 --password "mypw789" --access-key myacc --verbose'),
    ).toBe('cli --api-key [redacted] --token=[redacted] --password "[redacted]" --access-key [redacted] --verbose');
    expect(redactPublicText("cli --api-key 'private-value with spaces' sig=deadbeef auth=ok123 pwd=secret")).toBe(
      "cli --api-key '[redacted]' sig=[redacted] auth=[redacted] pwd=[redacted]",
    );
    expect(redactPublicText("cli --token --verbose")).toBe("cli --token --verbose");

    // Windows + Unix home paths
    expect(redactPublicText("C:\\Users\\Alice\\Documents\\repo\\file.ts")).toBe(
      "C:/Users/[user]/Documents\\repo\\file.ts",
    );
    expect(redactPublicText("D:/Users/Bob/work/file.ts")).toBe("C:/Users/[user]/work/file.ts");
    expect(redactPublicText("/home/alice/project /Users/bob/project")).toBe(
      "/home/[user]/project /Users/[user]/project",
    );

    // Existing integration test compatibility: prose "with key <secret>" defers to explicit secret placeholder
    expect(
      redactPublicText("Reply for alpha with key super-secret-value-987654321 at /home/alice/project", {
        secrets: [{ key: "CUSTOM_API_KEY", value: "super-secret-value-987654321" }],
      }),
    ).toBe("Reply for alpha with key [redacted-custom_api_key] at /home/[user]/project");
  });

  test("property: redactPublicText is idempotent across credential and path inputs", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(
          "Authorization: Bearer tok_1234567890",
          "Authorization: Basic dXNlcjpwYXNz==",
          "Cookie: sid=12345",
          "postgres://admin:secret@db.local:5432/app",
          "https://user:pass@example.com/a",
          "C:\\Users\\Alice\\code\\index.ts",
          "/home/alice/code/index.ts",
          "api_key=abc12345 --token xyz98765",
          "OPENAI_API_KEY=abc12345",
        ),
        (sample) => {
          const once = redactPublicText(sample);
          const twice = redactPublicText(once);
          expect(twice).toBe(once);
        },
      ),
    );
  });

  test("redactPublicValue + assertNoUnredactedSecrets fail-closed on nested objects", () => {
    const secrets = [{ key: "API_SECRET", value: "very-secret-99999" }];
    const clean = redactPublicValue({ a: "prefix very-secret-99999", b: ["C:\\Users\\Eve\\secret.txt"] }, { secrets });
    expect(() => assertNoUnredactedSecrets(JSON.stringify(clean), secrets, "bundle")).not.toThrow();
    expect(clean.b[0]).toBe("C:/Users/[user]/secret.txt");
  });

  test("placeholder option normalizes all built-in and secret placeholders without altering home-path [user] markers", () => {
    const secrets = [{ key: "MY_CUSTOM_TOKEN", value: "opaque-secret-value-42" }];
    const input = [
      "Authorization: Bearer tok_abcdefgh1234",
      "key=sk-1234567890",
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEFAKE\n-----END RSA PRIVATE KEY-----",
      "cf=0123456789abcdef0123456789abcdef.access",
      "secret=opaque-secret-value-42",
      "pre=[redacted-existing_secret]",
      "path=/home/alice/repo /Users/bob/repo C:\\Users\\Carol\\repo",
    ].join("\n");

    const redacted = redactPublicText(input, { secrets, placeholder: "[REDACTED]" });
    expect(redacted).toBe(
      [
        "Authorization: Bearer [REDACTED]",
        "key=[REDACTED]",
        "[REDACTED]",
        "cf=[REDACTED]",
        "secret=[REDACTED]",
        "pre=[REDACTED]",
        "path=/home/[user]/repo /Users/[user]/repo C:/Users/[user]/repo",
      ].join("\n"),
    );

    // Dollar-sign placeholders are treated literally (never expanded as RegExp replacement patterns)
    expect(redactPublicText("token=sk-1234567890 opaque-secret-value-42", { secrets, placeholder: "$1$&$$" })).toBe(
      "token=$1$&$$ $1$&$$",
    );

    // Recursive propagation through redactPublicValue
    const nested = redactPublicValue(
      {
        auth: "Bearer tok_abcdefgh1234",
        items: ["sk-1234567890", "opaque-secret-value-42", "[redacted-private-key]", "[redacted-cf-access-id]"],
      },
      { secrets, placeholder: "[REDACTED]" },
    );
    expect(nested).toEqual({
      auth: "Bearer [REDACTED]",
      items: ["[REDACTED]", "[REDACTED]", "[REDACTED]", "[REDACTED]"],
    });

    // Idempotent with custom placeholders including alphanumeric ones
    for (const placeholder of ["[REDACTED]", "***", "REDACTED_TOKEN"]) {
      const once = redactPublicText(input, { secrets, placeholder });
      const twice = redactPublicText(once, { secrets, placeholder });
      expect(twice).toBe(once);
    }
  });

  test("assertPublicTextSafe fails closed on secrets, residual credentials, host home paths, and extra forbidden patterns", () => {
    const secrets = [{ key: "DEPLOY_SECRET", value: "ultra-secret-deploy-key" }];

    // 1. Explicit secrets throw PublicRedactionError preserving existing code
    try {
      assertPublicTextSafe("hello ultra-secret-deploy-key", { secrets, targetLabel: "public-json" });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(PublicRedactionError);
      expect((error as PublicRedactionError).code).toBe("unredacted-secret-detected");
      expect((error as PublicRedactionError).secretKey).toBe("DEPLOY_SECRET");
      expect((error as PublicRedactionError).targetLabel).toBe("public-json");
    }

    // 2. Residual credential patterns throw PublicLeakError without echoing leaked value
    const leakedCredentials: readonly (readonly [string, string])[] = [
      ["private-key", "-----BEGIN RSA PRIVATE KEY-----\nMIIEFAKE"],
      ["api-key-prefix", "key is sk-proj-1234567890"],
      ["api-key-prefix", "key is pk-live-1234567890"],
      ["github-token", "tok ghp_0123456789abcdef1234"],
      ["github-token", "tok github_pat_11ABCDEFGH0123456789_xyz"],
      ["aws-access-key", "aws AKIAIOSFODNN7EXAMPLE"],
      ["google-api-key", "gcp AIzaSyD1234567890abcdefghij"],
      ["auth-header", "Authorization: Bearer tok_abcdefgh12345"],
      ["auth-header", "Authorization: Basic dXNlcjpwYXNz=="],
      ["cf-access-secret", "CF-Access-Client-Secret: my-cf-secret-123"],
      ["cf-access-secret", '{"CF-Access-Client-Secret":"my-cf-secret-123"}'],
      ["cf-access-secret", JSON.stringify({ h: 'CF-Access-Client-Secret: "my-cf-secret-123"' })],
    ];
    for (const [expectedName, sample] of leakedCredentials) {
      try {
        assertPublicTextSafe(sample, { targetLabel: "export.json" });
        expect.unreachable(`Expected leak detection for ${expectedName}`);
      } catch (error) {
        expect(error).toBeInstanceOf(PublicLeakError);
        const leakError = error as PublicLeakError;
        expect(leakError.code).toBe("unredacted-credential-detected");
        expect(leakError.patternName).toBe(expectedName);
        expect(leakError.targetLabel).toBe("export.json");
        expect(leakError.message).toContain("export.json");
        expect(leakError.message).not.toContain("my-cf-secret-123");
        expect(leakError.message).not.toContain("AKIAIOSFODNN7EXAMPLE");
      }
      // Can be explicitly disabled
      expect(() => assertPublicTextSafe(sample, { checkCredentialPatterns: false })).not.toThrow();
    }

    // Properly redacted auth headers and CF Access secrets pass
    expect(() =>
      assertPublicTextSafe(
        [
          "Authorization: Bearer [redacted]",
          "Authorization: Basic [REDACTED]",
          "CF-Access-Client-Secret: [redacted]",
          '{"CF-Access-Client-Secret":"[REDACTED]"}',
          "Mentions CF-Access-Client-Secret in documentation prose",
        ].join("\n"),
      ),
    ).not.toThrow();

    // Custom alphanumeric placeholder works when passed to both redactPublicText and assertPublicTextSafe
    const customMasked = redactPublicText(
      "Authorization: Bearer tok_abcdefgh12345\nCF-Access-Client-Secret: my-cf-secret-123",
      { placeholder: "MASKED_SECRET" },
    );
    expect(() => assertPublicTextSafe(customMasked, { placeholder: "MASKED_SECRET" })).not.toThrow();
    expect(() =>
      assertPublicTextSafe("Authorization: Bearer MASKED_SECRET_EXTRA", { placeholder: "MASKED_SECRET" }),
    ).toThrow(PublicLeakError);

    // 3. Unredacted Unix and Windows home paths throw PublicLeakError
    const leakedPaths = [
      "/Users/alice/code/app.ts",
      "/home/bob/project/index.ts",
      "C:/Users/Alice/work/file.ts",
      "D:\\Users\\Bob\\work\\file.ts",
      JSON.stringify("C:\\Users\\Alice\\work\\file.ts"),
    ];
    for (const sample of leakedPaths) {
      try {
        assertPublicTextSafe(sample);
        expect.unreachable(`Expected home-path leak detection for ${sample}`);
      } catch (error) {
        expect(error).toBeInstanceOf(PublicLeakError);
        expect((error as PublicLeakError).code).toBe("unredacted-home-path-detected");
      }
      expect(() => assertPublicTextSafe(sample, { checkHomePaths: false })).not.toThrow();
    }

    // Redacted [user] home paths pass
    expect(() =>
      assertPublicTextSafe(
        [
          "/Users/[user]/code/app.ts",
          "/home/[user]/project/index.ts",
          "C:/Users/[user]/work/file.ts",
          "C:\\Users\\[user]\\work\\file.ts",
          JSON.stringify("C:\\Users\\[user]\\work\\file.ts"),
        ].join("\n"),
      ),
    ).not.toThrow();

    // 4. extraForbiddenPatterns catches matches and remains stateless even with /g flag
    const statefulPattern = /internal\.acme\.corp/g;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        assertPublicTextSafe("host=api.internal.acme.corp", {
          extraForbiddenPatterns: [{ name: "corp-domain", pattern: statefulPattern }],
          targetLabel: "site-data",
        });
        expect.unreachable();
      } catch (error) {
        expect(error).toBeInstanceOf(PublicLeakError);
        const leakError = error as PublicLeakError;
        expect(leakError.code).toBe("forbidden-pattern-detected");
        expect(leakError.patternName).toBe("corp-domain");
        expect(leakError.targetLabel).toBe("site-data");
      }
    }
  });

  test("property: redactPublicText output always satisfies assertPublicTextSafe", () => {
    fc.assert(
      fc.property(
        fc.record({
          user: fc.constantFrom("alice", "bob.dev", "user_1"),
          secret: fc.stringMatching(/^[A-Za-z0-9]{10,18}$/),
          placeholder: fc.constantFrom(undefined, "[REDACTED]", "MASKED_VALUE"),
        }),
        ({ user, secret, placeholder }) => {
          const secrets = [{ key: "PROP_SECRET", value: secret }];
          const raw = [
            `-----BEGIN RSA PRIVATE KEY-----\n${secret}\n-----END RSA PRIVATE KEY-----`,
            `Authorization: Bearer tok_${secret}`,
            `Authorization: Basic dXNlcjpwYXNz==`,
            `CF-Access-Client-Secret: ${secret}`,
            `sk-1234567890 pk-1234567890 AKIAIOSFODNN7EXAMPLE AIzaSyD1234567890abcdefghij`,
            `/home/${user}/repo /Users/${user}/work C:\\Users\\${user}\\code\\a.ts`,
            `explicit=${secret}`,
          ].join("\n");
          const opts = {
            secrets,
            ...(placeholder === undefined ? {} : { placeholder }),
          };
          const clean = redactPublicText(raw, opts);
          expect(() => assertPublicTextSafe(clean, opts)).not.toThrow();
        },
      ),
      { numRuns: 30 },
    );
  });
});

describe("public-export preserves sanitized niceeval.identity-manifests and definitionDigest", () => {
  test("round-trip --public export preserves identical definitionDigest while stripping config, experiments/, and secrets", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "niceeval-public-identity-"));
    try {
      const rootPath = join(cwd, ".niceeval");
      const root = makeRecordRoot(rootPath);
      if (root._tag === "Failure") throw new Error("Invalid fixture root");

      const host = recordHost;
      const runId = Schema.decodeUnknownSync(RunIdSchema)("run-public-identity-check");
      const experimentId = Schema.decodeUnknownSync(ExperimentIdSchema)("study/exp");
      const evalId = Schema.decodeUnknownSync(EvalIdSchema)("alpha");
      const slotId = Schema.decodeUnknownSync(SlotIdSchema)("slot-alpha-1");
      const shaEval = Schema.decodeUnknownSync(Sha256DigestSchema)("1".repeat(64));
      const shaExp = Schema.decodeUnknownSync(Sha256DigestSchema)("2".repeat(64));
      const shaData = Schema.decodeUnknownSync(Sha256DigestSchema)("3".repeat(64));
      const shaUpload = Schema.decodeUnknownSync(Sha256DigestSchema)("4".repeat(64));
      const shaPkg = Schema.decodeUnknownSync(Sha256DigestSchema)("5".repeat(64));
      const writerGeneration = "public-identity-writer";
      const deadlineEpochMs = Date.now() + 30_000;
      const startedAt = "2026-12-29T10:00:00.000Z";
      const completedAt = "2026-12-29T10:01:00.000Z";

      await Effect.runPromise(
        Effect.gen(function* () {
          yield* createRun(rootPath, {
            runId,
            writerGeneration,
            invocationId: "inv-public-identity",
            experimentId,
            context: {
              experimentId,
              execution: { adapter: null, model: "mock-v1", reasoningEffort: null, flags: { variant: "public-check" } },
              labels: { track: "study" },
            },
            startedAt,
            plannedAttempts: [
              {
                slotId,
                evalId,
                attemptOrdinal: 1,
                executionIdentityDigest: shaEval,
                gradingIdentityDigest: shaData,
              },
            ],
            deadlineEpochMs,
          });
          const runWriter = yield* host.openRunWriter({ root: root.success, runId, writerGeneration });
          yield* runWriter.attach(NiceEvalRecordAttachments.identityManifests, {
            entries: [
              {
                evalId,
                niceeval: { behavior: 1, note: "public-safe-meta" },
                config: {
                  sandboxSecret: "super-secret-export-key-4242",
                  hostRoot: "/home/alice/private-sandbox",
                },
                plan: { internal: "secret-plan-payload" },
                plugins: { custom: "secret-plugin-config" },
                source: {
                  "evals/alpha.eval.ts": shaEval,
                  "experiments/study/exp.ts": shaExp,
                },
                data: {
                  "fixtures/sample.json": shaData,
                },
                eval: { evaluationKind: "pass" },
                executionPaths: { "evals/alpha.eval.ts": "execution" },
                uploads: { "uploads/blob.bin": shaUpload },
                packages: { niceeval: shaPkg },
                digests: { evalSource: shaEval, gradingExceptJudge: shaData },
              },
            ],
          });

          const attemptWriter = yield* runWriter.createAttempt({ slotId });
          const gradingWriter = yield* attemptWriter.createGrading({ gradingIdentityDigest: shaData });
          yield* gradingWriter.records.write(NiceEvalRecordAttachments.assertions, {
            evaluationKind: "pass",
            entries: [],
            sourceSites: [],
          });
          const attemptSeal = yield* attemptWriter.complete({ outcome: "completed" });
          const gradingSeal = yield* gradingWriter.complete();
          yield* publishExecution(rootPath, {
            runId,
            writerGeneration,
            slotId,
            attemptId: attemptWriter.attemptId,
            attemptClosureDigest: attemptSeal.closureDigest,
            gradingId: gradingWriter.gradingId,
            gradingClosureDigest: gradingSeal.closureDigest,
            deadlineEpochMs,
          });
          yield* closeRun(rootPath, {
            runId,
            writerGeneration,
            state: "completed",
            completedAt,
            absences: [],
            deadlineEpochMs,
          });
        }).pipe(Effect.scoped, Effect.provide(NodeRecordLive)),
      );

      const originalRun = await withInspectionReader({ cwd }, (reader) => reader.readRunSnapshot(runId));
      const originalDigest = originalRun.evals["alpha"]?.definitionDigest;
      expect(originalDigest).toMatch(/^[a-f0-9]{64}$/);

      await writeFile(join(cwd, ".env"), "EXPORT_SECRET=super-secret-export-key-4242\n");
      const publicOut = join(cwd, "public-export.sqlite");
      await Effect.runPromise(
        Effect.scoped(
          exportRuns(cwd, [runId], publicOut, [], {
            public: true,
            envFile: ".env",
          }).pipe(Effect.provide(ProjectStateDatabaseLive)),
        ),
      );

      // Verify raw bytes leak zero secrets, host paths, or stripped identity fields
      const rawBytes = await readFile(publicOut, "latin1");
      expect(rawBytes).not.toContain("super-secret-export-key-4242");
      expect(rawBytes).not.toContain("/home/alice/");
      expect(rawBytes).not.toContain("secret-plan-payload");
      expect(rawBytes).not.toContain("secret-plugin-config");
      expect(rawBytes).not.toContain("experiments/study/exp.ts");

      // Verify definitionDigest is identical after --public export and runs remain comparable!
      const exportedRun = await withInspectionReader({ cwd, recordPath: publicOut }, (reader) =>
        reader.readRunSnapshot(runId),
      );
      expect(exportedRun.evals["alpha"]?.definitionDigest).toBe(originalDigest);
      expect(areRunsComparable(originalRun as ComparableRunLike, exportedRun as ComparableRunLike)).toBe(true);

      // Inspect the sanitized niceeval.identity-manifests attachment payload directly in the exported SQLite
      const db = new DatabaseSync(publicOut, { readOnly: true });
      try {
        const rows = db
          .prepare("SELECT canonical_payload FROM ne19_attachments WHERE family='niceeval.identity-manifests'")
          .all() as { canonical_payload: Uint8Array }[];
        expect(rows).toHaveLength(1);
        const payload = JSON.parse(new TextDecoder("utf-8").decode(rows[0]!.canonical_payload)) as {
          entries: Record<string, unknown>[];
        };
        expect(payload.entries).toHaveLength(1);
        const entry = payload.entries[0]!;
        expect(Object.keys(entry).sort()).toEqual(["config", "data", "evalId", "niceeval", "source"]);
        expect(entry.config).toEqual({});
        expect(entry.source).toEqual({ "evals/alpha.eval.ts": shaEval });
        expect(entry.data).toEqual({ "fixtures/sample.json": shaData });
      } finally {
        db.close();
      }
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  }, 30_000);
});
