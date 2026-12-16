import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { defineConfig, type Config } from "niceeval";
import { experimentHost } from "niceeval/experiment/host";
import { runHost } from "niceeval/run/host";
import { defineTraceSource, isTraceSource, LangfuseTraceSource } from "niceeval/telemetry";
import { mapLangfuseTraceToSpans } from "../../packages/niceeval/src/o11y/telemetry/langfuse.ts";
import {
  createFixtureProject,
  Effect,
  readJson,
  selectInspectionOperation,
  withOperational,
} from "./fixtures/adapter-trace-usage-harness/harness.ts";

const TRACEPARENT_PATTERN = /^00-([0-9a-f]{32})-([0-9a-f]{16})-01$/;

type ObservedAttempt = Awaited<ReturnType<typeof runAttemptWithConfig>>;

async function runAttemptWithConfig(cwd: string, experimentSelector: string, config: Config) {
  const planned = await Effect.runPromise(
    experimentHost.invocation.plan({
      cwd,
      experimentSelector,
      config,
      overrides: { rerun: "all" },
    }),
  );
  if (planned.status !== "ready") {
    throw new Error(`Could not plan ${experimentSelector}: ${JSON.stringify(planned)}`);
  }
  const result = await Effect.runPromise(experimentHost.invocation.run({ plan: planned.plan }));
  const detail = await Effect.runPromise(runHost.get({ cwd, runId: result.receipt.createdRunIds[0]! }));
  const slot = detail.run.slots[0]!;
  if (slot.publication.state !== "published") {
    throw new Error(`Slot for ${experimentSelector} was not published`);
  }
  const locator = slot.publication.attemptLocator;
  const observed = await readJson<Array<{ text: string; endpoint?: string; traceparent: string }>>(
    cwd,
    "observed.json",
  );
  const inspected = await withOperational(cwd, (facts) => {
    const traceResult = selectInspectionOperation(facts, { kind: "attempt.trace", locator }).trace;
    const eventDetails = traceResult.execution.events.map(
      (event) =>
        selectInspectionOperation(facts, {
          kind: "attempt.trace.detail",
          locator,
          selector: { kind: "execution-event", eventId: event.eventId },
        }).detail,
    );
    return {
      attempt: selectInspectionOperation(facts, { kind: "attempt.get", locator }).attempt,
      trace: traceResult,
      eventDetails,
      timing: selectInspectionOperation(facts, { kind: "attempt.timing", locator }).timing,
    };
  });
  return { ...inspected, observed };
}

function makeProject() {
  return createFixtureProject("telemetry-pull", {
    "agent.ts": `
      import { writeFile } from "node:fs/promises";
      import { completeEvidenceCoverage, defineAgent } from "niceeval/adapter";

      const recorded = [];
      export default defineAgent({
        name: "pull-fixture",
        evidenceCoverage: completeEvidenceCoverage,
        async send(input, ctx) {
          const traceparent = ctx.telemetry?.headers?.traceparent ?? "";
          const match = /^00-([0-9a-f]{32})-([0-9a-f]{16})-01$/.exec(traceparent);
          const traceId = match ? match[1] : "";
          recorded.push({
            text: input.text,
            endpoint: ctx.telemetry?.endpoint,
            traceparent,
          });
          await writeFile(new URL("./observed.json", import.meta.url), JSON.stringify(recorded));
          const opId = traceId ? "call-" + traceId.slice(0, 8) : "call-missing";
          return {
            status: "completed",
            usage: { inputTokens: 120, outputTokens: 45 },
            events: [
              { type: "operation.started", operationId: opId, operation: { kind: "tool", name: "search_book", input: {} } },
              { type: "operation.finished", operationId: opId, kind: "tool", status: "completed", output: "ok" },
              { type: "message", role: "assistant", text: "Done: " + input.text },
            ],
          };
        },
      });
    `,
    "experiments/pull.ts": `
      import { defineExperiment } from "niceeval";
      import adapter from "../agent.ts";
      export default defineExperiment({ adapter, evals: ["two-turns"] });
    `,
    "evals/two-turns.eval.ts": `
      import { equals } from "niceeval/expect";
      import agent from "../agent.ts";
      export default agent.defineEval({
        async test(t) {
          const first = await t.send("turn-1");
          const second = await t.send("turn-2");
          t.check(first.status, equals("completed"));
          t.check(second.status, equals("completed"));
        },
      });
    `,
  });
}

describe("external OTel pull telemetry (TraceSource & LangfuseTraceSource)", () => {
  let server: ReturnType<typeof createServer>;
  let baseUrl = "";
  const pollCounts = new Map<string, number>();
  const authHeaders: string[] = [];

  let langfuseResult: ObservedAttempt;
  let missingCredsResult: ObservedAttempt;
  let failingSourceResult: ObservedAttempt;
  let customSourceResult: ObservedAttempt;

  beforeAll(async () => {
    server = createServer((req: IncomingMessage, res: ServerResponse) => {
      authHeaders.push(req.headers.authorization ?? "");
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const match = /^\/api\/public\/traces\/([^/]+)$/.exec(url.pathname);
      if (!match) {
        res.writeHead(404).end();
        return;
      }
      const traceId = decodeURIComponent(match[1]!);
      const seen = (pollCounts.get(traceId) ?? 0) + 1;
      pollCounts.set(traceId, seen);
      if (seen === 1) {
        res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ message: "not found" }));
        return;
      }
      const now = Date.now();
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          id: traceId,
          name: "reader.chat",
          observations: [
            {
              id: `gen-${traceId.slice(0, 8)}`,
              traceId,
              type: "GENERATION",
              name: "ai.streamText.doStream",
              startTime: new Date(now - 400).toISOString(),
              endTime: new Date(now - 100).toISOString(),
              model: "gpt-5.4",
              level: "DEFAULT",
              input: { secretPrompt: "DO_NOT_LEAK_PROMPT_BODY" },
              output: { secretReply: "DO_NOT_LEAK_OUTPUT_BODY" },
              usageDetails: {
                input: 120,
                input_cache_read: 80,
                output: 45,
                total: 245,
              },
              metadata: {
                attributes: {
                  "ai.prompt.messages": "SHOULD_BE_REDACTED",
                  "ai.model.provider": "openai",
                },
              },
            },
            {
              id: `tool-${traceId.slice(0, 8)}`,
              traceId,
              parentObservationId: `gen-${traceId.slice(0, 8)}`,
              type: "SPAN",
              name: "ai.toolCall",
              startTime: new Date(now - 300).toISOString(),
              endTime: new Date(now - 200).toISOString(),
              level: "DEFAULT",
              input: { query: "DO_NOT_LEAK_TOOL_INPUT" },
              output: { result: "DO_NOT_LEAK_TOOL_OUTPUT" },
              metadata: {
                attributes: {
                  "ai.toolCall.id": `call-${traceId.slice(0, 8)}`,
                  "ai.toolCall.name": "search_book",
                  "ai.toolCall.args": "SHOULD_BE_REDACTED",
                },
              },
            },
          ],
        }),
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;

    const runScenario = async (config: Config): Promise<ObservedAttempt> => {
      const project = await makeProject();
      try {
        return await runAttemptWithConfig(project.cwd, "pull", config);
      } finally {
        await project.dispose();
      }
    };

    const langfuseSource = LangfuseTraceSource({
      baseUrl,
      publicKey: "pk-lf-test",
      secretKey: "sk-lf-test",
      pollIntervalMs: 20,
      pollTimeoutMs: 2_000,
    });
    const missingCredsSource = LangfuseTraceSource({
      baseUrl,
      publicKeyEnv: "NICEEVAL_TEST_MISSING_LF_PK",
      secretKeyEnv: "NICEEVAL_TEST_MISSING_LF_SK",
    });
    const throwingSource = defineTraceSource({
      name: "failing-custom",
      async fetchTrace() {
        throw new Error("remote collector unavailable");
      },
    });
    const customSource = defineTraceSource({
      name: "custom-otel",
      async fetchTrace({ traceId, window }) {
        return [
          {
            traceId,
            spanId: `custom-${traceId.slice(0, 8)}`,
            name: "custom.llm",
            startMs: window.startMs,
            endMs: Math.max(window.startMs + 5, window.endMs),
            attributes: { "gen_ai.operation.name": "chat" },
          },
        ];
      },
    });

    [langfuseResult, missingCredsResult, failingSourceResult, customSourceResult] = await Promise.all([
      runScenario(defineConfig({ maxConcurrency: 1, telemetry: langfuseSource })),
      runScenario(defineConfig({ maxConcurrency: 1, telemetry: missingCredsSource })),
      runScenario(defineConfig({ maxConcurrency: 1, telemetry: throwingSource })),
      runScenario(defineConfig({ maxConcurrency: 1, telemetry: customSource })),
    ]);
  }, 30_000);

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  test("LangfuseTraceSource injects traceparent without local port, polls retries, strips bodies, and correlates tools", () => {
    expect(langfuseResult.attempt.verdict).toBe("passed");
    expect(langfuseResult.observed).toHaveLength(2);

    const traceIds: string[] = [];
    for (const entry of langfuseResult.observed) {
      expect(entry.endpoint).toBeUndefined();
      const match = TRACEPARENT_PATTERN.exec(entry.traceparent);
      expect(match).not.toBeNull();
      traceIds.push(match![1]!);
    }
    expect(new Set(traceIds).size).toBe(2);

    const expectedAuth = `Basic ${Buffer.from("pk-lf-test:sk-lf-test").toString("base64")}`;
    expect(authHeaders.length).toBeGreaterThanOrEqual(4);
    expect(authHeaders.every((header) => header === expectedAuth)).toBe(true);
    for (const traceId of traceIds) {
      expect(pollCounts.get(traceId)).toBe(2);
    }

    const otlpTrace = langfuseResult.trace.execution.traces.find((item) => item.schema.id === "niceeval.otlp");
    expect(otlpTrace?.collection).toEqual({ state: "complete", limitations: [] });
    expect(langfuseResult.trace.execution.events).toHaveLength(4);

    const serialized = JSON.stringify({
      events: langfuseResult.trace.execution.events,
      details: langfuseResult.eventDetails,
    });
    expect(serialized).not.toContain("DO_NOT_LEAK_PROMPT_BODY");
    expect(serialized).not.toContain("DO_NOT_LEAK_OUTPUT_BODY");
    expect(serialized).not.toContain("DO_NOT_LEAK_TOOL_INPUT");
    expect(serialized).not.toContain("SHOULD_BE_REDACTED");

    const names = langfuseResult.trace.execution.events.map((event) => event.summary).sort();
    expect(names).toEqual(["ai.streamText.doStream", "ai.streamText.doStream", "ai.toolCall", "ai.toolCall"]);

    const modelEvents = langfuseResult.eventDetails.filter(
      (detail) => detail.kind === "execution-event" && detail.event.summary === "ai.streamText.doStream",
    );
    const toolEvents = langfuseResult.eventDetails.filter(
      (detail) => detail.kind === "execution-event" && detail.event.summary === "ai.toolCall",
    );
    expect(modelEvents).toHaveLength(2);
    expect(toolEvents).toHaveLength(2);
    expect(JSON.stringify(modelEvents[0])).toContain('"kind":"model"');
    expect(JSON.stringify(toolEvents[0])).toContain('"kind":"tool"');
  });

  test("missing credentials or failing TraceSource emits warning diagnostic without failing Attempt verdict", () => {
    expect(missingCredsResult.attempt.verdict).toBe("passed");
    expect(missingCredsResult.trace.diagnostics.items.filter((item) => item.code === "telemetry-pull-incomplete")).toHaveLength(1);

    expect(failingSourceResult.attempt.verdict).toBe("passed");
    expect(failingSourceResult.trace.diagnostics.items.some((item) => item.code === "telemetry-pull-failed")).toBe(true);
  });

  test("custom defineTraceSource and config validation work as expected", () => {
    expect(customSourceResult.attempt.verdict).toBe("passed");
    const otlpTrace = customSourceResult.trace.execution.traces.find((item) => item.schema.id === "niceeval.otlp");
    expect(otlpTrace?.collection).toEqual({ state: "complete", limitations: [] });
    expect(customSourceResult.trace.execution.events).toHaveLength(2);
    expect(customSourceResult.trace.execution.events.every((event) => event.summary === "custom.llm")).toBe(true);

    expect(isTraceSource(LangfuseTraceSource())).toBe(true);
    expect(isTraceSource({ name: "fake" })).toBe(false);
    expect(() => defineConfig({ telemetry: { unknown: true } as never })).toThrow(TypeError);
    expect(() => LangfuseTraceSource({ baseUrl: "ftp://invalid.example.com" })).toThrow(TypeError);
    expect(() => LangfuseTraceSource({ publicKey: "pk", publicKeyEnv: "LANGFUSE_PUBLIC_KEY" })).toThrow(TypeError);
  });

  test("mapLangfuseTraceToSpans disambiguates inclusive vs disjoint cached token counts", () => {
    const disjoint = mapLangfuseTraceToSpans(
      {
        observations: [
          {
            id: "obs-1",
            type: "GENERATION",
            name: "gen",
            usageDetails: { input: 100, input_cache_read: 60, output: 40, total: 200 },
          },
        ],
      },
      "trace-1",
      1000,
    );
    expect(disjoint[0]!.attributes?.["gen_ai.usage.input_tokens"]).toBe(100);
    expect(disjoint[0]!.attributes?.["gen_ai.usage.cache_read_input_tokens"]).toBe(60);

    const inclusive = mapLangfuseTraceToSpans(
      {
        observations: [
          {
            id: "obs-2",
            type: "GENERATION",
            name: "gen",
            usageDetails: { input: 160, input_cache_read: 60, output: 40, total: 200 },
          },
        ],
      },
      "trace-2",
      1000,
    );
    expect(inclusive[0]!.attributes?.["gen_ai.usage.input_tokens"]).toBe(100);
    expect(inclusive[0]!.attributes?.["gen_ai.usage.cache_read_input_tokens"]).toBe(60);
  });
});
