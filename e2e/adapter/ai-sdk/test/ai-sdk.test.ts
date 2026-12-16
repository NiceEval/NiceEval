//
// 单文件 Journey：启动本地 emulate@0.15.0 AI 模拟器与真实 AI SDK HTTP 应用，
// 运行安装后的 niceeval candidate，再从公开 CLI 读回 Experiment、attempt 与 execution。
// 测试不导入候选源码或类型，不读取私有结果布局；判分仍由 evals/ 内的真实
// uiMessageStreamAgent 事件断言负责。

import {
  assertExpEvalOutcomes,
  command,
  type ExpEvalOutcomeExpectation,
  type ProcessReceipt,
  waitForOutput,
  withProcess,
} from "@niceeval/testkit";
import { createEmulator } from "emulate";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { DEFAULT_MODEL } from "../src/backend/models.ts";
import { AI_SDK_BASE_URL } from "../src/topology.ts";

const EXPECTED_OUTCOMES = [
  // tool-call：天气请求须以裸名调用 get_weather，并按 call ID 配对输出；单次请求期望 passed/1。
  { experimentId: "ci", evalId: "tool-call", verdict: "passed", attempts: 1, passed: 1 },
  // hitl-approval：approve 须恢复 completed，独立 deny 分支须 rejected 且无工具结果；期望 passed/1。
  { experimentId: "ci", evalId: "hitl-approval", verdict: "passed", attempts: 1, passed: 1 },
  // session-replay：同一会话须回忆首轮事实，新会话须隔离历史；两个分支成立时为 passed/1。
  { experimentId: "ci", evalId: "session-replay", verdict: "passed", attempts: 1, passed: 1 },
] as const satisfies readonly ExpEvalOutcomeExpectation[];
const EXPECTED_EVALS = EXPECTED_OUTCOMES.map((outcome) => outcome.evalId);
const EMULATE_API_KEY = "emulate-test-key";

const EMULATE_RULES = [
  {
    id: "tool-call-weather",
    match: {
      model: DEFAULT_MODEL,
      format: "openai-chat",
      stream: true,
      textContains: "北京今天天气怎么样",
      tool: "get_weather",
      hasToolResult: false,
    },
    reply: [{ type: "tool_call", name: "get_weather", arguments: { city: "北京" } }],
  },
  {
    id: "tool-call-weather-final",
    match: {
      model: DEFAULT_MODEL,
      format: "openai-chat",
      stream: true,
      textContains: "北京今天天气怎么样",
      hasToolResult: true,
    },
    reply: [{ type: "text", text: "北京今天晴，气温 26°C。" }],
  },
  {
    id: "hitl-approve-call",
    match: {
      model: DEFAULT_MODEL,
      format: "openai-chat",
      stream: true,
      textContains: "用计算器算一下 (23+19)*3 等于多少",
      tool: "calculate",
      hasToolResult: false,
    },
    reply: [{ type: "tool_call", name: "calculate", arguments: { expression: "(23+19)*3" } }],
  },
  {
    id: "hitl-approve-final",
    match: {
      model: DEFAULT_MODEL,
      format: "openai-chat",
      stream: true,
      textContains: "用计算器算一下 (23+19)*3 等于多少",
      hasToolResult: true,
    },
    reply: [{ type: "text", text: "计算器算出的结果是 126。" }],
  },
  {
    id: "hitl-deny-call",
    match: {
      model: DEFAULT_MODEL,
      format: "openai-chat",
      stream: true,
      textContains: "用计算器算 (23+19)*3。",
      tool: "calculate",
      hasToolResult: false,
    },
    reply: [{ type: "tool_call", name: "calculate", arguments: { expression: "(23+19)*3" } }],
  },
  {
    id: "hitl-deny-final",
    match: {
      model: DEFAULT_MODEL,
      format: "openai-chat",
      stream: true,
      textContains: "用计算器算 (23+19)*3。",
      hasToolResult: true,
    },
    reply: [{ type: "text", text: "calculate 调用已被拒绝，未执行计算。" }],
  },
  {
    id: "session-replay-remember",
    match: {
      model: DEFAULT_MODEL,
      format: "openai-chat",
      stream: true,
      textContains: "我叫小明，帮我记住这个名字",
      hasToolResult: false,
    },
    reply: [{ type: "text", text: "好的，我已经记住你叫小明了。" }],
  },
  {
    id: "session-replay-recall-same",
    match: {
      model: DEFAULT_MODEL,
      format: "openai-chat",
      stream: true,
      textContains: "我刚才说我叫什么名字",
      hasToolResult: false,
    },
    reply: [{ type: "text", text: "你刚才说你叫小明。" }],
  },
  {
    id: "session-replay-recall-fresh",
    match: {
      model: DEFAULT_MODEL,
      format: "openai-chat",
      stream: true,
      textContains: "我叫什么名字",
      hasToolResult: false,
    },
    reply: [{ type: "text", text: "我目前还不知道你的名字。" }],
  },
] as const;

interface EmulateCallRecord {
  readonly status: number;
  readonly format: string;
  readonly stream: boolean;
  readonly messages: readonly unknown[];
  readonly matched: { readonly id?: string } | null;
}

const niceevalBin = join(process.cwd(), "node_modules", ".bin", "niceeval");
const niceeval = command([niceevalBin]);

async function fetchEmulatorCalls(emulatorUrl: string): Promise<readonly EmulateCallRecord[]> {
  const response = await fetch(`${emulatorUrl}/_ai/calls`);
  if (!response.ok) throw new Error(`Cannot read emulate calls: HTTP ${response.status}`);
  const payload: unknown = await response.json();
  if (!Array.isArray(payload)) throw new Error("Expected array from /_ai/calls");
  return payload as readonly EmulateCallRecord[];
}

async function waitForHealth(url: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch {
      // The server is still starting.
    }
    if (Date.now() >= deadline) {
      throw new Error(`AI SDK app did not become ready at ${url} within ${timeoutMs}ms`);
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 300));
  }
}
// @feature docs/feature/adapters/README.md

it("真实 AI SDK adapter 运行结果经过公开 CLI 读回", async () => {
  rmSync(".niceeval", { recursive: true, force: true });

  const emulator = await createEmulator({
    service: "ai",
    port: 0,
    seed: { ai: { strict: true, rules: EMULATE_RULES } },
  });
  const emulateEnv = {
    OPENAI_API_KEY: EMULATE_API_KEY,
    OPENAI_BASE_URL: `${emulator.url}/v1`,
  };

  try {
    await withProcess(
      [process.execPath, "src/backend/server.ts"],
      {
        processGroup: true,
        timeoutMs: 14 * 60_000,
        env: emulateEnv,
      },
      async (server) => {
        await waitForOutput(server, "stdout", /ai-sdk e2e server listening/, {
          timeoutMs: 20_000,
          label: "ai-sdk backend readiness",
        });
        await waitForHealth(`${AI_SDK_BASE_URL}/healthz`, 20_000);

        // invoke：完整 argv 走安装后的 candidate binary；emulate 确定性响应与
        // uiMessageStreamAgent 仍由 experiments/ci.ts + evals/ 驱动。
        let run!: ProcessReceipt;
        await withProcess(
          [niceevalBin, "exp", "--rerun", "all", "--json"],
          { processGroup: true, timeoutMs: 13 * 60_000, env: emulateEnv },
          async (running) => {
            run = await running.done;
          },
        );
        // The HTTP target is no longer needed after the invocation. Join its
        // receipt so a failed Journey retains the backend's actual error too.
        await server.dispose();
        const backend = await server.done;
        const calls = await fetchEmulatorCalls(emulator.url);
        const diagnostic = () => `${run.diagnostic()}\n${backend.diagnostic()}`;
        expect(run.exitCode, diagnostic()).toBe(0);
        expect(backend.stdout, diagnostic()).toContain("OTel tracing enabled");
        expect(backend.stderr, diagnostic()).not.toContain("AI SDK telemetry export failed");

        const evalEvents = assertExpEvalOutcomes(run.expEvalEvents(), EXPECTED_OUTCOMES, diagnostic);
        // receipt 只承载 Invocation 级完成事实（docs/feature/experiments/cli/README.md）：
        // completion、createdRunIds 与 publicationCutoff；每个 Eval 的 identity/verdict/attempts 由中间 eval
        // 事件逐一断言，provider 故障不会冒充通过。
        const inv = run.expReceipt();
        expect(inv.completion, diagnostic()).toBe("completed");
        expect(inv.createdRunIds, diagnostic()).toHaveLength(1);

        // Wire-level 校验：全量历史重放与新会话隔离在协议层均成立。
        expect(calls.every((call) => call.format === "openai-chat" && call.stream && call.status === 200)).toBe(true);
        const sameSessionCall = calls.find((call) => call.matched?.id === "session-replay-recall-same");
        const freshSessionCall = calls.find((call) => call.matched?.id === "session-replay-recall-fresh");
        expect(sameSessionCall).toBeDefined();
        expect(freshSessionCall).toBeDefined();
        expect(JSON.stringify(sameSessionCall?.messages)).toContain("小明");
        expect(JSON.stringify(freshSessionCall?.messages)).not.toContain("小明");

        const locators = new Map<string, string>();
        for (const evalId of EXPECTED_EVALS) {
          const evalEvent = evalEvents.find((event) => event.evalId === evalId)!;
          locators.set(evalId, evalEvent.locator);
        }

        // outcome：execution 是适配器收到的公开投影；工具名与入参必须穿过
        // 归一化、落盘与 CLI 展示。
        const toolLocator = locators.get("tool-call")!;
        const queried = await niceeval.run(["show", toolLocator, "execution", "--json"]);
        expect(queried.exitCode, queried.diagnostic()).toBe(0);
        const document = queried.attemptTrace();
        expect(document).toMatchObject({ operation: "attempt.trace" });
        const trace = JSON.stringify(document.trace);
        expect(trace).toContain("get_weather");
        expect(trace).toMatch(/北京/);
      },
    );
  } finally {
    await emulator.close();
  }
});
