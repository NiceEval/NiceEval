import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { describe, expect, test } from "vitest";
import { parseAntigravityPrint } from "../../packages/niceeval/src/agents/antigravity-print.ts";
import { parseDeepSeekHarnessRun } from "../../packages/niceeval/src/agents/deepseek-harness-transcript.ts";
import { ompAgent } from "../../packages/niceeval/src/agents/omp.ts";
import { createNiceEvalCredentials } from "../../packages/niceeval/src/credentials/index.ts";
import {
  InspectionTraceDetailItemSchema,
  InspectionTraceItemSchema,
} from "../../packages/niceeval/src/inspection/results.ts";
import {
  ObservedEventIngestionCorrelator,
  mintSessionScopeId,
} from "../../packages/niceeval/src/o11y/observed.ts";
import { parseBubTranscript } from "../../packages/niceeval/src/o11y/parsers/bub.ts";
import { parseOpenClawTranscript } from "../../packages/niceeval/src/o11y/parsers/openclaw.ts";
import {
  AgentTurnsAttachmentSchema,
  CurrentAgentTurnItemSchema,
  validateAgentTurnsAttachment,
} from "../../packages/niceeval/src/record/family/agent-turns/schema.ts";
import {
  entityIdFromEntropy,
  makePositiveSafeInteger,
  makeSafeIdentifier,
  makeSafeText,
  makeSourceNativeToolName,
  utf8ByteLength,
} from "../../packages/niceeval/src/record/family/source-receipt/model.ts";
import { normalizeConversationTurn } from "../../packages/niceeval/src/runner/source-receipts/conversation-projection.ts";
import {
  ConversationAttachmentSchema,
  ConversationItemSchema,
} from "../../packages/niceeval/src/runner/source-receipts/model/agent-turns.ts";
import type { EventProjectionRuntime, ProjectedConversationTurn } from "../../packages/niceeval/src/runner/source-receipts/projection-runtime.ts";
import { receiptConversationItem } from "../../packages/niceeval/src/runner/source-receipts/runtime/receipt-helpers.ts";
import { RunnerCollectionLimitations } from "../../packages/niceeval/src/runner/source-receipts/support.ts";
import type { Sandbox, SandboxAgent, StreamEvent } from "../../packages/niceeval/src/types.ts";

function makeEntropy(seed: number): Uint8Array {
  const bytes = new Uint8Array(16);
  bytes[15] = seed & 0xff;
  bytes[14] = (seed >> 8) & 0xff;
  return bytes;
}

function createProjectionRuntime(sensitiveValues: readonly string[] = []): EventProjectionRuntime {
  let counter = 1;
  return {
    sensitiveValues,
    conversationTurns: [],
    conversationLimitations: new RunnerCollectionLimitations(),
    usageLimitations: new RunnerCollectionLimitations(),
    mintEntity(kind) {
      return entityIdFromEntropy(kind, makeEntropy(counter++));
    },
  };
}

describe("Part A: skill-load storage preserves non-SafeIdentifier skill names", () => {
  const NON_SAFE_IDENTIFIER_SKILLS = [
    "superpowers:brainstorming",
    "effect_ts",
    "acme/review",
    "MySkill",
    "logseq-cli",
    "中文技能",
  ] as const;

  test("ObservedEventIngestionCorrelator preserves non-SafeIdentifier skills without limitations and validates under AgentTurnsAttachmentSchema", () => {
    const correlator = new ObservedEventIngestionCorrelator();
    const sessionId = mintSessionScopeId();
    const turnId = entityIdFromEntropy("turn", makeEntropy(100))!;
    const draft = correlator.beginTurn({
      sessionId,
      turnId,
      userEvent: { type: "message", role: "user", text: "load skills" },
    });

    const snapshot = correlator.finishTurn(
      draft,
      [
        ...NON_SAFE_IDENTIFIER_SKILLS.map((skill, index): StreamEvent => ({
          type: "skill.loaded",
          skill,
          operationId: `skill-${index}`,
        })),
        { type: "error", message: "minor warning" },
      ],
    );

    expect(snapshot.collectionAtCut).toBe("complete");
    expect(snapshot.limitations).toEqual([]);

    const skillItems = snapshot.items.filter((item) => item.kind === "skill-load");
    expect(skillItems.map((item) => item.code)).toEqual([...NON_SAFE_IDENTIFIER_SKILLS]);

    const errorItems = snapshot.items.filter((item) => item.kind === "conversation-error");
    expect(errorItems.map((item) => item.code)).toEqual(["stream-error"]);

    // Full durable AgentTurnsAttachment validation must succeed cleanly.
    const attachmentCandidate = {
      state: "current" as const,
      collection: { state: "complete" as const, limitations: [] as const },
      segments: [
        {
          segmentId: makeSafeIdentifier("seg.turn1")!,
          sessionId,
          turnId,
          sequence: makePositiveSafeInteger(1)!,
          outcome: "completed" as const,
          terminal: {
            state: "recorded" as const,
            status: "completed" as const,
            evidenceCoverage: {
              events: { status: "complete" as const },
              actions: { status: "complete" as const },
              messages: { status: "complete" as const },
              usage: { status: "complete" as const },
              status: { status: "complete" as const },
              data: { status: "complete" as const },
            },
          },
          items: snapshot.items,
          usage: [],
        },
      ],
    };

    const decoded = Schema.decodeUnknownResult(Schema.toType(AgentTurnsAttachmentSchema))(attachmentCandidate);
    expect(Result.isSuccess(decoded)).toBe(true);
    if (Result.isSuccess(decoded)) {
      expect(validateAgentTurnsAttachment(decoded.success)).toEqual([]);
    }
  });

  test("ObservedEventIngestionCorrelator redacts, bounds, and falls back safely for malformed skill names", () => {
    const correlator = new ObservedEventIngestionCorrelator({
      normalizeText: (value) => value.replaceAll("SECRET_TOKEN", "[REDACTED]"),
    });
    const sessionId = mintSessionScopeId();
    const turnId = entityIdFromEntropy("turn", makeEntropy(101))!;
    const draft = correlator.beginTurn({
      sessionId,
      turnId,
      userEvent: { type: "message", role: "user", text: "edge skills" },
    });

    const overlong = "a".repeat(300);
    const snapshot = correlator.finishTurn(draft, [
      { type: "skill.loaded", skill: "org:SECRET_TOKEN:skill", operationId: "s-redact" },
      { type: "skill.loaded", skill: "line1\nline2\u0000", operationId: "s-control" },
      { type: "skill.loaded", skill: overlong, operationId: "s-long" },
      { type: "skill.loaded", skill: "", operationId: "s-empty" },
    ]);

    const codes = snapshot.items.filter((item) => item.kind === "skill-load").map((item) => item.code);
    expect(codes).toEqual(["org:[REDACTED]:skill", "line1 line2", "a".repeat(256), "unknown"]);
    expect(snapshot.collectionAtCut).toBe("partial");
    expect(snapshot.limitations.map((item) => item.code)).toEqual(
      expect.arrayContaining(["redacted", "text-truncated", "unsupported-input"]),
    );
  });

  test("CurrentAgentTurnItemSchema splits skill-load (SourceNativeToolName) from conversation-error (SafeIdentifier)", () => {
    const decodeItem = Schema.decodeUnknownResult(CurrentAgentTurnItemSchema);
    const base = {
      itemId: entityIdFromEntropy("item", makeEntropy(201))!,
      eventId: entityIdFromEntropy("event", makeEntropy(202))!,
      sessionSequence: 1,
      summary: "Skill loaded.",
    };

    for (const skill of NON_SAFE_IDENTIFIER_SKILLS) {
      expect(Result.isSuccess(decodeItem({ ...base, kind: "skill-load", code: skill }))).toBe(true);
    }

    // Invalid SourceNativeToolName values are still rejected on skill-load.
    expect(Result.isFailure(decodeItem({ ...base, kind: "skill-load", code: "" }))).toBe(true);
    expect(Result.isFailure(decodeItem({ ...base, kind: "skill-load", code: "bad\nline" }))).toBe(true);
    expect(Result.isFailure(decodeItem({ ...base, kind: "skill-load", code: "bad\u0000ctrl" }))).toBe(true);
    expect(Result.isFailure(decodeItem({ ...base, kind: "skill-load", code: "x".repeat(257) }))).toBe(true);

    // conversation-error still enforces SafeIdentifierSchema.
    expect(Result.isSuccess(decodeItem({ ...base, kind: "conversation-error", code: "stream-error" }))).toBe(true);
    expect(
      Result.isFailure(decodeItem({ ...base, kind: "conversation-error", code: "superpowers:brainstorming" })),
    ).toBe(true);
    expect(Result.isFailure(decodeItem({ ...base, kind: "conversation-error", code: "MyError" }))).toBe(true);
  });

  test("normalizeConversationTurn, ConversationAttachmentSchema, and receiptConversationItem preserve non-SafeIdentifier skills", () => {
    const cleanRuntime = createProjectionRuntime();
    const cleanTurnId = entityIdFromEntropy("turn", makeEntropy(300))!;
    const cleanTurn: ProjectedConversationTurn = {
      turnId: cleanTurnId,
      sequence: makePositiveSafeInteger(1)!,
      outcome: "completed",
      items: [],
    };
    cleanRuntime.conversationTurns.push(cleanTurn);
    normalizeConversationTurn(
      cleanRuntime,
      cleanTurn,
      NON_SAFE_IDENTIFIER_SKILLS.map((skill): StreamEvent => ({ type: "skill.loaded", skill })),
    );
    expect(cleanRuntime.conversationLimitations.collection()).toEqual({ state: "complete", limitations: [] });
    expect(cleanTurn.items.filter((item) => item.kind === "skill-load").map((item) => item.skill)).toEqual([
      ...NON_SAFE_IDENTIFIER_SKILLS,
    ]);

    const runtime = createProjectionRuntime(["TOP_SECRET"]);
    const turnId = entityIdFromEntropy("turn", makeEntropy(301))!;
    const turn: ProjectedConversationTurn = {
      turnId,
      sequence: makePositiveSafeInteger(1)!,
      outcome: "completed",
      items: [],
    };
    runtime.conversationTurns.push(turn);

    normalizeConversationTurn(runtime, turn, [
      ...NON_SAFE_IDENTIFIER_SKILLS.map((skill): StreamEvent => ({ type: "skill.loaded", skill })),
      { type: "skill.loaded", skill: "  padded:skill\t\nname\u0000  " },
      { type: "skill.loaded", skill: "🎯".repeat(100) },
      { type: "skill.loaded", skill: "TOP_SECRET:skill" },
      { type: "skill.loaded", skill: "   \u0000\n  " },
    ]);

    const persistedSkills = turn.items
      .filter((item) => item.kind === "skill-load")
      .map((item) => item.skill);
    expect(persistedSkills).toEqual([
      ...NON_SAFE_IDENTIFIER_SKILLS,
      "padded:skill name",
      "🎯".repeat(64),
      "<redacted>:skill",
    ]);
    expect(utf8ByteLength(persistedSkills[NON_SAFE_IDENTIFIER_SKILLS.length + 1]!)).toBeLessThanOrEqual(256);

    const collection = runtime.conversationLimitations.collection();
    expect(collection.state).toBe("partial");
    expect(collection.limitations.map((item) => item.code)).toEqual(["redacted", "unsupported-input"]);

    const attachment = {
      collection,
      turns: [{ turnId, sequence: turn.sequence, outcome: turn.outcome, refs: [] }],
      items: turn.items,
    };
    expect(Result.isSuccess(Schema.decodeUnknownResult(Schema.toType(ConversationAttachmentSchema))(attachment))).toBe(
      true,
    );

    const receiptItem = receiptConversationItem(turn.items[0]!);
    expect(receiptItem).toMatchObject({
      kind: "skill-load",
      code: "superpowers:brainstorming",
      summary: makeSafeText("Skill loaded."),
    });

    // ConversationItemSchema also rejects empty or multi-line skill names directly.
    const decodeConvItem = Schema.decodeUnknownResult(ConversationItemSchema);
    expect(
      Result.isSuccess(
        decodeConvItem({
          itemId: entityIdFromEntropy("item", makeEntropy(302))!,
          turnId,
          sequence: 1,
          refs: [],
          kind: "skill-load",
          skill: makeSourceNativeToolName("superpowers:brainstorming")!,
          outcome: "loaded",
        }),
      ),
    ).toBe(true);
    expect(
      Result.isFailure(
        decodeConvItem({
          itemId: entityIdFromEntropy("item", makeEntropy(303))!,
          turnId,
          sequence: 1,
          refs: [],
          kind: "skill-load",
          skill: "bad\nname",
          outcome: "loaded",
        }),
      ),
    ).toBe(true);
  });

  test("InspectionTraceItemSchema and InspectionTraceDetailItemSchema accept non-SafeIdentifier skill-load codes", () => {
    const itemId = entityIdFromEntropy("item", makeEntropy(401))!;
    const decodeSummaryItem = Schema.decodeUnknownResult(InspectionTraceItemSchema);
    const decodeDetailItem = Schema.decodeUnknownResult(InspectionTraceDetailItemSchema);

    for (const skill of NON_SAFE_IDENTIFIER_SKILLS) {
      expect(
        Result.isSuccess(
          decodeSummaryItem({
            itemId,
            turnId: "turn-1",
            sequence: 1,
            kind: "skill-load",
            code: skill,
            summary: "Skill loaded.",
            summaryTruncated: false,
          }),
        ),
      ).toBe(true);

      expect(
        Result.isSuccess(
          decodeDetailItem({
            itemId,
            turnId: "turn-1",
            turnSequence: 1,
            turnOutcome: "completed",
            kind: "skill-load",
            code: skill,
            summary: "Skill loaded.",
          }),
        ),
      ).toBe(true);
    }
  });
});

describe("Part B: skill.loaded emission across remaining 5 coding-agent adapters", () => {
  test("parseAntigravityPrint handles native skill calls and built-in file-read skill loads", () => {
    const ndjson = [
      { event: "init", conversation_id: "agy-1" },
      // 1. Native skill tool call (suppressed start/finish)
      {
        event: "step_update",
        step_update: {
          conversation_id: "agy-1",
          step_index: 1,
          state: "ACTIVE",
          step_type: "tool",
          tool_name: "load_skill",
          tool_info: { name: "load_skill", parameters: { skill: "superpowers:brainstorming" } },
        },
      },
      {
        event: "step_update",
        step_update: {
          conversation_id: "agy-1",
          step_index: 1,
          state: "DONE",
          step_type: "tool",
          tool_name: "load_skill",
          tool_info: { name: "load_skill", parameters: { skill: "superpowers:brainstorming" } },
        },
      },
      // 2. Failed native skill tool call (must not emit skill.loaded)
      {
        event: "step_update",
        step_update: {
          conversation_id: "agy-1",
          step_index: 2,
          state: "ACTIVE",
          step_type: "tool",
          tool_name: "skill",
          tool_info: { name: "skill", parameters: { name: "missing-skill" } },
        },
      },
      {
        event: "step_update",
        step_update: {
          conversation_id: "agy-1",
          step_index: 2,
          state: "DONE",
          step_type: "tool",
          tool_name: "skill",
          tool_info: {
            name: "skill",
            parameters: { name: "missing-skill" },
            error: { type: "not_found", message: "skill missing" },
          },
        },
      },
      // 3. Built-in read_file reading .agents/skills/logseq-cli/SKILL.md (Path key)
      {
        event: "step_update",
        step_update: {
          conversation_id: "agy-1",
          step_index: 3,
          state: "ACTIVE",
          step_type: "tool",
          tool_name: "read_file",
          tool_info: { name: "read_file", parameters: { Path: "/workspace/.agents/skills/logseq-cli/SKILL.md" } },
        },
      },
      {
        event: "step_update",
        step_update: {
          conversation_id: "agy-1",
          step_index: 3,
          state: "DONE",
          step_type: "tool",
          tool_name: "read_file",
          tool_info: { name: "read_file", parameters: { Path: "/workspace/.agents/skills/logseq-cli/SKILL.md" } },
        },
      },
      // 4. Built-in view_file reading .claude/skills/effect_ts/SKILL.md (AbsolutePath key)
      {
        event: "step_update",
        step_update: {
          conversation_id: "agy-1",
          step_index: 4,
          state: "ACTIVE",
          step_type: "tool",
          tool_name: "view_file",
          tool_info: { name: "view_file", parameters: { AbsolutePath: "/home/u/.claude/skills/effect_ts/SKILL.md" } },
        },
      },
      {
        event: "step_update",
        step_update: {
          conversation_id: "agy-1",
          step_index: 4,
          state: "DONE",
          step_type: "tool",
          tool_name: "view_file",
          tool_info: { name: "view_file", parameters: { AbsolutePath: "/home/u/.claude/skills/effect_ts/SKILL.md" } },
        },
      },
      // 5. Failed file-read of SKILL.md (must NOT emit skill.loaded)
      {
        event: "step_update",
        step_update: {
          conversation_id: "agy-1",
          step_index: 5,
          state: "ACTIVE",
          step_type: "tool",
          tool_name: "read_file",
          tool_info: { name: "read_file", parameters: { path: ".omp/skills/broken/SKILL.md" } },
        },
      },
      {
        event: "step_update",
        step_update: {
          conversation_id: "agy-1",
          step_index: 5,
          state: "DONE",
          step_type: "tool",
          tool_name: "read_file",
          tool_info: {
            name: "read_file",
            parameters: { path: ".omp/skills/broken/SKILL.md" },
            error: { type: "io", message: "ENOENT" },
          },
        },
      },
      // 6. Non-SKILL.md read inside skill directory (must NOT emit skill.loaded)
      {
        event: "step_update",
        step_update: {
          conversation_id: "agy-1",
          step_index: 6,
          state: "ACTIVE",
          step_type: "tool",
          tool_name: "read_file",
          tool_info: { name: "read_file", parameters: { Path: ".agents/skills/logseq-cli/README.md" } },
        },
      },
      {
        event: "step_update",
        step_update: {
          conversation_id: "agy-1",
          step_index: 6,
          state: "DONE",
          step_type: "tool",
          tool_name: "read_file",
          tool_info: { name: "read_file", parameters: { Path: ".agents/skills/logseq-cli/README.md" } },
        },
      },
      // 7. Native skill tool without name/skill arg falls through as normal tool call
      {
        event: "step_update",
        step_update: {
          conversation_id: "agy-1",
          step_index: 7,
          state: "ACTIVE",
          step_type: "tool",
          tool_name: "skill",
          tool_info: { name: "skill", parameters: { list: true } },
        },
      },
      {
        event: "step_update",
        step_update: {
          conversation_id: "agy-1",
          step_index: 7,
          state: "DONE",
          step_type: "tool",
          tool_name: "skill",
          tool_info: { name: "skill", parameters: { list: true } },
        },
      },
      // 8. Traversal, prefix-collision, and Windows backslash paths
      {
        event: "step_update",
        step_update: {
          conversation_id: "agy-1",
          step_index: 8,
          state: "ACTIVE",
          step_type: "tool",
          tool_name: "read_file",
          tool_info: { name: "read_file", parameters: { path: ".agents/skills/../SKILL.md" } },
        },
      },
      {
        event: "step_update",
        step_update: {
          conversation_id: "agy-1",
          step_index: 8,
          state: "DONE",
          step_type: "tool",
          tool_name: "read_file",
          tool_info: { name: "read_file", parameters: { path: ".agents/skills/../SKILL.md" } },
        },
      },
      {
        event: "step_update",
        step_update: {
          conversation_id: "agy-1",
          step_index: 9,
          state: "ACTIVE",
          step_type: "tool",
          tool_name: "read_file",
          tool_info: { name: "read_file", parameters: { path: "/ws/not.agents/skills/fake/SKILL.md" } },
        },
      },
      {
        event: "step_update",
        step_update: {
          conversation_id: "agy-1",
          step_index: 9,
          state: "DONE",
          step_type: "tool",
          tool_name: "read_file",
          tool_info: { name: "read_file", parameters: { path: "/ws/not.agents/skills/fake/SKILL.md" } },
        },
      },
      {
        event: "step_update",
        step_update: {
          conversation_id: "agy-1",
          step_index: 10,
          state: "ACTIVE",
          step_type: "tool",
          tool_name: "read_file",
          tool_info: { name: "read_file", parameters: { path: "C:\\repo\\.agents\\skills\\win_skill\\SKILL.md" } },
        },
      },
      {
        event: "step_update",
        step_update: {
          conversation_id: "agy-1",
          step_index: 10,
          state: "DONE",
          step_type: "tool",
          tool_name: "read_file",
          tool_info: { name: "read_file", parameters: { path: "C:\\repo\\.agents\\skills\\win_skill\\SKILL.md" } },
        },
      },
      { event: "result", result: { conversation_id: "agy-1", status: "SUCCESS", response: "ok" } },
    ]
      .map((frame) => JSON.stringify(frame))
      .join("\n");

    const parsed = parseAntigravityPrint(ndjson);
    expect(parsed.missingToolLifecycle).toBe(false);
    expect(parsed.events.filter((e) => e.type === "skill.loaded")).toEqual([
      { type: "skill.loaded", skill: "superpowers:brainstorming", operationId: '["agy-1",1]' },
      { type: "skill.loaded", skill: "logseq-cli", operationId: '["agy-1",3]' },
      { type: "skill.loaded", skill: "effect_ts", operationId: '["agy-1",4]' },
      { type: "skill.loaded", skill: "win_skill", operationId: '["agy-1",10]' },
    ]);
    // Native skill tool without skill/name arg stays a regular tool call.
    expect(
      parsed.events.filter((e) => e.type === "operation.started" && e.operationId === '["agy-1",7]'),
    ).toHaveLength(1);
    expect(
      parsed.events.filter((e) => e.type === "operation.finished" && e.operationId === '["agy-1",7]'),
    ).toHaveLength(1);
    // Native skill tool calls suppress operation.started / operation.finished.
    expect(
      parsed.events.filter(
        (e) =>
          (e.type === "operation.started" || e.type === "operation.finished") &&
          (e.operationId === '["agy-1",1]' || e.operationId === '["agy-1",2]'),
      ),
    ).toEqual([]);
    // Generic file-read calls remain faithfully recorded.
    expect(
      parsed.events.filter((e) => e.type === "operation.started" && e.operationId === '["agy-1",3]'),
    ).toHaveLength(1);
    expect(
      parsed.events.filter((e) => e.type === "operation.finished" && e.operationId === '["agy-1",3]'),
    ).toHaveLength(1);
  });

  test("ompAgent normalizes native skill calls and built-in file-read skill loads", async () => {
    const noop = () => {};
    const unsupported = () => {
      throw new Error("Unexpected Sandbox operation");
    };
    const stdout = [
      // 1. Native skill tool call
      { type: "tool_execution_start", toolCallId: "omp-1", toolName: "load_skill", args: { name: "acme/review" } },
      { type: "tool_execution_end", toolCallId: "omp-1", toolName: "load_skill", result: "loaded", isError: false },
      // 2. Failed native skill tool call
      { type: "tool_execution_start", toolCallId: "omp-2", toolName: "skill_view", args: { name: "missing" } },
      { type: "tool_execution_end", toolCallId: "omp-2", toolName: "skill_view", result: "err", isError: true },
      // 3. Built-in read tool reading .omp/skills/pi-review/SKILL.md
      {
        type: "tool_execution_start",
        toolCallId: "omp-3",
        toolName: "read",
        args: { path: "/home/user/.omp/skills/pi-review/SKILL.md" },
      },
      { type: "tool_execution_end", toolCallId: "omp-3", toolName: "read", result: "# Pi Review", isError: false },
      // 4. Failed read of .agents/skills/nope/SKILL.md
      {
        type: "tool_execution_start",
        toolCallId: "omp-4",
        toolName: "read_file",
        args: { file_path: ".agents/skills/nope/SKILL.md" },
      },
      { type: "tool_execution_end", toolCallId: "omp-4", toolName: "read_file", result: "ENOENT", isError: true },
      {
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "done" }],
          stopReason: "stop",
          usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
        },
      },
      { type: "agent_end", isTerminal: true, messages: [] },
    ]
      .map((frame) => JSON.stringify(frame))
      .join("\n");

    const sandbox: Sandbox = {
      sandboxId: "omp-skill-unit",
      workdir: "/workspace",
      otlpHost: null,
      runShell: async (script) => ({
        stdout: script.startsWith('test -n "$HOME"') ? "/home/user" : script.includes("command -v 'omp'") ? "/bin/omp" : "",
        stderr: "",
        exitCode: 0,
      }),
      runCommand: async () => ({ exitCode: 0, stdout, stderr: "" }),
      runCommandOrThrow: unsupported,
      runShellOrThrow: unsupported,
      startCommand: unsupported,
      startShell: unsupported,
      readText: unsupported,
      readBytes: unsupported,
      writeText: unsupported,
      writeBytes: unsupported,
      pathExists: unsupported,
      upload: unsupported,
      uploadFile: unsupported,
      uploadDirectory: unsupported,
      downloadFile: unsupported,
      downloadDirectory: unsupported,
      stop: unsupported,
    };

    const agent = ompAgent({ apiKey: "fixture-token", baseUrl: "http://127.0.0.1:1/v1" });
    if (agent.kind !== "sandbox") throw new Error("Expected Sandbox Agent");
    type SendContext = Parameters<SandboxAgent["send"]>[1];
    const ctx: SendContext = {
      sandbox,
      model: "fixture-model",
      flags: {},
      signal: new AbortController().signal,
      credentials: createNiceEvalCredentials(),
      turnId: "omp-skill-turn" as SendContext["turnId"],
      session: { capture: noop, get: () => undefined, set: noop, take: () => undefined },
      progress: noop,
      diagnostic: noop,
      log: noop,
    };
    await agent.before?.(sandbox, { ...ctx, reportInstallation: noop });
    const turn = await agent.send({ text: "Run skills" }, ctx);

    expect(turn.status).toBe("completed");
    expect(turn.events.filter((e) => e.type === "skill.loaded")).toEqual([
      { type: "skill.loaded", skill: "acme/review", operationId: "omp-1" },
      { type: "skill.loaded", skill: "pi-review", operationId: "omp-3" },
    ]);
    // Native skill tool calls suppress operation.started/operation.finished.
    expect(
      turn.events.filter(
        (e) =>
          (e.type === "operation.started" || e.type === "operation.finished") &&
          (e.operationId === "omp-1" || e.operationId === "omp-2"),
      ),
    ).toEqual([]);
    // Generic file-read tool calls remain intact.
    expect(
      turn.events.filter((e) => e.type === "operation.started" && e.operationId === "omp-3"),
    ).toHaveLength(1);
    expect(
      turn.events.filter((e) => e.type === "operation.finished" && e.operationId === "omp-3"),
    ).toHaveLength(1);
    expect(
      turn.events.filter((e) => e.type === "operation.finished" && e.operationId === "omp-4" && e.status === "failed"),
    ).toHaveLength(1);
  });

  test("parseDeepSeekHarnessRun handles native skill calls and built-in file-read skill loads", () => {
    const stdout = [
      { type: "session", sessionId: "dsh-1" },
      { type: "status", phase: "turn_start", turn: 1 },
      // 1. Native skill tool call
      { type: "tool_call", callId: "c1", tool: "use_skill", input: { skill: "MySkill" } },
      { type: "tool_result", callId: "c1", status: "completed", result: "# MySkill" },
      // 2. Failed native skill tool call
      { type: "tool_call", callId: "c2", tool: "read_skill", input: { name: "missing" } },
      { type: "tool_result", callId: "c2", status: "error", error: { code: "NOT_FOUND", message: "missing" } },
      // 3. Built-in read tool reading .agents/skills/logseq-cli/SKILL.md
      { type: "tool_call", callId: "c3", tool: "read", input: { file_path: ".agents/skills/logseq-cli/SKILL.md" } },
      { type: "tool_result", callId: "c3", status: "completed", result: "# Logseq CLI" },
      // 4. Built-in read tool failing on .codex/skills/review/SKILL.md
      { type: "tool_call", callId: "c4", tool: "read", input: { path: "/ws/.codex/skills/review/SKILL.md" } },
      { type: "tool_result", callId: "c4", status: "error", error: { code: "ENOENT", message: "missing" } },
      // 5. Built-in read tool reading ordinary file
      { type: "tool_call", callId: "c5", tool: "read", input: { file_path: "README.md" } },
      { type: "tool_result", callId: "c5", status: "completed", result: "# Readme" },
      { type: "status", phase: "turn_end", turn: 1, reason: { kind: "completed" } },
      { type: "final", sessionId: "dsh-1", text: "all done", reason: { kind: "completed" } },
    ]
      .map((frame) => JSON.stringify(frame))
      .join("\n");

    const parsed = parseDeepSeekHarnessRun(stdout, 0);
    expect(parsed.protocolGap).toBe(false);
    expect(parsed.status).toBe("completed");
    expect(parsed.events.filter((e) => e.type === "skill.loaded")).toEqual([
      { type: "skill.loaded", skill: "MySkill", operationId: "c1" },
      { type: "skill.loaded", skill: "logseq-cli", operationId: "c3" },
    ]);
    expect(
      parsed.events.filter(
        (e) =>
          (e.type === "operation.started" || e.type === "operation.finished") &&
          (e.operationId === "c1" || e.operationId === "c2"),
      ),
    ).toEqual([]);
    expect(
      parsed.events.filter((e) => e.type === "operation.started" && e.operationId === "c3"),
    ).toHaveLength(1);
    expect(
      parsed.events.filter((e) => e.type === "operation.finished" && e.operationId === "c3"),
    ).toHaveLength(1);
  });

  test("parseBubTranscript handles native skill calls (preserving positional result alignment) and file-read skill loads", () => {
    const tape = [
      // Batch containing native skill call + generic fs_read skill file + failed native skill call
      {
        kind: "tool_call",
        payload: {
          content: "",
          calls: [
            { id: "b1", name: "skill", arguments: JSON.stringify({ name: "superpowers:brainstorming" }) },
            { id: "b2", name: "fs_read", arguments: JSON.stringify({ path: ".agents/skills/logseq-cli/SKILL.md" }) },
            { id: "b3", name: "skill_view", arguments: JSON.stringify({ name: "missing-skill" }) },
            { id: "b4", name: "fs.read", arguments: JSON.stringify({ path: "/home/u/.hermes/skills/effect_ts/SKILL.md" }) },
          ],
        },
      },
      {
        kind: "tool_result",
        payload: {
          results: [
            "loaded brainstorming",
            "# Logseq CLI",
            { kind: "not_found", message: "skill missing" },
            { kind: "not_found", message: "file missing" },
          ],
        },
      },
      {
        kind: "tool_call",
        payload: {
          content: "",
          calls: [
            { id: "b5", name: "fs.read", arguments: JSON.stringify({ file_path: ".hermes/skills/effect_ts/SKILL.md" }) },
          ],
        },
      },
      {
        kind: "tool_result",
        payload: { results: ["# Effect TS"] },
      },
      { kind: "message", payload: { role: "assistant", content: "complete" } },
    ]
      .map((entry) => JSON.stringify(entry))
      .join("\n");

    const parsed = parseBubTranscript(tape);
    expect(parsed.parseSuccess).toBe(true);
    expect(parsed.events.filter((e) => e.type === "skill.loaded")).toEqual([
      { type: "skill.loaded", skill: "superpowers:brainstorming", operationId: "b1" },
      { type: "skill.loaded", skill: "logseq-cli", operationId: "b2" },
      { type: "skill.loaded", skill: "effect_ts", operationId: "b5" },
    ]);
    // Native skill tool calls suppress operation.started/operation.finished.
    expect(
      parsed.events.filter(
        (e) =>
          (e.type === "operation.started" || e.type === "operation.finished") &&
          (e.operationId === "b1" || e.operationId === "b3"),
      ),
    ).toEqual([]);
    // Generic file-read calls remain recorded with exact positional results.
    expect(
      parsed.events.filter((e) => e.type === "operation.finished" && e.operationId === "b2" && e.status === "completed"),
    ).toHaveLength(1);
    expect(
      parsed.events.filter((e) => e.type === "operation.finished" && e.operationId === "b4" && e.status === "failed"),
    ).toHaveLength(1);
  });

  test("parseOpenClawTranscript handles native skill calls and built-in file-read skill loads", () => {
    const transcript = [
      {
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "toolCall", id: "oc1", name: "read_skill", arguments: { skill: "superpowers:brainstorming" } },
            { type: "toolCall", id: "oc2", name: "load_skill", arguments: { name: "bad-skill" } },
            { type: "toolCall", id: "oc3", name: "read", arguments: { path: "/home/u/.openclaw/skills/ops-check/SKILL.md" } },
            { type: "toolCall", id: "oc4", name: "read_file", arguments: { file_path: ".agents/skills/failed-read/SKILL.md" } },
            { type: "toolCall", id: "oc5", name: "view_file", arguments: { path: ".agents/skills/MySkill/SKILL.md" } },
          ],
        },
      },
      { type: "message", message: { role: "toolResult", toolCallId: "oc1", content: "skill loaded" } },
      { type: "message", message: { role: "toolResult", toolCallId: "oc2", isError: true, content: "not found" } },
      { type: "message", message: { role: "toolResult", toolCallId: "oc3", content: [{ type: "text", text: "# Ops" }] } },
      { type: "message", message: { role: "toolResult", toolCallId: "oc4", is_error: true, content: "ENOENT" } },
      { type: "message", message: { role: "toolResult", toolCallId: "oc5", content: "# MySkill" } },
      { type: "message", message: { role: "assistant", content: [{ type: "text", text: "done" }] } },
    ]
      .map((entry) => JSON.stringify(entry))
      .join("\n");

    const parsed = parseOpenClawTranscript(transcript);
    expect(parsed.parseSuccess).toBe(true);
    expect(parsed.events.filter((e) => e.type === "skill.loaded")).toEqual([
      { type: "skill.loaded", skill: "superpowers:brainstorming", operationId: "oc1" },
      { type: "skill.loaded", skill: "ops-check", operationId: "oc3" },
      { type: "skill.loaded", skill: "MySkill", operationId: "oc5" },
    ]);
    // Native skill calls suppress operation.started/operation.finished.
    expect(
      parsed.events.filter(
        (e) =>
          (e.type === "operation.started" || e.type === "operation.finished") &&
          (e.operationId === "oc1" || e.operationId === "oc2"),
      ),
    ).toEqual([]);
    // Generic file-read calls remain recorded.
    expect(
      parsed.events.filter((e) => e.type === "operation.started" && e.operationId === "oc3"),
    ).toHaveLength(1);
    expect(
      parsed.events.filter((e) => e.type === "operation.finished" && e.operationId === "oc3" && e.status === "completed"),
    ).toHaveLength(1);
    expect(
      parsed.events.filter((e) => e.type === "operation.finished" && e.operationId === "oc4" && e.status === "failed"),
    ).toHaveLength(1);
  });
});
