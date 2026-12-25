import { readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
  createJudgeProject,
  narrowInspectionSuccess,
  planAndRunExperiment,
  showJsonDocuments,
} from "./fixtures/judge-harness/harness.ts";
import {
  startSdkEmulator,
  type EmulateCallRecord,
  type SdkEmulateRule,
  type StartedSdkEmulator,
} from "./fixtures/adapter-emulate-sdk/emulator.ts";

const ADAPTERS_SOURCE = readFileSync(
  fileURLToPath(new URL("./fixtures/adapter-emulate-sdk/adapters.ts", import.meta.url)),
  "utf8",
);

const RULES: readonly SdkEmulateRule[] = [
  // ── 1. OpenAI Chat Completions (unary + streaming) ──
  {
    id: "chat-unary-text",
    match: { model: "gpt-emulate", format: "openai-chat", stream: false, textContains: "plain-chat-unary" },
    reply: [{ type: "text", text: "Hello from emulate unary chat." }],
  },
  {
    id: "chat-unary-forced-tool",
    match: {
      model: "gpt-emulate",
      format: "openai-chat",
      stream: false,
      tool: "lookup_live_chat_fixture",
      hasToolResult: false,
    },
    reply: [{ type: "tool_call", name: "lookup_live_chat_fixture", arguments: { marker: "chat-emulate-20260809" } }],
  },
  {
    id: "chat-stream-text",
    match: { model: "gpt-emulate", format: "openai-chat", stream: true, textContains: "stream-plain-text" },
    reply: [{ type: "text", text: "Streamed chat response from emulate." }],
  },
  {
    id: "chat-stream-tool-call",
    match: {
      model: "gpt-emulate",
      format: "openai-chat",
      stream: true,
      textContains: "weather-in-beijing",
      tool: "get_weather",
      hasToolResult: false,
    },
    reply: [{ type: "tool_call", name: "get_weather", arguments: { city: "Beijing" } }],
  },
  {
    id: "chat-stream-tool-final",
    match: { model: "gpt-emulate", format: "openai-chat", stream: true, hasToolResult: true },
    reply: [{ type: "text", text: "Beijing weather is sunny at 22C." }],
  },
  {
    id: "chat-session-remember",
    match: { model: "gpt-emulate", format: "openai-chat", stream: true, textContains: "CHAT_SENTINEL_91" },
    reply: [{ type: "text", text: "Remembered CHAT_SENTINEL_91." }],
  },
  {
    id: "chat-session-recall-same",
    match: { model: "gpt-emulate", format: "openai-chat", stream: true, textContains: "recall-chat-sentinel" },
    times: 1,
    reply: [{ type: "text", text: "Your chat sentinel is CHAT_SENTINEL_91." }],
  },
  {
    id: "chat-session-recall-fresh",
    match: { model: "gpt-emulate", format: "openai-chat", stream: true, textContains: "recall-chat-sentinel" },
    reply: [{ type: "text", text: "No prior chat sentinel in this session." }],
  },

  // ── 2. OpenAI Responses (unary + streaming + previous_response_id) ──
  {
    id: "resp-unary-forced-tool",
    match: {
      model: "gpt-emulate",
      format: "openai-responses",
      stream: false,
      tool: "lookup_live_responses_fixture",
      hasToolResult: false,
    },
    reply: [
      { type: "tool_call", name: "lookup_live_responses_fixture", arguments: { marker: "responses-emulate-20260809" } },
    ],
  },
  {
    id: "resp-stream-text",
    match: { model: "gpt-emulate", format: "openai-responses", stream: true, textContains: "resp-stream-plain" },
    reply: [{ type: "text", text: "Streamed responses reply." }],
  },
  {
    id: "resp-stream-tool-call",
    match: {
      model: "gpt-emulate",
      format: "openai-responses",
      stream: true,
      textContains: "compute-expression",
      tool: "calculate",
      hasToolResult: false,
    },
    reply: [{ type: "tool_call", name: "calculate", arguments: { expression: "(23+19)*3" } }],
  },
  {
    id: "resp-stream-tool-final",
    match: { model: "gpt-emulate", format: "openai-responses", stream: true, hasToolResult: true },
    reply: [{ type: "text", text: "Calculated result is 126." }],
  },
  {
    id: "resp-session-remember",
    match: { model: "gpt-emulate", format: "openai-responses", stream: true, textContains: "RESP_SENTINEL_44" },
    reply: [{ type: "text", text: "Stored RESP_SENTINEL_44." }],
  },
  {
    id: "resp-session-recall-same",
    match: { model: "gpt-emulate", format: "openai-responses", stream: true, textContains: "recall-resp-sentinel" },
    times: 1,
    reply: [{ type: "text", text: "Resumed sentinel RESP_SENTINEL_44." }],
  },
  {
    id: "resp-session-recall-fresh",
    match: { model: "gpt-emulate", format: "openai-responses", stream: true, textContains: "recall-resp-sentinel" },
    reply: [{ type: "text", text: "Fresh session has no sentinel." }],
  },

  // ── 3. Anthropic Messages (streaming + thinking + tool loop + session) ──
  {
    id: "anth-stream-thinking",
    match: { model: "claude-emulate", format: "anthropic-messages", stream: true, textContains: "anth-thinking-check" },
    reply: [
      { type: "reasoning", text: "Checking step by step." },
      { type: "text", text: "Anthropic reasoned answer is 42." },
    ],
  },
  {
    id: "anth-stream-tool-call",
    match: {
      model: "claude-emulate",
      format: "anthropic-messages",
      stream: true,
      textContains: "anth-lookup-alpha",
      tool: "lookup_record",
      hasToolResult: false,
    },
    reply: [{ type: "tool_call", name: "lookup_record", arguments: { key: "alpha" } }],
  },
  {
    id: "anth-stream-tool-final",
    match: { model: "claude-emulate", format: "anthropic-messages", stream: true, hasToolResult: true },
    reply: [{ type: "text", text: "Lookup returned resolved:alpha." }],
  },
  {
    id: "anth-session-remember",
    match: { model: "claude-emulate", format: "anthropic-messages", stream: true, textContains: "ANTH_SENTINEL_88" },
    reply: [{ type: "text", text: "Noted ANTH_SENTINEL_88." }],
  },
  {
    id: "anth-session-recall-same",
    match: {
      model: "claude-emulate",
      format: "anthropic-messages",
      stream: true,
      textContains: "recall-anth-sentinel",
    },
    times: 1,
    reply: [{ type: "text", text: "Same session recalls ANTH_SENTINEL_88." }],
  },
  {
    id: "anth-session-recall-fresh",
    match: {
      model: "claude-emulate",
      format: "anthropic-messages",
      stream: true,
      textContains: "recall-anth-sentinel",
    },
    reply: [{ type: "text", text: "No sentinel known in fresh Anthropic session." }],
  },

  // ── 4. Built-in aiSdkAgent (Chat Completions + HITL + Vercel AI Gateway) ──
  {
    id: "aisdk-remember-tool",
    match: {
      model: "gpt-emulate",
      format: "openai-chat",
      stream: false,
      textContains: "AI_SDK_DIRECT_EMULATE_7F31",
      tool: "remember_marker",
      hasToolResult: false,
    },
    reply: [{ type: "tool_call", name: "remember_marker", arguments: { marker: "AI_SDK_DIRECT_EMULATE_7F31" } }],
  },
  {
    id: "aisdk-hitl-call",
    match: {
      model: "gpt-emulate",
      format: "openai-chat",
      stream: false,
      textContains: "REQUIRE_CALCULATE_TOOL",
      tool: "calculate",
      hasToolResult: false,
    },
    reply: [{ type: "tool_call", name: "calculate", arguments: { expression: "(23+19)*3" } }],
  },
  {
    id: "aisdk-hitl-after-approve",
    match: {
      model: "gpt-emulate",
      format: "openai-chat",
      stream: false,
      textContains: "REQUIRE_CALCULATE_TOOL",
      hasToolResult: true,
    },
    times: 1,
    reply: [{ type: "text", text: "Approved calculation equals 126." }],
  },
  {
    id: "aisdk-hitl-after-deny",
    match: {
      model: "gpt-emulate",
      format: "openai-chat",
      stream: false,
      textContains: "REQUIRE_CALCULATE_TOOL",
      hasToolResult: true,
    },
    reply: [{ type: "text", text: "Calculation was denied and not executed." }],
  },
  {
    id: "aisdk-tool-after",
    match: { model: "gpt-emulate", format: "openai-chat", stream: false, hasToolResult: true },
    reply: [{ type: "text", text: "Stored marker AI_SDK_DIRECT_EMULATE_7F31." }],
  },
  {
    id: "aisdk-recall-same",
    match: { model: "gpt-emulate", format: "openai-chat", stream: false, textContains: "recall-aisdk-marker" },
    times: 1,
    reply: [{ type: "text", text: "Recalled AI_SDK_DIRECT_EMULATE_7F31." }],
  },
  {
    id: "aisdk-recall-fresh",
    match: { model: "gpt-emulate", format: "openai-chat", stream: false, textContains: "recall-aisdk-marker" },
    reply: [{ type: "text", text: "No marker in fresh AI SDK session." }],
  },
  {
    id: "aisdk-gateway-ping",
    match: { model: "openai/gpt-emulate", textContains: "gateway-ping" },
    reply: [{ type: "text", text: "Gateway pong from emulate v4." }],
  },

  // ── 5. Server Errors & Mid-Stream Disconnect ──
  {
    id: "err-429-once",
    match: { model: "gpt-emulate", format: "openai-chat", stream: false, textContains: "trigger-transient-429" },
    times: 1,
    error: { status: 429, message: "Rate limit exceeded; retry shortly.", headers: { "retry-after": "0" } },
  },
  {
    id: "err-429-recovered",
    match: { model: "gpt-emulate", format: "openai-chat", stream: false, textContains: "trigger-transient-429" },
    reply: [{ type: "text", text: "Recovered after 429 retry." }],
  },
  {
    id: "err-500-persistent",
    match: { model: "gpt-emulate", format: "openai-chat", stream: false, textContains: "trigger-persistent-500" },
    error: { status: 500, message: "Simulated upstream internal server error." },
  },
  {
    id: "err-stream-disconnect",
    match: { model: "gpt-emulate", format: "openai-chat", stream: true, textContains: "trigger-stream-disconnect" },
    reply: [{ type: "text", text: "chunk one two three four five six seven eight nine ten" }],
    fault: { kind: "disconnect", afterChunks: 1 },
  },
];

interface ScenarioOutcome {
  readonly runId: string;
  readonly locator: string;
  readonly verdict: string;
  readonly calls: readonly EmulateCallRecord[];
}

describe("SDK Adapter protocols driven deterministically by emulate@0.15.0", () => {
  let emulator: StartedSdkEmulator;
  let projectDir = "";
  const outcomes = new Map<string, ScenarioOutcome>();

  async function runScenario(experimentId: string): Promise<void> {
    await emulator.clearCalls();
    const result = await planAndRunExperiment(projectDir, experimentId, { rerun: "all" });
    if (result.status !== "ready" || !result.run) {
      throw new Error(`Experiment ${experimentId} did not produce a ready run: ${result.status}`);
    }
    const slot = result.run.slots[0];
    if (slot?.publication.state !== "published") {
      throw new Error(`Experiment ${experimentId} slot was not published`);
    }
    const [runDoc] = await showJsonDocuments(projectDir, [`run:${result.run.runId}`]);
    const narrowedRun = narrowInspectionSuccess(runDoc!, "run.get");
    if (!narrowedRun.success) throw new Error(narrowedRun.reason);
    const verdict = narrowedRun.value.run.plannedAttempts[0]?.verdict ?? "unknown";
    const calls = await emulator.calls();
    outcomes.set(experimentId, {
      runId: result.run.runId,
      locator: slot.publication.attemptLocator,
      verdict,
      calls,
    });
  }

  beforeAll(async () => {
    emulator = await startSdkEmulator(RULES);

    projectDir = await createJudgeProject("niceeval-emulate-sdk-", {
      config: `
        import { defineConfig } from "niceeval";
        export default defineConfig({ timeoutMs: 30_000, maxConcurrency: 2 });
      `,
      agent: ADAPTERS_SOURCE,
      evals: {
        "chat-unary.eval.ts": `
          import { defineEval } from "niceeval";
          import { greaterThan, includes, satisfies, toolMatch } from "niceeval/expect";
          export default defineEval({
            description: "OpenAI Chat unary text + forced tool call via turnFromChatCompletion",
            async test(t) {
              const plain = await t.send("plain-chat-unary");
              await plain.succeeded().require();
              t.check(plain.reply, includes("Hello from emulate unary chat."));
              t.check(plain.usage.inputTotalTokens, greaterThan(0));
              t.check(plain.usage.outputTokens, greaterThan(0));

              const toolTurn = await t.send("[FORCE_TOOL] run chat compatibility check");
              await toolTurn.succeeded().require();
              toolTurn.calledTool(
                toolMatch("lookup_live_chat_fixture", {
                  input: satisfies(
                    "arguments preserve marker",
                    (input) =>
                      typeof input === "object" &&
                      input !== null &&
                      !Array.isArray(input) &&
                      Object.is((input as Record<string, unknown>)["marker"], "chat-emulate-20260809"),
                  ),
                  status: "pending",
                }),
              );
              t.check(toolTurn.usage.inputTotalTokens, greaterThan(0));
              t.check(toolTurn.usage.outputTokens, greaterThan(0));
            },
          });
        `,
        "chat-stream.eval.ts": `
          import { defineEval } from "niceeval";
          import { greaterThan, includes, jsonMatch, not, toolMatch } from "niceeval/expect";
          export default defineEval({
            description: "OpenAI Chat streaming text, full tool loop, multi-turn session, and newSession isolation",
            async test(t) {
              const plain = await t.send("stream-plain-text");
              await plain.succeeded().require();
              t.check(plain.reply, includes("Streamed chat response from emulate."));
              t.check(plain.usage.inputTotalTokens, greaterThan(0));
              t.check(plain.usage.outputTokens, greaterThan(0));

              const weather = await t.send("weather-in-beijing");
              await weather.succeeded().require();
              weather.calledTool(
                toolMatch("get_weather", {
                  input: jsonMatch({ city: "Beijing" }),
                  status: "completed",
                }).exactly(1),
              );
              t.check(weather.reply, includes("22C"));
              t.check(weather.usage.inputTotalTokens, greaterThan(0));
              t.check(weather.usage.outputTokens, greaterThan(0));

              const sessionA = t.newSession();
              const remembered = await sessionA.send("Please remember CHAT_SENTINEL_91.");
              await remembered.succeeded().require();
              const recalled = await sessionA.send("recall-chat-sentinel");
              await recalled.succeeded().require();
              t.check(recalled.reply, includes("CHAT_SENTINEL_91"));

              const sessionB = t.newSession();
              const fresh = await sessionB.send("recall-chat-sentinel");
              await fresh.succeeded().require();
              t.check(fresh.reply, not(includes("CHAT_SENTINEL_91")));
            },
          });
        `,
        "responses-unary.eval.ts": `
          import { defineEval } from "niceeval";
          import { greaterThan, satisfies, toolMatch } from "niceeval/expect";
          export default defineEval({
            description: "OpenAI Responses unary forced function_call via turnFromResponses",
            async test(t) {
              const turn = await t.send("[FORCE_TOOL] run responses compatibility check");
              await turn.succeeded().require();
              turn.calledTool(
                toolMatch("lookup_live_responses_fixture", {
                  input: satisfies(
                    "arguments preserve marker",
                    (input) =>
                      typeof input === "object" &&
                      input !== null &&
                      !Array.isArray(input) &&
                      Object.is((input as Record<string, unknown>)["marker"], "responses-emulate-20260809"),
                  ),
                  status: "pending",
                }),
              );
              t.check(turn.usage.inputTotalTokens, greaterThan(0));
              t.check(turn.usage.outputTokens, greaterThan(0));
            },
          });
        `,
        "responses-stream.eval.ts": `
          import { defineEval } from "niceeval";
          import { greaterThan, includes, isDefined, jsonMatch, not, toolMatch } from "niceeval/expect";
          export default defineEval({
            description: "OpenAI Responses streaming text, function_call_output loop, and previous_response_id session",
            async test(t) {
              const plain = await t.send("resp-stream-plain");
              await plain.succeeded().require();
              t.check(plain.reply, includes("Streamed responses reply."));
              t.check(plain.usage.inputTotalTokens, greaterThan(0));
              t.check(plain.usage.outputTokens, greaterThan(0));

              const toolTurn = await t.send("compute-expression (23+19)*3");
              await toolTurn.succeeded().require();
              toolTurn.calledTool(
                toolMatch("calculate", {
                  input: jsonMatch({ expression: "(23+19)*3" }),
                  status: "completed",
                }).exactly(1),
              );
              t.check(toolTurn.reply, includes("126"));

              const sessionA = t.newSession();
              const remembered = await sessionA.send("Store RESP_SENTINEL_44");
              await remembered.succeeded().require();
              t.check(sessionA.sessionId, isDefined<string | undefined>("Responses id captured as sessionId"));
              const recalled = await sessionA.send("recall-resp-sentinel");
              await recalled.succeeded().require();
              t.check(recalled.reply, includes("RESP_SENTINEL_44"));

              const sessionB = t.newSession();
              const fresh = await sessionB.send("recall-resp-sentinel");
              await fresh.succeeded().require();
              t.check(fresh.reply, not(includes("RESP_SENTINEL_44")));
            },
          });
        `,
        "anthropic-stream.eval.ts": `
          import { defineEval } from "niceeval";
          import { greaterThan, includes, jsonMatch, not, satisfies, toolMatch } from "niceeval/expect";
          export default defineEval({
            description: "Anthropic Messages streaming thinking, tool_use/tool_result loop, and session isolation",
            async test(t) {
              const thinking = await t.send("anth-thinking-check");
              await thinking.succeeded().require();
              t.check(thinking.reply, includes("42"));
              t.check(
                thinking.events,
                satisfies<typeof thinking.events>("preserves thinking event from reasoning block", (events) =>
                  events.some((event) => event.type === "thinking" && event.text.includes("step by step")),
                ),
              );
              t.check(thinking.usage.inputTotalTokens, greaterThan(0));
              t.check(thinking.usage.outputTokens, greaterThan(0));

              const toolTurn = await t.send("anth-lookup-alpha");
              await toolTurn.succeeded().require();
              toolTurn.calledTool(
                toolMatch("lookup_record", {
                  input: jsonMatch({ key: "alpha" }),
                  status: "completed",
                }).exactly(1),
              );
              t.check(toolTurn.reply, includes("resolved:alpha"));

              const sessionA = t.newSession();
              await (await sessionA.send("Store ANTH_SENTINEL_88")).succeeded().require();
              const recalled = await sessionA.send("recall-anth-sentinel");
              await recalled.succeeded().require();
              t.check(recalled.reply, includes("ANTH_SENTINEL_88"));

              const sessionB = t.newSession();
              const fresh = await sessionB.send("recall-anth-sentinel");
              await fresh.succeeded().require();
              t.check(fresh.reply, not(includes("ANTH_SENTINEL_88")));
            },
          });
        `,
        "aisdk-direct.eval.ts": `
          import { defineEval } from "niceeval";
          import { equals, greaterThan, includes, isDefined, jsonMatch, not, toolMatch } from "niceeval/expect";
          export default defineEval({
            description: "Built-in aiSdkAgent tool loop, session history, newSession isolation, and HITL approval",
            async test(t) {
              const first = await t.send("Save marker AI_SDK_DIRECT_EMULATE_7F31");
              await first.succeeded().require();
              first.calledTool(
                toolMatch("remember_marker", {
                  input: jsonMatch({ marker: "AI_SDK_DIRECT_EMULATE_7F31" }),
                  status: "completed",
                }).exactly(1),
              );
              t.check(first.usage.inputTotalTokens, greaterThan(0));
              t.check(first.usage.outputTokens, greaterThan(0));
              t.check(t.main.sessionId, isDefined<string | undefined>("aiSdkAgent captures sessionId"));

              const recall = await t.send("recall-aisdk-marker");
              await recall.succeeded().require();
              t.check(recall.reply, includes("AI_SDK_DIRECT_EMULATE_7F31"));

              const fresh = t.newSession();
              const isolated = await fresh.send("recall-aisdk-marker");
              await isolated.succeeded().require();
              t.check(isolated.reply, not(includes("AI_SDK_DIRECT_EMULATE_7F31")));

              // HITL approve branch
              const approveSession = t.newSession();
              const draft = await approveSession.send("[REQUIRE_CALCULATE_TOOL] calculate (23+19)*3");
              t.check(draft.status, equals("waiting"));
              approveSession.requireInputRequest({ action: "calculate" });
              const approved = await approveSession.respond("approve");
              await approved.succeeded().require();
              approveSession.calledTool(toolMatch("calculate", { status: "completed" }));
              t.check(approved.reply, includes("126"));

              // HITL deny branch
              const denySession = t.newSession();
              const deniedDraft = await denySession.send("[REQUIRE_CALCULATE_TOOL] calculate (23+19)*3");
              t.check(deniedDraft.status, equals("waiting"));
              denySession.requireInputRequest({ action: "calculate" });
              const denied = await denySession.respond("deny");
              await denied.succeeded().require();
              denySession.calledTool(toolMatch("calculate", { status: "rejected" }));
              denySession.notCalledTool(toolMatch("calculate", { status: "completed" }));
            },
          });
        `,
        "aisdk-gateway.eval.ts": `
          import { defineEval } from "niceeval";
          import { greaterThan, includes } from "niceeval/expect";
          export default defineEval({
            description: "Built-in aiSdkAgent via emulate@0.15.0 Vercel AI Gateway /v4/ai/language-model",
            async test(t) {
              const turn = await t.send("gateway-ping");
              await turn.succeeded().require();
              t.check(turn.reply, includes("Gateway pong from emulate v4."));
              t.check(turn.usage.inputTotalTokens, greaterThan(0));
              t.check(turn.usage.outputTokens, greaterThan(0));
            },
          });
        `,
        "error-429.eval.ts": `
          import { defineEval } from "niceeval";
          import { greaterThan, includes } from "niceeval/expect";
          export default defineEval({
            description: "Transient 429 rate-limit classified retryable and recovered automatically",
            async test(t) {
              const turn = await t.send("trigger-transient-429");
              await turn.succeeded().require();
              t.check(turn.reply, includes("Recovered after 429 retry."));
              t.check(turn.usage.inputTotalTokens, greaterThan(0));
              t.check(turn.usage.outputTokens, greaterThan(0));
            },
          });
        `,
        "error-500.eval.ts": `
          import { defineEval } from "niceeval";
          export default defineEval({
            description: "Persistent 500 surfaces Attempt error without masking",
            async test(t) {
              await t.send("trigger-persistent-500");
            },
          });
        `,
        "error-disconnect.eval.ts": `
          import { defineEval } from "niceeval";
          export default defineEval({
            description: "Mid-stream disconnect fails cleanly without hanging",
            async test(t) {
              await t.send("trigger-stream-disconnect");
            },
          });
        `,
      },
      experiments: {
        "chat-unary.ts": `
          import { defineExperiment } from "niceeval";
          import { createOpenAiChatUnaryAgent } from "../agent.ts";
          export default defineExperiment({
            adapter: createOpenAiChatUnaryAgent(${JSON.stringify(emulator.baseUrl)}),
            model: "gpt-emulate",
            evals: ["chat-unary"],
            attempts: 1,
          });
        `,
        "chat-stream.ts": `
          import { defineExperiment } from "niceeval";
          import { createOpenAiChatStreamAgent } from "../agent.ts";
          export default defineExperiment({
            adapter: createOpenAiChatStreamAgent(${JSON.stringify(emulator.baseUrl)}),
            model: "gpt-emulate",
            evals: ["chat-stream"],
            attempts: 1,
          });
        `,
        "responses-unary.ts": `
          import { defineExperiment } from "niceeval";
          import { createOpenAiResponsesUnaryAgent } from "../agent.ts";
          export default defineExperiment({
            adapter: createOpenAiResponsesUnaryAgent(${JSON.stringify(emulator.baseUrl)}),
            model: "gpt-emulate",
            evals: ["responses-unary"],
            attempts: 1,
          });
        `,
        "responses-stream.ts": `
          import { defineExperiment } from "niceeval";
          import { createOpenAiResponsesStreamAgent } from "../agent.ts";
          export default defineExperiment({
            adapter: createOpenAiResponsesStreamAgent(${JSON.stringify(emulator.baseUrl)}),
            model: "gpt-emulate",
            evals: ["responses-stream"],
            attempts: 1,
          });
        `,
        "anthropic-stream.ts": `
          import { defineExperiment } from "niceeval";
          import { createAnthropicMessagesStreamAgent } from "../agent.ts";
          export default defineExperiment({
            adapter: createAnthropicMessagesStreamAgent(${JSON.stringify(emulator.baseUrl)}),
            model: "claude-emulate",
            evals: ["anthropic-stream"],
            attempts: 1,
          });
        `,
        "aisdk-direct.ts": `
          import { defineExperiment } from "niceeval";
          import { createAiSdkDirectEmulateAgent } from "../agent.ts";
          export default defineExperiment({
            adapter: createAiSdkDirectEmulateAgent(${JSON.stringify(emulator.baseUrl)}, { requireApprovalFor: ["calculate"] }),
            model: "gpt-emulate",
            evals: ["aisdk-direct"],
            attempts: 1,
          });
        `,
        "aisdk-gateway.ts": `
          import { defineExperiment } from "niceeval";
          import { createAiSdkDirectEmulateAgent } from "../agent.ts";
          export default defineExperiment({
            adapter: createAiSdkDirectEmulateAgent(${JSON.stringify(emulator.baseUrl)}, {
              gatewayBaseUrl: ${JSON.stringify(emulator.gatewayBaseUrl)},
            }),
            model: "openai/gpt-emulate",
            evals: ["aisdk-gateway"],
            attempts: 1,
          });
        `,
        "error-429.ts": `
          import { defineExperiment } from "niceeval";
          import { createOpenAiChatUnaryAgent } from "../agent.ts";
          export default defineExperiment({
            adapter: createOpenAiChatUnaryAgent(${JSON.stringify(emulator.baseUrl)}),
            model: "gpt-emulate",
            evals: ["error-429"],
            attempts: 1,
          });
        `,
        "error-500.ts": `
          import { defineExperiment } from "niceeval";
          import { createOpenAiChatUnaryAgent } from "../agent.ts";
          export default defineExperiment({
            adapter: createOpenAiChatUnaryAgent(${JSON.stringify(emulator.baseUrl)}),
            model: "gpt-emulate",
            evals: ["error-500"],
            attempts: 1,
          });
        `,
        "error-disconnect.ts": `
          import { defineExperiment } from "niceeval";
          import { createOpenAiChatStreamAgent } from "../agent.ts";
          export default defineExperiment({
            adapter: createOpenAiChatStreamAgent(${JSON.stringify(emulator.baseUrl)}),
            model: "gpt-emulate",
            evals: ["error-disconnect"],
            attempts: 1,
          });
        `,
      },
    });

    for (const id of [
      "chat-unary",
      "chat-stream",
      "responses-unary",
      "responses-stream",
      "anthropic-stream",
      "aisdk-direct",
      "aisdk-gateway",
      "error-429",
      "error-500",
      "error-disconnect",
    ]) {
      await runScenario(id);
    }
  }, 60_000);

  afterAll(async () => {
    await emulator?.close();
    if (projectDir) await rm(projectDir, { recursive: true, force: true });
  });

  // @feature docs/feature/adapters/README.md#sdk-and-http-compatibility
  test("OpenAI Chat Completions unary text and forced tool call normalize via turnFromChatCompletion", async () => {
    const outcome = outcomes.get("chat-unary")!;
    expect(outcome.verdict).toBe("passed");
    expect(outcome.calls).toHaveLength(2);
    expect(outcome.calls.every((c) => c.format === "openai-chat" && c.status === 200)).toBe(true);

    const [traceDoc] = await showJsonDocuments(projectDir, [outcome.locator, "execution"]);
    const narrowed = narrowInspectionSuccess(traceDoc!, "attempt.trace");
    if (!narrowed.success) throw new Error(narrowed.reason);
    const trace = JSON.stringify(narrowed.value.trace);
    expect(trace).toContain("lookup_live_chat_fixture");
    expect(trace).toContain("chat-emulate-20260809");
  });

  // @feature docs/feature/adapters/README.md#protocol-normalization
  test("OpenAI Chat Completions streaming handles text, full tool loop, session history, and newSession isolation", async () => {
    const outcome = outcomes.get("chat-stream")!;
    expect(outcome.verdict).toBe("passed");
    // 1 plain stream + 2 tool loop calls + 2 sessionA calls + 1 sessionB isolated call = 6 HTTP calls
    expect(outcome.calls).toHaveLength(6);
    expect(outcome.calls.every((c) => c.format === "openai-chat" && c.stream === true)).toBe(true);

    // Wire-level proof of session history replay vs newSession() isolation
    const sameSessionRecall = outcome.calls[4]!;
    const freshSessionRecall = outcome.calls[5]!;
    expect(sameSessionRecall.messages).toHaveLength(3);
    expect(JSON.stringify(sameSessionRecall.messages[0])).toContain("CHAT_SENTINEL_91");
    expect(freshSessionRecall.messages).toHaveLength(1);
    expect(JSON.stringify(freshSessionRecall.messages)).not.toContain("CHAT_SENTINEL_91");

    const [traceDoc] = await showJsonDocuments(projectDir, [outcome.locator, "execution"]);
    const narrowed = narrowInspectionSuccess(traceDoc!, "attempt.trace");
    if (!narrowed.success) throw new Error(narrowed.reason);
    const trace = JSON.stringify(narrowed.value.trace);
    expect(trace).toContain("get_weather");
    expect(trace).toContain("Beijing");
    expect(trace).toContain("22C");
  });

  // @feature docs/feature/adapters/README.md#sdk-and-http-compatibility
  test("OpenAI Responses unary forced function_call normalizes via turnFromResponses", async () => {
    const outcome = outcomes.get("responses-unary")!;
    expect(outcome.verdict).toBe("passed");
    expect(outcome.calls).toHaveLength(1);
    expect(outcome.calls[0]?.format).toBe("openai-responses");

    const [traceDoc] = await showJsonDocuments(projectDir, [outcome.locator, "execution"]);
    const narrowed = narrowInspectionSuccess(traceDoc!, "attempt.trace");
    if (!narrowed.success) throw new Error(narrowed.reason);
    const trace = JSON.stringify(narrowed.value.trace);
    expect(trace).toContain("lookup_live_responses_fixture");
    expect(trace).toContain("responses-emulate-20260809");
  });

  // @feature docs/feature/adapters/README.md#protocol-normalization
  test("OpenAI Responses streaming drives tool loop and server-side previous_response_id session isolation", () => {
    const outcome = outcomes.get("responses-stream")!;
    expect(outcome.verdict).toBe("passed");
    // 1 plain + 2 tool loop + 2 sessionA + 1 sessionB = 6 calls
    expect(outcome.calls).toHaveLength(6);
    expect(outcome.calls.every((c) => c.format === "openai-responses" && c.stream === true)).toBe(true);

    // Tool loop step 2 chained via previous_response_id
    expect(outcome.calls[2]?.previousResponseId).toBeDefined();
    expect(outcome.calls[2]?.references).toContainEqual(
      expect.objectContaining({ kind: "previous_response", resolved: true }),
    );

    // Multi-turn sessionA chained via previous_response_id; newSession() clears it
    const sameSessionRecall = outcome.calls[4]!;
    const freshSessionRecall = outcome.calls[5]!;
    expect(sameSessionRecall.previousResponseId).toBeDefined();
    expect(sameSessionRecall.references).toContainEqual(
      expect.objectContaining({ kind: "previous_response", resolved: true }),
    );
    expect(sameSessionRecall.messages).toHaveLength(3);
    expect(freshSessionRecall.previousResponseId).toBeUndefined();
    expect(freshSessionRecall.messages).toHaveLength(1);
  });

  // @feature docs/feature/adapters/README.md#protocol-normalization
  test("Anthropic Messages streaming normalizes thinking, tool_use/tool_result loop, usage, and session isolation", () => {
    const outcome = outcomes.get("anthropic-stream")!;
    expect(outcome.verdict).toBe("passed");
    // 1 thinking + 2 tool loop + 2 sessionA + 1 sessionB = 6 calls
    expect(outcome.calls).toHaveLength(6);
    expect(outcome.calls.every((c) => c.format === "anthropic-messages" && c.stream === true)).toBe(true);

    const sameSessionRecall = outcome.calls[4]!;
    const freshSessionRecall = outcome.calls[5]!;
    expect(sameSessionRecall.messages).toHaveLength(3);
    expect(JSON.stringify(sameSessionRecall.messages[0])).toContain("ANTH_SENTINEL_88");
    expect(freshSessionRecall.messages).toHaveLength(1);
    expect(JSON.stringify(freshSessionRecall.messages)).not.toContain("ANTH_SENTINEL_88");
  });

  // @feature docs/feature/adapters/README.md#transport-and-approval
  test("Built-in aiSdkAgent drives tool loop, session history, newSession isolation, HITL approve/deny, and Gateway v4", async () => {
    const direct = outcomes.get("aisdk-direct")!;
    expect(direct.verdict).toBe("passed");

    // 2 tool-loop calls (remember_marker + final) + 1 same-session recall + 1 fresh-session recall
    // + 2 HITL approve calls + 2 HITL deny calls = 8 HTTP calls
    expect(direct.calls).toHaveLength(8);
    const sameSessionRecall = direct.calls[2]!;
    const freshSessionRecall = direct.calls[3]!;
    expect(sameSessionRecall.messages.length).toBeGreaterThan(2);
    expect(JSON.stringify(sameSessionRecall.messages)).toContain("AI_SDK_DIRECT_EMULATE_7F31");
    expect(freshSessionRecall.messages).toHaveLength(1);
    expect(JSON.stringify(freshSessionRecall.messages)).not.toContain("AI_SDK_DIRECT_EMULATE_7F31");

    const gateway = outcomes.get("aisdk-gateway")!;
    expect(gateway.verdict).toBe("passed");

    const [traceDoc] = await showJsonDocuments(projectDir, [direct.locator, "execution"]);
    const narrowed = narrowInspectionSuccess(traceDoc!, "attempt.trace");
    if (!narrowed.success) throw new Error(narrowed.reason);
    const trace = JSON.stringify(narrowed.value.trace);
    expect(trace).toContain("remember_marker");
    expect(trace).toContain("AI_SDK_DIRECT_EMULATE_7F31");
    expect(trace).toContain("calculate");
  });

  // @feature docs/feature/adapters/README.md#transport-and-approval
  test("Server errors (429 retry recovery, persistent 500, mid-stream disconnect) follow NiceEval failure contracts", async () => {
    const rateLimited = outcomes.get("error-429")!;
    expect(rateLimited.verdict).toBe("passed");
    expect(rateLimited.calls.map((c) => c.status)).toEqual([429, 200]);

    const serverError = outcomes.get("error-500")!;
    expect(serverError.verdict).toBe("errored");
    expect(serverError.calls.map((c) => c.status)).toEqual([500]);
    const [err500Doc] = await showJsonDocuments(projectDir, [serverError.locator]);
    const err500Narrowed = narrowInspectionSuccess(err500Doc!, "attempt.get");
    if (!err500Narrowed.success) throw new Error(err500Narrowed.reason);
    expect(err500Narrowed.value.attempt.verdict).toBe("errored");
    expect(JSON.stringify(err500Narrowed.value.attempt)).toContain("500");

    const disconnected = outcomes.get("error-disconnect")!;
    expect(disconnected.verdict).toBe("errored");
    expect(disconnected.calls).toHaveLength(1);
    expect(disconnected.calls[0]?.fault).toBe("disconnect");
    const [discDoc] = await showJsonDocuments(projectDir, [disconnected.locator]);
    const discNarrowed = narrowInspectionSuccess(discDoc!, "attempt.get");
    if (!discNarrowed.success) throw new Error(discNarrowed.reason);
    expect(discNarrowed.value.attempt.verdict).toBe("errored");
  });
});
