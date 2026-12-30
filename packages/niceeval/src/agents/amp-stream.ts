import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { notCommandProjection, projectShellCommand } from "../o11y/command-projection.ts";
import {
  assertNever,
  field,
  jsonField,
  lineDecoder,
  nonEmptyString,
  unrecognized,
  UnknownPart,
} from "../o11y/parsers/shared.ts";
import { addUsage } from "../o11y/parsers/usage.ts";
import { normalizeToolName } from "../o11y/tool-names.ts";
import type { ToolName } from "../o11y/types.ts";
import type { JsonValue, StreamEvent, Usage } from "../types.ts";

const TokenCount = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

const AmpUsageSchema = Schema.Struct({
  input_tokens: field(TokenCount),
  output_tokens: field(TokenCount),
  cache_read_input_tokens: field(TokenCount),
  cache_creation_input_tokens: field(TokenCount),
});

const TextBlock = Schema.Struct({
  type: Schema.Literal("text"),
  text: Schema.String,
});

const ThinkingBlock = Schema.Struct({
  type: Schema.Literal("thinking"),
  thinking: field(Schema.String),
  text: field(Schema.String),
});

const ToolUseBlock = Schema.Struct({
  type: Schema.Literal("tool_use"),
  id: nonEmptyString,
  name: nonEmptyString,
  input: jsonField,
});

const ToolResultBlock = Schema.Struct({
  type: Schema.Literal("tool_result"),
  tool_use_id: nonEmptyString,
  content: jsonField,
  is_error: field(Schema.Boolean),
});

const ContentBlock = Schema.Union([TextBlock, ThinkingBlock, ToolUseBlock, ToolResultBlock, UnknownPart]);
const ContentSchema = Schema.Union([Schema.String, Schema.Array(ContentBlock)]);

const AssistantMessagePayload = Schema.Struct({
  id: nonEmptyString,
  role: nonEmptyString,
  model: nonEmptyString,
  content: field(ContentSchema),
  stop_reason: nonEmptyString,
  usage: field(AmpUsageSchema),
});

const UserMessagePayload = Schema.Struct({
  role: nonEmptyString,
  content: field(ContentSchema),
});

const AmpFrame = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("system"),
    subtype: nonEmptyString,
    session_id: nonEmptyString,
  }),
  Schema.Struct({
    type: Schema.Literal("assistant"),
    session_id: nonEmptyString,
    message: field(AssistantMessagePayload),
  }),
  Schema.Struct({
    type: Schema.Literal("user"),
    session_id: nonEmptyString,
    message: field(UserMessagePayload),
  }),
  Schema.Struct({
    type: Schema.Literal("result"),
    subtype: nonEmptyString,
    session_id: nonEmptyString,
    is_error: field(Schema.Boolean),
    result: field(Schema.String),
    error: nonEmptyString,
    duration_ms: field(TokenCount),
    num_turns: field(TokenCount),
    usage: field(AmpUsageSchema),
  }),
]);

const decodeFrame = lineDecoder(AmpFrame);

const AMP_TOOL_ALIASES: globalThis.Record<string, ToolName> = {
  shell_command: "shell",
  mac_shell: "shell",
  read: "file_read",
  mac_read_file: "file_read",
  mac_write_file: "file_write",
  read_web_page: "web_fetch",
  task: "agent_task",
};

function skillName(name: string, input: JsonValue): string | undefined {
  if (name.toLowerCase() !== "skill" || !Predicate.isObject(input) || Array.isArray(input)) return undefined;
  const candidate = input.name ?? input.skill;
  return typeof candidate === "string" && candidate.trim() !== "" ? candidate : undefined;
}

function shellCommandInput(input: JsonValue): unknown {
  if (!Predicate.isObject(input) || Array.isArray(input)) return undefined;
  return input.cmd ?? input.command;
}

function usageFromAmp(raw: typeof AmpUsageSchema.Type, requests?: number): Usage {
  const out: Usage = {};
  if (raw.input_tokens !== undefined) out.inputTokens = raw.input_tokens;
  if (raw.output_tokens !== undefined) out.outputTokens = raw.output_tokens;
  if (raw.cache_read_input_tokens !== undefined) out.cacheReadTokens = raw.cache_read_input_tokens;
  if (raw.cache_creation_input_tokens !== undefined) out.cacheCreationTokens = raw.cache_creation_input_tokens;
  if (requests !== undefined) out.requests = requests;
  return out;
}

export interface AmpTerminalFrame {
  readonly subtype: string | undefined;
  readonly isError: boolean;
  readonly result: string | undefined;
  readonly error: string | undefined;
  readonly numTurns: number | undefined;
}

export interface ParsedAmpStream {
  readonly accepted: boolean;
  readonly events: StreamEvent[];
  readonly terminal: AmpTerminalFrame | undefined;
  readonly malformedLine: number | undefined;
  readonly sessionId: string | undefined;
  readonly unrecognizedEvents: Readonly<globalThis.Record<string, number>>;
  readonly usage: Usage | undefined;
}

// @concord-code
// @concord-implements docs/feature/adapters/library/sdk/amp/README.md
// @concord-implements docs/feature/adapters/library/sdk/amp/cost.md
export function parseAmpStream(stdout: string): ParsedAmpStream {
  const events: StreamEvent[] = [];
  const unrecognizedEvents: globalThis.Record<string, number> = Object.create(null);
  const skillCallIds = new Set<string>();
  const messageUsage: Usage = {};
  let terminalUsage: typeof AmpUsageSchema.Type | undefined;
  let accepted = false;
  let sawAssistantText = false;
  let malformedLine: number | undefined;
  let terminal: AmpTerminalFrame | undefined;
  let sessionId: string | undefined;

  for (const [index, line] of stdout.split("\n").entries()) {
    if (!line.trim()) continue;
    const decoded = decodeFrame(line);
    if (decoded.kind === "invalid-json") {
      malformedLine ??= index + 1;
      continue;
    }
    if (decoded.kind === "unrecognized") {
      unrecognized(unrecognizedEvents, decoded.type);
      continue;
    }
    const frame = decoded.value;
    if (frame.session_id !== undefined) sessionId ??= frame.session_id;

    switch (frame.type) {
      case "system":
        break;
      case "user": {
        accepted = true;
        const content = frame.message?.content;
        const blocks: readonly (typeof ContentBlock.Type)[] = Array.isArray(content) ? content : [];
        for (const block of blocks) {
          switch (block.type) {
            case "tool_result": {
              const callId = block.tool_use_id ?? "unknown";
              if (skillCallIds.has(callId)) break;
              events.push({
                type: "operation.finished",
                operationId: callId,
                kind: "tool",
                output: block.content ?? null,
                status: block.is_error === true ? "failed" : "completed",
              });
              break;
            }
            case "text":
            case "thinking":
            case "tool_use":
              break;
            case "<unrecognized>":
              unrecognized(unrecognizedEvents, `part:${block.originalType ?? "<missing-kind>"}`);
              break;
            default:
              assertNever(block);
          }
        }
        break;
      }
      case "assistant": {
        accepted = true;
        const msg = frame.message;
        if (msg?.usage !== undefined) {
          addUsage(messageUsage, usageFromAmp(msg.usage, 1));
        }
        const content = msg?.content;
        if (typeof content === "string") {
          if (content) {
            sawAssistantText = true;
            events.push({ type: "message", role: "assistant", text: content });
          }
          break;
        }
        const blocks: readonly (typeof ContentBlock.Type)[] = Array.isArray(content) ? content : [];
        if (blocks.length === 0) break;

        const texts: string[] = [];
        const thoughts: string[] = [];
        for (const block of blocks) {
          if (block.type === "text" && block.text) texts.push(block.text);
          if (block.type === "thinking") {
            const thought = block.thinking ?? block.text;
            if (thought) thoughts.push(thought);
          }
        }
        if (thoughts.length > 0) {
          events.push({ type: "thinking", text: thoughts.join("\n") });
        }
        if (texts.length > 0) {
          sawAssistantText = true;
          events.push({ type: "message", role: "assistant", text: texts.join("\n") });
        }
        for (const block of blocks) {
          switch (block.type) {
            case "tool_use": {
              const name = block.name ?? "unknown";
              const callId = block.id ?? "unknown";
              const input = block.input ?? {};
              const skill = skillName(name, input);
              if (skill !== undefined) {
                events.push({ type: "skill.loaded", skill, operationId: callId });
                skillCallIds.add(callId);
                break;
              }
              const tool = normalizeToolName(name, AMP_TOOL_ALIASES);
              events.push({
                type: "operation.started",
                operationId: callId,
                operation: {
                  kind: "tool",
                  name,
                  input,
                  tool,
                  command: tool === "shell" ? projectShellCommand(shellCommandInput(input)) : notCommandProjection(),
                },
              });
              break;
            }
            case "text":
            case "thinking":
            case "tool_result":
              break;
            case "<unrecognized>":
              unrecognized(unrecognizedEvents, `part:${block.originalType ?? "<missing-kind>"}`);
              break;
            default:
              assertNever(block);
          }
        }
        break;
      }
      case "result": {
        if (terminal !== undefined) {
          malformedLine ??= index + 1;
          break;
        }
        const isError = frame.is_error === true || (frame.subtype !== undefined && frame.subtype !== "success");
        terminal = {
          subtype: frame.subtype,
          isError,
          result: frame.result,
          error: frame.error,
          numTurns: frame.num_turns,
        };
        if (frame.usage !== undefined) terminalUsage = frame.usage;
        break;
      }
      default:
        assertNever(frame);
    }
  }

  if (!sawAssistantText && terminal && !terminal.isError && terminal.result) {
    accepted = true;
    events.push({ type: "message", role: "assistant", text: terminal.result });
  }
  if (terminal?.isError && (terminal.error ?? terminal.result)) {
    events.push({ type: "error", message: terminal.error ?? terminal.result! });
  }

  let usage: Usage | undefined;
  if (messageUsage.requests !== undefined) {
    usage = messageUsage;
  } else if (terminalUsage !== undefined) {
    usage = usageFromAmp(terminalUsage, terminal?.numTurns ?? 1);
  }

  return {
    accepted,
    events,
    terminal,
    malformedLine,
    sessionId,
    unrecognizedEvents,
    usage,
  };
}

function progressPreview(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.replace(/\s+/gu, " ").trim();
  return text === "" ? undefined : text;
}

function ampToolProgressLabel(name: string, input: JsonValue): string {
  const tool = normalizeToolName(name, AMP_TOOL_ALIASES);
  if (Predicate.isObject(input) && !Array.isArray(input)) {
    const detail =
      tool === "shell"
        ? progressPreview(input.cmd ?? input.command)
        : tool === "file_read" || tool === "file_write" || tool === "file_edit"
          ? progressPreview(input.path ?? input.file_path ?? input.filePath)
          : progressPreview(input.pattern ?? input.query ?? input.url ?? input.path ?? input.cmd ?? input.command);
    if (detail !== undefined) {
      return tool === "shell" ? detail : `${name}: ${detail}`;
    }
  }
  return name;
}

/** Incrementally decodes Amp NDJSON stdout chunks into live progress messages for invocation status. */
export function createAmpProgressTracker(): { pushChunk(chunk: string): readonly string[] } {
  let pending = "";
  const toolLabels = new Map<string, string>();
  const skillCallIds = new Set<string>();

  const processLine = (line: string, out: string[]): void => {
    if (!line.trim()) return;
    const decoded = decodeFrame(line);
    if (decoded.kind !== "decoded") return;
    const frame = decoded.value;
    if (frame.type === "assistant") {
      const content = frame.message?.content;
      if (typeof content === "string") {
        if (content.trim() !== "") out.push("assistant response");
        return;
      }
      const blocks: readonly (typeof ContentBlock.Type)[] = Array.isArray(content) ? content : [];
      let emittedTool = false;
      let hasThinking = false;
      let hasText = false;
      for (const block of blocks) {
        if (block.type === "tool_use") {
          const name = block.name ?? "unknown";
          const callId = block.id;
          const input = block.input ?? {};
          const skill = skillName(name, input);
          if (skill !== undefined) {
            if (callId !== undefined) skillCallIds.add(callId);
            out.push(`skill: ${skill}`);
            emittedTool = true;
            continue;
          }
          const label = ampToolProgressLabel(name, input);
          if (callId !== undefined) toolLabels.set(callId, label);
          out.push(`tool: ${label}`);
          emittedTool = true;
        } else if (block.type === "thinking") {
          const thought = block.thinking ?? block.text;
          if (thought && thought.trim() !== "") hasThinking = true;
        } else if (block.type === "text" && block.text.trim() !== "") {
          hasText = true;
        }
      }
      if (!emittedTool) {
        if (hasThinking) out.push("thinking");
        else if (hasText) out.push("assistant response");
      }
      return;
    }
    if (frame.type === "user") {
      const content = frame.message?.content;
      const blocks: readonly (typeof ContentBlock.Type)[] = Array.isArray(content) ? content : [];
      for (const block of blocks) {
        if (block.type !== "tool_result") continue;
        const callId = block.tool_use_id;
        if (callId !== undefined && skillCallIds.has(callId)) {
          skillCallIds.delete(callId);
          continue;
        }
        const label = callId === undefined ? undefined : toolLabels.get(callId);
        if (callId !== undefined) toolLabels.delete(callId);
        out.push(`tool: ${label ?? "tool"} · ${block.is_error === true ? "failed" : "completed"}`);
      }
    }
  };

  return {
    pushChunk(chunk: string): readonly string[] {
      const messages: string[] = [];
      pending += chunk;
      let newlineIndex = pending.indexOf("\n");
      while (newlineIndex !== -1) {
        const line = pending.slice(0, newlineIndex);
        pending = pending.slice(newlineIndex + 1);
        processLine(line, messages);
        newlineIndex = pending.indexOf("\n");
      }
      return messages;
    },
  };
}
