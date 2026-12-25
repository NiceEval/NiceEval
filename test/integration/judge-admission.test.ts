import { rm } from "node:fs/promises";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import {
  OpenAIProvider,
  OpenRouterProvider,
  TypesafeProvider,
  VercelProvider,
  defineJudge,
  createJudgeProject,
  defineJudgeAgent,
  defineGrade,
  factuality,
  faithfulness,
  HOST_SANDBOX_SOURCE,
  instructionFollowing,
  judgeImage,
  pairwisePreference,
  planAndRunExperiment,
  readAssertionDetail,
  readAssertionsList,
  readFullAssertionEntry,
  showJsonDocuments,
  startModelEmulator,
  validPngBytes,
  narrowInspectionSuccess,
} from "./fixtures/judge-harness/harness.ts";
import type { ModelCallRecord } from "./fixtures/model-emulator.ts";

function callMessagesText(call: ModelCallRecord): string {
  const { messages } = call as ModelCallRecord & { readonly messages?: unknown };
  if (!Array.isArray(messages)) throw new Error("Expected emulator call record to include messages");
  return JSON.stringify(messages);
}

describe("Judge admission and validation", () => {
  // @feature docs/feature/judge/README.md#material-admission
  test("configuring Judge providers and definitions validates options strictly without network requests", () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
      throw new Error("Unexpected network request during Judge configuration");
    });
    try {
      fc.assert(
        fc.property(
          fc.constantFrom("openai", "vercel", "openrouter", "typesafe") as fc.Arbitrary<
            "openai" | "vercel" | "openrouter" | "typesafe"
          >,
          fc.string({ minLength: 1, maxLength: 24 }).filter((s) => s.trim().length > 0 && !/\p{Cc}/u.test(s)),
          fc.integer({ min: 1, max: 32 }),
          (kind, model, maxConcurrency) => {
            const factory =
              kind === "openai"
                ? OpenAIProvider
                : kind === "vercel"
                  ? VercelProvider
                  : kind === "openrouter"
                    ? OpenRouterProvider
                    : TypesafeProvider;
            const provider = factory({
              model,
              baseUrl: "https://judge.example.invalid/v1/",
              apiKeyEnv: "NICEEVAL_TEST_UNUSED_KEY",
              timeoutMs: 30_000,
              maxResponseBytes: 8_192,
              maxConcurrency,
              headers: { "X-Tenant": "tenant-1" },
              headersEnv: { "X-Gateway-Token": "NICEEVAL_TEST_GATEWAY_TOKEN" },
            });
            expect(Object.isFrozen(provider)).toBe(true);
            expect(Object.keys(provider)).toEqual([]);

            // Reject invalid options across all factories
            expect(() => factory({ model: "" } as never)).toThrow();
            expect(() => factory({ model: "m\n1" } as never)).toThrow();
            expect(() => factory({ model, baseUrl: "ftp://judge.example.invalid" } as never)).toThrow();
            expect(() => factory({ model, baseUrl: "https://user:pass@judge.example.invalid" } as never)).toThrow();
            expect(() => factory({ model, baseUrl: "https://judge.example.invalid?q=1" } as never)).toThrow();
            expect(() => factory({ model, apiKey: "a", apiKeyEnv: "B" } as never)).toThrow();
            expect(() => factory({ model, maxConcurrency: 0 } as never)).toThrow();
            expect(() => factory({ model, maxConcurrency: 33 } as never)).toThrow();
            expect(() => factory({ model, unknownField: true } as never)).toThrow();

            // Header validation
            expect(() => factory({ model, headers: "bad" } as never)).toThrow("headers must be an object");
            expect(() => factory({ model, headers: ["a"] } as never)).toThrow("headers must be an object");
            const accessorHeaders = {};
            Object.defineProperty(accessorHeaders, "X-Custom", { get: () => "v", enumerable: true });
            expect(() => factory({ model, headers: accessorHeaders } as never)).toThrow(
              "must be an enumerable data property",
            );
            const nonEnumHeaders = {};
            Object.defineProperty(nonEnumHeaders, "X-Custom", { value: "v", enumerable: false });
            expect(() => factory({ model, headers: nonEnumHeaders } as never)).toThrow(
              "must be an enumerable data property",
            );
            expect(() => factory({ model, headers: { "   ": "val" } })).toThrow("non-empty and control-free");
            expect(() => factory({ model, headers: { "X-Bad\n": "val" } })).toThrow("non-empty and control-free");
            expect(() => factory({ model, headers: { "X-Key": "" } })).toThrow("non-empty and control-free string");
            expect(() => factory({ model, headers: { "X-Key": "a\nb" } })).toThrow("non-empty and control-free string");

            // headersEnv validation
            expect(() => factory({ model, headersEnv: "bad" } as never)).toThrow("headersEnv must be an object");
            expect(() => factory({ model, headersEnv: ["a"] } as never)).toThrow("headersEnv must be an object");
            expect(() => factory({ model, headersEnv: { "X-Key": "123_BAD" } })).toThrow("environment variable name");
            expect(() => factory({ model, headersEnv: { "   ": "GOOD_ENV" } })).toThrow("non-empty and control-free");
            expect(() =>
              factory({
                model,
                headers: { "X-Tenant": "tenant-1" },
                headersEnv: { "x-tenant": "TENANT_ENV" },
              }),
            ).toThrow("duplicates a header");
          },
        ),
        { numRuns: 16 },
      );

      // contextWindow & maxOutputTokens restrictions
      for (const bad of [0, -1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
        expect(() => OpenAIProvider({ model: "gpt-4o", contextWindow: bad })).toThrow("contextWindow");
      }
      expect(() => TypesafeProvider({ model: "system-one", contextWindow: 32_768 } as never)).toThrow();
      expect(() => TypesafeProvider({ model: "system-one", maxOutputTokens: 128 } as never)).toThrow();

      // Definition factories
      expect(() => defineGrade({ rubric: "   " })).toThrow();
      expect(() =>
        defineGrade({
          rubric: "r",
          anchors: [
            { measurement: 0.2, description: "a" },
            { measurement: 1, description: "b" },
          ],
        }),
      ).toThrow();
      expect(() =>
        defineGrade({
          rubric: "r",
          anchors: [
            { measurement: 0, description: "a" },
            { measurement: 0.5, description: "b" },
            { measurement: 0.5, description: "c" },
            { measurement: 1, description: "d" },
          ],
        }),
      ).toThrow();
      expect(() => defineJudge({ rubric: "r", anchors: [] } as never)).toThrow();
      expect(() => factuality({ maxCalls: 0 })).toThrow();
      expect(() => factuality({ extra: true } as never)).toThrow();
      expect(() => faithfulness({ maxMaterialBytes: "bad" as never })).toThrow();
      expect(() => instructionFollowing({ maxCalls: "bad" as never })).toThrow();
      expect(() => pairwisePreference({ maxMaterialBytes: "bad" as never })).toThrow();
      expect(() => defineJudgeAgent({ instructions: "   " })).toThrow();
      expect(() => defineJudgeAgent({ maxTurns: 0 })).toThrow();
      expect(() => defineJudgeAgent({ timeoutMs: -5 })).toThrow();
      expect(() => defineJudgeAgent({ extra: 1 } as never)).toThrow();

      // Image validation
      expect(() => judgeImage({ body: new Uint8Array(0), mediaType: "image/png" })).toThrow();
      expect(() => judgeImage({ body: new Uint8Array([1, 2, 3]), mediaType: "image/png" })).toThrow();
      expect(() => judgeImage({ body: validPngBytes(), mediaType: "image/jpeg" })).toThrow();
      expect(() => judgeImage({ body: validPngBytes(), mediaType: "image/png", extra: 1 } as never)).toThrow();
      expect(() => judgeImage({ body: validPngBytes(), mediaType: "image/png", label: "" })).toThrow();
      expect(() => judgeImage({ body: validPngBytes(), mediaType: "image/png", label: "   " })).toThrow();
      expect(() => judgeImage({ body: validPngBytes(), mediaType: "image/png", label: "bad\nlabel" })).toThrow();
      expect(() => judgeImage({ body: validPngBytes(), mediaType: "image/png", label: 123 as never })).toThrow();
      expect(() => judgeImage({ body: validPngBytes(), mediaType: "image/png", label: "before" })).not.toThrow();
      expect(() =>
        judgeImage({ body: validPngBytes(), mediaType: "image/png", label: undefined } as never),
      ).not.toThrow();

      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe("Judge runtime admission and zero-network rejections", () => {
  let server: Awaited<ReturnType<typeof startModelEmulator>>;
  let calls: readonly ModelCallRecord[] = [];
  const projects: string[] = [];

  beforeAll(async () => {
    server = await startModelEmulator({
      strict: true,
      rules: [
        {
          id: "reject-caught-stop-q2",
          match: { textContains: "Caught stop Q2" },
          error: { status: 500, message: "must not be called" },
        },
        {
          id: "valid-q1",
          match: { model: "m", stream: true, textContains: "Valid question Q1", tool: "submit_evaluation" },
          reply: [
            {
              type: "tool_call",
              id: "call-q1",
              name: "submit_evaluation",
              arguments: {
                satisfied: true,
                rationale: "Q1 valid",
                evidence: [{ kind: "observation", ref: "q1", note: "valid step" }],
              },
            },
          ],
        },
      ],
    });
  });

  afterAll(async () => {
    await server.close();
    await Promise.all(projects.map((dir) => rm(dir, { recursive: true, force: true })));
  });

  describe("shared runtime admission & authoring violations", () => {
    let cwd: string;
    let authoringCwd: string;
    let invalidAssertions: Awaited<ReturnType<typeof readAssertionsList>>;
    let ordinaryRes: Awaited<ReturnType<typeof planAndRunExperiment>>;
    let typesafeRes: Awaited<ReturnType<typeof planAndRunExperiment>>;
    let chatRes: Awaited<ReturnType<typeof planAndRunExperiment>>;
    let directRes: Awaited<ReturnType<typeof planAndRunExperiment>>;
    let stopRes: Awaited<ReturnType<typeof planAndRunExperiment>>;
    let mixedStopRes: Awaited<ReturnType<typeof planAndRunExperiment>>;
    let sharedError: string;

    beforeAll(async () => {
      const invalidMaterialCases = fc.sample(
        fc.constantFrom("getter", "bigint", "symbol", "hole", "nan", "cycle", "forged-match"),
        { numRuns: 7, seed: 104729 },
      );
      const invalidCwd = await createJudgeProject("niceeval-judge-admission-", {
        config: `
          import { defineConfig } from "niceeval";
          import { OpenAIProvider } from "niceeval/judge";
          export default defineConfig({
            judgeProvider: OpenAIProvider({ model: "admission-model", baseUrl: ${JSON.stringify(server.baseUrl)}, apiKey: "k" }),
          });
        `,
        agent: `
          import { completeEvidenceCoverage, defineAgent } from "niceeval/adapter";
          export default defineAgent({
            name: "admission-agent",
            evidenceCoverage: completeEvidenceCoverage,
            send: async () => ({ status: "completed", events: [] }),
          });
        `,
        evals: {
          "admission.eval.ts": `
            import { defineScoreEval } from "niceeval";
            import { defineGrade, equals, factuality } from "niceeval/expect";
            const rubric = defineGrade({ rubric: "Valid rubric" });
            const cases = ${JSON.stringify(invalidMaterialCases)};
            export default defineScoreEval({
              async test(t) {
                let getterCalls = 0;
                for (const kind of cases) {
                  try {
                    if (kind === "getter") {
                      const obj = {};
                      Object.defineProperty(obj, "trap", {
                        enumerable: true,
                        get() { getterCalls++; return "should-not-read"; },
                      });
                      t.check(obj, rubric);
                    } else if (kind === "bigint") {
                      t.check({ n: 1n } as never, rubric);
                    } else if (kind === "symbol") {
                      t.check({ s: Symbol("x") } as never, rubric);
                    } else if (kind === "hole") {
                      const arr: unknown[] = [];
                      arr[1] = "x";
                      t.check(arr as never, rubric);
                    } else if (kind === "nan") {
                      t.check({ n: Number.NaN }, rubric);
                    } else if (kind === "cycle") {
                      const cyc: Record<string, unknown> = {};
                      cyc.self = cyc;
                      t.check(cyc as never, rubric);
                    } else if (kind === "forged-match") {
                      t.check("ok", { kind: "score", name: "forged" } as never);
                    }
                  } catch {}
                }
                t.check(getterCalls, equals(0)).label("Getter never invoked");
                t.check({ input: " ", output: "a", expected: "b" }, factuality()).gate(1).label("Blank preset rejected before transport");
              },
            });
            // niceeval-lint-disable-file assertion/score-eval-dangling-check
          `,
        },
        experiments: {
          "admission.ts": `
            import { defineExperiment } from "niceeval";
            import agent from "../agent.ts";
            export default defineExperiment({ adapter: agent, evals: ["admission"], attempts: 1 });
          `,
        },
      });
      projects.push(invalidCwd);
      const invalidResult = await planAndRunExperiment(invalidCwd, "admission", {
        config: {
          judgeProvider: OpenAIProvider({ model: "admission-model", baseUrl: server.baseUrl, apiKey: "k" }),
        },
        rerun: "all",
      });
      expect(invalidResult.receipt?.completion).toBe("completed");
      const invalidSlot = invalidResult.run?.slots[0];
      if (invalidSlot?.publication.state !== "published") throw new Error("Expected published slot");
      invalidAssertions = await readAssertionsList(invalidCwd, invalidSlot.publication.attemptLocator);

      cwd = await createJudgeProject("niceeval-judge-zero-net-", {
        config: `export default {};`,
        agent: `
          import { completeEvidenceCoverage, defineSandboxAgent } from "niceeval/adapter";
          import { shell } from "niceeval/sandbox";
          export default defineSandboxAgent({
            name: "zero-net-agent",
            evidenceCoverage: completeEvidenceCoverage,
            install: { identity: { agent: "zero-net-agent", version: "1", revision: "1" }, probe: shell("true") },
            send: async () => ({ status: "completed", events: [] }),
          });
        `,
        extra: {
          "direct-agent.ts": `
            import { completeEvidenceCoverage, defineAgent } from "niceeval/adapter";
            export default defineAgent({
              name: "zero-net-direct",
              evidenceCoverage: completeEvidenceCoverage,
              send: async () => ({ status: "completed", events: [] }),
            });
          `,
        },
        sandbox: HOST_SANDBOX_SOURCE,
        evals: {
          "ordinary-and-unresolved.eval.ts": `
            import { defineScoreEval } from "niceeval";
            import { defineGrade, equals } from "niceeval/expect";
            export default defineScoreEval({
              async test(t) {
                t.check(1, equals(1)).score(1).label("Ordinary check");
                t.check({ text: "hello" }, defineGrade({ rubric: "Check" })).score(1).label("Unresolved provider");
              },
            });
          `,
          "typesafe-rejections.eval.ts": `
            import { defineScoreEval } from "niceeval";
            import { defineJudgeAgent, defineGrade, faithfulness } from "niceeval/expect";
            import { judgeImage } from "niceeval/judge";
            const png = new Uint8Array(${JSON.stringify([...validPngBytes()])});
            const elevenAnchors = Array.from({ length: 11 }, (_, i) => ({
              measurement: i / 10,
              description: "Anchor " + i,
            }));
            export default defineScoreEval({
              async test(t) {
                await t.send("run");
                t.check({ input: "q", output: "a", context: "c" }, faithfulness()).score(1).label("TypeSafe extract");
                t.check("text", defineGrade({ rubric: "11 anchors", anchors: elevenAnchors })).score(1).label("TypeSafe 11 anchors");
                t.check({ img: judgeImage({ body: png, mediaType: "image/png" }) }, defineGrade({ rubric: "img" })).score(1).label("TypeSafe image");
                defineJudgeAgent({})(t).judge("Agent Judge on TypeSafe").score(1).label("TypeSafe agent");
              },
            });
          `,
          "chat-capabilities-and-budget.eval.ts": `
            import { defineScoreEval } from "niceeval";
            import { defineJudgeAgent, defineGrade } from "niceeval/expect";
            import { judgeImage } from "niceeval/judge";
            const png = new Uint8Array(${JSON.stringify([...validPngBytes()])});
            export default defineScoreEval({
              async test(t) {
                await t.send("run");
                t.check({ img: judgeImage({ body: png, mediaType: "image/png" }) }, defineGrade({ rubric: "img" })).score(1).label("Images disabled");
                t.check({ huge: "x".repeat(500) }, defineGrade({ rubric: "budget", maxMaterialBytes: 16 })).score(1).label("Ordinary budget");
                defineJudgeAgent({ maxMaterialBytes: 16 })(t, { context: { huge: "x".repeat(500) } }).judge("Agent budget").score(1).label("Agent budget");
                defineJudgeAgent({})(t, { context: { evidence: "Large opening. ".repeat(4000) } }).judge("Context budget").score(1).label("Agent context budget");
                const chatOnly = defineJudgeAgent({})(t, { context: { ok: true } });
                chatOnly.chat("CHAT_ONLY_MUST_NOT_SEND");
              },
            });
          `,
        },
        experiments: {
          "ordinary.ts": `
            import { defineExperiment } from "niceeval";
            import agent from "../direct-agent.ts";
            export default defineExperiment({ adapter: agent, evals: ["ordinary-and-unresolved"], attempts: 1 });
          `,
          "typesafe.ts": `
            import { defineExperiment } from "niceeval";
            import { TypesafeProvider } from "niceeval/judge";
            import agent from "../agent.ts";
            import sandbox from "../sandbox.ts";
            export default defineExperiment({
              adapter: agent,
              sandbox,
              // Deliberately unset apiKeyEnv: capability checks must reject before credential lookup.
              judge: TypesafeProvider({ model: "jev-1", baseUrl: ${JSON.stringify(server.baseUrl)}, apiKeyEnv: "NICEEVAL_UNSET_KEY" }),
              evals: ["typesafe-rejections"],
              attempts: 1,
            });
          `,
          "chat-caps.ts": `
            import { defineExperiment } from "niceeval";
            import { OpenAIProvider } from "niceeval/judge";
            import agent from "../agent.ts";
            import sandbox from "../sandbox.ts";
            export default defineExperiment({
              adapter: agent,
              sandbox,
              judge: OpenAIProvider({ model: "gpt-4o-mini", baseUrl: ${JSON.stringify(server.baseUrl)}, apiKey: "unused-key", contextWindow: 8000 }),
              evals: ["chat-capabilities-and-budget"],
              attempts: 1,
            });
          `,
        },
      });
      projects.push(cwd);

      [ordinaryRes, typesafeRes, chatRes] = await Promise.all([
        planAndRunExperiment(cwd, "ordinary"),
        planAndRunExperiment(cwd, "typesafe"),
        planAndRunExperiment(cwd, "chat-caps"),
      ]);

      authoringCwd = await createJudgeProject("niceeval-agent-judge-authoring-", {
        config: `
          import { defineConfig } from "niceeval";
          import { OpenAIProvider } from "niceeval/judge";
          export default defineConfig({
            judgeProvider: OpenAIProvider({ model: "m", baseUrl: ${JSON.stringify(server.baseUrl)}, apiKey: "k" }),
          });
        `,
        agent: `
          import { completeEvidenceCoverage, defineSandboxAgent } from "niceeval/adapter";
          import { shell } from "niceeval/sandbox";
          export default defineSandboxAgent({
            name: "sandbox-agent",
            evidenceCoverage: completeEvidenceCoverage,
            install: { identity: { agent: "sandbox-agent", version: "1", revision: "1" }, probe: shell("true") },
            send: async () => ({ status: "completed", events: [] }),
          });
        `,
        sandbox: HOST_SANDBOX_SOURCE,
        extra: {
          "direct-agent.ts": `
            import { completeEvidenceCoverage, defineAgent } from "niceeval/adapter";
            export default defineAgent({
              name: "direct-agent",
              evidenceCoverage: completeEvidenceCoverage,
              send: async () => ({ status: "completed", events: [] }),
            });
          `,
        },
        evals: {
          "direct.eval.ts": `
            import { defineScoreEval } from "niceeval";
            import { defineJudgeAgent } from "niceeval/expect";
            export default defineScoreEval({
              test(t) { defineJudgeAgent({})(t).judge("Needs sandbox"); },
            });
          `,
          "stop.eval.ts": `
            import { defineScoreEval } from "niceeval";
            import { defineJudgeAgent } from "niceeval/expect";
            export default defineScoreEval({
              async test(t) {
                await t.send("hi");
                defineJudgeAgent({})(t).judge("No stop").gate(0.5).score(4).require();
              },
            });
          `,
          "mixed-stop.eval.ts": `
            import { defineScoreEval } from "niceeval";
            import { defineJudgeAgent } from "niceeval/expect";
            export default defineScoreEval({
              async test(t) {
                await t.send("hi");
                const review = defineJudgeAgent({})(t);
                review.judge("Valid question Q1").score(2).label("Q1");
                try {
                  review.judge("Caught stop Q2").score(3).gate(0.5).label("Q2").require();
                } catch {}
              },
            });
          `,
        },
        experiments: {
          "direct.ts": `
            import { defineExperiment } from "niceeval";
            import agent from "../direct-agent.ts";
            export default defineExperiment({ adapter: agent, evals: ["direct"], attempts: 1 });
          `,
          "shared.ts": `
            import { defineExperiment } from "niceeval";
            import agent from "../agent.ts";
            import sandbox from "../sandbox.ts";
            export default defineExperiment({ adapter: agent, sandbox, sharedState: { key: "shared-key" }, evals: ["stop"], attempts: 1 });
          `,
          "stop.ts": `
            import { defineExperiment } from "niceeval";
            import agent from "../agent.ts";
            import sandbox from "../sandbox.ts";
            export default defineExperiment({ adapter: agent, sandbox, evals: ["stop"], attempts: 1 });
          `,
          "mixed-stop.ts": `
            import { defineExperiment } from "niceeval";
            import agent from "../agent.ts";
            import sandbox from "../sandbox.ts";
            export default defineExperiment({ adapter: agent, sandbox, evals: ["mixed-stop"], attempts: 1 });
          `,
        },
      });
      projects.push(authoringCwd);

      sharedError = await planAndRunExperiment(authoringCwd, "shared").then(
        () => "",
        (error) => String(error),
      );
      [directRes, stopRes, mixedStopRes] = await Promise.all([
        planAndRunExperiment(authoringCwd, "direct", {
          config: { judgeProvider: OpenAIProvider({ model: "m", baseUrl: server.baseUrl, apiKey: "k" }) },
          rerun: "all",
        }),
        planAndRunExperiment(authoringCwd, "stop", {
          config: { judgeProvider: OpenAIProvider({ model: "m", baseUrl: server.baseUrl, apiKey: "k" }) },
          rerun: "all",
        }),
        planAndRunExperiment(authoringCwd, "mixed-stop", {
          config: { judgeProvider: OpenAIProvider({ model: "m", baseUrl: server.baseUrl, apiKey: "k" }) },
          rerun: "all",
        }),
      ]);
      calls = await server.calls();
    }, 30_000);

    // @feature docs/feature/judge/README.md#material-admission
    test("invalid material never triggers accessors, creates Assertions, or sends requests", () => {
      expect(invalidAssertions.map((e) => [e.display.label, e.entry.decision.result])).toEqual([
        ["Getter never invoked", "matched"],
        ["Blank preset rejected before transport", "errored"],
      ]);
      expect(calls.filter((c) => c.model === "admission-model")).toEqual([]);
    });

    // @feature docs/feature/judge/README.md#material-admission
    test("capability rejections, budget limits, ordinary assertions, and unresolved provider send zero requests", async () => {
      expect(calls.filter((c) => c.model !== "m")).toEqual([]);

      // Ordinary & unresolved provider
      const ordSlot = ordinaryRes.run?.slots[0];
      if (ordSlot?.publication.state !== "published") throw new Error("Missing ordinary slot");
      const ordAssertions = await readAssertionsList(cwd, ordSlot.publication.attemptLocator);
      expect(ordAssertions[0]?.entry.decision.result).toBe("matched");
      expect(ordAssertions[1]?.entry.decision).toMatchObject({
        result: "unavailable",
        reason: "source-unavailable",
      });
      const { entry: ordUnresolved } = await readFullAssertionEntry(
        cwd,
        ordSlot.publication.attemptLocator,
        ordAssertions[1]!.entryId,
      );
      expect(ordUnresolved.scoreMatchAudit).toMatchObject({
        state: "available",
        audit: { result: { state: "unavailable", code: "judge-provider-unresolved" } },
      });

      // TypeSafe capability rejections
      const tsSlot = typesafeRes.run?.slots[0];
      if (tsSlot?.publication.state !== "published") throw new Error("Missing typesafe slot");
      const [tsDoc] = await showJsonDocuments(cwd, [tsSlot.publication.attemptLocator, "assertions"]);
      const tsAssertions = narrowInspectionSuccess(tsDoc!, "attempt.assertions");
      if (!tsAssertions.success) throw new Error(tsAssertions.reason);
      for (const entry of tsAssertions.value.assertions) {
        if (!("entry" in entry)) throw new Error("Expected assertion entry");
        expect(entry.entry.decision.result).toBe("unavailable");
        const { detail, entry: fullEntry } = await readFullAssertionEntry(cwd, tsSlot.publication.attemptLocator, entry.entryId);
        if (fullEntry.agentJudgeAudit?.state === "available") {
          expect(fullEntry.agentJudgeAudit.audit.result).toMatchObject({
            state: "unavailable",
            code: "agent-judge-unsupported-provider",
          });
        } else {
          expect(JSON.stringify(detail)).toContain("judge-capability-unavailable");
        }
      }

      // Chat capability & budget rejections (and chat-only session created zero entries)
      const chatSlot = chatRes.run?.slots[0];
      if (chatSlot?.publication.state !== "published") throw new Error("Missing chat-caps slot");
      const [chatDoc] = await showJsonDocuments(cwd, [chatSlot.publication.attemptLocator, "assertions"]);
      const chatAssertions = narrowInspectionSuccess(chatDoc!, "attempt.assertions");
      if (!chatAssertions.success) throw new Error(chatAssertions.reason);
      const chatItems = chatAssertions.value.assertions.map((e) => {
        if (!("entry" in e) || !("display" in e)) throw new Error("Expected assertion item");
        return e;
      });
      expect(chatItems.map((e) => e.display.label)).toEqual([
        "Images disabled",
        "Ordinary budget",
        "Agent budget",
        "Agent context budget",
      ]);
      for (const item of chatItems) {
        expect(item.entry.decision.result).toBe("unavailable");
      }
      const imgDetail = await readAssertionDetail(
        cwd,
        chatSlot.publication.attemptLocator,
        chatItems[0]!.entryId,
      );
      expect(JSON.stringify(imgDetail)).toContain("judge-capability-unavailable");
      const { entry: ctxEntry } = await readFullAssertionEntry(
        cwd,
        chatSlot.publication.attemptLocator,
        chatItems[3]!.entryId,
      );
      if (ctxEntry.agentJudgeAudit?.state === "available") {
        expect(ctxEntry.agentJudgeAudit.audit.result).toMatchObject({
          state: "unavailable",
          code: "judge-material-exceeds-context",
        });
      } else {
        throw new Error("Expected available agentJudgeAudit for context budget");
      }
    });

    // @feature docs/feature/judge/README.md#material-admission
    test("Agent Judge direct agent and shared sandbox fail before transport", async () => {
      // shared sandbox rejected at planning
      expect(sharedError).toContain("judge.agent-shared-sandbox");

      // direct agent rejected during test(t)
      const directSlot = directRes.run?.slots[0];
      if (directSlot?.publication.state !== "published") throw new Error("Expected direct slot");
      const [directExecDoc] = await showJsonDocuments(authoringCwd, [directSlot.publication.attemptLocator, "execution"]);
      expect(JSON.stringify(directExecDoc)).toContain("judge.agent-requires-sandbox");
      expect(calls.filter((c) => callMessagesText(c).includes("Needs sandbox"))).toEqual([]);
    });

    // Regression counterexample: calling .require() on Agent Judge throws judge.agent-stop-unsupported
    // at registration time; entry stays with errored/evaluation-errored without audit or Judge HTTP requests,
    // and valid sibling questions in the same session still execute normally.
    // @feature docs/feature/judge/README.md#material-admission
    test("Agent Judge .require() rejects at registration without sending Judge requests", async () => {
      const stopSlot = stopRes.run?.slots[0];
      if (stopSlot?.publication.state !== "published") throw new Error("Expected stop slot");
      const [stopExecDoc] = await showJsonDocuments(authoringCwd, [stopSlot.publication.attemptLocator, "execution"]);
      expect(JSON.stringify(stopExecDoc)).toContain("judge.agent-stop-unsupported");
      const stopAssertions = await readAssertionsList(authoringCwd, stopSlot.publication.attemptLocator);
      expect(stopAssertions).toHaveLength(1);
      expect(stopAssertions[0]?.entry.decision).toMatchObject({ result: "errored", reason: "evaluator-failed" });
      expect(stopAssertions[0]?.entry.contribution).toMatchObject({
        state: "unavailable",
        points: 4,
        reason: "evaluation-errored",
      });
      expect(calls.filter((c) => callMessagesText(c).includes("No stop"))).toEqual([]);

      const mixedSlot = mixedStopRes.run?.slots[0];
      if (mixedSlot?.publication.state !== "published") throw new Error("Expected mixed-stop slot");
      const mixedAssertions = await readAssertionsList(authoringCwd, mixedSlot.publication.attemptLocator);
      expect(mixedAssertions.map((e) => [e.display.label, e.entry.decision.result, e.entry.contribution])).toEqual([
        ["Q1", "matched", { state: "earned", points: 2, earned: 2 }],
        ["Q2", "errored", { state: "unavailable", points: 3, reason: "evaluation-errored" }],
      ]);
      const { entry: q1Full } = await readFullAssertionEntry(
        authoringCwd,
        mixedSlot.publication.attemptLocator,
        mixedAssertions[0]!.entryId,
      );
      expect(q1Full.agentJudgeAudit?.state).toBe("available");
      expect(calls.some((c) => callMessagesText(c).includes("Valid question Q1"))).toBe(true);
      expect(calls.filter((c) => callMessagesText(c).includes("Caught stop Q2"))).toEqual([]);
    });
  });
});
