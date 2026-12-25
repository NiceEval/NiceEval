import { only } from "@niceeval/testkit";
import { createEmulator } from "emulate";
import { decodeExpPlanDocument } from "niceeval/experiment";
import { expect, test } from "vitest";
import { runnerE2E } from "./context.ts";

interface EmulateCallRecord {
  readonly model: string;
}

async function fetchEmulatorCalls(emulatorUrl: string): Promise<readonly EmulateCallRecord[]> {
  const response = await fetch(`${emulatorUrl}/_ai/calls`);
  if (!response.ok) throw new Error(`Cannot read emulate calls: HTTP ${response.status}`);
  const payload: unknown = await response.json();
  if (!Array.isArray(payload)) throw new Error("Expected array from /_ai/calls");
  return payload as readonly EmulateCallRecord[];
}

// @feature docs/feature/experiments/README.md
test.concurrent("Judge 模型不变时沿用，修改 Eval 模型后重新评价", async () => {
  const emulator = await createEmulator({
    service: "ai",
    port: 0,
    seed: {
      ai: {
        strict: true,
        rules: [
          {
            id: "judge-reuse-score",
            match: { format: "openai-chat", tool: "record_score_match" },
            reply: [
              {
                type: "tool_call",
                name: "record_score_match",
                arguments: { measurement: 1, rationale: "The fixture value is 42." },
              },
            ],
          },
        ],
      },
    },
  });
  try {
    await runnerE2E.case("judge-reuse", async ({ commands: { niceeval } }) => {
      const env = {
        ...process.env,
        NICEEVAL_E2E_ADAPTER_REVISION: "1",
        NICEEVAL_E2E_REUSE_JUDGE_URL: `${emulator.url}/v1`,
        NICEEVAL_E2E_REUSE_JUDGE_KEY: "reuse-fixture-key",
        NICEEVAL_E2E_REUSE_JUDGE_MODEL: "first-model",
      };
      const first = await niceeval.run(["exp", "judge-reuse", "--json"], { env });
      expect(first.exitCode, first.diagnostic()).toBe(0);
      const original = only(first.expEvalEvents(), () => true, first.diagnostic());
      expect(original.verdict).toBe("passed");
      const stable = await niceeval.run(["exp", "judge-reuse", "--dry", "--json"], { env });
      expect(stable.exitCode, stable.diagnostic()).toBe(0);
      expect(decodeExpPlanDocument(stable.json<unknown>())).toMatchObject({ total: 1, reused: 1 });
      const carried = await niceeval.run(["exp", "judge-reuse", "--json"], { env });
      expect(carried.exitCode, carried.diagnostic()).toBe(0);
      expect(only(carried.expEvents(), (event) => event.event === "start", carried.diagnostic())).toMatchObject({
        reused: 1,
      });
      expect((await fetchEmulatorCalls(emulator.url)).map((call) => call.model)).toEqual(["first-model"]);
      const changedEnv = { ...env, NICEEVAL_E2E_REUSE_JUDGE_MODEL: "second-model" };
      const changed = await niceeval.run(["exp", "judge-reuse", "--dry", "--json"], { env: changedEnv });
      expect(changed.exitCode, changed.diagnostic()).toBe(0);
      expect(decodeExpPlanDocument(changed.json<unknown>())).toMatchObject({ total: 1, reused: 0 });
      const rerun = await niceeval.run(["exp", "judge-reuse", "--json"], { env: changedEnv });
      expect(rerun.exitCode, rerun.diagnostic()).toBe(0);
      const current = only(rerun.expEvalEvents(), () => true, rerun.diagnostic());
      expect(current).toMatchObject({ verdict: "passed", regraded: true });
      expect(current.locator).not.toEqual(original.locator);
      expect((await fetchEmulatorCalls(emulator.url)).map((call) => call.model)).toEqual([
        "first-model",
        "second-model",
      ]);
    });
  } finally {
    await emulator.close();
  }
});
