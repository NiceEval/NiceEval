import { rm } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
  Effect,
  OpenAIProvider,
  chatToolResponse,
  createJudgeProject,
  defineJudge,
  experimentHost,
  readAssertionDetail,
  readAssertionsList,
  runHost,
  startHttpServer,
} from "./fixtures/judge-harness/harness.ts";

describe("Checklist grading and compact score-keyed anchors", () => {
  let server: Awaited<ReturnType<typeof startHttpServer>>;
  let sharedCwd: string;
  let openaiLocator: string;
  let typesafeLocator: string;
  const captured: Array<{ url: string; body: string }> = [];

  beforeAll(async () => {
    server = await startHttpServer((req, body, res) => {
      captured.push({ url: req.url ?? "", body });
      const payload = JSON.parse(body);

      if (req.url?.endsWith("/systemone")) {
        const answers: Record<string, unknown> = {};
        for (const [id, rawQ] of Object.entries(payload.questions as Record<string, unknown>)) {
          const q = rawQ as { type: string; criteria: string[] | Record<string, unknown> };
          if (q.type === "score") {
            const levels = q.criteria as string[];
            const legend = Object.fromEntries(levels.map((desc, idx) => [String(idx), desc]));
            // 0.25 * 0 + 0.25 * 0.5 + 0.5 * 1 = 0.625 (exact binary float)
            answers[id] = {
              type: "score",
              score: 1.25,
              legend,
              probabilities: { "0": 0.25, "1": 0.25, "2": 0.5 },
              confidence: 0.9,
            };
          } else {
            // Mark q1 (second checklist criterion, index 1) not-satisfied, others satisfied
            const chosen = id === "q1" ? "not-satisfied" : "satisfied";
            answers[id] = {
              type: "choice",
              choice: chosen,
              probabilities: {
                satisfied: chosen === "satisfied" ? 1 : 0,
                "not-satisfied": chosen === "satisfied" ? 0 : 1,
              },
              confidence: 0.9,
            };
          }
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            model: payload.model,
            answers,
            usage: { input_tokens: 20, output_tokens: 0 },
          }),
        );
        return;
      }

      const toolName = payload.tool_choice?.function?.name as string;
      const sys = JSON.parse(payload.messages[2].content as string) as {
        operation: "score" | "batchClassify";
      };
      if (sys.operation === "batchClassify") {
        const user = JSON.parse(payload.messages[1].content as string) as {
          items: Array<{ id: string; text: string }>;
        };
        const items = user.items.map((item) => ({
          id: item.id,
          choice: item.id === "2" ? "not-satisfied" : "satisfied",
          rationale: item.id === "2" ? "Missing second point" : "Covered",
        }));
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(chatToolResponse(toolName, { items }, payload.model));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(chatToolResponse(toolName, { measurement: 0.625, rationale: "Scale score" }, payload.model));
    });

    sharedCwd = await createJudgeProject("niceeval-checklist-scale-", {
      config: `
        import { defineConfig } from "niceeval";
        import { OpenAIProvider } from "niceeval/judge";
        export default defineConfig({
          judgeProvider: OpenAIProvider({ model: "gpt-judge", baseUrl: ${JSON.stringify(server.baseUrl)}, apiKey: "k" }),
        });
      `,
      agent: `
        import { completeEvidenceCoverage, defineAgent } from "niceeval/adapter";
        export default defineAgent({
          name: "checklist-agent",
          evidenceCoverage: completeEvidenceCoverage,
          send: async () => ({
            status: "completed",
            reply: "Explains point 1 and point 3.",
            events: [],
          }),
        });
      `,
      evals: {
        "shared.eval.ts": `
          import { defineScoreEval } from "niceeval";
          export default defineScoreEval({
            async test(t) {
              const turn = await t.send("Explain the concept.");
              turn
                .grade([
                  "Covers point 1",
                  { point: "Covers point 2", weight: 2 },
                  "Covers point 3",
                ])
                .score(40)
                .label("weighted-checklist");
              turn
                .grade({
                  anchors: { 0: "unclear", 0.5: "mixed", 1: "clear" },
                })
                .score(40)
                .label("compact-scale");
              t.grade({ summary: "Explains point 1." }, ["Explicit point 1", "Explicit point 2"])
                .score(20)
                .label("explicit-checklist");
            },
          });
        `,
      },
      experiments: {
        "openai.ts": `
          import { defineExperiment } from "niceeval";
          import agent from "../agent.ts";
          export default defineExperiment({ adapter: agent, evals: ["shared"], attempts: 1 });
        `,
        "typesafe.ts": `
          import { defineExperiment } from "niceeval";
          import { TypesafeProvider } from "niceeval/judge";
          import agent from "../agent.ts";
          export default defineExperiment({
            adapter: agent,
            judge: TypesafeProvider({ model: "jev-1.13.0", baseUrl: ${JSON.stringify(server.baseUrl)}, apiKey: "k" }),
            evals: ["shared"],
            attempts: 1,
          });
        `,
      },
    });

    const planned = await Effect.runPromise(
      experimentHost.invocation.plan({
        cwd: sharedCwd,
        experimentIds: ["openai", "typesafe"],
        config: {
          judgeProvider: OpenAIProvider({ model: "gpt-judge", baseUrl: server.baseUrl, apiKey: "k" }),
        },
        overrides: { rerun: "all", earlyExit: false },
      }),
    );
    if (planned.status !== "ready") throw new Error("Expected ready plan");
    const { receipt } = await Effect.runPromise(experimentHost.invocation.run({ plan: planned.plan }));
    const locators = new Map(
      await Promise.all(
        receipt.createdRunIds.map(async (runId) => {
          const { run } = await Effect.runPromise(runHost.get({ cwd: sharedCwd, runId }));
          const pub = run.slots[0]?.publication;
          if (pub?.state !== "published") throw new Error(`Missing ${run.experimentId} slot`);
          return [run.experimentId, pub.attemptLocator] as const;
        }),
      ),
    );
    openaiLocator = locators.get("openai")!;
    typesafeLocator = locators.get("typesafe")!;
  });

  afterAll(async () => {
    await server.close();
    if (sharedCwd) await rm(sharedCwd, { recursive: true, force: true });
  });

  // @feature docs/feature/judge/library.md
  test("validates compact score-keyed anchors and checklist criteria strictly", () => {
    expect(() =>
      defineJudge("Check quality", {
        anchors: { 0: "bad", 0.5: "partial", 1: "good" },
      }),
    ).not.toThrow();
    expect(() =>
      defineJudge({
        anchors: { 0: "bad", 0.5: "partial", 1: "good" },
      }),
    ).not.toThrow();
    expect(() => defineJudge({} as never)).toThrow("Judge rubric must be non-empty");

    expect(() => defineJudge("r", { anchors: { 0: "bad" } })).toThrow("at least 2");
    expect(() => defineJudge("r", { anchors: { 0.2: "low", 1: "high" } })).toThrow("include 0 and 1");
    expect(() => defineJudge("r", { anchors: { 0: "bad", 1.5: "over" } })).toThrow("finite numbers in [0, 1]");
    expect(() => defineJudge("r", { anchors: { 0: "bad", 1: "   " } })).toThrow("non-empty");
    expect(() =>
      defineJudge("r", { anchors: { "0": "a", "0.0": "b", "1": "c" } as never }),
    ).toThrow("duplicate measurement");

    expect(() => defineJudge(["first point", { point: "second point", weight: 2 }])).not.toThrow();

    expect(() => defineJudge([])).toThrow("non-empty array");
    expect(() => defineJudge(["   "])).toThrow("non-empty");
    expect(() => defineJudge([{ point: "ok", weight: 0 }])).toThrow("positive finite number");
    expect(() => defineJudge([{ point: "ok", weight: -1 }])).toThrow("positive finite number");
    expect(() => defineJudge([{ point: "ok", extra: true } as never])).toThrow("unknown option");
    expect(() => defineJudge(["ok"], { anchors: { 0: "no", 1: "yes" } } as never)).toThrow("unknown option");
  });

  // @feature docs/feature/judge/library.md
  test("runs the same checklist and compact-anchor eval identically across OpenAI and TypeSafe providers", async () => {
    for (const locator of [openaiLocator, typesafeLocator]) {
      const items = await readAssertionsList(sharedCwd, locator);
      const checklist = items.find((item) => item.display.label === "weighted-checklist");
      const scale = items.find((item) => item.display.label === "compact-scale");
      const explicitChecklist = items.find((item) => item.display.label === "explicit-checklist");
      // Weights: 1 (satisfied) + 2 (not-satisfied) + 1 (satisfied) => 2 / 4 = 0.5 => 20 / 40
      expect(checklist?.entry.contribution).toEqual({ state: "earned", points: 40, earned: 20 });
      const checklistDetail = await readAssertionDetail(sharedCwd, locator, checklist!.entryId);
      expect(JSON.stringify(checklistDetail)).toContain("2/3 criteria satisfied (missed: #2).");

      // Scale: 0.625 * 40 = 25 / 40
      expect(scale?.entry.contribution).toEqual({ state: "earned", points: 40, earned: 25 });

      // Explicit subject checklist: 1 (satisfied) + 1 (not-satisfied) => 0.5 => 10 / 20
      expect(explicitChecklist?.entry.contribution).toEqual({ state: "earned", points: 20, earned: 10 });
    }

    const typesafeBodies = captured.filter((r) => r.url.endsWith("/systemone")).map((r) => JSON.parse(r.body));
    expect(typesafeBodies.some((b) => Object.keys(b.questions).length === 3)).toBe(true);
    expect(
      typesafeBodies.some(
        (b) =>
          b.questions.q0?.type === "score" &&
          JSON.stringify(b.questions.q0.criteria) === JSON.stringify(["unclear", "mixed", "clear"]),
      ),
    ).toBe(true);
  });
});
