import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import fc from "fast-check";
import { describe, expect, test } from "vitest";
import {
  projectPublicAttempt,
  projectPublicTiming,
  type PublicTimingSpanKind,
} from "../../packages/niceeval/src/inspection/public-projection.ts";
import type {
  InspectionAttemptDetail,
  InspectionAttemptTimingActivity,
} from "../../packages/niceeval/src/inspection/reader-types.ts";
import { assertPublicTextSafe } from "../../packages/niceeval/src/inspection/redaction.ts";
import { summarizeAttemptTimingBreakdown } from "../../packages/niceeval/src/inspection/timing-breakdown.ts";

function makeFullAttemptDetail(overrides: Partial<InspectionAttemptDetail> = {}): InspectionAttemptDetail {
  return {
    locator: "@internal-locator-secret-42",
    evalId: "suite/alpha",
    experimentId: "bench/model-a",
    runId: "run-001",
    model: "gpt-test",
    verdict: "scored",
    outcome: "completed",
    score: { earned: 8, rawEarned: 8, zeroedByGate: false, possible: 10, state: "complete" },
    costUSD: 0.042,
    durationMs: 2500,
    tokens: {
      input: 300,
      uncachedInput: 220,
      cacheRead: 80,
      cacheWrite: 0,
      output: 120,
      requests: 2,
    },
    agentInstall: {
      state: "available",
      value: [{ outcome: "hit", identity: { agent: "codex", version: "1.0.0", revision: "rev-private" } }],
    },
    diagnostics: [
      {
        code: "internal-warning",
        severity: "warning",
        message: "Internal diagnostic with sk-diagsecret123456 at /home/alice/private-host",
      },
    ],
    notes: [
      {
        label: "host-path-note",
        unit: "path",
        value: { dir: "/Users/alice/workspace", token: "sk-notesecret123456" },
      },
    ],
    assertions: [
      {
        entryId: "entry-private-1",
        groupPath: ["quality", "path /home/alice/group"],
        label: "Check output with sk-assertlabel1234",
        gate: "satisfied",
        result: "matched",
        reason: "Internal raw assertion failure reason that must not leak",
        earned: 8,
        points: 10,
        state: "scored",
        rationale: "Output matched at /Users/bob/project with Bearer tok_rationale12345",
        citations: ["cited /home/carol/doc.md and AIzaSyD1234567890abcdefghij"],
        observedSummary: "Raw observed summary that must not leak",
        images: [
          {
            imageId: "img-1",
            mediaType: "image/png",
            byteLength: 1024,
            sha256: "a".repeat(64),
            paths: ["/home/alice/screenshot.png"],
          },
        ],
      },
    ],
    trace: {
      turnCount: 2,
      totalItemCount: 9,
      omittedItemCount: 0,
      turns: [
        { turnId: "turn-uuid-1", sequence: 1, outcome: "completed" },
        { turnId: "turn-uuid-2", sequence: 2, outcome: "completed" },
      ],
      items: [
        {
          itemId: "item-sys",
          kind: "message",
          role: "system",
          turnId: "turn-uuid-1",
          sequence: 1,
          text: "SYSTEM PROMPT SECRET: never publish this system prompt",
          truncated: false,
        },
        {
          itemId: "item-user-1",
          kind: "message",
          role: "user",
          turnId: "turn-uuid-1",
          sequence: 2,
          text: "Inspect /home/alice/repo using token sk-usersecret12345",
          truncated: false,
        },
        {
          itemId: "item-think-1",
          kind: "thinking-summary",
          turnId: "turn-uuid-1",
          sequence: 3,
          text: "HIDDEN THINKING SUMMARY: secret chain of thought",
          truncated: false,
        },
        {
          itemId: "item-aux-1",
          kind: "context-injection",
          turnId: "turn-uuid-1",
          sequence: 4,
          text: "AUXILIARY CONTEXT INJECTION: must stay private",
          truncated: false,
        },
        {
          itemId: "item-call-shell",
          kind: "tool-call",
          tool: "bash",
          toolOccurrenceId: "occ-shell-1",
          turnId: "turn-uuid-1",
          sequence: 5,
          inputPreview: JSON.stringify({
            command: "curl -H 'Authorization: Bearer tok_shellsecret99' /Users/alice/api",
          }),
          truncated: false,
        },
        {
          itemId: "item-res-shell",
          kind: "tool-result",
          toolOccurrenceId: "occ-shell-1",
          outcome: "completed",
          turnId: "turn-uuid-1",
          sequence: 6,
          outputPreview: JSON.stringify({
            exit_code: 0,
            output: "ok from C:\\Users\\Alice\\repo with ghp_1234567890abcdef1234",
          }),
          truncated: true,
        },
        {
          itemId: "item-call-non-shell",
          kind: "tool-call",
          tool: "read_secret_file",
          toolOccurrenceId: "occ-nonshell-2",
          turnId: "turn-uuid-2",
          sequence: 7,
          inputPreview: '{"path":"/home/alice/.ssh/id_rsa"}',
          truncated: false,
        },
        {
          itemId: "item-res-non-shell",
          kind: "tool-result",
          toolOccurrenceId: "occ-nonshell-2",
          outcome: "failed",
          turnId: "turn-uuid-2",
          sequence: 8,
          outputPreview: "-----BEGIN OPENSSH PRIVATE KEY-----\nSUPERSECRETKEYDATA\n-----END OPENSSH PRIVATE KEY-----",
          truncated: false,
        },
        {
          itemId: "item-asst-2",
          kind: "message",
          role: "assistant",
          turnId: "turn-uuid-2",
          sequence: 9,
          text: "Completed check with CF-Access-Client-Secret: my-cf-secret-val and explicit-secret-token-77",
          truncated: true,
        },
      ],
      otlpEventCount: 17,
    },
    timing: {
      totalActivityCount: 6,
      activities: [
        {
          activityId: "act-root-setup-secret",
          sequence: 1,
          label: "sandbox.create",
          phase: "attempt.setup",
          startOffsetMs: 0,
          durationMs: 120,
          outcome: "completed",
          parentActivityId: null,
        },
        {
          activityId: "act-prep-root",
          sequence: 2,
          label: "sandbox.prepare",
          phase: "sandbox.prepare",
          startOffsetMs: 120,
          durationMs: 300,
          outcome: "completed",
          parentActivityId: null,
        },
        {
          activityId: "act-prep-child",
          sequence: 3,
          label: "private-internal-bootstrap-script",
          phase: "sandbox.prepare",
          startOffsetMs: 150,
          durationMs: 180,
          outcome: "completed",
          parentActivityId: "act-prep-root",
        },
        {
          activityId: "act-eval",
          sequence: 4,
          label: "eval.run",
          phase: "eval.run",
          startOffsetMs: 420,
          durationMs: 1500,
          outcome: "completed",
          parentActivityId: null,
        },
        {
          activityId: "act-turn-1",
          sequence: 5,
          label: "turn1",
          phase: "agent.send",
          startOffsetMs: 450,
          durationMs: 1200,
          outcome: "completed",
          parentActivityId: "act-eval",
        },
        {
          activityId: "act-teardown",
          sequence: 6,
          label: "telemetry.read.internal-otlp-endpoint",
          phase: "attempt.teardown",
          startOffsetMs: 1920,
          durationMs: 80,
          outcome: "completed",
          parentActivityId: null,
        },
      ],
    },
    diff: {
      state: "complete",
      totalFiles: 1,
      files: [
        {
          changeId: "chg-internal-1",
          windowId: "win-internal-1",
          path: "/home/alice/repo/src/config.ts",
          kind: "modified",
          byteLength: 88,
          hunks: "@@ -1 +1 @@\n-const k = 'AKIAIOSFODNN7EXAMPLE';\n+const k = 'explicit-secret-token-77';",
          hunksTruncated: false,
          elidedReason: null,
        },
      ],
    },
    ...overrides,
  };
}

describe("public-projection module contracts", () => {
  test("public-projection.ts is browser-neutral with Concord headers and zero Node or root effect imports", async () => {
    const filePath = join(resolve(process.cwd(), "packages/niceeval/src/inspection"), "public-projection.ts");
    const source = await readFile(filePath, "utf8");
    expect(source.startsWith("// @concord-file\n// @concord-implements docs/feature/inspection/library.md\n")).toBe(
      true,
    );
    expect(source).not.toMatch(/from\s+["']node:/);
    expect(source).not.toMatch(/import\s+["']node:/);
    expect(source).not.toMatch(/from\s+["']effect["']/);
  });
});

describe("projectPublicTiming", () => {
  test("filters invalid intervals, sorts by startOffsetMs then sequence, maps parent indices, and sanitizes labels", () => {
    const rawActivities: InspectionAttemptTimingActivity[] = [
      // Invalid intervals that must be dropped
      {
        activityId: "invalid-neg-start",
        sequence: 1,
        label: "sandbox.create",
        phase: "attempt.setup",
        startOffsetMs: -10,
        durationMs: 50,
        outcome: "completed",
        parentActivityId: null,
      },
      {
        activityId: "invalid-nan-dur",
        sequence: 2,
        label: "eval.run",
        phase: "eval.run",
        startOffsetMs: 0,
        durationMs: Number.NaN,
        outcome: "completed",
        parentActivityId: null,
      },
      {
        activityId: "invalid-inf",
        sequence: 3,
        label: "eval.run",
        phase: "eval.run",
        startOffsetMs: 0,
        durationMs: Number.POSITIVE_INFINITY,
        outcome: "completed",
        parentActivityId: null,
      },
      // Valid activities given out of chronological order
      {
        activityId: "act-finish-diff",
        sequence: 8,
        label: "workspace.diff",
        phase: "attempt.teardown",
        startOffsetMs: 1200,
        durationMs: 60,
        outcome: "completed",
        parentActivityId: null,
      },
      {
        activityId: "act-turn-2",
        sequence: 6,
        label: "session2/turn1",
        phase: "agent.send",
        startOffsetMs: 600,
        durationMs: 300,
        outcome: "failed",
        parentActivityId: "act-eval",
      },
      {
        activityId: "act-eval",
        sequence: 4,
        label: "eval.run",
        phase: "eval.run",
        startOffsetMs: 300,
        durationMs: 800,
        outcome: "completed",
        parentActivityId: null,
      },
      {
        activityId: "act-turn-1",
        sequence: 5,
        label: "turn1",
        phase: "agent.send",
        startOffsetMs: 350,
        durationMs: 200,
        outcome: "completed",
        parentActivityId: "act-eval",
      },
      {
        activityId: "act-prep-child-2",
        sequence: 3,
        label: "another-secret-step",
        phase: "sandbox.prepare",
        startOffsetMs: 100,
        durationMs: 80,
        outcome: "completed",
        parentActivityId: "act-prep",
      },
      {
        activityId: "act-prep-child-1",
        sequence: 2,
        label: "secret-step-sk-12345678",
        phase: "sandbox.prepare",
        startOffsetMs: 100,
        durationMs: 90,
        outcome: "completed",
        parentActivityId: "act-prep",
      },
      {
        activityId: "act-prep",
        sequence: 1,
        label: "sandbox.prepare",
        phase: "sandbox.prepare",
        startOffsetMs: 0,
        durationMs: 300,
        outcome: "completed",
        parentActivityId: "invalid-neg-start", // parent dropped -> becomes root
      },
      {
        activityId: "act-assert",
        sequence: 7,
        label: "private-assertion-name",
        phase: "assertion.evaluate",
        startOffsetMs: 1100,
        durationMs: 100,
        outcome: "weird-internal-outcome",
        parentActivityId: null,
      },
    ];

    const snapshotBefore = structuredClone(rawActivities);
    const spans = projectPublicTiming(rawActivities);
    expect(rawActivities).toEqual(snapshotBefore);

    expect(spans).toEqual([
      {
        kind: "prepare",
        label: "Prepare sandbox",
        startOffsetMs: 0,
        durationMs: 300,
        completed: true,
        outcome: "completed",
      },
      {
        kind: "prepare",
        label: "Sandbox step 1",
        parent: 0,
        startOffsetMs: 100,
        durationMs: 90,
        completed: true,
        outcome: "completed",
      },
      {
        kind: "prepare",
        label: "Sandbox step 2",
        parent: 0,
        startOffsetMs: 100,
        durationMs: 80,
        completed: true,
        outcome: "completed",
      },
      {
        kind: "eval",
        label: "Run eval",
        startOffsetMs: 300,
        durationMs: 800,
        completed: true,
        outcome: "completed",
      },
      {
        kind: "agent",
        label: "Agent turn 1",
        parent: 3,
        startOffsetMs: 350,
        durationMs: 200,
        completed: true,
        outcome: "completed",
      },
      {
        kind: "agent",
        label: "Session 2 turn 1",
        parent: 3,
        startOffsetMs: 600,
        durationMs: 300,
        completed: false,
        outcome: "failed",
      },
      {
        kind: "finish",
        label: "Evaluate assertions",
        startOffsetMs: 1100,
        durationMs: 100,
        completed: false,
        outcome: "unknown",
      },
      {
        kind: "finish",
        label: "Diff workspace",
        startOffsetMs: 1200,
        durationMs: 60,
        completed: true,
        outcome: "completed",
      },
    ]);

    const serialized = JSON.stringify(spans);
    expect(serialized).not.toContain("act-");
    expect(serialized).not.toContain("secret-step");
    expect(serialized).not.toContain("private-assertion-name");
    expect(serialized).not.toContain("weird-internal-outcome");
    expect("parent" in spans[0]!).toBe(false);
  });

  test("handles same-start unsequenced parent/child ordering and cyclic parent references without infinite loops", () => {
    const spans = projectPublicTiming([
      {
        activityId: "child",
        label: "turn1",
        phase: "agent.send",
        startOffsetMs: 100,
        durationMs: 50,
        outcome: "completed",
        parentActivityId: "parent",
      },
      {
        activityId: "parent",
        label: "eval.run",
        phase: "eval.run",
        startOffsetMs: 100,
        durationMs: 100,
        outcome: "completed",
        parentActivityId: null,
      },
      {
        activityId: "cycle-a",
        label: "sandbox.stop",
        phase: "attempt.teardown",
        startOffsetMs: 200,
        durationMs: 10,
        outcome: "completed",
        parentActivityId: "cycle-b",
      },
      {
        activityId: "cycle-b",
        label: "sandbox.cleanup",
        phase: "attempt.teardown",
        startOffsetMs: 200,
        durationMs: 10,
        outcome: "completed",
        parentActivityId: "cycle-a",
      },
    ]);

    expect(spans[0]?.label).toBe("Run eval");
    expect(spans[1]).toMatchObject({ kind: "agent", label: "Agent turn 1", parent: 0 });
    // Cyclic pair remains strictly acyclic (every parent index < own index)
    for (let idx = 0; idx < spans.length; idx += 1) {
      const parent = spans[idx]!.parent;
      if (parent !== undefined) {
        expect(parent).toBeGreaterThanOrEqual(0);
        expect(parent).toBeLessThan(idx);
      }
    }
  });

  test("phase classification stays strictly aligned with summarizeAttemptTimingBreakdown", () => {
    const cases: readonly (readonly [string, PublicTimingSpanKind])[] = [
      ["sandbox.queue", "prepare"],
      ["sandbox.create", "prepare"],
      ["sandbox.prepare", "prepare"],
      ["sandbox.prepare.eval", "prepare"],
      ["agent.install", "prepare"],
      ["agent.ensure", "prepare"],
      ["niceeval.agent-install", "prepare"],
      ["attempt.setup", "prepare"],
      ["attempt.before", "prepare"],
      ["telemetry.configure", "prepare"],
      ["workspace.baseline", "prepare"],
      ["eval.run", "eval"],
      ["sandbox.command", "eval"],
      ["agent.send", "agent"],
      ["assertion.evaluate", "finish"],
      ["assertions.evaluate", "finish"],
      ["verdict.fold", "finish"],
      ["workspace.diff", "finish"],
      ["workspace.diff.export", "finish"],
      ["attempt.teardown", "finish"],
      ["attempt.after", "finish"],
      ["sandbox.stop", "finish"],
      ["telemetry.collect", "finish"],
    ];

    for (const [phase, expectedKind] of cases) {
      const activity: InspectionAttemptTimingActivity = {
        activityId: "id-1",
        sequence: 1,
        label: phase,
        phase,
        startOffsetMs: 0,
        durationMs: 10,
        outcome: "completed",
        parentActivityId: null,
      };
      const [span] = projectPublicTiming([activity]);
      expect(span?.kind, `phase ${phase}`).toBe(expectedKind);

      const breakdown = summarizeAttemptTimingBreakdown([activity])!;
      if (expectedKind === "agent") expect(breakdown.agentMs).toBe(10);
      if (expectedKind === "prepare") expect(breakdown.prepareMs).toBe(10);
      if (expectedKind === "finish") expect(breakdown.assertionMs + breakdown.teardownMs).toBe(10);
      if (expectedKind === "eval") {
        expect(breakdown.agentMs + breakdown.prepareMs + breakdown.assertionMs + breakdown.teardownMs).toBe(0);
      }
    }
  });
});

describe("projectPublicAttempt", () => {
  test("projects only approved public fields, strips private data, and redacts emitted text", () => {
    const secrets = [{ key: "EXPLICIT_TOKEN", value: "explicit-secret-token-77" }];
    const detail = makeFullAttemptDetail();
    const projected = projectPublicAttempt(detail, {
      redaction: { secrets, placeholder: "[REDACTED]" },
    });

    // Stripped top-level fields must be completely absent
    expect("locator" in projected).toBe(false);
    expect("diagnostics" in projected).toBe(false);
    expect("agentInstall" in projected).toBe(false);
    expect("notes" in projected).toBe(false);
    expect("diff" in projected).toBe(false);
    expect("trace" in projected).toBe(false);

    // Core scalar metadata
    expect(projected.evalId).toBe("suite/alpha");
    expect(projected.experimentId).toBe("bench/model-a");
    expect(projected.runId).toBe("run-001");
    expect(projected.model).toBe("gpt-test");
    expect(projected.verdict).toBe("scored");
    expect(projected.outcome).toBe("completed");
    expect(projected.costUSD).toBe(0.042);
    expect(projected.durationMs).toBe(2500);
    expect(projected.truncated).toBe(false);
    expect(projected.score).toEqual({
      earned: 8,
      rawEarned: 8,
      zeroedByGate: false,
      possible: 10,
      state: "complete",
    });
    expect(projected.tokens).toEqual({
      input: 300,
      uncachedInput: 220,
      cacheRead: 80,
      cacheWrite: 0,
      output: 120,
      requests: 2,
    });

    // Messages: only user & assistant; system, thinking-summary, and context-injection excluded
    expect(projected.messages).toEqual([
      {
        sequence: 2,
        turn: 1,
        role: "user",
        text: "Inspect /home/[user]/repo using token [REDACTED]",
        truncated: false,
      },
      {
        sequence: 9,
        turn: 2,
        role: "assistant",
        text: "Completed check with CF-Access-Client-Secret: [REDACTED] and [REDACTED]",
        truncated: true,
      },
    ]);

    // Calls: shell paired + sanitized; non-shell keeps only structural metadata (no private key payload)
    expect(projected.calls).toHaveLength(2);
    expect(projected.calls[0]).toEqual({
      tool: "bash",
      sequence: 5,
      resultSequence: 6,
      turn: 1,
      state: "completed",
      truncated: false,
      outputTruncated: true,
      outputLength: "ok from C:/Users/[user]/repo with [REDACTED]".length,
      shell: {
        command: "curl -H 'Authorization: Bearer [REDACTED]' /Users/[user]/api",
        exitCode: 0,
        output: "ok from C:/Users/[user]/repo with [REDACTED]",
      },
    });
    expect(projected.calls[1]).toMatchObject({
      tool: "read_secret_file",
      sequence: 7,
      resultSequence: 8,
      turn: 2,
      state: "failed",
      truncated: false,
      outputTruncated: false,
    });
    expect("shell" in projected.calls[1]!).toBe(false);
    expect("inputPreview" in projected.calls[1]!).toBe(false);
    expect("outputPreview" in projected.calls[1]!).toBe(false);

    // Assertions: approved fields redacted; entryId, reason, observedSummary, images stripped
    expect(projected.assertions).toEqual([
      {
        label: "Check output with [REDACTED]",
        groupPath: ["quality", "path /home/[user]/group"],
        gate: "satisfied",
        result: "matched",
        earned: 8,
        points: 10,
        state: "scored",
        rationale: "Output matched at /Users/[user]/project with Bearer [REDACTED]",
        citations: ["cited /home/[user]/doc.md and [REDACTED]"],
      },
    ]);
    expect("entryId" in projected.assertions[0]!).toBe(false);
    expect("reason" in projected.assertions[0]!).toBe(false);
    expect("observedSummary" in projected.assertions[0]!).toBe(false);
    expect("images" in projected.assertions[0]!).toBe(false);

    // Timing + breakdown computed
    expect(projected.timing).toHaveLength(6);
    expect(projected.timing[2]).toMatchObject({ kind: "prepare", label: "Sandbox step 1", parent: 1 });
    expect(projected.timing[5]).toMatchObject({ kind: "finish", label: "Read telemetry" });
    expect(projected.timingBreakdown).toEqual({
      executionMs: 1920,
      agentMs: 1200,
      prepareMs: 420,
      assertionMs: 0,
      teardownMs: 80,
    });

    // Fail-closed gate on full serialized JSON
    const serialized = JSON.stringify(projected);
    expect(() => assertPublicTextSafe(serialized, { secrets, placeholder: "[REDACTED]" })).not.toThrow();
    for (const forbidden of [
      "internal-locator-secret-42",
      "rev-private",
      "sk-diagsecret",
      "sk-notesecret",
      "SYSTEM PROMPT SECRET",
      "HIDDEN THINKING SUMMARY",
      "AUXILIARY CONTEXT INJECTION",
      "SUPERSECRETKEYDATA",
      "private-internal-bootstrap-script",
      "internal-otlp-endpoint",
      "entry-private-1",
      "Internal raw assertion failure reason",
      "Raw observed summary",
      "AKIAIOSFODNN7EXAMPLE",
      "explicit-secret-token-77",
      "turn-uuid-1",
      "occ-shell-1",
      "act-root-setup-secret",
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
  });

  test("supports opt-in includeNotes and includeDiff with redaction and marks truncated traces", () => {
    const secrets = [{ key: "EXPLICIT_TOKEN", value: "explicit-secret-token-77" }];
    const detail = makeFullAttemptDetail({
      trace: {
        ...makeFullAttemptDetail().trace,
        omittedItemCount: 3,
      },
    });

    const projected = projectPublicAttempt(detail, {
      redaction: { secrets },
      includeNotes: true,
      includeDiff: true,
    });

    expect(projected.truncated).toBe(true);
    expect(projected.notes).toEqual([
      {
        label: "host-path-note",
        unit: "path",
        value: { dir: "/Users/[user]/workspace", token: "[redacted-key]" },
      },
    ]);
    expect(projected.diff).toEqual({
      state: "complete",
      totalFiles: 1,
      files: [
        {
          path: "/home/[user]/repo/src/config.ts",
          kind: "modified",
          byteLength: 88,
          hunks: "@@ -1 +1 @@\n-const k = '[redacted-key]';\n+const k = '[redacted-explicit_token]';",
          hunksTruncated: false,
          elidedReason: null,
        },
      ],
    });
    expect("changeId" in projected.diff!.files[0]!).toBe(false);
    expect("windowId" in projected.diff!.files[0]!).toBe(false);

    const serialized = JSON.stringify(projected);
    expect(() => assertPublicTextSafe(serialized, { secrets })).not.toThrow();
  });

  test("handles unpaired tool calls, nullable fields, precomputed timingBreakdown, and explicit opt-out flags", () => {
    const base = makeFullAttemptDetail();
    const projected = projectPublicAttempt(
      {
        ...base,
        model: null,
        costUSD: null,
        durationMs: null,
        timingBreakdown: { executionMs: 500, agentMs: 400, prepareMs: 100, assertionMs: 0, teardownMs: 0 },
        tokens: { input: null, output: null, requests: null },
        assertions: [
          {
            ...base.assertions[0]!,
            rationale: null,
            citations: [],
            earned: null,
            points: null,
          },
        ],
        trace: {
          turnCount: 1,
          totalItemCount: 2,
          omittedItemCount: 0,
          turns: [{ turnId: "t1", sequence: 1, outcome: "completed" }],
          items: [
            {
              itemId: "c1",
              kind: "tool-call",
              tool: "bash",
              toolOccurrenceId: "occ-unpaired",
              turnId: "t1",
              sequence: 1,
              inputPreview: '{"command":"ls /home/alice/dir"}',
              truncated: true,
            },
            {
              itemId: "c2",
              kind: "tool-call",
              tool: "custom_tool",
              toolOccurrenceId: "occ-unpaired-2",
              turnId: null,
              sequence: 2,
              inputPreview: '{"secret":"sk-1234567890"}',
              truncated: false,
            },
          ],
          otlpEventCount: 0,
        },
      },
      { includeDiff: false, includeNotes: false },
    );

    expect(projected.model).toBeNull();
    expect(projected.costUSD).toBeNull();
    expect(projected.durationMs).toBeNull();
    expect(projected.timingBreakdown).toEqual({
      executionMs: 500,
      agentMs: 400,
      prepareMs: 100,
      assertionMs: 0,
      teardownMs: 0,
    });
    expect("uncachedInput" in projected.tokens).toBe(false);
    expect("notes" in projected).toBe(false);
    expect("diff" in projected).toBe(false);
    expect(projected.assertions[0]?.rationale).toBeNull();
    expect(projected.calls).toEqual([
      {
        tool: "bash",
        sequence: 1,
        resultSequence: null,
        turn: 1,
        state: "unknown",
        truncated: true,
        outputTruncated: false,
        outputLength: null,
        shell: { command: "ls /home/[user]/dir" },
      },
      {
        tool: "custom_tool",
        sequence: 2,
        resultSequence: null,
        turn: 1,
        state: "unknown",
        truncated: false,
        outputTruncated: false,
        outputLength: null,
      },
    ]);
    expect(() => assertPublicTextSafe(JSON.stringify(projected))).not.toThrow();
  });

  test("property: projected Attempt JSON always satisfies assertPublicTextSafe and strips private fields", () => {
    fc.assert(
      fc.property(
        fc.record({
          userName: fc.constantFrom("alice", "bob_dev", "carol.1"),
          secretToken: fc.stringMatching(/^[A-Za-z0-9]{12,20}$/),
          placeholder: fc.constantFrom(undefined, "[REDACTED]", "<masked>"),
          includeDiff: fc.boolean(),
          includeNotes: fc.boolean(),
        }),
        ({ userName, secretToken, placeholder, includeDiff, includeNotes }) => {
          const secrets = [{ key: "DYNAMIC_SECRET", value: secretToken }];
          const detail = makeFullAttemptDetail({
            diagnostics: [{ code: "err", severity: "error", message: `diag ${secretToken} /home/${userName}/x` }],
            notes: [{ label: "n", unit: null, value: { text: `${secretToken} /Users/${userName}/y` } }],
            trace: {
              ...makeFullAttemptDetail().trace,
              items: [
                {
                  itemId: "sys-1",
                  kind: "message",
                  role: "system",
                  turnId: "turn-uuid-1",
                  sequence: 1,
                  text: `private system ${secretToken} /home/${userName}/sys`,
                  truncated: false,
                },
                {
                  itemId: "usr-1",
                  kind: "message",
                  role: "user",
                  turnId: "turn-uuid-1",
                  sequence: 2,
                  text: `hello /Users/${userName}/work ${secretToken} sk-live12345678`,
                  truncated: false,
                },
                {
                  itemId: "call-1",
                  kind: "tool-call",
                  tool: "bash",
                  toolOccurrenceId: "occ-1",
                  turnId: "turn-uuid-1",
                  sequence: 3,
                  inputPreview: JSON.stringify({ command: `echo ${secretToken} C:\\Users\\${userName}\\a` }),
                  truncated: false,
                },
                {
                  itemId: "res-1",
                  kind: "tool-result",
                  toolOccurrenceId: "occ-1",
                  outcome: "completed",
                  turnId: "turn-uuid-1",
                  sequence: 4,
                  outputPreview: JSON.stringify({ exit_code: 0, output: `Bearer tok_${secretToken}` }),
                  truncated: false,
                },
              ],
            },
          });

          const redaction = {
            secrets,
            ...(placeholder === undefined ? {} : { placeholder }),
          };
          const projected = projectPublicAttempt(detail, { redaction, includeDiff, includeNotes });
          const serialized = JSON.stringify(projected);

          expect(() =>
            assertPublicTextSafe(serialized, {
              secrets,
              ...(placeholder === undefined ? {} : { placeholder }),
            }),
          ).not.toThrow();
          expect(serialized).not.toContain("private system");
          expect(serialized).not.toContain("@internal-locator-secret-42");
        },
      ),
      { numRuns: 30 },
    );
  });

  test("projectPublicTiming tolerates activities with missing or non-string labels", () => {
    const spans = projectPublicTiming([
      {
        activityId: "a1",
        label: undefined as unknown as string,
        phase: "agent.send",
        startOffsetMs: 10,
        durationMs: 25,
        outcome: "completed",
        parentActivityId: null,
      },
      {
        activityId: "a2",
        label: undefined as unknown as string,
        phase: "unknown.phase",
        startOffsetMs: 40,
        durationMs: 15,
        outcome: "completed",
        parentActivityId: null,
      },
    ]);
    expect(spans).toHaveLength(2);
    expect(spans[0]?.label).toBe("Agent turn");
    expect(spans[1]?.label).toBe("Run eval");
  });
});
