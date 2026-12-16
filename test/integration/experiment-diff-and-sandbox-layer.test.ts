import { describe, expect, test } from "vitest";
import { defineExperiment, defineSimulatedUser } from "niceeval";
import { bindSimulatedUser } from "../../packages/niceeval/src/simulated-user/binding.ts";
import { codexAgent } from "niceeval/adapter";
import { command, sandboxLayer, sandboxRequirements, writeText } from "niceeval/sandbox";
import { sandboxLayerStateOf } from "../../packages/niceeval/src/sandbox/layer.ts";
import {
  configDeltas,
  counterfactualConfigIdentity,
  type ConfigIdentity,
} from "../../packages/niceeval/src/runner/config-identity.ts";

describe("sandboxLayer variadic shorthand and Experiment default diff", () => {
  test("sandboxLayer(...actions) and variadic before() match chained before() order", () => {
    const first = writeText({ id: "first", path: "a.txt", text: "1" });
    const second = command("echo", ["ok"], { id: "second" });

    const direct = sandboxLayer(first, second);
    const variadic = sandboxLayer().before(first, second);
    const chained = sandboxLayer().before(first).before(second);

    expect(sandboxLayerStateOf(direct).before).toEqual(sandboxLayerStateOf(chained).before);
    expect(sandboxLayerStateOf(variadic).before).toEqual(sandboxLayerStateOf(chained).before);
    expect(sandboxLayerStateOf(sandboxLayer()).before).toEqual([]);
    expect(sandboxLayerStateOf(sandboxRequirements()).requirements).toEqual([]);
  });

  test("defineExperiment normalizes diff and omits empty diff from identity", () => {
    const withDiff = defineExperiment({
      adapter: codexAgent(),
      diff: { ignore: [".niceeval/**"], include: [".niceeval/keep.txt"] },
    });
    expect(withDiff.diff).toEqual({
      ignore: [".niceeval/**"],
      include: [".niceeval/keep.txt"],
    });

    const emptyDiff = defineExperiment({
      adapter: codexAgent(),
      diff: { ignore: [], include: [] },
    });
    expect(emptyDiff.diff).toBeUndefined();

    expect(() =>
      defineExperiment({
        diff: { ignore: [".niceeval/**"] },
      }),
    ).toThrow(/do not support sandbox, sandboxReuse, sandboxCache, or diff/u);
  });

  test("config identity tracks experiment.diff deltas and supports explicit acceptance", () => {
    const base: ConfigIdentity = {
      adapter: null,
      model: { _tag: "Omitted" },
      reasoningEffort: { _tag: "Omitted" },
      flags: {},
      plugins: [],
      sandboxReuse: false,
      sandboxLayer: {},
      judgeRuntime: { _tag: "Unconfigured" },
      agentInstalls: [],
    };
    const withIgnore: ConfigIdentity = {
      ...base,
      diff: { include: [], ignore: [".niceeval/**"] },
    };

    const deltas = configDeltas(base, withIgnore);
    expect(deltas.map((d) => d.selector)).toEqual(["config:diff.ignore", "config:diff.include"]);

    const rolledBack = counterfactualConfigIdentity(
      withIgnore,
      base,
      new Set(["config:diff.include", "config:diff.ignore"]),
    );
    expect(rolledBack.diff).toBeUndefined();
  });

  test("defineSimulatedUser string shorthand and replyWhileWaiting loop", async () => {
    expect(defineSimulatedUser("Answer concisely.")).toEqual({ instructions: "Answer concisely." });
    expect(defineSimulatedUser("Answer concisely.", { timeoutMs: 5_000 })).toEqual({
      instructions: "Answer concisely.",
      timeoutMs: 5_000,
    });

    let turnIndex = 0;
    const makeTurn = (status: "waiting" | "completed") =>
      ({
        status,
        reply: `turn-${turnIndex}`,
        inputRequests:
          status === "waiting"
            ? [{ id: `req-${turnIndex}`, action: "ask", prompt: "Date?" }]
            : [],
      }) as unknown as import("../../packages/niceeval/src/context/types.ts").TurnHandle<"score">;

    let current = makeTurn("waiting");
    const user = bindSimulatedUser(
      "Always say Tuesday.",
      undefined,
      {
        assertCurrent: () => ({ sessionId: "s1", turnId: `t-${turnIndex}` }),
        acquire: () => () => {},
        async drive() {
          turnIndex += 1;
          current = makeTurn(turnIndex < 2 ? "waiting" : "completed");
          return current;
        },
      },
      {
        signal: new AbortController().signal,
        assertOpen: () => {},
        now: () => 0,
        deadlineAt: undefined,
        createConversation: () => ({
          async generate({ submit }) {
            submit({ answers: [{ requestId: `req-${turnIndex}`, text: "Tuesday" }] });
          },
          async close() {},
          async snapshot() {
            return "[]";
          },
        }),
        latchFailure: () => {},
        capture: async () => {},
        onClose: () => {},
      },
    );

    const seen: number[] = [];
    const finalTurn = await user.replyWhileWaiting(current, {
      maxReplies: 4,
      onTurn: (_turn, count) => {
        seen.push(count);
      },
    });
    expect(finalTurn.status).toBe("completed");
    expect(user.replyCount).toBe(2);
    expect(seen).toEqual([1, 2]);
  });
});
