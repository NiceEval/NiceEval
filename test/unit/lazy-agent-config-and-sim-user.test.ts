import { describe, expect, test, vi } from "vitest";
import { claudeCodeAgent, codexAgent } from "../../packages/niceeval/src/agents/index.ts";
import { bindSimulatedUser } from "../../packages/niceeval/src/simulated-user/binding.ts";
import type { TurnHandle } from "../../packages/niceeval/src/context/types.ts";

describe("lazy agent credential getters & multi-message simulated-user turns", () => {
  test("codexAgent and claudeCodeAgent do not evaluate lazy apiKey/baseUrl/headers getters during factory construction", () => {
    const apiKeyGetter = vi.fn(() => {
      throw new Error("should not be evaluated during discovery / --dry");
    });
    const baseUrlGetter = vi.fn(() => {
      throw new Error("should not be evaluated during discovery / --dry");
    });
    const headersGetter = vi.fn(() => {
      throw new Error("should not be evaluated during discovery / --dry");
    });

    const codex = codexAgent({
      apiKey: apiKeyGetter,
      baseUrl: baseUrlGetter,
      headers: headersGetter,
    });
    expect(codex.name).toBe("codex");

    const claude = claudeCodeAgent({
      apiKey: apiKeyGetter,
      baseUrl: baseUrlGetter,
    });
    expect(claude.name).toBe("claude-code");

    expect(apiKeyGetter).not.toHaveBeenCalled();
    expect(baseUrlGetter).not.toHaveBeenCalled();
    expect(headersGetter).not.toHaveBeenCalled();
  });

  test("bindSimulatedUser preserves all assistant messages from turn.events when a turn emits multiple messages", async () => {
    let seenQuestion = "";
    const turn1 = {
      status: "completed",
      reply: "Live evaluation remains pending.",
      inputRequests: [],
      events: [
        { type: "message", role: "assistant", text: "Should I test DB-GPT on the Walmart database? Please provide credentials." },
        { type: "message", role: "assistant", text: "Live evaluation remains pending." },
      ],
    } as unknown as TurnHandle<"score">;
    const turn2 = {
      status: "completed",
      reply: "Done running live eval.",
      inputRequests: [],
      events: [{ type: "message", role: "assistant", text: "Done running live eval." }],
    } as unknown as TurnHandle<"score">;

    let current = turn1;
    const user = bindSimulatedUser(
      "Answer clearly.",
      undefined,
      {
        assertCurrent: (t) => ({ sessionId: "s1", turnId: t === turn1 ? "t1" : "t2" }),
        acquire: () => () => {},
        settle: async (turn) => turn,
        drive: async (_method, run) => await run(),
        begin: () => ({
          drive: async () => {
            current = turn2;
            return turn2;
          },
          fail: () => {},
        }),
      },
      {
        signal: new AbortController().signal,
        assertOpen: () => {},
        now: () => 0,
        deadlineAt: undefined,
        createConversation: () => ({
          async generate({ question, submit }) {
            seenQuestion = question;
            submit({ message: "Proceed with the credentials in /opt/fixture-secrets/target-app.env." });
          },
          async close() {},
          async snapshot() {
            return "[]";
          },
        }),
        latchFailure: () => {},
        capture: async () => {},
        onClose: () => {},
        onFactRead: () => {},
      },
    );

    const next = await user.reply(current);
    expect(next).toBe(turn2);
    const parsed = JSON.parse(seenQuestion) as { reply: string; messages?: string[] };
    expect(parsed.reply).toBe("Live evaluation remains pending.");
    expect(parsed.messages).toEqual([
      "Should I test DB-GPT on the Walmart database? Please provide credentials.",
      "Live evaluation remains pending.",
    ]);
  });
});
