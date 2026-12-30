// Codex exec JSONL and normalized app-server notifications share this parser.
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";
import type { CommandProjection, StreamEvent, Usage, ToolName, JsonValue } from "../../types.ts";
import type { ParsedTranscript } from "./index.ts";
import { GENERIC_VERB_ALIASES, normalizeToolName as normalizeShared } from "../tool-names.ts";
import {
  commandProjection,
  notCommandProjection,
  opaqueCommandProjection,
  projectShellCommand,
} from "../command-projection.ts";
import { assertNever, coerceArgs, field, lineDecoder, unrecognized } from "./shared.ts";
import { addUsage, normalizeUsage, TokenUsage, transcriptUsage } from "./usage.ts";

export const CODEX_TOOL_ALIASES: globalThis.Record<string, ToolName> = {
  ...GENERIC_VERB_ALIASES,
  file_change: "file_edit",
  image_view: "file_read",
  update_plan: "agent_task",
};

const json = field(Schema.MutableJson);
const string = field(Schema.String);
const id = field(Schema.Union([Schema.String, Schema.Number]));
const TextBlock = Schema.Union([Schema.String, Schema.Struct({ text: string, content: string, thinking: string })]);
const Content = Schema.Union([Schema.String, Schema.Array(TextBlock)]);
const textFields = { text: field(Content), content: field(Content), summary: field(Schema.Array(TextBlock)) };
// Codex exec emits a string kind and app-server emits an object tagged by type.
const changeKind = field(Schema.Union([Schema.String, Schema.Struct({ type: Schema.String })]));
const CommandAction = Schema.Struct({
  type: string,
  command: string,
  name: string,
  path: field(Schema.Union([Schema.String, Schema.Null])),
});
const HookPromptFragment = Schema.Struct({
  hookRunId: string,
  text: string,
});
const itemFields = {
  ...textFields,
  id,
  message: field(Content),
  command: json,
  commandActions: field(Schema.Array(CommandAction)),
  command_actions: field(Schema.Array(CommandAction)),
  action: field(Schema.Struct({ command: json })),
  exit_code: json,
  exitCode: json,
  aggregated_output: json,
  aggregatedOutput: json,
  output: json,
  status: string,
  server: string,
  tool: json,
  name: json,
  arguments: json,
  input: json,
  error: json,
  result: json,
  query: json,
  search: json,
  results: json,
  changes: field(Schema.Array(Schema.Struct({ path: json, file: json, kind: changeKind, type: string }))),
  path: json,
  kind: string,
  usage: field(TokenUsage),
  fragments: field(Schema.Array(HookPromptFragment)),
  prompt: string,
  senderThreadId: string,
  sender_thread_id: string,
  receiverThreadIds: field(Schema.Array(Schema.String)),
  receiver_thread_ids: field(Schema.Array(Schema.String)),
  agentsStates: json,
  agents_states: json,
  agentPath: string,
  agent_path: string,
  agentThreadId: string,
  agent_thread_id: string,
  model: string,
  revisedPrompt: string,
  revised_prompt: string,
  savedPath: string,
  saved_path: string,
  failure: json,
};
const CompactionItem = Schema.Struct({ type: Schema.Literal("compaction"), ...itemFields });
const compactionTag = Schema.String.check(Schema.isPattern(/compact|context_truncat/i));
const Item = Schema.Union([
  Schema.Struct({ type: compactionTag, ...itemFields }).pipe(
    Schema.decodeTo(Schema.toType(CompactionItem), {
      decode: SchemaGetter.transform((item) => ({ ...item, type: "compaction" as const })),
      encode: SchemaGetter.transform((item) => item),
    }),
  ),
  Schema.Struct({ type: Schema.Literals(["reasoning", "thinking"]), ...itemFields }),
  Schema.Struct({ type: Schema.Literals(["agent_message", "assistant_message", "message"]), ...itemFields }),
  Schema.Struct({ type: Schema.Literals(["command_execution", "local_shell_call"]), ...itemFields }),
  Schema.Struct({ type: Schema.Literal("mcp_tool_call"), ...itemFields }),
  Schema.Struct({ type: Schema.Literal("web_search"), ...itemFields }),
  Schema.Struct({ type: Schema.Literals(["file_change", "patch", "file_patch"]), ...itemFields }),
  Schema.Struct({ type: Schema.Literals(["hook_prompt", "hookPrompt"]), ...itemFields }),
  Schema.Struct({ type: Schema.Literals(["collab_agent_tool_call", "collabAgentToolCall"]), ...itemFields }),
  Schema.Struct({ type: Schema.Literals(["sub_agent_activity", "subAgentActivity"]), ...itemFields }),
  Schema.Struct({ type: Schema.Literals(["image_view", "imageView"]), ...itemFields }),
  Schema.Struct({ type: Schema.Literals(["image_generation", "imageGeneration"]), ...itemFields }),
  Schema.Struct({ type: Schema.Literal("error"), ...itemFields }),
  Schema.Struct({ type: Schema.Literal("todo_list"), ...itemFields }),
]);
const ErrorMessage = Schema.Struct({ message: json });
const eventFields = {
  ...textFields,
  message: json,
  role: string,
  from: string,
  subtype: string,
  usage: field(TokenUsage),
  payload: field(Schema.Struct({ usage: field(TokenUsage) })),
  item: field(Item),
  turn: field(Schema.Struct({ usage: field(TokenUsage), status: string, error: field(ErrorMessage) })),
  response: field(Schema.Struct({ usage: field(TokenUsage) })),
  error: field(Schema.Union([ErrorMessage, Schema.MutableJson])),
  function: field(Schema.Struct({ name: json, arguments: json })),
  name: json,
  tool: json,
  action: json,
  arguments: json,
  input: json,
  params: json,
  call_id: id,
  id,
  tool_call_id: id,
  output: json,
  result: json,
  success: field(Schema.Boolean),
  status: string,
};
const CompactionEvent = Schema.Struct({ type: Schema.Literal("compaction"), ...eventFields });
const CodexEvent = Schema.Union([
  Schema.Struct({ type: compactionTag, ...eventFields }).pipe(
    Schema.decodeTo(Schema.toType(CompactionEvent), {
      decode: SchemaGetter.transform((event) => ({ ...event, type: "compaction" as const })),
      encode: SchemaGetter.transform((event) => event),
    }),
  ),
  Schema.Struct({ type: Schema.String, ...eventFields, subtype: compactionTag }).pipe(
    Schema.decodeTo(Schema.toType(CompactionEvent), {
      decode: SchemaGetter.transform((event) => ({ ...event, type: "compaction" as const })),
      encode: SchemaGetter.forbiddenEncoding,
    }),
  ),
  Schema.Struct({
    type: Schema.Literals([
      "thread.started",
      "thread.completed",
      "turn.started",
      "response.created",
      "response.completed",
      "response.cancelled",
    ]),
    ...eventFields,
  }),
  Schema.Struct({ type: Schema.Literal("turn.completed"), ...eventFields }),
  Schema.Struct({ type: Schema.Literals(["turn.failed", "response.failed"]), ...eventFields }),
  Schema.Struct({ type: Schema.Literals(["item.started", "item.updated", "item.completed"]), ...eventFields }),
  Schema.Struct({ type: Schema.Literals(["message", "chat"]), ...eventFields, message: field(Content) }),
  Schema.Struct({ type: Schema.Literals(["reasoning", "thinking", "thought"]), ...eventFields }),
  Schema.Struct({
    type: Schema.Literals(["function_call", "tool_call", "tool_use", "custom_tool_call", "action", "local_shell_call"]),
    ...eventFields,
  }),
  Schema.Struct({
    type: Schema.Literals([
      "function_call_output",
      "tool_result",
      "tool_response",
      "action_result",
      "local_shell_call_output",
    ]),
    ...eventFields,
    content: json,
  }),
  Schema.Struct({ type: Schema.Literal("error"), ...eventFields }),
  Schema.Struct({ type: Schema.Literals(["output_text.delta", "output_text.done"]), ...eventFields }),
  Schema.Struct({
    type: Schema.Literals(["compaction", "compact", "context_compacted", "context_truncated"]),
    ...eventFields,
  }),
]);
const decodeLine = lineDecoder(CodexEvent);
type CodexItem = typeof Item.Type;
type Event = typeof CodexEvent.Type;
type Text = typeof Content.Type;

function extractText(content: Text | undefined): string {
  if (content === undefined) return "";
  if (typeof content === "string") return content;
  return content
    .flatMap((block) => {
      if (typeof block === "string") return [block];
      const text = block.text ?? block.content ?? block.thinking;
      return text === undefined ? [] : [text];
    })
    .join("\n");
}

function extractReasoning(item: {
  readonly text: Text | undefined;
  readonly content: Text | undefined;
  readonly summary: readonly (typeof TextBlock.Type)[] | undefined;
}): string {
  const direct = item.text ?? item.content;
  if (typeof direct === "string" && direct) return direct;
  if (item.summary !== undefined) return extractText(item.summary);
  return extractText(direct);
}

function errorMessage(error: Event["error"]): JsonValue | undefined {
  if (error === undefined || error === null || typeof error !== "object" || Array.isArray(error)) return undefined;
  return error.message;
}

function projectCodexCommand(raw: unknown): CommandProjection {
  if (typeof raw === "string") return projectShellCommand(raw);
  if (Array.isArray(raw) && raw.length > 0 && raw.every((part): part is string => typeof part === "string")) {
    const [first, second, third] = raw;
    if (
      raw.length === 3 &&
      (((first === "/bin/bash" || first === "bash") && (second === "-lc" || second === "-c")) ||
        ((first === "/bin/sh" || first === "sh") && second === "-c"))
    ) {
      return projectShellCommand(third);
    }
    if (first === undefined || first.length === 0) return opaqueCommandProjection("unsupported-protocol");
    const args = raw.slice(1);
    if (
      /^(?:\/(?:usr\/)?bin\/)?(?:sh|bash|zsh|dash|ksh|ash)$/u.test(first) &&
      args.some((arg) => arg.startsWith("-") && !arg.startsWith("--") && arg.slice(1).includes("c"))
    ) {
      return opaqueCommandProjection("compound-shell");
    }
    return commandProjection({ state: "available", executable: first, args });
  }
  return opaqueCommandProjection("unsupported-protocol");
}

function commandStatus(status: string | undefined, exit: JsonValue | undefined): "completed" | "failed" | "rejected" {
  if (status === "declined" || status === "rejected") return "rejected";
  if (exit === 0 || (exit === undefined && status !== "failed" && status !== "error")) return "completed";
  return "failed";
}

// CollabAgentToolCallStatus: "inProgress" | "completed" | "failed" | "interrupted".
function collabStatus(status: string | undefined): "completed" | "failed" {
  if (status === "failed" || status === "interrupted" || status === "error") return "failed";
  return "completed";
}

function imageGenerationStatus(
  status: string | undefined,
  failure: JsonValue | undefined,
): "completed" | "failed" | "rejected" {
  if (status === "declined" || status === "rejected") return "rejected";
  if (
    failure !== undefined ||
    status === "failed" ||
    status === "error" ||
    status === "incomplete" ||
    status === "cancelled" ||
    status === "canceled"
  ) {
    return "failed";
  }
  return "completed";
}

const OutputStatus = Schema.Struct({
  exit_code: field(Schema.Number),
  exitCode: field(Schema.Number),
  metadata: field(Schema.Struct({ exit_code: field(Schema.Number) })),
});
const decodeOutputStatus = Schema.decodeUnknownOption(OutputStatus);

function interpretOutput(
  rawOut: JsonValue | undefined,
  data: Event,
): { readonly output: JsonValue; readonly status: "completed" | "failed" | "rejected" } {
  if (data.success === false || data.error) return { output: rawOut ?? null, status: "failed" };
  const status = data.status ?? data.item?.status;
  if (status === "failed" || status === "error") return { output: rawOut ?? null, status: "failed" };
  if (status === "rejected" || status === "declined") return { output: rawOut ?? null, status: "rejected" };
  const parsed = rawOut === undefined ? null : coerceArgs(rawOut);
  const decoded = decodeOutputStatus(parsed);
  if (decoded._tag === "Some") {
    const exit = decoded.value.exit_code ?? decoded.value.exitCode ?? decoded.value.metadata?.exit_code;
    if (exit !== undefined) return { output: parsed, status: exit === 0 ? "completed" : "failed" };
  }
  return { output: parsed, status: "completed" };
}

function skillNameFromReadPath(rawPath: string): string | undefined {
  const normalized = rawPath.replaceAll("\\", "/").replace(/\/+/gu, "/");
  const match = /(?:^|\/)(?:\.agents|\.codex)\/skills\/([^/]+)\/SKILL\.md$/iu.exec(normalized);
  const name = match?.[1]?.trim();
  return name && name !== "." && name !== ".." ? name : undefined;
}

function readSkillNames(item: {
  readonly commandActions?: readonly (typeof CommandAction.Type)[] | undefined;
  readonly command_actions?: readonly (typeof CommandAction.Type)[] | undefined;
}): readonly string[] {
  const actions = item.commandActions ?? item.command_actions;
  if (!actions || actions.length === 0) return [];
  const names = new Set<string>();
  for (const action of actions) {
    if (action.type !== "read" || typeof action.path !== "string") continue;
    const skill = skillNameFromReadPath(action.path);
    if (skill !== undefined) names.add(skill);
  }
  return [...names];
}

export function parseCodexTranscript(raw: string | undefined): ParsedTranscript {
  const events: StreamEvent[] = [];
  const usage: Usage = {};
  const unrecognizedEvents: Record<string, number> = Object.create(null);
  let compactions = 0;
  let parseSuccess = true;
  const startedCallIds = new Set<string>();
  const startedSkillNames = new Map<string, readonly string[]>();
  const pendingCallIds: string[] = [];
  let synth = 0;
  const nextSynthId = (prefix: string): string => `${prefix}_${++synth}`;
  const emitCall = (
    callId: string,
    name: string,
    input: JsonValue,
    tool: ToolName,
    command: CommandProjection,
  ): void => {
    startedCallIds.add(callId);
    events.push({
      type: "operation.started",
      operationId: callId,
      operation: { kind: "tool", name, input, tool, command },
    });
  };
  const emitResult = (
    callId: string,
    output: JsonValue | undefined,
    status: "completed" | "failed" | "rejected",
  ): void => {
    events.push({ type: "operation.finished", operationId: callId, kind: "tool", output, status });
  };
  const handleItem = (item: CodexItem, completed: boolean): void => {
    const baseId = item.id === undefined ? "" : String(item.id);
    switch (item.type) {
      case "reasoning":
      case "thinking": {
        if (!completed) return;
        const text = extractReasoning(item);
        if (text) events.push({ type: "thinking", text });
        return;
      }
      case "agent_message":
      case "assistant_message":
      case "message": {
        if (!completed) return;
        const text = extractText(item.text ?? item.content ?? item.message);
        if (text) events.push({ type: "message", role: "assistant", text });
        return;
      }
      case "command_execution":
      case "local_shell_call": {
        const callId = baseId || nextSynthId("cmd");
        const command = item.command ?? item.action?.command;
        const itemSkills = readSkillNames(item);
        if (!completed && itemSkills.length > 0) {
          startedSkillNames.set(callId, itemSkills);
        }
        if (!completed || !startedCallIds.has(callId)) {
          emitCall(
            callId,
            "command_execution",
            command === undefined ? {} : { command },
            "shell",
            projectCodexCommand(command),
          );
        }
        if (!completed) return;
        const exit = item.exit_code ?? item.exitCode;
        const output = item.aggregated_output ?? item.aggregatedOutput ?? item.output;
        const result =
          output === undefined && exit === undefined ? undefined : { output: output ?? null, exit_code: exit ?? null };
        const status = commandStatus(item.status, exit);
        emitResult(callId, result, status);
        const skills = itemSkills.length > 0 ? itemSkills : (startedSkillNames.get(callId) ?? []);
        startedSkillNames.delete(callId);
        if (status === "completed") {
          for (const skill of skills) {
            events.push({ type: "skill.loaded", skill, operationId: callId });
          }
        }
        return;
      }
      case "mcp_tool_call": {
        const callId = baseId || nextSynthId("mcp");
        const tool = item.tool ?? item.name ?? "unknown";
        const name = item.server === undefined ? String(tool) : `${item.server}.${String(tool)}`;
        if (!completed || !startedCallIds.has(callId))
          emitCall(
            callId,
            name,
            coerceArgs(item.arguments ?? item.input),
            normalizeShared(String(tool), CODEX_TOOL_ALIASES),
            notCommandProjection(),
          );
        if (completed)
          emitResult(callId, item.result ?? null, !item.error && item.status !== "failed" ? "completed" : "failed");
        return;
      }
      case "web_search": {
        const callId = baseId || nextSynthId("web");
        const query = item.query ?? item.search;
        if (!completed || !startedCallIds.has(callId))
          emitCall(callId, "web_search", query === undefined ? {} : { query }, "web_search", notCommandProjection());
        if (completed) emitResult(callId, item.results ?? item.result ?? null, "completed");
        return;
      }
      case "file_change":
      case "patch":
      case "file_patch": {
        if (!completed) return;
        const changes = item.changes ?? [{ path: item.path, file: undefined, kind: undefined, type: undefined }];
        const status = commandStatus(item.status, undefined);
        changes.forEach((change, index) => {
          const path = change.path ?? change.file;
          const reportedKind = typeof change.kind === "string" ? change.kind : change.kind?.type;
          const kind = (reportedKind ?? change.type ?? item.kind ?? "update").toLowerCase();
          const tool: ToolName = kind === "add" || kind === "delete" ? "file_write" : "file_edit";
          const callId = `${baseId || "patch"}#${index}`;
          const input = path === undefined ? { kind } : { path, kind };
          emitCall(callId, "file_change", input, tool, notCommandProjection());
          emitResult(callId, input, status);
        });
        return;
      }
      case "hook_prompt":
      case "hookPrompt": {
        if (!completed) return;
        const text = (item.fragments ?? [])
          .map((fragment) => fragment.text)
          .filter(
            (fragmentText): fragmentText is string =>
              typeof fragmentText === "string" && fragmentText.trim().length > 0,
          )
          .join("\n");
        if (text) events.push({ type: "context.injected", text, source: "hookPrompt" });
        return;
      }
      case "collab_agent_tool_call":
      case "collabAgentToolCall": {
        const callId = baseId || nextSynthId("collab");
        const name = typeof item.tool === "string" && item.tool ? item.tool : "collab_agent";
        if (!startedCallIds.has(callId)) {
          startedCallIds.add(callId);
          events.push({
            type: "operation.started",
            operationId: callId,
            operation: { kind: "subagent", name },
          });
        }
        if (!completed) return;
        const output: Record<string, JsonValue> = {};
        if (typeof item.tool === "string" && item.tool) output.tool = item.tool;
        if (item.status !== undefined) output.status = item.status;
        if (item.prompt !== undefined) output.prompt = item.prompt;
        const senderThreadId = item.senderThreadId ?? item.sender_thread_id;
        if (senderThreadId !== undefined) output.senderThreadId = senderThreadId;
        const receiverThreadIds = item.receiverThreadIds ?? item.receiver_thread_ids;
        if (receiverThreadIds !== undefined) output.receiverThreadIds = [...receiverThreadIds];
        const agentsStates = item.agentsStates ?? item.agents_states;
        if (agentsStates !== undefined) output.agentsStates = agentsStates;
        if (item.model !== undefined) output.model = item.model;
        events.push({
          type: "operation.finished",
          operationId: callId,
          kind: "subagent",
          status: collabStatus(item.status),
          output: Object.keys(output).length > 0 ? output : undefined,
        });
        return;
      }
      case "sub_agent_activity":
      case "subAgentActivity":
        // SubAgentActivityKind ("started" | "interacted" | "interrupted" | "completed") is an
        // informational display item accompanying collabAgentToolCall; recognize cleanly without
        // emitting duplicate or cross-turn unpaired subagent operations.
        return;
      case "image_view":
      case "imageView": {
        const callId = baseId || nextSynthId("image_view");
        const input: JsonValue = item.path === undefined ? {} : { path: item.path };
        if (!startedCallIds.has(callId)) {
          emitCall(callId, "image_view", input, "file_read", notCommandProjection());
        }
        if (completed) {
          emitResult(callId, input, commandStatus(item.status, undefined));
        }
        return;
      }
      case "image_generation":
      case "imageGeneration": {
        const callId = baseId || nextSynthId("image_generation");
        const revisedPrompt = item.revisedPrompt ?? item.revised_prompt;
        const savedPath = item.savedPath ?? item.saved_path;
        const input: Record<string, JsonValue> = {};
        if (revisedPrompt !== undefined) input.revisedPrompt = revisedPrompt;
        if (!startedCallIds.has(callId)) {
          emitCall(callId, "image_generation", input, "unknown", notCommandProjection());
        }
        if (!completed) return;
        const output: Record<string, JsonValue> = {};
        if (item.status !== undefined) output.status = item.status;
        if (revisedPrompt !== undefined) output.revisedPrompt = revisedPrompt;
        if (savedPath !== undefined) output.savedPath = savedPath;
        if (item.failure !== undefined) output.failure = item.failure;
        emitResult(
          callId,
          Object.keys(output).length > 0 ? output : null,
          imageGenerationStatus(item.status, item.failure),
        );
        return;
      }
      case "error":
        events.push({ type: "error", message: String(item.message ?? item.text ?? "error") });
        return;
      case "todo_list":
        return;
      case "compaction":
        if (!completed) return;
        events.push({ type: "compaction" });
        compactions += 1;
        return;
      default:
        return assertNever(item);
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
      continue;
    }
    const data = decoded.value;
    const reported = data.usage ?? data.payload?.usage ?? data.item?.usage ?? data.turn?.usage ?? data.response?.usage;
    if (reported !== undefined) addUsage(usage, normalizeUsage("codex", reported));
    if ([data.type, data.subtype].some((type) => type !== undefined && /compact|context_truncat/i.test(type))) {
      events.push({ type: "compaction" });
      compactions += 1;
      continue;
    }
    switch (data.type) {
      case "thread.started":
      case "thread.completed":
      case "turn.started":
      case "response.created":
      case "response.completed":
      case "response.cancelled":
      case "item.updated":
      case "output_text.delta":
      case "output_text.done":
        break;
      case "turn.completed":
        if (data.turn?.status === "failed")
          events.push({ type: "error", message: String(data.turn.error?.message ?? data.message ?? "turn failed") });
        break;
      case "turn.failed":
      case "response.failed":
        events.push({ type: "error", message: String(errorMessage(data.error) ?? data.message ?? "turn failed") });
        break;
      case "item.started":
      case "item.completed":
        if (data.item !== undefined) handleItem(data.item, data.type === "item.completed");
        break;
      case "message":
      case "chat": {
        const role = data.role ?? (data.from === "assistant" ? "assistant" : "user");
        const text = extractText(data.content ?? data.text ?? data.message);
        if (text) events.push({ type: "message", role: role === "user" ? "user" : "assistant", text });
        break;
      }
      case "reasoning":
      case "thinking":
      case "thought": {
        const text = extractReasoning(data);
        if (text) events.push({ type: "thinking", text });
        break;
      }
      case "function_call":
      case "tool_call":
      case "tool_use":
      case "custom_tool_call":
      case "action":
      case "local_shell_call": {
        const shell = data.type === "local_shell_call";
        const name = shell
          ? "shell"
          : String(data.name ?? data.function?.name ?? data.tool ?? data.action ?? "unknown");
        const args = shell
          ? (data.action ?? data.input)
          : (data.function?.arguments ?? data.arguments ?? data.input ?? data.params);
        const explicit = data.call_id ?? data.id ?? data.tool_call_id;
        const callId = explicit === undefined ? nextSynthId("call") : String(explicit);
        if (explicit === undefined) pendingCallIds.push(callId);
        const coerced = coerceArgs(args);
        const rawShellCommand =
          coerced !== null && typeof coerced === "object" && !Array.isArray(coerced)
            ? (coerced.command ?? coerced.cmd)
            : undefined;
        emitCall(
          callId,
          name,
          coerced,
          normalizeShared(name, CODEX_TOOL_ALIASES),
          shell ? projectCodexCommand(rawShellCommand) : notCommandProjection(),
        );
        break;
      }
      case "function_call_output":
      case "tool_result":
      case "tool_response":
      case "action_result":
      case "local_shell_call_output": {
        const explicit = data.call_id ?? data.tool_call_id ?? data.id;
        const callId = explicit === undefined ? (pendingCallIds.shift() ?? nextSynthId("result")) : String(explicit);
        const output = data.output ?? data.result ?? data.content;
        const result = interpretOutput(output, data);
        emitResult(callId, result.output, result.status);
        break;
      }
      case "error":
        events.push({
          type: "error",
          message: String(errorMessage(data.error) ?? data.message ?? data.content ?? "error"),
        });
        break;
      case "compaction":
      case "compact":
      case "context_compacted":
      case "context_truncated":
        break;
      default:
        assertNever(data);
    }
  }
  return { events, usage: transcriptUsage("codex", usage), compactions, parseSuccess, unrecognizedEvents };
}

export function parseCodex(raw: string | undefined): StreamEvent[] {
  return parseCodexTranscript(raw).events;
}
