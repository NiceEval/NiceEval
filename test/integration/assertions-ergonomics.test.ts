import { rm } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
  defineJudge,
  createJudgeProject,
  defineGrade,
  narrowInspectionSuccess,
  planAndRunExperiment,
  readAssertionsList,
  showJsonDocuments,
  startModelEmulator,
} from "./fixtures/judge-harness/harness.ts";

describe("Assertion ergonomics: require, judge string shorthand, calledTool options, and removed redundant methods", () => {
  let server: Awaited<ReturnType<typeof startModelEmulator>>;
  let projectDir: string;
  let runId: string;

  beforeAll(async () => {
    const scoreReply = [
      {
        type: "tool_call" as const,
        name: "record_score_match",
        arguments: { measurement: 0.75, rationale: "Continuous score 0.75." },
      },
    ];
    const classifyReply = [
      {
        type: "tool_call" as const,
        name: "record_score_match",
        arguments: { choice: "satisfied", rationale: "Binary satisfied." },
      },
    ];
    server = await startModelEmulator([
      {
        id: "turn-scoped-grade",
        match: { model: "mock-judge", tool: "record_score_match" },
        times: 1,
        reply: scoreReply,
      },
      {
        id: "turn-scoped-judge-with-context",
        match: { model: "mock-judge", tool: "record_score_match", textContains: '"topic":"flights"' },
        times: 1,
        reply: classifyReply,
      },
      {
        id: "root-scoped-grade",
        match: { model: "mock-judge", tool: "record_score_match" },
        times: 1,
        reply: scoreReply,
      },
      {
        id: "grade-continuous-string",
        match: {
          model: "mock-judge",
          tool: "record_score_match",
          textContains: '{"material":{"reply":"ALL_GOOD: flights"}}',
        },
        times: 1,
        reply: scoreReply,
      },
      {
        id: "judge-binary-string",
        match: {
          model: "mock-judge",
          tool: "record_score_match",
          textContains: '{"material":{"reply":"ALL_GOOD: flights"}}',
        },
        times: 1,
        reply: classifyReply,
      },
      {
        id: "binary-judge-string",
        match: {
          model: "mock-judge",
          tool: "record_score_match",
          textContains: '{"material":{"reply":"ALL_GOOD: flights"}}',
        },
        times: 1,
        reply: classifyReply,
      },
    ]);

    process.env.NICEEVAL_ERGONOMICS_KEY = "test-key";
    projectDir = await createJudgeProject("niceeval-ergonomics-", {
      config: `
        import { defineConfig } from "niceeval";
        import { OpenAIProvider } from "niceeval/judge";
        export default defineConfig({
          judgeProvider: OpenAIProvider({
            model: "mock-judge",
            baseUrl: ${JSON.stringify(server.baseUrl)},
            apiKeyEnv: "NICEEVAL_ERGONOMICS_KEY",
            maxConcurrency: 1,
          }),
        });
      `,
      agent: `
        import { completeEvidenceCoverage, defineAgent } from "niceeval/adapter";
        export const toolAgent = defineAgent({
          name: "ergonomics-agent",
          evidenceCoverage: completeEvidenceCoverage,
          async send(input) {
            if (input.text === "FAIL_TURN") {
              return { status: "failed", events: [{ type: "message", role: "assistant", text: "broken" }] };
            }
            return {
              status: "completed",
              events: [
                {
                  type: "operation.started",
                  operationId: "op-1",
                  operation: { kind: "tool", name: "search", input: { q: input.text } },
                },
                {
                  type: "operation.finished",
                  operationId: "op-1",
                  kind: "tool",
                  output: { hits: 2 },
                  status: "completed",
                },
                { type: "message", role: "assistant", text: "ALL_GOOD: " + input.text },
              ],
            };
          },
        });
      `,
      evals: {
        "require-pass.eval.ts": `
          import { defineScoreEval } from "niceeval";
          import { and, defineJudge, equals, every, jsonMatch, jsonMentionsAnyPath, nonEmpty } from "niceeval/expect";
          export default defineScoreEval({
            async test(t) {
              const turn = await t.send("flights");
              const reply = await t.require(turn.reply, equals("ALL_GOOD: flights")).label("exact reply");
              t.check([reply], and(nonEmpty(), every(equals("ALL_GOOD: flights")))).score(2).label("all good");
              turn.calledTool("search", { input: jsonMatch({ q: "flights" }), status: "completed" }).score(2).label("search called");
              turn.calledTool({ input: jsonMatch({ q: "flights" }) }).gate().label("any tool with input options");
              turn.notCalledTool("charge_card", { status: "completed" }).gate().score(1).label("no charge");
              turn.notCalledTool({ input: jsonMentionsAnyPath([".niceeval"]) }).gate().label("no private path via options");
              t.check({ cmd: "rg -g '!.niceeval/**' flights" }, jsonMentionsAnyPath([".niceeval"])).gate().label("shell exclusion text still mentions path");
              t.check({ cmd: "cat .niceeval/record-4.sqlite" }, jsonMentionsAnyPath([".niceeval"])).gate().label("direct path matched");
              turn.grade("Reply thoroughly explains the result.").score(4).label("turn scoped grade");
              turn.judge("Reply matches extra context.", { context: { topic: "flights" } }).score(2).label("turn scoped judge with context");
              t.grade("Overall conversation succeeded.").score(4).label("root scoped grade");
              t.grade({ reply: turn.reply }, "Reply thoroughly explains the result.").score(4).label("grade continuous string");
              t.judge({ reply: turn.reply }, "Reply contains ALL_GOOD.").score(3).label("judge binary string");
              t.check({ reply: turn.reply }, defineJudge("Reply contains ALL_GOOD.")).score(2).label("defineJudge string");

              // Verify removed redundant context methods are absent
              const removedKeys = ["maxToolCalls", "factuality", "faithfulness", "instructionFollowing", "pairwisePreference"];
              const absent = removedKeys.every((k) => !(k in t) && !(k in turn));
              t.check(absent, equals(true)).gate().label("removed methods absent");
            },
          });
        `,
        "require-stop.eval.ts": `
          import { defineScoreEval } from "niceeval";
          import { equals } from "niceeval/expect";
          export default defineScoreEval({
            async test(t) {
              await t.require("actual", equals("expected")).label("must match");
              t.check(true, equals(true)).score(5).label("should not run after stop");
            },
          });
        `,
        "handle-require-stop.eval.ts": `
          import { defineScoreEval } from "niceeval";
          import { equals } from "niceeval/expect";
          export default defineScoreEval({
            async test(t) {
              await t.check("actual", equals("expected")).score(3).label("handle require").require();
              t.check(true, equals(true)).score(5).label("should not run after handle require");
            },
          });
        `,
        "send-auto-stop.eval.ts": `
          import { defineScoreEval } from "niceeval";
          import { equals } from "niceeval/expect";
          export default defineScoreEval({
            async test(t) {
              await t.send("FAIL_TURN");
              t.check(true, equals(true)).score(5).label("should not run after failed send");
            },
          });
        `,
        "send-allow-failed.eval.ts": `
          import { defineScoreEval } from "niceeval";
          import { equals } from "niceeval/expect";
          export default defineScoreEval({
            async test(t) {
              const turn = await t.send("FAIL_TURN", { allowFailed: true });
              t.check(turn.status, equals("failed")).score(2).label("observed failed turn");
            },
          });
        `,
      },
      experiments: {
        "ergonomics.ts": `
          import { defineExperiment } from "niceeval";
          import { OpenAIProvider } from "niceeval/judge";
          import { toolAgent } from "../agent.ts";
          export default defineExperiment({
            adapter: toolAgent,
            evals: ["require-pass", "require-stop", "handle-require-stop", "send-auto-stop", "send-allow-failed"],
            judge: OpenAIProvider({
              model: "mock-judge",
              baseUrl: ${JSON.stringify(server.baseUrl)},
              apiKeyEnv: "NICEEVAL_ERGONOMICS_KEY",
              maxConcurrency: 1,
            }),
          });
        `,
      },
    });
    const { status, run } = await planAndRunExperiment(projectDir, "ergonomics");
    if (status !== "ready" || !run) throw new Error(`Expected ready run, got ${status}`);
    runId = run.runId;
  }, 30_000);

  afterAll(async () => {
    delete process.env.NICEEVAL_ERGONOMICS_KEY;
    await server?.close();
    if (projectDir) await rm(projectDir, { recursive: true, force: true });
  });

  // @feature docs/feature/assertions/README.md#registration-and-stop
  test("require gates and stops on failure, judge accepts rubric strings, and calledTool accepts options", async () => {
    expect(() => defineGrade("continuous rubric")).not.toThrow();
    expect(() => defineJudge("valid rubric")).not.toThrow();
    expect(() => defineJudge("valid rubric", { maxCalls: 1 })).not.toThrow();

    const [runDoc] = await showJsonDocuments(projectDir, [`run:${runId}`]);
    const narrowed = narrowInspectionSuccess(runDoc!, "run.get");
    if (!narrowed.success) throw new Error(narrowed.reason);
    const planned = narrowed.value.run.plannedAttempts;
    const passPlanned = planned.find((a) => a.evalId === "require-pass");
    const stopPlanned = planned.find((a) => a.evalId === "require-stop");
    if (passPlanned?.publication.state !== "published" || stopPlanned?.publication.state !== "published") {
      throw new Error(`Expected published attempts, got ${JSON.stringify(planned)}`);
    }
    const [passDoc] = await showJsonDocuments(projectDir, [passPlanned.publication.attemptLocator]);
    const [stopDoc] = await showJsonDocuments(projectDir, [stopPlanned.publication.attemptLocator]);
    const passOverview = narrowInspectionSuccess(passDoc!, "attempt.get");
    const stopOverview = narrowInspectionSuccess(stopDoc!, "attempt.get");
    if (!passOverview.success || !stopOverview.success) throw new Error("Expected attempt.get overview");
    expect(passOverview.value.attempt.verdict, JSON.stringify(passOverview.value.attempt)).toBe("scored");
    expect(stopOverview.value.attempt.verdict).toBe("scored");
    expect(stopOverview.value.attempt.score).toMatchObject({
      state: "complete",
      earned: 0,
      zeroedByGate: true,
    });

    const passEntries = await readAssertionsList(projectDir, passPlanned.publication.attemptLocator);
    const passByLabel = new Map(passEntries.map((e) => [e.display.label, e] as const));
    expect(passByLabel.get("exact reply")?.entry.decision.result).toBe("matched");
    expect(passByLabel.get("all good")?.entry.decision.result).toBe("matched");
    expect(passByLabel.get("search called")?.entry.decision.result).toBe("matched");
    expect(passByLabel.get("any tool with input options")?.entry.decision.result).toBe("matched");
    expect(passByLabel.get("no charge")?.entry.decision.result).toBe("matched");
    expect(passByLabel.get("no private path via options")?.entry.decision.result).toBe("matched");
    expect(passByLabel.get("shell exclusion text still mentions path")?.entry.decision.result).toBe("matched");
    expect(passByLabel.get("direct path matched")?.entry.decision.result).toBe("matched");
    expect(passByLabel.get("turn scoped grade")?.entry.contribution).toEqual({ state: "earned", points: 4, earned: 3 });
    expect(passByLabel.get("turn scoped judge with context")?.entry.contribution).toEqual({
      state: "earned",
      points: 2,
      earned: 2,
    });
    expect(passByLabel.get("root scoped grade")?.entry.contribution).toEqual({ state: "earned", points: 4, earned: 3 });
    expect(passByLabel.get("grade continuous string")?.entry.decision.result).toBe("matched");
    expect(passByLabel.get("grade continuous string")?.entry.contribution).toEqual({ state: "earned", points: 4, earned: 3 });
    expect(passByLabel.get("judge binary string")?.entry.decision.result).toBe("matched");
    expect(passByLabel.get("judge binary string")?.entry.contribution).toEqual({ state: "earned", points: 3, earned: 3 });
    expect(passByLabel.get("defineJudge string")?.entry.decision.result).toBe("matched");
    expect(passByLabel.get("defineJudge string")?.entry.contribution).toEqual({ state: "earned", points: 2, earned: 2 });
    expect(passByLabel.get("removed methods absent")?.entry.decision.result).toBe("matched");

    const stopEntries = await readAssertionsList(projectDir, stopPlanned.publication.attemptLocator);
    const stopLabels = stopEntries.map((e) => e.display.label);
    expect(stopLabels).toContain("must match");
    expect(stopLabels).not.toContain("should not run after stop");

    const byEval = new Map<string, (typeof planned)[number]>(planned.map((a) => [String(a.evalId), a] as const));
    const handleStop = byEval.get("handle-require-stop");
    const sendStop = byEval.get("send-auto-stop");
    const sendAllow = byEval.get("send-allow-failed");
    if (
      handleStop?.publication.state !== "published" ||
      sendStop?.publication.state !== "published" ||
      sendAllow?.publication.state !== "published"
    ) {
      throw new Error(`Expected published attempts, got ${JSON.stringify(planned)}`);
    }
    const [[handleStopDoc], [sendStopDoc], [sendAllowDoc]] = await Promise.all([
      showJsonDocuments(projectDir, [handleStop.publication.attemptLocator]),
      showJsonDocuments(projectDir, [sendStop.publication.attemptLocator]),
      showJsonDocuments(projectDir, [sendAllow.publication.attemptLocator]),
    ]);
    expect(narrowInspectionSuccess(handleStopDoc!, "attempt.get")).toMatchObject({
      success: true,
      value: { attempt: { verdict: "scored", score: { state: "complete", earned: 0, zeroedByGate: true } } },
    });
    expect(narrowInspectionSuccess(sendStopDoc!, "attempt.get")).toMatchObject({
      success: true,
      value: { attempt: { verdict: "scored", score: { state: "complete", earned: 0, zeroedByGate: true } } },
    });
    expect(narrowInspectionSuccess(sendAllowDoc!, "attempt.get")).toMatchObject({
      success: true,
      value: { attempt: { verdict: "scored", score: { state: "complete", earned: 2, zeroedByGate: false } } },
    });
    const handleStopLabels = (await readAssertionsList(projectDir, handleStop.publication.attemptLocator)).map(
      (e) => e.display.label,
    );
    expect(handleStopLabels).toContain("handle require");
    expect(handleStopLabels).not.toContain("should not run after handle require");
    const sendStopLabels = (await readAssertionsList(projectDir, sendStop.publication.attemptLocator)).map(
      (e) => e.display.label,
    );
    expect(sendStopLabels).not.toContain("should not run after failed send");
    const sendAllowEntries = await readAssertionsList(projectDir, sendAllow.publication.attemptLocator);
    expect(sendAllowEntries.find((e) => e.display.label === "observed failed turn")?.entry.decision.result).toBe(
      "matched",
    );
  });
});
