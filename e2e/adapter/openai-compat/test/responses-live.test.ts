import { beforeAll, expect, test } from "vitest";
import { assertExpEvalOutcomes } from "@niceeval/testkit";
import { runOpenAiLiveEvidence, queryOpenAiLiveEvidence, type OpenAiLiveEvidence } from "./support.ts";

let evidence!: OpenAiLiveEvidence;

beforeAll(async () => {
  evidence = await runOpenAiLiveEvidence({
    experimentId: "responses-live",
    evalId: "responses-live",
    caseName: "responses-live",
    traceMarkers: ["lookup_live_responses_fixture", "responses-live-20260809"],
    emulateRules: [
      {
        id: "responses-live-tool",
        match: {
          model: "gpt-6-luna",
          format: "openai-responses",
          stream: false,
          tool: "lookup_live_responses_fixture",
          hasToolResult: false,
        },
        reply: [
          {
            type: "tool_call",
            name: "lookup_live_responses_fixture",
            arguments: { marker: "responses-live-20260809" },
          },
        ],
      },
    ],
  });
}, 5 * 60_000);
// @feature docs/feature/adapters/README.md

test("真实 OpenAI Responses 一次请求以通过 verdict 完成", () => {
  const receipt = evidence.receipt.expReceipt();
  expect(receipt.completion).toBe("completed");
  expect(receipt.createdRunIds, evidence.receipt.diagnostic()).not.toHaveLength(0);
  expect(evidence.emulatorCalls).toHaveLength(1);
  expect(evidence.emulatorCalls[0]).toMatchObject({
    format: "openai-responses",
    stream: false,
    status: 200,
  });
  assertExpEvalOutcomes(
    evidence.evalEvents,
    [
      // Responses：真实一次请求须调用 fixture 工具并公开读回 marker；因此期望 passed/1。
      {
        evalId: "responses-live",
        experimentId: "responses-live",
        verdict: "passed",
        attempts: 1,
        passed: 1,
      },
    ],
    () => evidence.receipt.diagnostic(),
  );
});
// @feature docs/feature/adapters/README.md

test("attempt.trace 读回 OpenAI Responses 的代表性证据", async () => {
  const queried = await queryOpenAiLiveEvidence(evidence);
  expect(queried.exitCode, queried.diagnostic()).toBe(0);
  const document = queried.attemptTrace();
  expect(document).toMatchObject({ operation: "attempt.trace" });
  const trace = JSON.stringify(document.trace);
  for (const marker of evidence.traceMarkers) expect(trace).toContain(marker);
});
