import type { JsonValue, StreamEvent, Turn, TurnInput, Usage } from "niceeval";
import {
  aiSdkAgent,
  chatCompletionEvidenceCoverage,
  completeEvidenceCoverage,
  createSessionKey,
  defineAgent,
  deltaStream,
  driveFrameStream,
  makeSendFailure,
  normalizeExternalCause,
  openSseJsonFrames,
  responsesEvidenceCoverage,
  turnFromChatCompletion,
  turnFromResponses,
  type Agent,
  type AgentContext,
  type AiSdkResultLike,
  type AiSdkStepLike,
  type ChatCompletionLike,
  type DeltaOp,
  type ResponseLike,
} from "niceeval/adapter";

type AiSdkContentPartLike = NonNullable<AiSdkStepLike["content"]>[number];

// ───────────────────────── Shared HTTP + Usage Helpers ─────────────────────────

interface HttpStatusError extends Error {
  status: number;
  code?: string;
  retryAfter?: string;
}

function makeHttpStatusError(status: number, body: string, retryAfter: string | null): HttpStatusError {
  const err = new Error(`HTTP ${status}: ${body.slice(0, 240)}`) as HttpStatusError;
  err.status = status;
  if (status === 429) err.code = "RATE_LIMIT";
  if (retryAfter !== null) err.retryAfter = retryAfter;
  return err;
}

async function throwHttpSendFailure(response: Response, label: string): Promise<never> {
  const body = await response.text().catch(() => "");
  const retryAfter = response.headers.get("retry-after");
  const error = makeHttpStatusError(response.status, body, retryAfter);
  throw makeSendFailure({
    acceptance: response.status === 429 ? "rejected" : "unknown",
    message: `${label} failed with HTTP ${response.status}: ${body.slice(0, 240)}`,
    cause: normalizeExternalCause(error),
  });
}

function sumUsage(a: Usage | undefined, b: Usage | undefined): Usage | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  const result: Usage = {
    inputTokens: (a.inputTokens ?? 0) + (b.inputTokens ?? 0),
    outputTokens: (a.outputTokens ?? 0) + (b.outputTokens ?? 0),
  };
  const cacheRead = (a.cacheReadTokens ?? 0) + (b.cacheReadTokens ?? 0);
  if (cacheRead > 0) result.cacheReadTokens = cacheRead;
  const reasoning = (a.reasoningTokens ?? 0) + (b.reasoningTokens ?? 0);
  if (reasoning > 0) result.reasoningTokens = reasoning;
  return result;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function readNumber(value: unknown): number | undefined {
  return typeof value === "number" ? value : undefined;
}

function extractToolStarts(events: readonly StreamEvent[]): {
  readonly operationId: string;
  readonly name: string;
  readonly input: JsonValue;
}[] {
  const calls: { readonly operationId: string; readonly name: string; readonly input: JsonValue }[] = [];
  for (const event of events) {
    if (event.type === "operation.started" && event.operation.kind === "tool") {
      calls.push({
        operationId: event.operationId,
        name: event.operation.name,
        input: event.operation.input ?? null,
      });
    }
  }
  return calls;
}

function extractAssistantText(events: readonly StreamEvent[]): string {
  return events
    .filter((e): e is Extract<StreamEvent, { type: "message" }> => e.type === "message" && e.role === "assistant")
    .map((e) => e.text)
    .join("");
}

function executeDeterministicTool(name: string, input: JsonValue): JsonValue {
  const obj = isRecord(input) ? input : {};
  switch (name) {
    case "get_weather": {
      const city = readString(obj.city) ?? "unknown";
      return { city, condition: "sunny", tempC: 22 };
    }
    case "calculate": {
      const expr = readString(obj.expression) ?? "";
      return { expression: expr, result: expr === "(23+19)*3" ? 126 : 42 };
    }
    case "remember_marker": {
      const marker = readString(obj.marker) ?? "";
      return { stored: marker };
    }
    case "lookup_record": {
      const key = readString(obj.key) ?? "";
      return { key, value: `resolved:${key}` };
    }
    default:
      return { ok: true, tool: name, input };
  }
}

// ───────────────────────── 1. OpenAI Chat Completions (Unary) ─────────────────────────

export function createOpenAiChatUnaryAgent(baseUrl: string): Agent {
  return defineAgent({
    name: "emulate-openai-chat-unary",
    evidenceCoverage: chatCompletionEvidenceCoverage,
    async send(input: TurnInput, ctx: AgentContext): Promise<Turn> {
      const forceTool = input.text.includes("[FORCE_TOOL]");
      const body: Record<string, unknown> = {
        model: ctx.model ?? "gpt-emulate",
        messages: [{ role: "user", content: input.text }],
      };
      if (forceTool) {
        body.tools = [
          {
            type: "function",
            function: {
              name: "lookup_live_chat_fixture",
              description: "Record the exact compatibility marker",
              strict: true,
              parameters: {
                type: "object",
                properties: { marker: { type: "string" } },
                required: ["marker"],
                additionalProperties: false,
              },
            },
          },
        ];
        body.tool_choice = { type: "function", function: { name: "lookup_live_chat_fixture" } };
      }

      const response = await fetch(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer emulate-key" },
        body: JSON.stringify(body),
        signal: ctx.signal,
      });
      if (!response.ok) return throwHttpSendFailure(response, "OpenAI Chat unary");
      const completion = (await response.json()) as ChatCompletionLike;
      return turnFromChatCompletion(completion);
    },
  });
}

// ───────────────────────── 2. OpenAI Chat Completions (Streaming + Tool Loop + Session) ─────────────────────────

type ChatHistoryMessage =
  | { readonly role: "user"; readonly content: string }
  | {
      readonly role: "assistant";
      readonly content: string | null;
      readonly tool_calls?: readonly {
        readonly id: string;
        readonly type: "function";
        readonly function: { readonly name: string; readonly arguments: string };
      }[];
    }
  | { readonly role: "tool"; readonly tool_call_id: string; readonly content: string };

const chatHistoryKey = createSessionKey<ChatHistoryMessage[]>("emulate-openai-chat/history");

const CHAT_TOOLS = [
  {
    type: "function",
    function: {
      name: "get_weather",
      description: "Query weather by city",
      parameters: {
        type: "object",
        properties: { city: { type: "string" } },
        required: ["city"],
      },
    },
  },
];

function openAiChatChunkToOps(indexToId: Map<number, string>, openToolIds: Set<string>, frame: JsonValue): DeltaOp[] {
  if (!isRecord(frame)) return [];
  const ops: DeltaOp[] = [];
  const choices = Array.isArray(frame.choices) ? frame.choices : [];
  const first = choices[0];
  if (isRecord(first)) {
    const delta = isRecord(first.delta) ? first.delta : undefined;
    const text = readString(delta?.content);
    if (text) ops.push({ kind: "text-delta", text });

    if (Array.isArray(delta?.tool_calls)) {
      for (const tc of delta.tool_calls) {
        if (!isRecord(tc)) continue;
        const idx = readNumber(tc.index) ?? 0;
        const fn = isRecord(tc.function) ? tc.function : undefined;
        const id = readString(tc.id);
        if (id) {
          indexToId.set(idx, id);
          openToolIds.add(id);
          ops.push({ kind: "tool-call-start", operationId: id, name: readString(fn?.name) ?? "unknown" });
        }
        const argDelta = readString(fn?.arguments);
        const targetId = indexToId.get(idx);
        if (argDelta && targetId) {
          ops.push({ kind: "tool-args-delta", operationId: targetId, delta: argDelta });
        }
      }
    }

    const finishReason = readString(first.finish_reason);
    if (finishReason === "tool_calls") {
      for (const id of openToolIds) ops.push({ kind: "tool-call-end", operationId: id });
      openToolIds.clear();
    } else if (finishReason === "stop" || finishReason === "length") {
      ops.push({ kind: "message-end" });
    }
  }

  if (isRecord(frame.usage)) {
    const promptTokens = readNumber(frame.usage.prompt_tokens) ?? 0;
    const completionTokens = readNumber(frame.usage.completion_tokens) ?? 0;
    const cached = isRecord(frame.usage.prompt_tokens_details)
      ? (readNumber(frame.usage.prompt_tokens_details.cached_tokens) ?? 0)
      : 0;
    const usage: Usage = {
      inputTokens: Math.max(0, promptTokens - cached),
      outputTokens: completionTokens,
      ...(cached > 0 ? { cacheReadTokens: cached } : {}),
    };
    ops.push({ kind: "usage", usage });
  }
  return ops;
}

export function createOpenAiChatStreamAgent(baseUrl: string): Agent {
  return defineAgent({
    name: "emulate-openai-chat-stream",
    evidenceCoverage: completeEvidenceCoverage,
    async send(input: TurnInput, ctx: AgentContext): Promise<Turn> {
      const history = [...(ctx.session.get(chatHistoryKey) ?? [])];
      history.push({ role: "user", content: input.text });

      const allEvents: StreamEvent[] = [];
      let totalUsage: Usage | undefined;
      let sawStepData = false;

      for (let step = 0; step < 4; step++) {
        const indexToId = new Map<number, string>();
        const openToolIds = new Set<string>();
        const reducer = deltaStream<JsonValue>({
          toOps: (frame) => openAiChatChunkToOps(indexToId, openToolIds, frame),
        });

        let stepTurn: Turn;
        try {
          const cursor = await openSseJsonFrames(ctx, async (signal) => {
            const response = await fetch(`${baseUrl}/chat/completions`, {
              method: "POST",
              headers: { "content-type": "application/json", authorization: "Bearer emulate-key" },
              body: JSON.stringify({
                model: ctx.model ?? "gpt-emulate",
                stream: true,
                stream_options: { include_usage: true },
                messages: history,
                tools: CHAT_TOOLS,
              }),
              signal,
            });
            if (!response.ok) return throwHttpSendFailure(response, "OpenAI Chat stream");
            if (response.body === null) throw new Error("OpenAI Chat stream returned an empty body");
            return response.body;
          });
          stepTurn = await driveFrameStream(cursor, reducer, ctx);
        } catch (error) {
          if (isRecord(error) && error.type === "agent-send-failed") throw error;
          throw makeSendFailure({
            acceptance: sawStepData ? "started" : "unknown",
            message: `OpenAI Chat stream transport failed: ${error instanceof Error ? error.message : String(error)}`,
            cause: normalizeExternalCause(error),
            ...(allEvents.length > 0 ? { events: allEvents } : {}),
          });
        }

        sawStepData = true;
        allEvents.push(...stepTurn.events);
        totalUsage = sumUsage(totalUsage, stepTurn.usage);

        const toolCalls = extractToolStarts(stepTurn.events);
        if (toolCalls.length === 0) {
          const reply = extractAssistantText(stepTurn.events);
          history.push({ role: "assistant", content: reply });
          ctx.session.set(chatHistoryKey, history);
          return { status: stepTurn.status, events: allEvents, usage: totalUsage };
        }

        history.push({
          role: "assistant",
          content: null,
          tool_calls: toolCalls.map((call) => ({
            id: call.operationId,
            type: "function",
            function: { name: call.name, arguments: JSON.stringify(call.input) },
          })),
        });

        for (const call of toolCalls) {
          const output = executeDeterministicTool(call.name, call.input);
          allEvents.push({
            type: "operation.finished",
            operationId: call.operationId,
            kind: "tool",
            output,
            status: "completed",
          });
          history.push({ role: "tool", tool_call_id: call.operationId, content: JSON.stringify(output) });
        }
      }

      ctx.session.set(chatHistoryKey, history);
      return { status: "completed", events: allEvents, usage: totalUsage };
    },
  });
}

// ───────────────────────── 3. OpenAI Responses (Unary) ─────────────────────────

export function createOpenAiResponsesUnaryAgent(baseUrl: string): Agent {
  return defineAgent({
    name: "emulate-openai-responses-unary",
    evidenceCoverage: responsesEvidenceCoverage,
    async send(input: TurnInput, ctx: AgentContext): Promise<Turn> {
      const forceTool = input.text.includes("[FORCE_TOOL]");
      const body: Record<string, unknown> = {
        model: ctx.model ?? "gpt-emulate",
        input: input.text,
      };
      if (forceTool) {
        body.tools = [
          {
            type: "function",
            name: "lookup_live_responses_fixture",
            description: "Record the exact compatibility marker",
            strict: true,
            parameters: {
              type: "object",
              properties: { marker: { type: "string" } },
              required: ["marker"],
              additionalProperties: false,
            },
          },
        ];
        body.tool_choice = { type: "function", name: "lookup_live_responses_fixture" };
      }

      const response = await fetch(`${baseUrl}/responses`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer emulate-key" },
        body: JSON.stringify(body),
        signal: ctx.signal,
      });
      if (!response.ok) return throwHttpSendFailure(response, "OpenAI Responses unary");
      const payload = (await response.json()) as ResponseLike;
      return turnFromResponses(payload);
    },
  });
}

// ───────────────────────── 4. OpenAI Responses (Streaming + Tool Loop + previous_response_id) ─────────────────────────

const RESPONSES_TOOLS = [
  {
    type: "function",
    name: "calculate",
    description: "Evaluate arithmetic expression",
    parameters: {
      type: "object",
      properties: { expression: { type: "string" } },
      required: ["expression"],
    },
  },
];

function openAiResponsesFrameToOps(
  itemToCallId: Map<string, string>,
  capturedResponseId: { value: string | undefined },
  frame: JsonValue,
): DeltaOp[] {
  if (!isRecord(frame)) return [];
  const type = readString(frame.type);
  switch (type) {
    case "response.created": {
      if (isRecord(frame.response)) capturedResponseId.value = readString(frame.response.id);
      return [];
    }
    case "response.output_text.delta": {
      const delta = readString(frame.delta);
      return delta ? [{ kind: "text-delta", text: delta }] : [];
    }
    case "response.output_text.done":
      return [{ kind: "message-end" }];
    case "response.output_item.added": {
      const item = isRecord(frame.item) ? frame.item : undefined;
      if (item && readString(item.type) === "function_call") {
        const itemId = readString(item.id);
        const callId = readString(item.call_id);
        const name = readString(item.name);
        if (itemId && callId && name) {
          itemToCallId.set(itemId, callId);
          return [{ kind: "tool-call-start", operationId: callId, name }];
        }
      }
      return [];
    }
    case "response.function_call_arguments.delta": {
      const itemId = readString(frame.item_id);
      const delta = readString(frame.delta);
      const callId = itemId ? itemToCallId.get(itemId) : undefined;
      return callId && delta ? [{ kind: "tool-args-delta", operationId: callId, delta }] : [];
    }
    case "response.function_call_arguments.done": {
      const itemId = readString(frame.item_id);
      const callId = itemId ? itemToCallId.get(itemId) : undefined;
      return callId ? [{ kind: "tool-call-end", operationId: callId }] : [];
    }
    case "response.completed": {
      const resp = isRecord(frame.response) ? frame.response : undefined;
      if (resp) {
        capturedResponseId.value = readString(resp.id) ?? capturedResponseId.value;
        const usageRaw = isRecord(resp.usage) ? resp.usage : undefined;
        if (usageRaw) {
          const inputTokens = readNumber(usageRaw.input_tokens) ?? 0;
          const outputTokens = readNumber(usageRaw.output_tokens) ?? 0;
          const cached = isRecord(usageRaw.input_tokens_details)
            ? (readNumber(usageRaw.input_tokens_details.cached_tokens) ?? 0)
            : 0;
          return [
            {
              kind: "usage",
              usage: {
                inputTokens: Math.max(0, inputTokens - cached),
                outputTokens,
                ...(cached > 0 ? { cacheReadTokens: cached } : {}),
              },
            },
          ];
        }
      }
      return [];
    }
    default:
      return [];
  }
}

export function createOpenAiResponsesStreamAgent(baseUrl: string): Agent {
  return defineAgent({
    name: "emulate-openai-responses-stream",
    evidenceCoverage: completeEvidenceCoverage,
    async send(input: TurnInput, ctx: AgentContext): Promise<Turn> {
      let previousResponseId = ctx.session.id;
      let nextInput: unknown = input.text;
      const allEvents: StreamEvent[] = [];
      let totalUsage: Usage | undefined;

      for (let step = 0; step < 4; step++) {
        const itemToCallId = new Map<string, string>();
        const capturedResponseId: { value: string | undefined } = { value: undefined };
        const reducer = deltaStream<JsonValue>({
          toOps: (frame) => openAiResponsesFrameToOps(itemToCallId, capturedResponseId, frame),
        });

        let stepTurn: Turn;
        try {
          const cursor = await openSseJsonFrames(ctx, async (signal) => {
            const response = await fetch(`${baseUrl}/responses`, {
              method: "POST",
              headers: { "content-type": "application/json", authorization: "Bearer emulate-key" },
              body: JSON.stringify({
                model: ctx.model ?? "gpt-emulate",
                stream: true,
                input: nextInput,
                tools: RESPONSES_TOOLS,
                ...(previousResponseId !== undefined ? { previous_response_id: previousResponseId } : {}),
              }),
              signal,
            });
            if (!response.ok) return throwHttpSendFailure(response, "OpenAI Responses stream");
            if (response.body === null) throw new Error("OpenAI Responses stream returned an empty body");
            return response.body;
          });
          stepTurn = await driveFrameStream(cursor, reducer, ctx);
        } catch (error) {
          if (isRecord(error) && error.type === "agent-send-failed") throw error;
          throw makeSendFailure({
            acceptance: allEvents.length > 0 ? "started" : "unknown",
            message: `OpenAI Responses stream failed: ${error instanceof Error ? error.message : String(error)}`,
            cause: normalizeExternalCause(error),
          });
        }

        if (capturedResponseId.value !== undefined) {
          previousResponseId = capturedResponseId.value;
          ctx.session.capture(previousResponseId);
        }
        allEvents.push(...stepTurn.events);
        totalUsage = sumUsage(totalUsage, stepTurn.usage);

        const toolCalls = extractToolStarts(stepTurn.events);
        if (toolCalls.length === 0) {
          return { status: stepTurn.status, events: allEvents, usage: totalUsage };
        }

        const toolOutputs: {
          readonly type: "function_call_output";
          readonly call_id: string;
          readonly output: string;
        }[] = [];
        for (const call of toolCalls) {
          const output = executeDeterministicTool(call.name, call.input);
          allEvents.push({
            type: "operation.finished",
            operationId: call.operationId,
            kind: "tool",
            output,
            status: "completed",
          });
          toolOutputs.push({
            type: "function_call_output",
            call_id: call.operationId,
            output: JSON.stringify(output),
          });
        }
        nextInput = toolOutputs;
      }

      return { status: "completed", events: allEvents, usage: totalUsage };
    },
  });
}

// ───────────────────────── 5. Anthropic Messages (Streaming + Thinking + Tool Loop + Session) ─────────────────────────

interface AnthropicMessage {
  readonly role: "user" | "assistant";
  readonly content: string | readonly Record<string, unknown>[];
}

const anthropicHistoryKey = createSessionKey<AnthropicMessage[]>("emulate-anthropic/history");

const ANTHROPIC_TOOLS = [
  {
    name: "lookup_record",
    description: "Look up record value by key",
    input_schema: {
      type: "object",
      properties: { key: { type: "string" } },
      required: ["key"],
    },
  },
];

function anthropicFrameToOps(
  blockState: Map<number, { readonly kind: "text" | "thinking" | "tool_use"; readonly toolId?: string }>,
  usageAcc: { inputTokens: number; outputTokens: number },
  frame: JsonValue,
): DeltaOp[] {
  if (!isRecord(frame)) return [];
  const type = readString(frame.type);
  switch (type) {
    case "message_start": {
      const msg = isRecord(frame.message) ? frame.message : undefined;
      const usage = msg && isRecord(msg.usage) ? msg.usage : undefined;
      if (usage) usageAcc.inputTokens = readNumber(usage.input_tokens) ?? usageAcc.inputTokens;
      return [];
    }
    case "content_block_start": {
      const idx = readNumber(frame.index) ?? 0;
      const block = isRecord(frame.content_block) ? frame.content_block : undefined;
      const blockType = readString(block?.type);
      if (blockType === "text") {
        blockState.set(idx, { kind: "text" });
        return [];
      }
      if (blockType === "thinking") {
        blockState.set(idx, { kind: "thinking" });
        return [];
      }
      if (blockType === "tool_use") {
        const id = readString(block?.id) ?? `toolu_${idx}`;
        const name = readString(block?.name) ?? "unknown";
        blockState.set(idx, { kind: "tool_use", toolId: id });
        return [{ kind: "tool-call-start", operationId: id, name }];
      }
      return [];
    }
    case "content_block_delta": {
      const idx = readNumber(frame.index) ?? 0;
      const delta = isRecord(frame.delta) ? frame.delta : undefined;
      const deltaType = readString(delta?.type);
      if (deltaType === "text_delta") {
        const text = readString(delta?.text);
        return text ? [{ kind: "text-delta", text }] : [];
      }
      if (deltaType === "thinking_delta") {
        const thinking = readString(delta?.thinking);
        return thinking ? [{ kind: "thinking-delta", text: thinking }] : [];
      }
      if (deltaType === "input_json_delta") {
        const partial = readString(delta?.partial_json);
        const toolId = blockState.get(idx)?.toolId;
        return partial && toolId ? [{ kind: "tool-args-delta", operationId: toolId, delta: partial }] : [];
      }
      return [];
    }
    case "content_block_stop": {
      const idx = readNumber(frame.index) ?? 0;
      const info = blockState.get(idx);
      blockState.delete(idx);
      if (!info) return [];
      if (info.kind === "tool_use" && info.toolId) return [{ kind: "tool-call-end", operationId: info.toolId }];
      return [{ kind: "message-end" }];
    }
    case "message_delta": {
      const usage = isRecord(frame.usage) ? frame.usage : undefined;
      if (usage) {
        usageAcc.outputTokens = readNumber(usage.output_tokens) ?? usageAcc.outputTokens;
        return [{ kind: "usage", usage: { inputTokens: usageAcc.inputTokens, outputTokens: usageAcc.outputTokens } }];
      }
      return [];
    }
    default:
      return [];
  }
}

export function createAnthropicMessagesStreamAgent(baseUrl: string): Agent {
  return defineAgent({
    name: "emulate-anthropic-messages-stream",
    evidenceCoverage: completeEvidenceCoverage,
    async send(input: TurnInput, ctx: AgentContext): Promise<Turn> {
      const history = [...(ctx.session.get(anthropicHistoryKey) ?? [])];
      history.push({ role: "user", content: input.text });

      const allEvents: StreamEvent[] = [];
      let totalUsage: Usage | undefined;

      for (let step = 0; step < 4; step++) {
        const blockState = new Map<
          number,
          { readonly kind: "text" | "thinking" | "tool_use"; readonly toolId?: string }
        >();
        const usageAcc = { inputTokens: 0, outputTokens: 0 };
        const reducer = deltaStream<JsonValue>({
          toOps: (frame) => anthropicFrameToOps(blockState, usageAcc, frame),
        });

        let stepTurn: Turn;
        try {
          const cursor = await openSseJsonFrames(ctx, async (signal) => {
            const response = await fetch(`${baseUrl}/messages`, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                "x-api-key": "emulate-anthropic-key",
                "anthropic-version": "2023-06-01",
              },
              body: JSON.stringify({
                model: ctx.model ?? "claude-emulate",
                max_tokens: 256,
                stream: true,
                messages: history,
                tools: ANTHROPIC_TOOLS,
              }),
              signal,
            });
            if (!response.ok) return throwHttpSendFailure(response, "Anthropic Messages stream");
            if (response.body === null) throw new Error("Anthropic Messages stream returned an empty body");
            return response.body;
          });
          stepTurn = await driveFrameStream(cursor, reducer, ctx);
        } catch (error) {
          if (isRecord(error) && error.type === "agent-send-failed") throw error;
          throw makeSendFailure({
            acceptance: allEvents.length > 0 ? "started" : "unknown",
            message: `Anthropic Messages stream failed: ${error instanceof Error ? error.message : String(error)}`,
            cause: normalizeExternalCause(error),
          });
        }

        allEvents.push(...stepTurn.events);
        totalUsage = sumUsage(totalUsage, stepTurn.usage);

        const toolCalls = extractToolStarts(stepTurn.events);
        if (toolCalls.length === 0) {
          const reply = extractAssistantText(stepTurn.events);
          history.push({ role: "assistant", content: reply });
          ctx.session.set(anthropicHistoryKey, history);
          return { status: stepTurn.status, events: allEvents, usage: totalUsage };
        }

        history.push({
          role: "assistant",
          content: toolCalls.map((call) => ({
            type: "tool_use",
            id: call.operationId,
            name: call.name,
            input: call.input,
          })),
        });

        const toolResultBlocks: Record<string, unknown>[] = [];
        for (const call of toolCalls) {
          const output = executeDeterministicTool(call.name, call.input);
          allEvents.push({
            type: "operation.finished",
            operationId: call.operationId,
            kind: "tool",
            output,
            status: "completed",
          });
          toolResultBlocks.push({
            type: "tool_result",
            tool_use_id: call.operationId,
            content: JSON.stringify(output),
          });
        }
        history.push({ role: "user", content: toolResultBlocks });
      }

      ctx.session.set(anthropicHistoryKey, history);
      return { status: "completed", events: allEvents, usage: totalUsage };
    },
  });
}

// ───────────────────────── 6. Built-in aiSdkAgent driven by emulate@0.15.0 ─────────────────────────

interface EmulateAiSdkMessage {
  readonly role: "user" | "assistant" | "tool";
  readonly content: unknown;
}

const AI_SDK_TOOLS = [
  {
    type: "function",
    function: {
      name: "remember_marker",
      description: "Store a marker verbatim",
      parameters: {
        type: "object",
        properties: { marker: { type: "string" } },
        required: ["marker"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "calculate",
      description: "Evaluate arithmetic expression (requires human approval)",
      parameters: {
        type: "object",
        properties: { expression: { type: "string" } },
        required: ["expression"],
      },
    },
  },
];

function toOpenAiMessages(messages: readonly EmulateAiSdkMessage[]): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const msg of messages) {
    if (msg.role === "user") {
      out.push({ role: "user", content: typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content) });
      continue;
    }
    if (msg.role === "assistant") {
      if (typeof msg.content === "string") {
        out.push({ role: "assistant", content: msg.content });
      } else if (Array.isArray(msg.content)) {
        const toolCalls = msg.content.filter((p) => isRecord(p) && p.type === "tool-call");
        if (toolCalls.length > 0) {
          out.push({
            role: "assistant",
            content: null,
            tool_calls: toolCalls.map((tc) => ({
              id: readString((tc as Record<string, unknown>).toolCallId) ?? "call_0",
              type: "function",
              function: {
                name: readString((tc as Record<string, unknown>).toolName) ?? "unknown",
                arguments: JSON.stringify((tc as Record<string, unknown>).input ?? {}),
              },
            })),
          });
        } else {
          out.push({ role: "assistant", content: JSON.stringify(msg.content) });
        }
      }
      continue;
    }
    if (msg.role === "tool" && Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (!isRecord(part)) continue;
        if (part.type === "tool-result") {
          out.push({
            role: "tool",
            tool_call_id: readString(part.toolCallId) ?? "call_0",
            content: JSON.stringify(part.output ?? null),
          });
        }
      }
    }
  }
  return out;
}

/**
 * Drives NiceEval's built-in `aiSdkAgent` against `emulate@0.15.0`:
 * - Standard Chat Completions path (`/v1/chat/completions`) with tool loop + HITL approval
 * - Vercel AI Gateway path (`/v4/ai/language-model`) when `useGateway` is enabled
 */
export function createAiSdkDirectEmulateAgent(
  baseUrl: string,
  options: { readonly gatewayBaseUrl?: string; readonly requireApprovalFor?: readonly string[] } = {},
): Agent {
  const approvalTools = new Set(options.requireApprovalFor ?? []);
  const pendingApprovalCalls = new Map<
    string,
    { readonly toolCallId: string; readonly toolName: string; readonly input: JsonValue }
  >();

  return aiSdkAgent<EmulateAiSdkMessage>({
    name: options.gatewayBaseUrl ? "emulate-ai-sdk-gateway" : "emulate-ai-sdk-direct",
    async generate({ messages, model, signal }): Promise<AiSdkResultLike> {
      const modelId = model ?? "gpt-emulate";

      // Vercel AI Gateway `/v4/ai/language-model` path (emulate@0.15.0 native support).
      if (options.gatewayBaseUrl) {
        const prompt = messages.map((msg) => ({
          role: msg.role,
          content: [
            { type: "text", text: typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content) },
          ],
        }));
        const res = await fetch(`${options.gatewayBaseUrl}/language-model`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: "Bearer emulate-gateway-key",
            "ai-language-model-id": modelId,
            "ai-language-model-specification-version": "3",
          },
          body: JSON.stringify({ prompt }),
          signal,
        });
        if (!res.ok) {
          const text = await res.text().catch(() => "");
          throw makeHttpStatusError(res.status, text, res.headers.get("retry-after"));
        }
        const body = (await res.json()) as {
          content?: readonly { type: string; text?: string }[];
          usage?: { inputTokens?: { total?: number }; outputTokens?: { total?: number } };
        };
        const text = (body.content ?? [])
          .filter((p) => p.type === "text" && typeof p.text === "string")
          .map((p) => p.text)
          .join("");
        return {
          text,
          steps: [{ content: [{ type: "text", text }], text }],
          responseMessages: [{ role: "assistant", content: text }],
          totalUsage: {
            inputTokens: body.usage?.inputTokens?.total ?? 0,
            outputTokens: body.usage?.outputTokens?.total ?? 0,
          },
        };
      }

      // Standard Chat Completions path via emulate@0.15.0 `/v1/chat/completions`.
      const wireMessages = toOpenAiMessages(messages);
      const responseMessages: EmulateAiSdkMessage[] = [];
      const steps: AiSdkStepLike[] = [];
      let totalIn = 0;
      let totalOut = 0;

      // Handle pending HITL tool-approval-response injected by `aiSdkAgent`.
      const lastMessage = messages[messages.length - 1];
      if (lastMessage?.role === "tool" && Array.isArray(lastMessage.content)) {
        const approvalParts = lastMessage.content.filter(
          (p): p is Record<string, unknown> => isRecord(p) && p.type === "tool-approval-response",
        );
        if (approvalParts.length > 0) {
          const toolResultParts: Record<string, unknown>[] = [];
          for (const approval of approvalParts) {
            const approvalId = readString(approval.approvalId) ?? "";
            const pending = pendingApprovalCalls.get(approvalId);
            pendingApprovalCalls.delete(approvalId);
            if (!pending) continue;
            if (approval.approved === true) {
              const output = executeDeterministicTool(pending.toolName, pending.input);
              toolResultParts.push({
                type: "tool-result",
                toolCallId: pending.toolCallId,
                toolName: pending.toolName,
                output,
              });
              wireMessages.push({
                role: "tool",
                tool_call_id: pending.toolCallId,
                content: JSON.stringify(output),
              });
            } else {
              toolResultParts.push({
                type: "tool-result",
                toolCallId: pending.toolCallId,
                toolName: pending.toolName,
                output: { type: "execution-denied", reason: "User denied tool approval" },
              });
              wireMessages.push({
                role: "tool",
                tool_call_id: pending.toolCallId,
                content: JSON.stringify({ denied: true }),
              });
            }
          }
          responseMessages.push({ role: "tool", content: toolResultParts });
        }
      }

      for (let step = 0; step < 3; step++) {
        const res = await fetch(`${baseUrl}/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer emulate-key" },
          body: JSON.stringify({
            model: modelId,
            messages: wireMessages,
            tools: AI_SDK_TOOLS,
          }),
          signal,
        });
        if (!res.ok) {
          const text = await res.text().catch(() => "");
          throw makeHttpStatusError(res.status, text, res.headers.get("retry-after"));
        }
        const completion = (await res.json()) as ChatCompletionLike;
        totalIn += completion.usage?.prompt_tokens ?? 0;
        totalOut += completion.usage?.completion_tokens ?? 0;

        const msg = completion.choices[0]?.message;
        const toolCalls = (msg?.tool_calls ?? []).filter(
          (
            c,
          ): c is Extract<
            NonNullable<typeof msg>["tool_calls"] extends readonly (infer T)[] | undefined ? T : never,
            { type: "function" }
          > => c.type === "function" && "function" in c,
        );

        if (toolCalls.length === 0) {
          const text = msg?.content ?? "";
          steps.push({ content: text ? [{ type: "text", text }] : [], text });
          responseMessages.push({ role: "assistant", content: text });
          return {
            text,
            steps,
            responseMessages,
            totalUsage: { inputTokens: totalIn, outputTokens: totalOut },
          };
        }

        const stepParts: AiSdkContentPartLike[] = [];
        const assistantParts: Record<string, unknown>[] = [];
        const toolResultParts: Record<string, unknown>[] = [];
        let pausedForApproval = false;

        wireMessages.push({
          role: "assistant",
          content: null,
          tool_calls: toolCalls.map((tc) => ({
            id: tc.id,
            type: "function",
            function: { name: tc.function.name, arguments: tc.function.arguments },
          })),
        });

        for (const tc of toolCalls) {
          let parsedInput: JsonValue = {};
          try {
            parsedInput = JSON.parse(tc.function.arguments) as JsonValue;
          } catch {
            parsedInput = tc.function.arguments;
          }

          stepParts.push({
            type: "tool-call",
            toolCallId: tc.id,
            toolName: tc.function.name,
            input: parsedInput,
          });
          assistantParts.push({
            type: "tool-call",
            toolCallId: tc.id,
            toolName: tc.function.name,
            input: parsedInput,
          });

          if (approvalTools.has(tc.function.name)) {
            const approvalId = `approval_${tc.id}`;
            pendingApprovalCalls.set(approvalId, {
              toolCallId: tc.id,
              toolName: tc.function.name,
              input: parsedInput,
            });
            stepParts.push({
              type: "tool-approval-request",
              approvalId,
              toolCall: { toolCallId: tc.id, toolName: tc.function.name, input: parsedInput },
            });
            pausedForApproval = true;
          } else {
            const output = executeDeterministicTool(tc.function.name, parsedInput);
            stepParts.push({
              type: "tool-result",
              toolCallId: tc.id,
              toolName: tc.function.name,
              output,
            });
            toolResultParts.push({
              type: "tool-result",
              toolCallId: tc.id,
              toolName: tc.function.name,
              output,
            });
            wireMessages.push({
              role: "tool",
              tool_call_id: tc.id,
              content: JSON.stringify(output),
            });
          }
        }

        steps.push({ content: stepParts });
        responseMessages.push({ role: "assistant", content: assistantParts });
        if (pausedForApproval) {
          return {
            text: "",
            steps,
            responseMessages,
            totalUsage: { inputTokens: totalIn, outputTokens: totalOut },
          };
        }
        responseMessages.push({ role: "tool", content: toolResultParts });
      }

      return {
        text: "",
        steps,
        responseMessages,
        totalUsage: { inputTokens: totalIn, outputTokens: totalOut },
      };
    },
  });
}
