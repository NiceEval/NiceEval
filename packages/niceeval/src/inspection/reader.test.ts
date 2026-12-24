import { describe, expect, test } from "vitest";
import type { RunExecutionContext } from "../record/model/run-context.ts";
import { compareRunSummaryOrder, executionContextBoundaryKey, mergeInspectionEvalMeta } from "./reader.ts";
import type { InspectionEvalMeta } from "./reader-types.ts";

function makeExecution(overrides: Partial<RunExecutionContext> = {}): RunExecutionContext {
  return {
    adapter: { name: "codex", contract: "agent", behaviorRevision: "rev-1" },
    model: "gpt-6.3-astra",
    reasoningEffort: "medium",
    flags: { candidateVersion: "0.23.1-canary.186", harnessRubric: "v2" },
    ...overrides,
  };
}

describe("InspectionReader execution-context boundary and metadata merge helpers", () => {
  test("executionContextBoundaryKey returns null for undefined execution context", () => {
    expect(executionContextBoundaryKey(undefined)).toBeNull();
  });

  test("executionContextBoundaryKey ignores flag key order, adapter cleanupTimeoutMs, eval plugins, and default-only models mirror", () => {
    const base = makeExecution({
      adapter: { name: "codex", contract: "agent", behaviorRevision: "rev-1", cleanupTimeoutMs: 5_000 },
      flags: { candidateVersion: "0.23.1-canary.186", harnessRubric: "v2" },
      plugins: [{ name: "eval-only-plugin", key: "k1", identity: { version: 1 } }],
      experimentHooks: { setup: "opaque", teardown: "absent" },
    });
    const equivalent = makeExecution({
      adapter: { name: "codex", contract: "agent", behaviorRevision: "rev-1", cleanupTimeoutMs: 30_000 },
      flags: { harnessRubric: "v2", candidateVersion: "0.23.1-canary.186" },
      models: { default: { model: "gpt-6.3-astra", reasoningEffort: "medium" } },
      experimentHooks: { setup: "absent", teardown: "absent" },
    });

    const baseKey = executionContextBoundaryKey(base);
    const equivalentKey = executionContextBoundaryKey(equivalent);
    expect(baseKey).not.toBeNull();
    expect(baseKey).toBe(equivalentKey);
  });

  test("executionContextBoundaryKey separates runs across candidateVersion, flags, model, reasoningEffort, adapter, and custom model roles", () => {
    const baseKey = executionContextBoundaryKey(makeExecution());
    expect(baseKey).not.toBeNull();

    expect(
      executionContextBoundaryKey(
        makeExecution({ flags: { candidateVersion: "0.23.1-canary.168", harnessRubric: "v2" } }),
      ),
    ).not.toBe(baseKey);
    expect(executionContextBoundaryKey(makeExecution({ flags: { candidateVersion: "0.23.1-canary.186" } }))).not.toBe(
      baseKey,
    );
    expect(executionContextBoundaryKey(makeExecution({ model: "anthropic/claude-opus-5-6" }))).not.toBe(baseKey);
    expect(executionContextBoundaryKey(makeExecution({ reasoningEffort: "high" }))).not.toBe(baseKey);
    expect(
      executionContextBoundaryKey(
        makeExecution({ adapter: { name: "codex", contract: "agent", behaviorRevision: "rev-2" } }),
      ),
    ).not.toBe(baseKey);
    expect(
      executionContextBoundaryKey(
        makeExecution({
          models: {
            default: { model: "gpt-6.3-astra", reasoningEffort: "medium" },
            planner: { model: "gpt-6.3-mini", reasoningEffort: null },
          },
        }),
      ),
    ).not.toBe(baseKey);
  });

  test("mergeInspectionEvalMeta backfills missing fields without clobbering newer definitionDigest or tags", () => {
    const newer: InspectionEvalMeta = {
      evalId: "alpha",
      description: null,
      tags: ["current"],
      definitionDigest: "new-digest",
    };
    const older: InspectionEvalMeta = {
      evalId: "alpha",
      description: "Older description",
      tags: ["legacy"],
      definitionDigest: "old-digest",
    };

    expect(mergeInspectionEvalMeta(undefined, newer)).toEqual(newer);
    expect(mergeInspectionEvalMeta(newer, older)).toEqual({
      evalId: "alpha",
      description: "Older description",
      tags: ["current"],
      definitionDigest: "new-digest",
    });

    const sparseNewer: InspectionEvalMeta = {
      evalId: "alpha",
      description: "Newer description",
      tags: [],
      definitionDigest: null,
    };
    expect(mergeInspectionEvalMeta(sparseNewer, older)).toEqual({
      evalId: "alpha",
      description: "Newer description",
      tags: ["legacy"],
      definitionDigest: "old-digest",
    });
  });

  test("compareRunSummaryOrder orders newest startedAt first and breaks ties by canonical ascending runId", () => {
    const ordered = [
      { startedAt: "2026-12-24T08:00:00.000Z", runId: "b-run" },
      { startedAt: "2026-12-24T09:00:00.000Z", runId: "b-run" },
      { startedAt: "2026-12-24T09:00:00.000Z", runId: "A-run" },
      { startedAt: "2026-12-24T09:00:00.000Z", runId: "a-run" },
    ].sort(compareRunSummaryOrder);

    expect(ordered.map((item) => `${item.startedAt}|${item.runId}`)).toEqual([
      "2026-12-24T09:00:00.000Z|A-run",
      "2026-12-24T09:00:00.000Z|a-run",
      "2026-12-24T09:00:00.000Z|b-run",
      "2026-12-24T08:00:00.000Z|b-run",
    ]);
  });
});
