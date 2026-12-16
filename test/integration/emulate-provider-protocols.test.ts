import { rm } from "node:fs/promises";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
  OpenAIProvider,
  OpenRouterProvider,
  TypesafeProvider,
  VercelProvider,
  createJudgeProject,
  narrowInspectionSuccess,
  planAndRunExperiment,
  readAssertionDetail,
  readAssertionsList,
  readFullAssertionEntry,
  showJsonDocuments,
} from "./fixtures/judge-harness/harness.ts";
import {
  type ModelEmulator,
  anthropicRule,
  decisionRule,
  geminiRule,
  responsesRule,
  startModelEmulator,
} from "./fixtures/model-emulator.ts";

describe("NiceEval Judge Providers over emulate@0.15.0 (TypeSafe Decision + Chat Completions)", () => {
  let emulator: ModelEmulator;
  let cwd = "";
  const locators = new Map<string, string>();

  beforeAll(async () => {
    emulator = await startModelEmulator({
      strict: true,
      models: [
        "jev-score",
        "jev-classify",
        "jev-batch",
        "jev-retry",
        "jev-bad-request",
        "chat-openai",
        "chat-vercel",
        "chat-openrouter",
      ],
      rules: [
        decisionRule({
          id: "typesafe-score-non-equidistant",
          match: { format: "typesafe-systemone", model: "jev-score" },
          answers: { q0: [0.25, 0, 0.75] },
        }),
        decisionRule({
          id: "typesafe-classify-binary",
          match: { format: "typesafe-systemone", model: "jev-classify" },
          answers: { q0: "satisfied" },
        }),
        decisionRule({
          id: "typesafe-batch-instructions",
          match: { format: "typesafe-systemone", model: "jev-batch" },
          answers: { q0: "followed", q1: "not-followed" },
        }),
        decisionRule({
          id: "typesafe-retry-503-once",
          match: { format: "typesafe-systemone", model: "jev-retry" },
          times: 1,
          error: { status: 503, message: "TypeSafe transient overload", headers: { "retry-after": "0" } },
        }),
        decisionRule({
          id: "typesafe-retry-recover",
          match: { format: "typesafe-systemone", model: "jev-retry" },
          answers: { q0: "satisfied" },
        }),
        decisionRule({
          id: "typesafe-permanent-400",
          match: { format: "typesafe-systemone", model: "jev-bad-request" },
          error: { status: 400, message: "Invalid TypeSafe rubric payload" },
        }),
        {
          id: "chat-score-providers",
          match: { format: "openai-chat", model: "chat-*", tool: "record_score_match" },
          reply: [
            {
              type: "tool_call",
              name: "record_score_match",
              arguments: { measurement: 0.75, rationale: "Emulated chat score" },
            },
          ],
        },
      ],
    });

    const typesafeBase = emulator.endpoints.typesafe;
    const openaiBase = emulator.endpoints.openai;
    const openrouterBase = emulator.endpoints.openrouter;

    cwd = await createJudgeProject("niceeval-emulate-judge-protocols-", {
      config: `
        import { defineConfig } from "niceeval";
        import { OpenAIProvider } from "niceeval/judge";
        export default defineConfig({
          judgeProvider: OpenAIProvider({ model: "chat-openai", baseUrl: ${JSON.stringify(openaiBase)}, apiKey: "emulate-key" }),
        });
      `,
      agent: `
        import { completeEvidenceCoverage, defineAgent } from "niceeval/adapter";
        export default defineAgent({
          name: "emulate-protocol-agent",
          evidenceCoverage: completeEvidenceCoverage,
          send: async () => ({ status: "completed", events: [{ type: "message", role: "assistant", text: "Paris" }] }),
        });
      `,
      evals: {
        "typesafe-score.eval.ts": `
          import { defineScoreEval } from "niceeval";
          import { defineJudge } from "niceeval/expect";
          export default defineScoreEval({
            async test(t) {
              await t.send("score");
              t.judge(
                { answer: "Paris" },
                defineJudge({
                  rubric: "Non-equidistant anchors over emulate systemone",
                  anchors: [
                    { measurement: 0, description: "Zero" },
                    { measurement: 0.2, description: "Low" },
                    { measurement: 1, description: "High" },
                  ],
                }),
              ).score(10).label("typesafe-score");
            },
          });
        `,
        "typesafe-classify.eval.ts": `
          import { defineScoreEval } from "niceeval";
          import { binaryJudge } from "niceeval/expect";
          export default defineScoreEval({
            async test(t) {
              await t.send("classify");
              t.judge({ answer: "Paris" }, binaryJudge({ rubric: "Names Paris" })).score(4).label("typesafe-classify");
            },
          });
        `,
        "typesafe-batch.eval.ts": `
          import { defineScoreEval } from "niceeval";
          import { instructionFollowing } from "niceeval/expect";
          export default defineScoreEval({
            async test(t) {
              await t.send("batch");
              t.judge({ instructions: ["Name the capital", "Write in French"], output: "Paris" }, instructionFollowing())
                .score(2)
                .label("typesafe-batch");
            },
          });
        `,
        "chat-score.eval.ts": `
          import { defineScoreEval } from "niceeval";
          import { defineJudge } from "niceeval/expect";
          export default defineScoreEval({
            async test(t) {
              await t.send("chat-score");
              t.judge({ answer: "Paris" }, defineJudge({ rubric: "Check capital" })).score(4).label("chat-score");
            },
          });
        `,
      },
      experiments: {
        "ts-score.ts": `
          import { defineExperiment } from "niceeval";
          import { TypesafeProvider } from "niceeval/judge";
          import agent from "../agent.ts";
          export default defineExperiment({
            adapter: agent,
            judge: TypesafeProvider({ model: "jev-score", baseUrl: ${JSON.stringify(typesafeBase)}, apiKey: "ts-secret-token" }),
            evals: ["typesafe-score"],
            attempts: 1,
          });
        `,
        "ts-classify.ts": `
          import { defineExperiment } from "niceeval";
          import { TypesafeProvider } from "niceeval/judge";
          import agent from "../agent.ts";
          export default defineExperiment({
            adapter: agent,
            judge: TypesafeProvider({ model: "jev-classify", baseUrl: ${JSON.stringify(typesafeBase)}, apiKey: "ts-secret-token" }),
            evals: ["typesafe-classify"],
            attempts: 1,
          });
        `,
        "ts-batch.ts": `
          import { defineExperiment } from "niceeval";
          import { TypesafeProvider } from "niceeval/judge";
          import agent from "../agent.ts";
          export default defineExperiment({
            adapter: agent,
            judge: TypesafeProvider({ model: "jev-batch", baseUrl: ${JSON.stringify(typesafeBase)}, apiKey: "ts-secret-token" }),
            evals: ["typesafe-batch"],
            attempts: 1,
          });
        `,
        "ts-retry.ts": `
          import { defineExperiment } from "niceeval";
          import { TypesafeProvider } from "niceeval/judge";
          import agent from "../agent.ts";
          export default defineExperiment({
            adapter: agent,
            judge: TypesafeProvider({ model: "jev-retry", baseUrl: ${JSON.stringify(typesafeBase)}, apiKey: "ts-secret-token" }),
            evals: ["typesafe-classify"],
            attempts: 1,
          });
        `,
        "ts-bad-request.ts": `
          import { defineExperiment } from "niceeval";
          import { TypesafeProvider } from "niceeval/judge";
          import agent from "../agent.ts";
          export default defineExperiment({
            adapter: agent,
            judge: TypesafeProvider({ model: "jev-bad-request", baseUrl: ${JSON.stringify(typesafeBase)}, apiKey: "ts-secret-token" }),
            evals: ["typesafe-classify"],
            attempts: 1,
          });
        `,
        "chat-openai.ts": `
          import { defineExperiment } from "niceeval";
          import { OpenAIProvider } from "niceeval/judge";
          import agent from "../agent.ts";
          export default defineExperiment({
            adapter: agent,
            judge: OpenAIProvider({ model: "chat-openai", baseUrl: ${JSON.stringify(openaiBase)}, apiKey: "k" }),
            evals: ["chat-score"],
            attempts: 1,
          });
        `,
        "chat-vercel.ts": `
          import { defineExperiment } from "niceeval";
          import { VercelProvider } from "niceeval/judge";
          import agent from "../agent.ts";
          export default defineExperiment({
            adapter: agent,
            judge: VercelProvider({ model: "chat-vercel", baseUrl: ${JSON.stringify(openaiBase)}, apiKey: "k" }),
            evals: ["chat-score"],
            attempts: 1,
          });
        `,
        "chat-openrouter.ts": `
          import { defineExperiment } from "niceeval";
          import { OpenRouterProvider } from "niceeval/judge";
          import agent from "../agent.ts";
          export default defineExperiment({
            adapter: agent,
            judge: OpenRouterProvider({ model: "chat-openrouter", baseUrl: ${JSON.stringify(openrouterBase)}, apiKey: "k" }),
            evals: ["chat-score"],
            attempts: 1,
          });
        `,
      },
    });

    const configs = {
      "ts-score": TypesafeProvider({ model: "jev-score", baseUrl: typesafeBase, apiKey: "ts-secret-token" }),
      "ts-classify": TypesafeProvider({ model: "jev-classify", baseUrl: typesafeBase, apiKey: "ts-secret-token" }),
      "ts-batch": TypesafeProvider({ model: "jev-batch", baseUrl: typesafeBase, apiKey: "ts-secret-token" }),
      "ts-retry": TypesafeProvider({ model: "jev-retry", baseUrl: typesafeBase, apiKey: "ts-secret-token" }),
      "ts-bad-request": TypesafeProvider({
        model: "jev-bad-request",
        baseUrl: typesafeBase,
        apiKey: "ts-secret-token",
      }),
      "chat-openai": OpenAIProvider({ model: "chat-openai", baseUrl: openaiBase, apiKey: "k" }),
      "chat-vercel": VercelProvider({ model: "chat-vercel", baseUrl: openaiBase, apiKey: "k" }),
      "chat-openrouter": OpenRouterProvider({ model: "chat-openrouter", baseUrl: openrouterBase, apiKey: "k" }),
    } as const;

    await Promise.all(
      Object.entries(configs).map(async ([selector, judgeProvider]) => {
        const res = await planAndRunExperiment(cwd, selector, {
          config: { judgeProvider },
          rerun: "all",
        });
        const slot = res.run?.slots[0];
        if (slot?.publication.state !== "published") throw new Error(`Missing published slot for ${selector}`);
        locators.set(selector, slot.publication.attemptLocator);
      }),
    );
  }, 30_000);

  afterAll(async () => {
    await emulator?.close();
    if (cwd) await rm(cwd, { recursive: true, force: true });
  });

  // @feature docs/feature/judge/README.md#score-audit
  test("TypesafeProvider executes score, classify, and batchClassify against emulate@0.15.0 /systemone", async () => {
    const scoreLocator = locators.get("ts-score")!;
    const scoreEntries = await readAssertionsList(cwd, scoreLocator);
    // 0.25 * 0 + 0 * 0.2 + 0.75 * 1 = 0.75 => 0.75 * 10 = 7.5
    expect(scoreEntries[0]?.entry.contribution).toEqual({ state: "earned", points: 10, earned: 7.5 });
    const { entry: fullScore } = await readFullAssertionEntry(cwd, scoreLocator, scoreEntries[0]!.entryId);
    expect(fullScore.scoreMatchAudit?.state).toBe("available");
    if (fullScore.scoreMatchAudit?.state === "available") {
      expect(fullScore.scoreMatchAudit.audit.kind).toBe("typed");
      expect(JSON.stringify(fullScore.scoreMatchAudit)).not.toContain("ts-secret-token");
    }

    const [scoreUsageDoc] = await showJsonDocuments(cwd, [scoreLocator, "usage"]);
    const scoreUsage = narrowInspectionSuccess(scoreUsageDoc!, "attempt.usage");
    if (!scoreUsage.success || scoreUsage.value.usage.judgeUsage.state !== "complete") {
      throw new Error("Expected complete judgeUsage for ts-score");
    }
    expect(scoreUsage.value.usage.judgeUsage.calls[0]).toMatchObject({
      transportProvider: "typesafe",
      requestModel: "jev-score",
      model: "jev-score",
      status: "succeeded",
      outputTokens: 3,
    });
    expect(scoreUsage.value.usage.judgeUsage.calls[0]?.inputTotalTokens).toBeGreaterThan(0);

    const classifyEntries = await readAssertionsList(cwd, locators.get("ts-classify")!);
    expect(classifyEntries[0]?.entry.decision.result).toBe("matched");
    expect(classifyEntries[0]?.entry.contribution).toEqual({ state: "earned", points: 4, earned: 4 });

    const batchEntries = await readAssertionsList(cwd, locators.get("ts-batch")!);
    expect(batchEntries[0]?.entry.contribution).toEqual({ state: "earned", points: 2, earned: 1 });
  });

  // @feature docs/feature/judge/README.md#precheck-and-retry
  // @feature docs/feature/judge/README.md#failures-and-cancellation
  test("TypesafeProvider retries transient 503 with Retry-After and surfaces permanent 400 errors", async () => {
    const retryLocator = locators.get("ts-retry")!;
    const retryEntries = await readAssertionsList(cwd, retryLocator);
    expect(retryEntries[0]?.entry.decision.result).toBe("matched");
    expect(retryEntries[0]?.entry.contribution).toEqual({ state: "earned", points: 4, earned: 4 });

    const [retryUsageDoc] = await showJsonDocuments(cwd, [retryLocator, "usage"]);
    const retryUsage = narrowInspectionSuccess(retryUsageDoc!, "attempt.usage");
    if (!retryUsage.success || retryUsage.value.usage.judgeUsage.state !== "complete") {
      throw new Error("Expected complete judgeUsage for ts-retry");
    }
    expect(retryUsage.value.usage.judgeUsage.calls.map((c) => c.status)).toEqual(["failed", "succeeded"]);

    const badLocator = locators.get("ts-bad-request")!;
    const badEntries = await readAssertionsList(cwd, badLocator);
    expect(badEntries[0]?.entry.decision.result).toBe("errored");
    const badDetail = await readAssertionDetail(cwd, badLocator, badEntries[0]!.entryId);
    expect(JSON.stringify(badDetail)).toContain("Invalid TypeSafe rubric payload");
  });

  // @feature docs/feature/judge/README.md#score-audit
  test("OpenAIProvider, VercelProvider, and OpenRouterProvider reconcile chat scores identically on emulate@0.15.0", async () => {
    const providerCases = [
      { selector: "chat-openai", provider: "openai", model: "chat-openai" },
      { selector: "chat-vercel", provider: "vercel", model: "chat-vercel" },
      { selector: "chat-openrouter", provider: "openrouter", model: "chat-openrouter" },
    ] as const;

    const observed = new Map<string, { earned: unknown; transportProvider: string; model: string | null }>();
    for (const item of providerCases) {
      const locator = locators.get(item.selector)!;
      const entries = await readAssertionsList(cwd, locator);
      const [usageDoc] = await showJsonDocuments(cwd, [locator, "usage"]);
      const usage = narrowInspectionSuccess(usageDoc!, "attempt.usage");
      if (!usage.success || usage.value.usage.judgeUsage.state !== "complete") {
        throw new Error(`Expected complete usage for ${item.selector}`);
      }
      const call = usage.value.usage.judgeUsage.calls[0]!;
      observed.set(item.selector, {
        earned: entries[0]?.entry.contribution,
        transportProvider: call.transportProvider,
        model: call.model,
      });
    }

    fc.assert(
      fc.property(fc.constantFrom(...providerCases), (item) => {
        expect(observed.get(item.selector)).toEqual({
          earned: { state: "earned", points: 4, earned: 3 },
          transportProvider: item.provider,
          model: item.model,
        });
      }),
      { numRuns: providerCases.length },
    );
  });
});

describe("emulate@0.15.0 multi-protocol matrix via model-emulator fixture", () => {
  let emulator: ModelEmulator;

  beforeAll(async () => {
    emulator = await startModelEmulator({
      strict: true,
      models: ["gemini-2.5-flash", "claude-sonnet-4-5", "gpt-5", "gateway/claude-sonnet-4-5"],
      rules: [
        geminiRule({
          id: "gemini-unary-thought-tool",
          match: { model: "gemini-2.5-flash", stream: false, textContains: "weather" },
          reply: [
            { type: "reasoning", text: "Need to query weather tool first." },
            { type: "tool_call", id: "fc_weather_1", name: "get_weather", arguments: { city: "Tokyo" } },
          ],
        }),
        geminiRule({
          id: "gemini-stream-ok",
          match: { model: "gemini-2.5-flash", stream: true, textContains: "hello" },
          reply: [{ type: "text", text: "Gemini stream complete." }],
        }),
        geminiRule({
          id: "gemini-stream-disconnect",
          match: { model: "gemini-2.5-flash", stream: true, textContains: "drop" },
          reply: [{ type: "text", text: "Partial Gemini stream chunk one and chunk two." }],
          fault: { kind: "disconnect", afterChunks: 1 },
        }),
        geminiRule({
          id: "gemini-rate-limit",
          match: { model: "gemini-2.5-flash", textContains: "quota" },
          error: { status: 429, message: "Resource exhausted", headers: { "retry-after": "2" } },
        }),
        anthropicRule({
          id: "anthropic-unary",
          match: { model: "claude-sonnet-4-5", stream: false, textContains: "inspect" },
          reply: [
            { type: "reasoning", text: "Checking file path." },
            { type: "tool_call", id: "toolu_read_1", name: "read_file", arguments: { path: "README.md" } },
          ],
        }),
        anthropicRule({
          id: "anthropic-stream",
          match: { model: "claude-sonnet-4-5", stream: true },
          reply: [{ type: "text", text: "Anthropic streamed reply." }],
        }),
        anthropicRule({
          id: "anthropic-error",
          match: { model: "claude-error" },
          error: { status: 429, message: "Anthropic rate limit" },
        }),
        responsesRule({
          id: "responses-store",
          match: { model: "gpt-5", stream: false, textContains: "step-1" },
          reply: [
            { type: "reasoning", text: "Plan step 1." },
            { type: "text", text: "Stored response one." },
          ],
        }),
        responsesRule({
          id: "responses-followup",
          match: { model: "gpt-5", stream: false, textContains: "step-2" },
          reply: [{ type: "text", text: "Continued response two." }],
        }),
        {
          id: "chat-structured",
          match: { format: "openai-chat", model: "gpt-5", textContains: "json" },
          reply: [{ type: "object", value: { verdict: "pass", score: 1 } }],
        },
        {
          id: "chat-refusal",
          match: { format: "openai-chat", model: "gpt-5", textContains: "refuse" },
          reply: [{ type: "refusal", text: "Refused by policy." }],
        },
        {
          id: "gateway-language",
          match: { format: "gateway", task: "text", model: "anthropic/claude-sonnet-4-5" },
          reply: [{ type: "text", text: "Gateway language reply." }],
        },
        decisionRule({
          id: "decision-typesafe",
          match: { format: "typesafe-systemone", model: "jev-1" },
          answers: {
            is_valid: 0.92,
            region: { top: 0.1, bottom: 0.9, left: 0.2, right: 0.8 },
          },
        }),
        decisionRule({
          id: "decision-openrouter",
          match: { format: "openrouter-decisions", model: "typesafe/jev-1" },
          answers: {
            safe: 0.99,
            category: { ok: 0.8, warn: 0.2 },
            blocked: null,
          },
        }),
        decisionRule({
          id: "decision-openai",
          match: { format: "openai-decisions", model: "gpt-decision" },
          answers: {
            passes: 0.85,
            tier: "gold",
            grade: [0.1, 0.2, 0.7],
          },
        }),
        decisionRule({
          id: "decision-perplexity",
          match: { format: "perplexity-decisions", model: "pplx-decision" },
          answers: {
            supported: 0.77,
            span: [{ start: 0, end: 5, text: "Paris", score: 0.95 }],
          },
        }),
        decisionRule({
          id: "decision-gemini",
          match: { format: "gemini-decisions", model: "gemini-decision" },
          answers: {
            factual: 0.91,
            label: "verified",
          },
        }),
        decisionRule({
          id: "decision-gateway",
          match: { format: "gateway", model: "typesafe/jev-1" },
          answers: {
            ok: 0.88,
            rating: [0.2, 0.8],
          },
        }),
      ],
    });
  });

  afterAll(async () => {
    await emulator?.close();
  });

  // @feature docs/feature/adapters/library/sdk/agy/README.md#驱动面
  test("Gemini generateContent and streamGenerateContent return thoughts, tool calls, usageMetadata, and Google errors", async () => {
    const unaryRes = await fetch(emulator.endpoints.geminiModel("gemini-2.5-flash"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: "Check weather in Tokyo" }] }],
        generationConfig: { thinkingConfig: { includeThoughts: true } },
        tools: [
          {
            functionDeclarations: [
              { name: "get_weather", parameters: { type: "OBJECT", properties: { city: { type: "STRING" } } } },
            ],
          },
        ],
      }),
    });
    expect(unaryRes.status).toBe(200);
    const unaryBody = (await unaryRes.json()) as {
      modelVersion: string;
      candidates: Array<{ finishReason: string; content: { parts: Array<Record<string, unknown>> } }>;
      usageMetadata: {
        promptTokenCount: number;
        candidatesTokenCount: number;
        thoughtsTokenCount: number;
        totalTokenCount: number;
      };
    };
    expect(unaryBody.modelVersion).toBe("gemini-2.5-flash");
    expect(unaryBody.candidates[0]?.finishReason).toBe("STOP");
    expect(unaryBody.candidates[0]?.content.parts).toEqual([
      { text: "Need to query weather tool first.", thought: true },
      {
        functionCall: { id: "fc_weather_1", name: "get_weather", args: { city: "Tokyo" } },
        thoughtSignature: expect.any(String),
      },
    ]);
    expect(unaryBody.usageMetadata.thoughtsTokenCount).toBeGreaterThan(0);
    expect(unaryBody.usageMetadata.totalTokenCount).toBeGreaterThan(unaryBody.usageMetadata.promptTokenCount);

    const streamRes = await fetch(emulator.endpoints.geminiModel("gemini-2.5-flash", { stream: true }), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hello gemini" }] }] }),
    });
    expect(streamRes.status).toBe(200);
    expect(streamRes.headers.get("content-type")).toContain("text/event-stream");
    const sseText = await streamRes.text();
    const ssePayloads = sseText
      .split("\n\n")
      .map((frame) => frame.trim())
      .filter((frame) => frame.startsWith("data:"))
      .map(
        (frame) =>
          JSON.parse(frame.slice(5).trim()) as {
            candidates: Array<{ finishReason?: string; content: { parts: Array<{ text?: string }> } }>;
            usageMetadata?: { totalTokenCount: number };
          },
      );
    expect(
      ssePayloads.flatMap((p) => p.candidates[0]?.content.parts.map((part) => part.text ?? "") ?? []).join(""),
    ).toBe("Gemini stream complete.");
    expect(ssePayloads.at(-1)?.candidates[0]?.finishReason).toBe("STOP");
    expect(ssePayloads.at(-1)?.usageMetadata?.totalTokenCount).toBeGreaterThan(0);

    const errorRes = await fetch(emulator.endpoints.geminiModel("gemini-2.5-flash"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "quota exceeded" }] }] }),
    });
    expect(errorRes.status).toBe(429);
    expect(errorRes.headers.get("retry-after")).toBe("2");
    expect(await errorRes.json()).toEqual({
      error: { code: 429, message: "Resource exhausted", status: "RESOURCE_EXHAUSTED" },
    });

    const disconnectRes = await fetch(emulator.endpoints.geminiModel("gemini-2.5-flash", { stream: true }), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "drop mid-stream" }] }] }),
    });
    await expect(disconnectRes.text()).rejects.toThrow();
  });

  // @feature docs/feature/judge/README.md#score-audit
  test("Anthropic Messages supports unary thinking/tool_use, SSE streaming, and Anthropic error envelopes", async () => {
    const unaryRes = await fetch(emulator.endpoints.anthropicMessages, {
      method: "POST",
      headers: { "Content-Type": "application/json", "anthropic-version": "2023-06-01" },
      body: JSON.stringify({
        model: "claude-sonnet-4-5",
        max_tokens: 256,
        messages: [{ role: "user", content: "inspect README" }],
        tools: [{ name: "read_file", input_schema: { type: "object", properties: { path: { type: "string" } } } }],
      }),
    });
    expect(unaryRes.status).toBe(200);
    expect(unaryRes.headers.get("request-id")).toMatch(/^req_/u);
    const unaryBody = (await unaryRes.json()) as {
      type: string;
      stop_reason: string;
      content: Array<Record<string, unknown>>;
    };
    expect(unaryBody.type).toBe("message");
    expect(unaryBody.stop_reason).toBe("tool_use");
    expect(unaryBody.content).toEqual([
      expect.objectContaining({ type: "thinking", thinking: "Checking file path." }),
      { type: "tool_use", id: "toolu_read_1", name: "read_file", input: { path: "README.md" } },
    ]);

    const streamRes = await fetch(emulator.endpoints.anthropicMessages, {
      method: "POST",
      headers: { "Content-Type": "application/json", "anthropic-version": "2023-06-01" },
      body: JSON.stringify({
        model: "claude-sonnet-4-5",
        max_tokens: 128,
        stream: true,
        messages: [{ role: "user", content: "stream please" }],
      }),
    });
    expect(streamRes.status).toBe(200);
    const sse = await streamRes.text();
    expect(sse).toContain("event: message_start");
    expect(sse).toContain("event: content_block_delta");
    expect(sse).toContain("event: message_stop");

    const errRes = await fetch(emulator.endpoints.anthropicMessages, {
      method: "POST",
      headers: { "Content-Type": "application/json", "anthropic-version": "2023-06-01" },
      body: JSON.stringify({
        model: "claude-error",
        max_tokens: 64,
        messages: [{ role: "user", content: "fail" }],
      }),
    });
    expect(errRes.status).toBe(429);
    expect(await errRes.json()).toMatchObject({
      type: "error",
      error: { type: "rate_limit_error", message: "Anthropic rate limit" },
      request_id: expect.stringMatching(/^req_/u),
    });
  });

  // @feature docs/feature/judge/README.md#score-audit
  test("OpenAI Responses stored lifecycle, Chat structured/refusal replies, and AI Gateway v4 work offline", async () => {
    const first = await fetch(`${emulator.endpoints.openai}/responses`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gpt-5", input: "step-1", store: true }),
    });
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as {
      id: string;
      status: string;
      output: Array<{
        type: string;
        content?: Array<{ type: string; text?: string }>;
        summary?: Array<{ text?: string }>;
      }>;
    };
    expect(firstBody.status).toBe("completed");
    expect(firstBody.output).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "reasoning" }),
        expect.objectContaining({
          type: "message",
          content: [expect.objectContaining({ type: "output_text", text: "Stored response one." })],
        }),
      ]),
    );

    const retrieved = await fetch(`${emulator.endpoints.openai}/responses/${firstBody.id}`);
    expect(retrieved.status).toBe(200);
    expect((await retrieved.json()) as { id: string }).toMatchObject({ id: firstBody.id });

    const second = await fetch(`${emulator.endpoints.openai}/responses`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gpt-5", input: "step-2", previous_response_id: firstBody.id }),
    });
    expect(second.status).toBe(200);
    const secondBody = (await second.json()) as {
      output: Array<{ type: string; content?: Array<{ type: string; text?: string }> }>;
    };
    expect(secondBody.output).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "message",
          content: [expect.objectContaining({ type: "output_text", text: "Continued response two." })],
        }),
      ]),
    );

    const deleted = await fetch(`${emulator.endpoints.openai}/responses/${firstBody.id}`, { method: "DELETE" });
    expect(deleted.status).toBe(200);

    const jsonChat = await fetch(`${emulator.endpoints.openai}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gpt-5", messages: [{ role: "user", content: "return json" }] }),
    });
    expect(jsonChat.status).toBe(200);
    const jsonChatBody = (await jsonChat.json()) as { choices: Array<{ message: { content: string } }> };
    expect(JSON.parse(jsonChatBody.choices[0]!.message.content)).toEqual({ verdict: "pass", score: 1 });

    const refusalChat = await fetch(`${emulator.endpoints.openai}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gpt-5", messages: [{ role: "user", content: "refuse this" }] }),
    });
    expect(refusalChat.status).toBe(200);
    const refusalBody = (await refusalChat.json()) as { choices: Array<{ message: { refusal: string } }> };
    expect(refusalBody.choices[0]?.message.refusal).toBe("Refused by policy.");

    const gatewayRes = await fetch(`${emulator.endpoints.gateway}/language-model`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "ai-language-model-id": "anthropic/claude-sonnet-4-5" },
      body: JSON.stringify({ prompt: [{ role: "user", content: [{ type: "text", text: "hi gateway" }] }] }),
    });
    expect(gatewayRes.status).toBe(200);
    expect(await gatewayRes.json()).toMatchObject({
      content: [{ type: "text", text: "Gateway language reply." }],
      finishReason: { unified: "stop" },
    });
  });

  // @feature docs/feature/judge/README.md#score-audit
  test("all 5 Decision Model APIs and Gateway decision-model return deterministic typed probabilities", async () => {
    const typesafeRes = await fetch(`${emulator.endpoints.typesafe}/systemone`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "jev-1",
        state: { text: "Paris" },
        questions: {
          is_valid: { type: "noul", instructions: "Is valid?" },
          region: { type: "box", instructions: "Locate region" },
        },
      }),
    });
    expect(typesafeRes.status).toBe(200);
    expect(await typesafeRes.json()).toMatchObject({
      model: "jev-1",
      answers: {
        is_valid: { type: "noul", noul: 0.92 },
        region: { type: "box", box: { top: 0.1, bottom: 0.9, left: 0.2, right: 0.8 } },
      },
    });

    const openrouterRes = await fetch(`${emulator.endpoints.openrouter}/alpha/decisions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "typesafe/jev-1",
        state: { text: "Paris" },
        questions: {
          safe: { type: "noul", instructions: "Safe?" },
          category: { type: "choice", instructions: "Classify", criteria: { ok: "OK", warn: "Warn" } },
          blocked: { type: "noul", instructions: "Refuse?" },
        },
      }),
    });
    expect(openrouterRes.status).toBe(200);
    expect(await openrouterRes.json()).toMatchObject({
      provider: "TypeSafe",
      answers: {
        safe: { type: "noul", noul: 0.99 },
        category: { type: "choice", choice: "ok", probabilities: { ok: 0.8, warn: 0.2 } },
        blocked: { type: "refusal" },
      },
      usage: { cost: 0 },
    });

    const openaiRes = await fetch(emulator.endpoints.decisions, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "gpt-decision",
        input: "Sample output",
        questions: [
          { type: "predicate", name: "passes", instructions: "Passes?" },
          {
            type: "choice",
            name: "tier",
            instructions: "Tier?",
            choices: [{ value: "silver" }, { value: "gold" }],
          },
          {
            type: "score",
            name: "grade",
            instructions: "Grade?",
            levels: [{ label: "Low" }, { label: "Mid" }, { label: "High" }],
          },
        ],
      }),
    });
    expect(openaiRes.status).toBe(200);
    expect(await openaiRes.json()).toMatchObject({
      model: "gpt-decision",
      answers: [
        { type: "predicate", name: "passes", probability: 0.85 },
        { type: "choice", name: "tier", choice: "gold" },
        { type: "score", name: "grade", score: 1.6 },
      ],
    });

    const perplexityRes = await fetch(emulator.endpoints.decisions, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "pplx-decision",
        state: "Paris is in France.",
        questions: {
          supported: { type: "noul", instructions: "Supported?" },
          span: { type: "locate", instructions: "Find city" },
        },
      }),
    });
    expect(perplexityRes.status).toBe(200);
    expect(await perplexityRes.json()).toMatchObject({
      model: "pplx-decision",
      answers: {
        supported: { type: "noul", noul: 0.77 },
        span: { type: "locate", spans: [{ start: 0, end: 5, text: "Paris", score: 0.95 }] },
      },
    });

    const geminiDecisionRes = await fetch(emulator.endpoints.geminiDecisions, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "gemini-decision",
        input: "Paris is the capital of France.",
        questions: {
          factual: { type: "noul", instructions: "Factual?" },
          label: { type: "choice", instructions: "Label", criteria: { unverified: "No", verified: "Yes" } },
        },
      }),
    });
    expect(geminiDecisionRes.status).toBe(200);
    expect(await geminiDecisionRes.json()).toMatchObject({
      answers: {
        factual: { type: "noul", noul: 0.91, confidence: 0.91 },
        label: { type: "choice", choice: "verified", confidence: 1 },
      },
    });

    const gatewayDecisionRes = await fetch(`${emulator.endpoints.gateway}/decision-model`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "ai-model-id": "typesafe/jev-1" },
      body: JSON.stringify({
        stateParts: [{ type: "text", text: "Paris" }],
        questions: {
          ok: { type: "boolean", instructions: "OK?" },
          rating: { type: "score", instructions: "Rate", criteria: ["Low", "High"] },
        },
      }),
    });
    expect(gatewayDecisionRes.status).toBe(200);
    expect(await gatewayDecisionRes.json()).toMatchObject({
      model: "typesafe/jev-1",
      answers: {
        ok: { type: "boolean", probability: 0.88 },
        rating: { type: "score", score: 0.8 },
      },
    });
  });

  // @feature docs/feature/judge/README.md#precheck-and-retry
  test("control helpers support runtime rule replacement, call inspection, clearing, and reset", async () => {
    const isolated = await startModelEmulator([
      {
        id: "initial",
        match: { model: "swap-model" },
        reply: [{ type: "text", text: "before-swap" }],
      },
    ]);
    try {
      const before = await fetch(`${isolated.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: "swap-model", messages: [{ role: "user", content: "hi" }] }),
      });
      expect(before.status).toBe(200);
      expect(
        ((await before.json()) as { choices: Array<{ message: { content: string } }> }).choices[0]?.message.content,
      ).toBe("before-swap");
      const callsBefore = await isolated.calls();
      expect(callsBefore).toHaveLength(1);
      expect(callsBefore[0]?.format).toBe("openai-chat");

      await isolated.replaceRules({
        strict: true,
        rules: [
          {
            id: "replaced",
            match: { model: "swap-model" },
            reply: [{ type: "text", text: "after-swap" }],
          },
        ],
      });
      const after = await fetch(`${isolated.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: "swap-model", messages: [{ role: "user", content: "hi" }] }),
      });
      expect(
        ((await after.json()) as { choices: Array<{ message: { content: string } }> }).choices[0]?.message.content,
      ).toBe("after-swap");

      expect(await isolated.clearCalls()).toBe(2);
      expect(await isolated.calls()).toHaveLength(0);

      isolated.reset();
      const afterReset = await fetch(`${isolated.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: "swap-model", messages: [{ role: "user", content: "hi" }] }),
      });
      expect(
        ((await afterReset.json()) as { choices: Array<{ message: { content: string } }> }).choices[0]?.message.content,
      ).toBe("before-swap");
    } finally {
      await isolated.close();
    }
  });
});
