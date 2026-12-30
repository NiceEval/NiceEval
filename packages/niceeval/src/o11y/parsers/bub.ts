// Bub 0.6.1 tape transcript 解析器。
//
// 真实 tape 格式(~/.bub/tapes/<md5(ws)__md5(sess)>.jsonl,按 id 升序逐行):
//   - kind=message      payload={role, content}                 → 对话
//   - kind=tool_call    payload={calls:[{id,name,arguments}]}
//   - kind=tool_result  payload={results:[...]}                  ← 与上一条 tool_call.calls 按位对齐
//   - kind=event        payload={name, data}                     name=="run" → data.usage 是该次模型调用用量
//   - kind=anchor       payload={name, state:{summary?}}         name!="session/start" = tape.handoff(压缩检查点)
//   - kind=system/error
// `run` 事件携带 Republic 的 input_tokens、output_tokens、cached_tokens 和 reasoning_tokens。

import type { StreamEvent, Usage, ToolName, JsonValue } from "../../types.ts";
import type { ParsedTranscript } from "./index.ts";
import { GENERIC_VERB_ALIASES, normalizeToolName as normalizeShared } from "../tool-names.ts";
import * as Schema from "effect/Schema";
import { notCommandProjection, projectShellCommand } from "../command-projection.ts";
import { assertNever, coerceArgs, field, jsonField, lineDecoder, unrecognized } from "./shared.ts";
import { addUsage, normalizeUsage, TokenUsage, transcriptUsage } from "./usage.ts";

/** Bub 特有别名(fs.* / web.* 命名空间与裸 read/write/edit)+ 裸动词;通用别名走基表。 */
export const BUB_TOOL_ALIASES: globalThis.Record<string, ToolName> = {
  ...GENERIC_VERB_ALIASES,
  "fs.read": "file_read",
  fs_read: "file_read",
  read: "file_read",
  "fs.write": "file_write",
  fs_write: "file_write",
  write: "file_write",
  "fs.edit": "file_edit",
  fs_edit: "file_edit",
  edit: "file_edit",
  "web.fetch": "web_fetch",
  "web.search": "web_search",
  update_todos: "agent_task",
};

function normalizeToolName(name: string): ToolName {
  return normalizeShared(name, BUB_TOOL_ALIASES);
}

/** Bub tape 的 `bash` 是原生 shell action；单条静态命令按 POSIX 子集投影，复合或动态脚本闭合为 opaque。 */
function commandProjectionForBubTool(name: string, input: JsonValue) {
  if (name.toLowerCase() !== "bash") return notCommandProjection();
  const raw = isRecord(input) ? (input.cmd ?? input.command) : undefined;
  return projectShellCommand(raw);
}

const Content = Schema.Union([
  Schema.String,
  Schema.Array(Schema.Struct({ type: field(Schema.String), text: field(Schema.String) })),
]);
const BubError = Schema.Struct({
  kind: Schema.Literals(["invalid_input", "config", "provider", "tool", "temporary", "not_found", "unknown"]),
  message: Schema.String,
});
const isBubError = Schema.is(BubError);
const TapeEntry = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("message"),
    payload: Schema.Struct({ role: Schema.Literals(["user", "assistant"]), content: field(Content) }),
  }),
  Schema.Struct({
    kind: Schema.Literal("tool_call"),
    payload: Schema.Struct({
      content: field(Content),
      calls: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          name: Schema.String,
          arguments: jsonField,
        }),
      ),
    }),
  }),
  Schema.Struct({
    kind: Schema.Literal("tool_result"),
    payload: Schema.Struct({ results: Schema.Array(Schema.MutableJson) }),
  }),
  Schema.Struct({
    kind: Schema.Literal("event"),
    payload: Schema.Struct({
      name: field(Schema.String),
      data: field(
        Schema.Struct({ usage: field(TokenUsage), error: field(Schema.MutableJson), status: field(Schema.String) }),
      ),
    }),
  }),
  Schema.Struct({ kind: Schema.Literal("anchor"), payload: Schema.Struct({ name: field(Schema.String) }) }),
  Schema.Struct({ kind: Schema.Literal("error"), payload: BubError }),
  Schema.Struct({ kind: Schema.Literal("system") }),
]);
const decodeLine = lineDecoder(TapeEntry, "kind");

function extractText(content: typeof Content.Type | undefined): string {
  if (content === undefined) return "";
  if (typeof content === "string") return content;
  return content.flatMap((block) => (block.type === "text" && block.text !== undefined ? [block.text] : [])).join("\n");
}

const NATIVE_SKILL_TOOLS = new Set([
  "skill",
  "load_skill",
  "read_skill",
  "skill_view",
  "use_skill",
  "skill_load",
  "skill.read",
  "skill.load",
  "skills.read",
  "skills.load",
]);
const SKILL_READ_PATH =
  /(?:^|\/)(?:\.agents|\.claude|\.codex|\.hermes|\.openclaw|\.omp)\/skills\/([^/]+)\/SKILL\.md$/iu;

function isRecord(value: JsonValue | undefined): value is globalThis.Record<string, JsonValue> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nativeSkillName(name: string, input: JsonValue): string | undefined {
  if (!NATIVE_SKILL_TOOLS.has(name.toLowerCase()) || !isRecord(input)) return undefined;
  const candidate = input.skill ?? input.name ?? input.Skill ?? input.Name;
  if (typeof candidate !== "string") return undefined;
  const trimmed = candidate.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function skillNameFromReadPath(rawPath: string): string | undefined {
  const normalized = rawPath.trim().replaceAll("\\", "/").replace(/\/+/gu, "/");
  const match = SKILL_READ_PATH.exec(normalized);
  const name = match?.[1]?.trim();
  return name && name !== "." && name !== ".." ? name : undefined;
}

function fileReadSkillName(name: string, tool: ToolName, input: JsonValue): string | undefined {
  if ((tool !== "file_read" && name.toLowerCase() !== "view_file") || !isRecord(input)) return undefined;
  const candidate = input.path ?? input.file_path ?? input.filePath ?? input.Path ?? input.AbsolutePath ?? input.file;
  return typeof candidate === "string" ? skillNameFromReadPath(candidate) : undefined;
}

export function parseBubTranscriptWithFailure(raw: string | undefined): {
  readonly transcript: ParsedTranscript;
  readonly upstreamFailure: { readonly reason: string | undefined; readonly code: string | undefined };
} {
  let reason: string | undefined;
  let code: string | undefined;
  const events: StreamEvent[] = [];
  const usage: Usage = {};
  let compactions = 0;
  let parseSuccess = true;
  const unrecognizedEvents: Record<string, number> = Object.create(null);
  let lastCallIds: string[] = [];
  const nativeSkillEvents = new Map<string, StreamEvent>();
  const fileReadSkills = new Map<string, string>();

  const emitCall = (originalName: string, input: JsonValue, callId: string): string => {
    const nativeSkill = nativeSkillName(originalName, input);
    if (nativeSkill !== undefined) {
      const skillEvent: StreamEvent = { type: "skill.loaded", skill: nativeSkill, operationId: callId };
      events.push(skillEvent);
      nativeSkillEvents.set(callId, skillEvent);
      return callId;
    }
    const tool = normalizeToolName(originalName);
    const readSkill = fileReadSkillName(originalName, tool, input);
    if (readSkill !== undefined) fileReadSkills.set(callId, readSkill);
    events.push({
      type: "operation.started",
      operationId: callId,
      operation: {
        kind: "tool",
        name: originalName,
        input,
        tool,
        command: commandProjectionForBubTool(originalName, input),
      },
    });
    return callId;
  };

  const emitResult = (output: JsonValue, success: boolean, callId: string): void => {
    const nativeSkillEvent = nativeSkillEvents.get(callId);
    if (nativeSkillEvent !== undefined) {
      nativeSkillEvents.delete(callId);
      if (!success) {
        const eventIndex = events.indexOf(nativeSkillEvent);
        if (eventIndex !== -1) events.splice(eventIndex, 1);
      }
      return;
    }
    events.push({
      type: "operation.finished",
      operationId: callId,
      kind: "tool",
      output,
      status: success ? "completed" : "failed",
    });
    const readSkill = fileReadSkills.get(callId);
    fileReadSkills.delete(callId);
    if (readSkill !== undefined && success) {
      events.push({ type: "skill.loaded", skill: readSkill, operationId: callId });
    }
  };

  for (const line of (raw ?? "").split("\n")) {
    if (!line.trim()) continue;
    const decoded = decodeLine(line);
    if (decoded.kind === "invalid-json") {
      parseSuccess = false;
      unrecognized(unrecognizedEvents, "<missing-kind>");
      continue;
    }
    if (decoded.kind === "unrecognized") {
      unrecognized(unrecognizedEvents, decoded.type);
      if (["message", "tool_call", "tool_result", "error"].includes(decoded.type)) parseSuccess = false;
      continue;
    }
    const entry = decoded.value;
    switch (entry.kind) {
      case "message": {
        const text = extractText(entry.payload.content);
        if (text) events.push({ type: "message", role: entry.payload.role, text });
        break;
      }
      case "tool_call": {
        const text = extractText(entry.payload.content);
        if (text) events.push({ type: "message", role: "assistant", text });
        lastCallIds = entry.payload.calls.map((call) => emitCall(call.name, coerceArgs(call.arguments), call.id));
        break;
      }
      case "tool_result":
        entry.payload.results.forEach((result, index) => {
          const callId = lastCallIds[index];
          if (callId === undefined) {
            parseSuccess = false;
            return;
          }
          emitResult(result, !isBubError(result), callId);
        });
        break;
      case "event": {
        const { name, data } = entry.payload;
        switch (name) {
          case "run":
            if (data?.usage !== undefined) addUsage(usage, normalizeUsage("bub", data.usage));
            break;
          case "handoff":
          case "loop.start":
          case "loop.step.start":
          case "loop.step":
            break;
          case "loop.finish":
            // The last loop.step already records the failure detail.
            continue;
          default:
            unrecognized(unrecognizedEvents, `event:${name ?? "<missing-name>"}`);
            continue;
        }
        const status = data?.status;
        const error = data?.error;
        const failedStatus = status !== undefined && /^(error|failed|aborted|cancell?ed|timeout)$/i.test(status);
        if (failedStatus) reason = status;
        if (isBubError(error)) code = error.kind;
        if ((error !== undefined && error !== false && error !== "") || failedStatus) {
          events.push({
            type: "error",
            message: typeof error === "string" && error ? error : `${String(name)}: ${String(status)}`,
          });
        }
        break;
      }
      case "anchor": {
        const name = entry.payload.name;
        if (name && name !== "session/start") {
          compactions += 1;
          events.push({ type: "compaction", reason: name });
        }
        break;
      }
      case "error":
        code = entry.payload.kind;
        events.push({ type: "error", message: entry.payload.message });
        break;
      case "system":
        break;
      default:
        assertNever(entry);
    }
  }

  return {
    transcript: { events, usage: transcriptUsage("bub", usage), compactions, parseSuccess, unrecognizedEvents },
    upstreamFailure: { reason, code },
  };
}

export function parseBubTranscript(raw: string | undefined): ParsedTranscript {
  return parseBubTranscriptWithFailure(raw).transcript;
}

/** 便捷形态:只要 StreamEvent[]。 */
export function parseBub(raw: string | undefined): StreamEvent[] {
  return parseBubTranscript(raw).events;
}
