import { rm } from "node:fs/promises";
import { beforeAll, expect, test } from "vitest";
import {
  HOST_SANDBOX_SOURCE,
  OpenAIProvider,
  chatToolResponse,
  createJudgeProject,
  planAndRunExperiment,
  readAssertionsList,
  startHttpServer,
} from "./fixtures/judge-harness/harness.ts";

type WireRequest = {
  readonly model: string;
  readonly reasoning_effort?: string;
  readonly stream?: boolean;
  readonly messages: readonly { readonly role: string; readonly content: unknown }[];
};

const textOf = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content
          .map((part) => (typeof part === "object" && part !== null && "text" in part ? String(part.text) : ""))
          .join("")
      : "";

let requests: WireRequest[] = [];
let assertionDecisions: (string | undefined)[] = [];

beforeAll(async () => {
  const captured: WireRequest[] = [];
  const server = await startHttpServer((_req, body, res) => {
    const payload = JSON.parse(body) as WireRequest;
    captured.push(payload);
    const usage = { prompt_tokens: 80, completion_tokens: 12, total_tokens: 92 };
    if (!payload.stream) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        chatToolResponse("record_score_match", { choice: "satisfied", rationale: "Fixture ok" }, payload.model, usage),
      );
      return;
    }
    const simulated = JSON.stringify(payload.messages).includes("Fixture simulated user.");
    const lastUser = [...payload.messages].reverse().find((message) => message.role === "user");
    const isGrade = textOf(lastUser?.content).includes('"kind":"grade"');
    const response = JSON.parse(
      chatToolResponse(
        simulated ? "reply_to_agent" : "submit_evaluation",
        simulated
          ? { message: "Fixture user reply" }
          : isGrade
            ? {
                measurement: 0.75,
                rationale: "Fixture grade",
                evidence: [{ kind: "observation", ref: "material", note: "Checked" }],
              }
            : {
                satisfied: true,
                rationale: "Fixture judge",
                evidence: [{ kind: "observation", ref: "material", note: "Checked" }],
              },
        payload.model,
        usage,
      ),
    );
    const choice = response.choices[0];
    const tool = { ...choice.message.tool_calls[0], index: 0, id: `tool-${captured.length}` };
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end(
      [
        "data: " +
          JSON.stringify({
            ...response,
            id: `completion-${captured.length}`,
            object: "chat.completion.chunk",
            choices: [{ index: 0, delta: { role: "assistant", tool_calls: [tool] }, finish_reason: "tool_calls" }],
          }),
        "data: [DONE]",
        "",
      ].join("\n\n"),
    );
  });

  let cwd: string | undefined;
  try {
    cwd = await createJudgeProject("niceeval-judge-reasoning-", {
      sandbox: HOST_SANDBOX_SOURCE,
      agent: `
        import { completeEvidenceCoverage, defineSandboxAgent } from "niceeval/adapter";
        import { shell } from "niceeval/sandbox";
        export default defineSandboxAgent({
          name: "reasoning-agent",
          evidenceCoverage: completeEvidenceCoverage,
          install: { identity: { agent: "reasoning-agent", version: "1", revision: "1" }, probe: shell("true") },
          send: async () => ({ status: "completed", events: [{ type: "message", role: "assistant", text: "Fixture answer" }] }),
        });
      `,
      evals: {
        "reasoning.eval.ts": `
          import { defineScoreEval, defineUser } from "niceeval";
          import { defineJudge, defineJudgeAgent } from "niceeval/expect";
          export default defineScoreEval({ async test(t) {
            const turn = await t.send("Begin");
            await t.user(defineUser({ instructions: "Fixture simulated user." })).reply(turn);
            t.check(turn.reply, defineJudge({ rubric: "ordinary-rubric" })).score(1);
            const review = defineJudgeAgent({})(t);
            review.grade("first-agent-rubric", { anchors: { 0: "Bad", 1: "Good" } }).score(4);
            review.judge("second-agent-rubric").score(1);
          } });
        `,
      },
      experiments: {
        "reasoning.ts": `
          import { defineExperiment } from "niceeval";
          import adapter from "../agent.ts";
          import sandbox from "../sandbox.ts";
          export default defineExperiment({ adapter, sandbox, evals: ["reasoning"], attempts: 1 });
        `,
      },
    });
    const result = await planAndRunExperiment(cwd, "reasoning", {
      config: {
        maxConcurrency: 1,
        judgeProvider: OpenAIProvider({
          model: "custom-reasoning-model",
          contextWindow: 128_000,
          reasoningEffort: "low",
          baseUrl: server.baseUrl,
          apiKey: "test-key",
        }),
      },
      rerun: "all",
    });
    requests = captured;
    const locator =
      result.run?.slots[0]?.publication.state === "published" ? result.run.slots[0].publication.attemptLocator : undefined;
    if (locator === undefined) throw new Error("Expected published attempt locator");
    const assertions = await readAssertionsList(cwd, locator);
    assertionDecisions = assertions.map(({ entry }) => ("decision" in entry ? entry.decision.result : undefined));
  } finally {
    await server.close();
    if (cwd !== undefined) await rm(cwd, { recursive: true, force: true });
  }
}, 30_000);

// @feature docs/feature/judge/library.md#工厂与类型
test("reasoningEffort is sent to ordinary Judge, simulated user, and Agent Judge", () => {
  expect(requests).toHaveLength(4);
  expect(requests.map((request) => request.reasoning_effort)).toEqual(["low", "low", "low", "low"]);
  expect(assertionDecisions).toEqual(["matched", "matched", "matched"]);
});

// @feature docs/feature/judge/library.md#agent-judge--在-sandbox-里自己取证再评分
test("multi-question Agent Judge attaches reviewPlan only to the first question", () => {
  const agentRequests = requests.filter(
    (request) => request.stream === true && !JSON.stringify(request.messages).includes("Fixture simulated user."),
  );
  expect(agentRequests).toHaveLength(2);
  const firstStepUser = textOf(agentRequests[0]!.messages.at(-1)?.content);
  const secondStepUser = textOf(agentRequests[1]!.messages.at(-1)?.content);
  expect(firstStepUser).toContain('"reviewPlan"');
  expect(firstStepUser).toContain("second-agent-rubric");
  expect(secondStepUser).not.toContain('"reviewPlan"');
});
