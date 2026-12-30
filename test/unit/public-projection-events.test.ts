import { describe, expect, test } from "vitest";
import {
  projectPublicAttempt,
  type PublicTraceEvent,
  type PublicTraceEventKind,
} from "../../packages/niceeval/src/inspection/public.ts";
import type { InspectionAttemptDetail, InspectionAttemptTraceItem } from "../../packages/niceeval/src/inspection/reader-types.ts";
import { assertPublicTextSafe } from "../../packages/niceeval/src/inspection/redaction.ts";

function makeBaseDetail(items: readonly InspectionAttemptTraceItem[]): InspectionAttemptDetail {
  return {
    locator: "@internal-locator-1",
    evalId: "suite/events",
    experimentId: "bench/model-a",
    runId: "run-events-001",
    model: "gpt-test",
    verdict: "scored",
    outcome: "completed",
    score: { earned: 10, rawEarned: 10, zeroedByGate: false, possible: 10, state: "complete" },
    costUSD: 0.01,
    durationMs: 1200,
    tokens: { input: 100, output: 50, requests: 1 },
    agentInstall: null,
    diagnostics: [],
    notes: [],
    assertions: [],
    trace: {
      turnCount: 2,
      totalItemCount: items.length,
      omittedItemCount: 0,
      turns: [
        { turnId: "turn-uuid-1", sequence: 1, outcome: "completed" },
        { turnId: "turn-uuid-2", sequence: 2, outcome: "completed" },
      ],
      items,
      otlpEventCount: 0,
    },
    timing: { totalActivityCount: 0, activities: [] },
    diff: { state: "unavailable", totalFiles: 0, files: [] },
  };
}

describe("projectPublicAttempt trace events", () => {
  test("omits events when no supported lifecycle trace events are present", () => {
    const projected = projectPublicAttempt(
      makeBaseDetail([
        {
          itemId: "m1",
          kind: "message",
          role: "user",
          turnId: "turn-uuid-1",
          sequence: 1,
          text: "hello",
          truncated: false,
        },
        {
          itemId: "t1",
          kind: "thinking-summary",
          turnId: "turn-uuid-1",
          sequence: 2,
          text: "private thought",
          truncated: false,
        },
        {
          itemId: "m2",
          kind: "message",
          role: "assistant",
          turnId: "turn-uuid-1",
          sequence: 3,
          text: "done",
          truncated: false,
        },
      ]),
    );

    expect("events" in projected).toBe(false);
    expect(projected.events).toBeUndefined();
  });

  test("projects skill-load and compaction by default in ascending sequence order and keeps context-injection opt-in", () => {
    const items = [
      // Out of sequence order to verify deterministic ascending sequence sorting
      {
        itemId: "evt-compact-json",
        kind: "compaction",
        turnId: "turn-uuid-2",
        sequence: 6,
        text: JSON.stringify({
          itemId: "evt-compact-json",
          turnId: "turn-uuid-2",
          sequence: 6,
          kind: "compaction",
          summary: "Compacted history after turn 1",
          summaryTruncated: false,
        }),
        truncated: false,
      },
      {
        itemId: "evt-ctx-1",
        kind: "context-injection",
        turnId: "turn-uuid-1",
        sequence: 3,
        text: JSON.stringify({
          itemId: "evt-ctx-1",
          turnId: "turn-uuid-1",
          sequence: 3,
          kind: "context-injection",
          summary: "PRIVATE HOOK CONTEXT: should stay hidden unless opted in",
          summaryTruncated: false,
        }),
        truncated: false,
      },
      {
        itemId: "evt-skill-json",
        kind: "skill-load",
        turnId: "turn-uuid-1",
        sequence: 2,
        text: JSON.stringify({
          itemId: "evt-skill-json",
          turnId: "turn-uuid-1",
          sequence: 2,
          kind: "skill-load",
          code: "logseq-cli",
          summary: "Skill loaded.",
          summaryTruncated: false,
        }),
        truncated: false,
      },
      // Direct-property shape (forward-compatible if reader emits structured fields)
      {
        itemId: "evt-skill-direct",
        kind: "skill-load",
        turnId: "turn-uuid-2",
        sequence: 5,
        skill: "superpowers:brainstorming",
        truncated: false,
      } as InspectionAttemptTraceItem,
      {
        itemId: "evt-compact-default",
        kind: "compaction",
        turnId: null,
        sequence: 7,
        truncated: false,
      },
    ];

    const defaultProjected = projectPublicAttempt(makeBaseDetail(items));
    const expectedDefault: readonly PublicTraceEvent[] = [
      { kind: "skill-load", sequence: 2, turn: 1, skill: "logseq-cli" },
      { kind: "skill-load", sequence: 5, turn: 2, skill: "superpowers:brainstorming" },
      { kind: "compaction", sequence: 6, turn: 2, summary: "Compacted history after turn 1" },
      { kind: "compaction", sequence: 7, turn: 1, summary: "Context compacted." },
    ];
    const expectedKinds: readonly PublicTraceEventKind[] = ["skill-load", "skill-load", "compaction", "compaction"];
    expect(defaultProjected.events?.map((event) => event.kind)).toEqual(expectedKinds);
    expect(defaultProjected.events).toEqual(expectedDefault);

    const defaultSerialized = JSON.stringify(defaultProjected);
    expect(defaultSerialized).not.toContain("PRIVATE HOOK CONTEXT");
    expect(defaultSerialized).not.toContain("turn-uuid-");
    expect(defaultSerialized).not.toContain("evt-compact-json");
    expect(() => assertPublicTextSafe(defaultSerialized)).not.toThrow();

    const withContext = projectPublicAttempt(makeBaseDetail(items), { includeContextInjections: true });
    expect(withContext.events).toEqual([
      { kind: "skill-load", sequence: 2, turn: 1, skill: "logseq-cli" },
      {
        kind: "context-injection",
        sequence: 3,
        turn: 1,
        summary: "PRIVATE HOOK CONTEXT: should stay hidden unless opted in",
      },
      { kind: "skill-load", sequence: 5, turn: 2, skill: "superpowers:brainstorming" },
      { kind: "compaction", sequence: 6, turn: 2, summary: "Compacted history after turn 1" },
      { kind: "compaction", sequence: 7, turn: 1, summary: "Context compacted." },
    ]);
    const withContextSerialized = JSON.stringify(withContext);
    expect(withContextSerialized).not.toContain("turn-uuid-");
    expect(withContextSerialized).not.toContain("evt-ctx-1");
    expect(() => assertPublicTextSafe(withContextSerialized)).not.toThrow();
  });

  test("redacts secrets and host paths across all PublicTraceEvent fields and handles truncated reader JSON safely", () => {
    const secrets = [{ key: "CUSTOM_KEY", value: "my-custom-secret-999" }];
    const truncatedContextJson =
      '{"itemId":"evt-trunc-id","turnId":"turn-uuid-1","sequence":4,"kind":"context-injection","summary":"Loaded /home/alice/hook.md with sk-liveSecret123456 and my-custom-secret-999 and \\"quoted\\" text\n... [truncated 420 chars]';

    const items = [
      {
        itemId: "evt-skill-secret",
        kind: "skill-load",
        turnId: "turn-uuid-1",
        sequence: 2,
        code: "/Users/alice/skills/logseq-cli?token=sk-skillSecret123456",
        truncated: false,
      } as InspectionAttemptTraceItem,
      {
        itemId: "evt-compact-secret",
        kind: "compaction",
        turnId: "turn-uuid-1",
        sequence: 3,
        text: "Compacted C:\\Users\\Alice\\repo with Bearer tok_compactSecret88 and my-custom-secret-999",
        truncated: false,
      },
      {
        itemId: "evt-ctx-trunc",
        kind: "context-injection",
        turnId: "turn-uuid-1",
        sequence: 4,
        text: truncatedContextJson,
        truncated: true,
      },
      // Plain JSON payload inside context-injection (not a serialized trace item) should stay intact and redacted
      {
        itemId: "evt-ctx-plain-json",
        kind: "context-injection",
        turnId: "turn-uuid-2",
        sequence: 5,
        text: '{"env":"prod","path":"/home/bob/project"}',
        truncated: false,
      },
      // Empty / invalid skill-load should be ignored rather than emitting blank skill
      {
        itemId: "evt-skill-empty",
        kind: "skill-load",
        turnId: "turn-uuid-2",
        sequence: 6,
        text: JSON.stringify({
          itemId: "evt-skill-empty",
          turnId: "turn-uuid-2",
          sequence: 6,
          kind: "skill-load",
          code: "   ",
          summary: "Skill loaded.",
        }),
        truncated: false,
      },
    ];

    const projected = projectPublicAttempt(makeBaseDetail(items), {
      includeContextInjections: true,
      redaction: { secrets, placeholder: "[REDACTED]" },
    });

    expect(projected.events).toEqual([
      {
        kind: "skill-load",
        sequence: 2,
        turn: 1,
        skill: "/Users/[user]/skills/logseq-cli?token=[REDACTED]",
      },
      {
        kind: "compaction",
        sequence: 3,
        turn: 1,
        summary: "Compacted C:/Users/[user]/repo with Bearer [REDACTED] and [REDACTED]",
      },
      {
        kind: "context-injection",
        sequence: 4,
        turn: 1,
        summary: 'Loaded /home/[user]/hook.md with [REDACTED] and [REDACTED] and "quoted" text…',
      },
      {
        kind: "context-injection",
        sequence: 5,
        turn: 2,
        summary: '{"env":"prod","path":"/home/[user]/project"}',
      },
    ]);

    const serialized = JSON.stringify(projected);
    expect(() => assertPublicTextSafe(serialized, { secrets, placeholder: "[REDACTED]" })).not.toThrow();
    expect(serialized).not.toContain("evt-trunc-id");
    expect(serialized).not.toContain("turn-uuid-1");
    expect(serialized).not.toContain("my-custom-secret-999");
    expect(serialized).not.toContain("sk-liveSecret123456");
    expect(serialized).not.toContain("sk-skillSecret123456");
    expect(serialized).not.toContain("tok_compactSecret88");
  });
});
