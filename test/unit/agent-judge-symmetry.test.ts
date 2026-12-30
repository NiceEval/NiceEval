import { Clock, Effect } from "effect";
import { describe, expect, test } from "vitest";
import {
  agentJudgeQuestion,
  defineJudgeAgent,
} from "../../packages/niceeval/src/assertions/agent-judge-definition.ts";
import type { AgentJudgeReviewStart } from "../../packages/niceeval/src/assertions/agent-judge-gateway.ts";
import { attachAssertionsAgentJudgeSandbox } from "../../packages/niceeval/src/assertions/runtime.ts";
import {
  createAssertFirstEvalContext,
  type AssertFirstTestContext,
} from "../../packages/niceeval/src/context/assert-first.ts";
import { defineAgent } from "../../packages/niceeval/src/define.ts";
import { defineScoreMatch, equals } from "../../packages/niceeval/src/assertions/match.ts";
import { sealAttemptAssertions } from "../../packages/niceeval/src/runner/assertions.ts";
import { InteractionRecorder } from "../../packages/niceeval/src/runner/interaction-log/recorder.ts";
import { createSensitiveTextRedactor } from "../../packages/niceeval/src/sandbox/redaction.ts";
import type { CommandResult, Sandbox } from "../../packages/niceeval/src/sandbox/types.ts";
import type { Turn, TurnInput } from "../../packages/niceeval/src/types.ts";

const assistant = (text: string): Turn["events"][number] => ({ type: "message", role: "assistant", text });

function makeMemorySandbox(): Sandbox {
  const exited: CommandResult = { stdout: "", stderr: "", exitCode: 0 };
  const background = async () => ({
    command: "noop",
    settled: false,
    wait: async () => exited,
    waitOrThrow: async () => exited as CommandResult & { exitCode: 0 },
    kill: async () => {},
  });
  return {
    workdir: "/work",
    sandboxId: "memory",
    otlpHost: null,
    runCommand: async () => exited,
    runShell: async () => exited,
    runCommandOrThrow: async () => exited as CommandResult & { exitCode: 0 },
    runShellOrThrow: async () => exited as CommandResult & { exitCode: 0 },
    startCommand: background,
    startShell: background,
    readText: async () => "",
    readBytes: async () => new Uint8Array(),
    writeText: async () => {},
    writeBytes: async () => {},
    pathExists: async () => false,
    upload: async () => {},
    uploadFile: async () => {},
    uploadDirectory: async () => {},
    downloadFile: async () => {},
    downloadDirectory: async () => {},
    stop: async () => {},
  };
}

function makeHarness() {
  const recorder = new InteractionRecorder();
  const abort = new AbortController();
  const sandbox = makeMemorySandbox();
  const agent = defineAgent({
    name: "agent-judge-symmetry-agent",
    send: async (input: TurnInput): Promise<Turn> => ({
      status: "completed",
      events: [assistant(`reply:${input.text}`)],
    }),
  });
  const created = createAssertFirstEvalContext({
    interactions: { recorder, baseDir: "/tmp" },
    onCleanup: () => {},
    agent,
    sandbox,
    flags: {},
    signal: abort.signal,
    log: () => {},
    resources: {} as never,
    judge: undefined,
    redactEvidenceText: createSensitiveTextRedactor(new Set()),
    requestEffect: (effect) =>
      Effect.runPromise(
        Effect.flatMap(Clock.Clock, (clock) =>
          Effect.provideService(effect, Clock.Clock, Object.create(clock, { sleep: { value: () => Effect.void } })),
        ),
      ),
    executeStop: (effect) => Effect.runPromise(effect),
    elapsedMs: () => 10,
    evaluationKind: "score",
  });
  const starts: AgentJudgeReviewStart[] = [];
  attachAssertionsAgentJudgeSandbox(created.state.assertions, sandbox, false, (review) => {
    starts.push(review);
    return () => {};
  });
  return {
    t: created.context as AssertFirstTestContext<"score">,
    state: created.state,
    starts,
  };
}

describe("Agent Judge API symmetry", () => {
  // @feature docs/feature/judge/library.md#agent-judge--在-sandbox-里自己取证再评分
  test("agentJudgeQuestion supports review.grade({ anchors }), two-arg grade, and rejects invalid arguments", () => {
    const mapAnchors = { 0: "Missing", 0.5: "Partial", 1: "Complete" };
    const arrayAnchors = [
      { measurement: 0, description: "None" },
      { measurement: 1, description: "Full" },
    ] as const;

    expect(agentJudgeQuestion("grade", { anchors: mapAnchors })).toEqual({
      kind: "grade",
      rubric: "Score the material against the supplied anchors.",
      anchors: [
        { measurement: 0, description: "Missing" },
        { measurement: 0.5, description: "Partial" },
        { measurement: 1, description: "Complete" },
      ],
    });

    expect(agentJudgeQuestion("grade", { anchors: arrayAnchors })).toEqual({
      kind: "grade",
      rubric: "Score the material against the supplied anchors.",
      anchors: [
        { measurement: 0, description: "None" },
        { measurement: 1, description: "Full" },
      ],
    });

    expect(agentJudgeQuestion("grade", "Coverage of edge cases.", { anchors: mapAnchors })).toEqual({
      kind: "grade",
      rubric: "Coverage of edge cases.",
      anchors: [
        { measurement: 0, description: "Missing" },
        { measurement: 0.5, description: "Partial" },
        { measurement: 1, description: "Complete" },
      ],
    });

    expect(agentJudgeQuestion("judge", "Duplicated checks are removed.")).toEqual({
      kind: "judge",
      rubric: "Duplicated checks are removed.",
    });

    // Invalid calls
    expect(() => agentJudgeQuestion("grade", "Missing anchors")).toThrow("Agent Judge grade requires anchors");
    expect(() => agentJudgeQuestion("grade", "   ", { anchors: arrayAnchors })).toThrow("Judge rubric must be non-empty");
    expect(() => agentJudgeQuestion("grade", undefined as never, { anchors: arrayAnchors })).toThrow(
      "Judge rubric must be non-empty",
    );
    expect(() => agentJudgeQuestion("grade", 123 as never, { anchors: arrayAnchors })).toThrow(
      "Judge rubric must be non-empty",
    );
    expect(() => agentJudgeQuestion("grade", { anchors: arrayAnchors }, { anchors: arrayAnchors })).toThrow(
      "Agent Judge grade(options) accepts one argument",
    );
    expect(() => agentJudgeQuestion("grade", {} as never)).toThrow("Agent Judge grade requires anchors");
    expect(() => agentJudgeQuestion("grade", null as never)).toThrow("Agent Judge question options must be an object");
    expect(() => agentJudgeQuestion("grade", [] as never)).toThrow("Agent Judge question options must be an object");
    expect(() =>
      agentJudgeQuestion("grade", { anchors: arrayAnchors, extra: true } as never),
    ).toThrow("unknown option extra");
    expect(() => agentJudgeQuestion("grade", { anchors: { 0: "Only zero" } })).toThrow(
      "Judge anchors must contain at least 2 entries",
    );
    const accessorOptions = {};
    Object.defineProperty(accessorOptions, "anchors", { get: () => arrayAnchors, enumerable: true });
    expect(() => agentJudgeQuestion("grade", accessorOptions as never)).toThrow("must be a data property");
    expect(() => agentJudgeQuestion("judge", "Criterion", { anchors: arrayAnchors })).toThrow(
      "Agent Judge judge accepts only a criterion",
    );
  });

  // @feature docs/feature/judge/library.md#agent-judge--在-sandbox-里自己取证再评分
  test("review.grade({ anchors }) and review.grade(prompt, { anchors }) register cleanly on JudgeAgentReview", async () => {
    const { t, state, starts } = makeHarness();
    const reviewer = defineJudgeAgent({ instructions: "Review carefully." });
    const review = reviewer(t);

    expect(Object.keys(review).toSorted()).toEqual(["grade", "judge"]);
    expect("chat" in review).toBe(false);
    expect(() => reviewer(t, { instructions: "extra" } as never)).toThrow(
      "JudgeAgent options.instructions is not supported; pass static instructions to defineJudgeAgent() and dynamic values via options.context",
    );
    expect(() => reviewer(t, { instructions: undefined } as never)).toThrow(
      "JudgeAgent options.instructions is not supported; pass static instructions to defineJudgeAgent() and dynamic values via options.context",
    );
    expect(() => reviewer(t, { extra: 1 } as never)).toThrow("JudgeAgent options has unknown property extra");

    review
      .grade({
        anchors: {
          0: "Not fixed",
          0.5: "Partially fixed",
          1: "Fully fixed",
        },
      })
      .score(10)
      .label("anchor-only");
    review
      .grade("Check error handling.", {
        anchors: [
          { measurement: 0, description: "Errors swallowed" },
          { measurement: 1, description: "Errors surfaced cleanly" },
        ],
      })
      .score(10)
      .label("prompt-and-anchors");

    expect(() => (review.grade as (...args: unknown[]) => unknown)("prompt")).toThrow(
      "Agent Judge grade requires anchors",
    );
    expect(() =>
      (review.grade as (...args: unknown[]) => unknown)("prompt", { anchors: { 0: "a", 1: "b" } }, "extra"),
    ).toThrow("Agent Judge grade accepts (prompt, { anchors }) or ({ anchors })");
    expect(() => (review.judge as (...args: unknown[]) => unknown)("criterion", { anchors: { 0: "a", 1: "b" } })).toThrow(
      "Agent Judge judge accepts only a criterion",
    );

    await Effect.runPromise(sealAttemptAssertions(state.assertions));
    expect(starts).toHaveLength(1);
    expect(starts[0]!.steps).toEqual([
      {
        kind: "grade",
        key: "0",
        message: "Score the material against the supplied anchors.",
        anchors: [
          { measurement: 0, description: "Not fixed" },
          { measurement: 0.5, description: "Partially fixed" },
          { measurement: 1, description: "Fully fixed" },
        ],
      },
      {
        kind: "grade",
        key: "1",
        message: "Check error handling.",
        anchors: [
          { measurement: 0, description: "Errors swallowed" },
          { measurement: 1, description: "Errors surfaced cleanly" },
        ],
      },
    ]);
  });

  // @feature docs/feature/judge/library.md#agent-judge--在-sandbox-里自己取证再评分
  test("reviewer(t), reviewer(session), and reviewer(turn) attach symmetric conversation context", async () => {
    const { t, state, starts } = makeHarness();
    const reviewer = defineJudgeAgent({ instructions: "Inspect conversation and workspace." });

    // Before any turns: t and empty session do not inject empty conversation objects
    reviewer(t).judge("root-before-send-no-context").score(1);
    reviewer(t, { context: { seed: "only-context" } }).judge("root-before-send-with-context").score(1);

    const secondary = t.newSession();
    reviewer(secondary).judge("empty-session-no-context").score(1);
    reviewer(secondary, { context: { note: "before-session-turns" } }).judge("empty-session-with-context").score(1);

    // Secondary session gets a turn while primary still has 0 turns
    const secondaryTurn = await secondary.send("secondary-q1");
    reviewer(t).judge("root-still-empty-after-secondary").score(1);
    reviewer(secondaryTurn).judge("secondary-turn-only").score(1);
    reviewer(secondary).judge("secondary-session-one-turn").score(1);

    // Primary session gets two turns
    const turn1 = await t.send("primary-q1");
    const turn2 = await t.send("primary-q2");

    reviewer(turn1).judge("turn-no-context").score(1);
    reviewer(turn2, { context: { check: "t2" } }).judge("turn-with-context").score(1);
    reviewer(t).judge("root-two-turns").score(1);
    reviewer(t, { context: { focus: "all" } }).judge("root-two-turns-with-context").score(1);

    await secondary.send("secondary-q2");
    reviewer(secondary, { context: { focus: "sec" } }).judge("secondary-session-two-turns-with-context").score(1);

    await Effect.runPromise(sealAttemptAssertions(state.assertions));
    const materials = starts.map((s) => JSON.parse(s.material));

    expect(materials).toEqual([
      // root before send
      {},
      { seed: "only-context" },
      // empty secondary session
      {},
      { note: "before-session-turns" },
      // root still 0 turns even after secondary sent a message
      {},
      // secondary turn
      { input: "secondary-q1", reply: "reply:secondary-q1" },
      // secondary session with 1 turn
      {
        conversation: [{ input: "secondary-q1", reply: "reply:secondary-q1" }],
        reply: "reply:secondary-q1",
      },
      // primary turn 1 without context
      { input: "primary-q1", reply: "reply:primary-q1" },
      // primary turn 2 with context
      { input: "primary-q2", reply: "reply:primary-q2", context: { check: "t2" } },
      // root with 2 primary turns
      {
        conversation: [
          { input: "primary-q1", reply: "reply:primary-q1" },
          { input: "primary-q2", reply: "reply:primary-q2" },
        ],
        reply: "reply:primary-q2",
      },
      // root with 2 primary turns + context
      {
        conversation: [
          { input: "primary-q1", reply: "reply:primary-q1" },
          { input: "primary-q2", reply: "reply:primary-q2" },
        ],
        reply: "reply:primary-q2",
        context: { focus: "all" },
      },
      // secondary session with 2 turns + context
      {
        conversation: [
          { input: "secondary-q1", reply: "reply:secondary-q1" },
          { input: "secondary-q2", reply: "reply:secondary-q2" },
        ],
        reply: "reply:secondary-q2",
        context: { focus: "sec" },
      },
    ]);
  });

  // @feature docs/feature/assertions/library/README.md
  test("t.check() rejects boolean array subjects passed to ScoreMatch while allowing BooleanMatch and non-boolean arrays", () => {
    const { t } = makeHarness();
    const ratioMatch = defineScoreMatch<readonly boolean[]>({
      name: "ratio",
      score: (checks) => checks.filter(Boolean).length / checks.length,
    });
    const anyScore = defineScoreMatch<unknown>({
      name: "any-score",
      score: () => 1,
    });

    expect(() => t.check([true, false], ratioMatch)).toThrow(
      new TypeError(
        "ScoreMatch subject cannot be a boolean array; register each invariant as its own t.check(observedValue, matcher).score(points) so failures remain attributable",
      ),
    );
    expect(() => t.check([true], ratioMatch)).toThrow("ScoreMatch subject cannot be a boolean array");
    expect(() => t.check([true, false], equals([true, false])).score(1)).not.toThrow();
    expect(() => t.check([], anyScore).score(1)).not.toThrow();
    expect(() => t.check([1, 2], anyScore).score(1)).not.toThrow();
    expect(() => t.check([true, "label"], anyScore).score(1)).not.toThrow();
  });
});
