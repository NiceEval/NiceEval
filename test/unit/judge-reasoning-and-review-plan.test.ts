import { describe, expect, test } from "vitest";
import { stepPrompt } from "../../packages/niceeval/src/assertions/agent-judge-gateway.ts";
import {
  JUDGE_REASONING_EFFORTS,
  OpenAIProvider,
  OpenRouterProvider,
  TypesafeProvider,
  VercelProvider,
  resolveJudgeProvider,
} from "../../packages/niceeval/src/judge/provider.ts";
import {
  judgeConfigFromPaths,
  judgeConfigIdentity,
  replyModelIdentity,
} from "../../packages/niceeval/src/runner/config-identity.ts";
import { sameJudgeModel } from "../../packages/niceeval/src/runner/regrade/judge-only.ts";

describe("Judge Provider reasoningEffort and Agent Judge reviewPlan", () => {
  // @feature docs/feature/judge/library.md#工厂与类型
  test("chat providers validate and carry reasoningEffort while preserving omitted identity", () => {
    for (const effort of JUDGE_REASONING_EFFORTS) {
      const openai = resolveJudgeProvider(OpenAIProvider({ model: "gpt-5.4", reasoningEffort: effort }));
      const vercel = resolveJudgeProvider(VercelProvider({ model: "openai/gpt-5.4", reasoningEffort: effort }));
      const openrouter = resolveJudgeProvider(OpenRouterProvider({ model: "openai/gpt-5.4", reasoningEffort: effort }));
      expect(openai.reasoningEffort).toBe(effort);
      expect(vercel.reasoningEffort).toBe(effort);
      expect(openrouter.reasoningEffort).toBe(effort);
    }

    const omitted = resolveJudgeProvider(OpenAIProvider({ model: "gpt-5.4" }));
    expect("reasoningEffort" in omitted).toBe(false);
    const omittedIdentity = judgeConfigIdentity(omitted);
    expect(omittedIdentity._tag).toBe("Configured");
    if (omittedIdentity._tag === "Configured") {
      expect("reasoningEffort" in omittedIdentity).toBe(false);
    }

    const low = resolveJudgeProvider(OpenAIProvider({ model: "gpt-5.4", reasoningEffort: "low" }));
    const high = resolveJudgeProvider(OpenAIProvider({ model: "gpt-5.4", reasoningEffort: "high" }));
    const lowIdentity = judgeConfigIdentity(low);
    const highIdentity = judgeConfigIdentity(high);
    expect(lowIdentity._tag === "Configured" && lowIdentity.reasoningEffort).toBe("low");
    expect(sameJudgeModel(omittedIdentity, lowIdentity)).toBe(false);
    expect(sameJudgeModel(lowIdentity, highIdentity)).toBe(false);
    expect(sameJudgeModel(lowIdentity, lowIdentity)).toBe(true);
    expect(replyModelIdentity(lowIdentity)).toMatchObject({ reasoningEffort: "low" });
    expect(
      judgeConfigFromPaths({
        "judgeRuntime.provider": "openai",
        "judgeRuntime.model": "gpt-5.4",
        "judgeRuntime.reasoningEffort": "low",
      }),
    ).toMatchObject({ _tag: "Configured", reasoningEffort: "low" });

    expect(() =>
      OpenAIProvider({ model: "gpt-5.4", reasoningEffort: "ultra" as never }),
    ).toThrow(/reasoningEffort must be one of/);
    expect(() =>
      TypesafeProvider({ model: "system-one", reasoningEffort: "low" } as never),
    ).toThrow(/unknown option/i);
  });

  // @feature docs/feature/judge/library.md#agent-judge--在-sandbox-里自己取证再评分
  test("stepPrompt attaches reviewPlan.upcomingQuestions only to the first question of a multi-question review", () => {
    const first = {
      kind: "grade" as const,
      key: "0",
      message: "Check schema modeling.",
      anchors: [
        { measurement: 0, description: "Bad" },
        { measurement: 1, description: "Good" },
      ],
    };
    const second = {
      kind: "judge" as const,
      key: "1",
      message: "Check links.",
    };

    const single = JSON.parse(stepPrompt(first, [first])) as Record<string, unknown>;
    expect("reviewPlan" in single).toBe(false);

    const multiFirst = JSON.parse(stepPrompt(first, [first, second])) as {
      kind: string;
      message: string;
      reviewPlan?: { note: string; upcomingQuestions: readonly { kind: string; message: string }[] };
    };
    expect(multiFirst.kind).toBe("grade");
    expect(multiFirst.message).toBe("Check schema modeling.");
    expect(multiFirst.reviewPlan?.upcomingQuestions).toEqual([{ kind: "judge", message: "Check links." }]);

    const multiSecond = JSON.parse(stepPrompt(second, [first, second])) as Record<string, unknown>;
    expect("reviewPlan" in multiSecond).toBe(false);
  });
});
