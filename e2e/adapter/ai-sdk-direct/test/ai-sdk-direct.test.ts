//
// Journey: the installed candidate instantiates aiSdkAgent around a real AI SDK
// generateText call driven deterministically by emulate@0.15.0, then every
// observation is read back through public CLI commands.

import { assertExpEvalOutcomes, command, only, type ProcessReceipt, withProcess, withTempDir } from "@niceeval/testkit";
import { createEmulator } from "emulate";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { beforeAll, expect, it } from "vitest";
import { DIRECT_MARKER } from "../evals/direct-agent.eval.ts";

const EVAL_ID = "direct-agent";
const EMULATE_API_KEY = "emulate-test-key";
const EMULATE_RULES = [
  {
    id: "direct-remember-tool",
    match: {
      model: "gpt-6-luna",
      format: "openai-chat",
      stream: false,
      textContains: DIRECT_MARKER,
      tool: "remember_marker",
      hasToolResult: false,
    },
    reply: [{ type: "tool_call", name: "remember_marker", arguments: { marker: DIRECT_MARKER } }],
  },
  {
    id: "direct-remember-final",
    match: {
      model: "gpt-6-luna",
      format: "openai-chat",
      stream: false,
      textContains: DIRECT_MARKER,
      hasToolResult: true,
    },
    reply: [{ type: "text", text: `已保存哨兵 ${DIRECT_MARKER}。` }],
  },
  {
    id: "direct-recall-marker",
    match: {
      model: "gpt-6-luna",
      format: "openai-chat",
      stream: false,
      textContains: "只回复我上一轮要求你记住的哨兵",
      hasToolResult: false,
    },
    reply: [{ type: "text", text: DIRECT_MARKER }],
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
let runReceipt!: ProcessReceipt;
let locator!: string;
let emulatorCalls: readonly EmulateCallRecord[] = [];

async function fetchEmulatorCalls(emulatorUrl: string): Promise<readonly EmulateCallRecord[]> {
  const response = await fetch(`${emulatorUrl}/_ai/calls`);
  if (!response.ok) throw new Error(`Cannot read emulate calls: HTTP ${response.status}`);
  const payload: unknown = await response.json();
  if (!Array.isArray(payload)) throw new Error("Expected array from /_ai/calls");
  return payload as readonly EmulateCallRecord[];
}

function latestAttemptLocator(): string {
  const evalEvent = only(
    runReceipt.expEvalEvents(),
    (event) => event.evalId === EVAL_ID,
    () => runReceipt.diagnostic(),
  );
  return evalEvent.locator;
}

beforeAll(async () => {
  await rm(".niceeval", { recursive: true, force: true });

  const emulator = await createEmulator({
    service: "ai",
    port: 0,
    seed: { ai: { strict: true, rules: EMULATE_RULES } },
  });

  try {
    await withTempDir("niceeval-ai-sdk-direct-", async (tempRoot) => {
      const privateHome = join(tempRoot, "home");
      await mkdir(privateHome, { recursive: true });

      runReceipt = await withProcess(
        [niceevalBin, "exp", "--rerun", "all", "--json"],
        {
          processGroup: true,
          timeoutMs: 13 * 60_000,
          env: {
            HOME: privateHome,
            OPENAI_API_KEY: EMULATE_API_KEY,
            OPENAI_BASE_URL: `${emulator.url}/v1`,
          },
        },
        async (running) => await running.done,
      );
    });
    emulatorCalls = await fetchEmulatorCalls(emulator.url);
  } finally {
    await emulator.close();
  }

  expect(runReceipt.exitCode, runReceipt.diagnostic()).toBe(0);
  locator = latestAttemptLocator();
}, 14 * 60_000);
// @feature docs/feature/adapters/README.md

it("真实 aiSdkAgent 的 Eval 以通过 verdict 完成", () => {
  // receipt 只承载 Invocation 级完成事实（docs/feature/experiments/cli/README.md）：
  // completion、createdRunIds 与 publicationCutoff；成败由带身份的 eval 事件精确断言，不让 provider
  // 故障冒充通过，也不在 receipt 上断言计数。
  const inv = runReceipt.expReceipt();
  expect(inv.completion, runReceipt.diagnostic()).toBe("completed");
  expect(inv.createdRunIds, runReceipt.diagnostic()).toHaveLength(1);
  assertExpEvalOutcomes(
    runReceipt.expEvalEvents(),
    [
      // direct-agent：真实 generateText 须执行 remember_marker 工具并保留会话 marker；期望 passed/1。
      {
        evalId: EVAL_ID,
        experimentId: "ci",
        verdict: "passed",
        attempts: 1,
        passed: 1,
      },
    ],
    () => runReceipt.diagnostic(),
  );
  // Wire-level 校验：tool loop 与同会话历史均穿过真实 AI SDK generateText 链路。
  expect(emulatorCalls).toHaveLength(3);
  expect(emulatorCalls.every((call) => call.format === "openai-chat" && !call.stream && call.status === 200)).toBe(
    true,
  );
  const recallCall = emulatorCalls[2];
  expect(recallCall?.matched?.id).toBe("direct-recall-marker");
  expect(JSON.stringify(recallCall?.messages)).toContain(DIRECT_MARKER);
});
// @feature docs/feature/adapters/README.md

it("attempt.trace 读回 aiSdkAgent 的代表性工具证据", async () => {
  const queried = await niceeval.run(["show", locator, "execution", "--json"]);
  expect(queried.exitCode, queried.diagnostic()).toBe(0);
  const document = queried.attemptTrace();
  expect(document).toMatchObject({ operation: "attempt.trace" });
  const trace = JSON.stringify(document.trace);
  expect(trace).toContain("remember_marker");
  expect(trace).toContain(DIRECT_MARKER);
});
