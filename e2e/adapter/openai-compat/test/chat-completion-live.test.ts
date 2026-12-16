import { beforeAll, expect, test } from "vitest";
import { assertExpEvalOutcomes } from "@niceeval/testkit";
import { runOpenAiLiveEvidence, queryOpenAiLiveEvidence, type OpenAiLiveEvidence } from "./support.ts";

let evidence!: OpenAiLiveEvidence;

beforeAll(async () => {
  evidence = await runOpenAiLiveEvidence({
    experimentId: "chat-completion-live",
    evalId: "chat-completion-live",
    caseName: "chat-completion-live",
    traceMarkers: ["lookup_live_chat_fixture", "chat-live-20260809"],
    emulateRules: [
      {
        id: "chat-completion-live-tool",
        match: {
          model: "gpt-6-luna",
          format: "openai-chat",
          stream: false,
          tool: "lookup_live_chat_fixture",
          hasToolResult: false,
        },
        reply: [
          {
            type: "tool_call",
            name: "lookup_live_chat_fixture",
            arguments: { marker: "chat-live-20260809" },
          },
        ],
      },
    ],
  });
}, 5 * 60_000);
// @feature docs/feature/adapters/README.md

test("真实 OpenAI Chat Completion 一次请求以通过 verdict 完成", () => {
  const receipt = evidence.receipt.expReceipt();
  expect(receipt.completion).toBe("completed");
  expect(receipt.createdRunIds, evidence.receipt.diagnostic()).not.toHaveLength(0);
  expect(evidence.emulatorCalls).toHaveLength(1);
  expect(evidence.emulatorCalls[0]).toMatchObject({
    format: "openai-chat",
    stream: false,
    status: 200,
  });
  assertExpEvalOutcomes(
    evidence.evalEvents,
    [
      // Chat Completion：真实一次请求须调用 fixture 工具并公开读回 marker；因此期望 passed/1。
      {
        evalId: "chat-completion-live",
        experimentId: "chat-completion-live",
        verdict: "passed",
        attempts: 1,
        passed: 1,
      },
    ],
    () => evidence.receipt.diagnostic(),
  );
});
// @feature docs/feature/adapters/README.md

test("attempt.trace 读回 OpenAI Chat Completion 的代表性证据", async () => {
  const queried = await queryOpenAiLiveEvidence(evidence);
  expect(queried.exitCode, queried.diagnostic()).toBe(0);
  const document = queried.attemptTrace();
  expect(document).toMatchObject({ operation: "attempt.trace" });
  const trace = JSON.stringify(document.trace);
  for (const marker of evidence.traceMarkers) expect(trace).toContain(marker);
});
