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
  let v4Server: ReturnType<typeof createServer>;
  let legacyServer: ReturnType<typeof createServer>;
  let v4BaseUrl = "";
  let legacyBaseUrl = "";
  const v4PollCounts = new Map<string, number>();
  const v4FieldsSeen: string[] = [];
  const v4AuthHeaders: string[] = [];
  const legacyPollCounts = new Map<string, number>();

  let langfuseV4Result: ObservedAttempt;
  let langfuseLegacyResult: ObservedAttempt;
  let missingCredsResult: ObservedAttempt;
  let failingSourceResult: ObservedAttempt;
  let customSourceResult: ObservedAttempt;

  beforeAll(async () => {
    // Mock Langfuse v4 events_only server: /api/public/v2/observations with cursor pagination; /api/public/traces returns 404.
    v4Server = createServer((req: IncomingMessage, res: ServerResponse) => {
      v4AuthHeaders.push(req.headers.authorization ?? "");
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname !== "/api/public/v2/observations") {
        res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ message: "events_only mode" }));
        return;
      }
      const traceId = url.searchParams.get("traceId") ?? "";
      const cursor = url.searchParams.get("cursor");
      v4FieldsSeen.push(url.searchParams.get("fields") ?? "");

      if (!cursor) {
        const seen = (v4PollCounts.get(traceId) ?? 0) + 1;
        v4PollCounts.set(traceId, seen);
        if (seen === 1) {
          res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [], meta: {} }));
          return;
        }
        const now = Date.now();
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            data: [
              {
                id: `gen-${traceId.slice(0, 8)}`,
                traceId,
                type: "GENERATION",
                name: "chat gpt-6.3-astra",
                startTime: new Date(now - 400).toISOString(),
                endTime: new Date(now - 100).toISOString(),
                model: "gpt-6.3-astra",
                level: "DEFAULT",
                usageDetails: {
                  input: 120,
                  input_cached_tokens: 80,
                  output: 45,
                  total: 245,
                },
                metadata: {
                  "attributes.gen_ai.operation.name": "chat",
                  "attributes.gen_ai.response.model": "gpt-6.3-astra",
                  "attributes.ai.prompt.messages": "SHOULD_BE_REDACTED",
                },
              },
            ],
            meta: { cursor: "page-2" },
          }),
        );
        return;
      }

      const now = Date.now();
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          data: [
            {
              id: `tool-${traceId.slice(0, 8)}`,
              traceId,
              parentObservationId: `gen-${traceId.slice(0, 8)}`,
              type: "TOOL",
              name: "search_book",
              startTime: new Date(now - 300).toISOString(),
              endTime: new Date(now - 200).toISOString(),
              level: "DEFAULT",
              metadata: {
                "attributes.gen_ai.tool.call.id": `call-${traceId.slice(0, 8)}`,
                "attributes.gen_ai.tool.name": "search_book",
                "attributes.ai.toolCall.args": "SHOULD_BE_REDACTED",
              },
            },
          ],
          meta: { cursor: null },
        }),
      );
    });

    // Mock legacy Langfuse v2/v3 server: /api/public/v2/observations returns 404, /api/public/traces/:traceId returns observations.
    legacyServer = createServer((req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const match = /^\/api\/public\/traces\/([^/]+)$/.exec(url.pathname);
      if (!match) {
        res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ message: "not found" }));
        return;
      }
      const traceId = decodeURIComponent(match[1]!);
      const seen = (legacyPollCounts.get(traceId) ?? 0) + 1;
      legacyPollCounts.set(traceId, seen);
      if (seen === 1) {
        res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ message: "not found" }));
        return;
      }
      const now = Date.now();
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          id: traceId,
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
              usageDetails: { input: 120, input_cache_read: 80, output: 45, total: 245 },
              metadata: { attributes: { "ai.prompt.messages": "SHOULD_BE_REDACTED" } },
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
                },
              },
            },
          ],
        }),
      );
    });

    await Promise.all([
      new Promise<void>((resolve) => v4Server.listen(0, "127.0.0.1", () => resolve())),
      new Promise<void>((resolve) => legacyServer.listen(0, "127.0.0.1", () => resolve())),
    ]);
    v4BaseUrl = `http://127.0.0.1:${(v4Server.address() as AddressInfo).port}`;
    legacyBaseUrl = `http://127.0.0.1:${(legacyServer.address() as AddressInfo).port}`;

    const runScenario = async (config: Config): Promise<ObservedAttempt> => {
      const project = await makeProject();
      try {
        return await runAttemptWithConfig(project.cwd, "pull", config);
      } finally {
        await project.dispose();
      }
    };

    const langfuseV4Source = LangfuseTraceSource({
      baseUrl: v4BaseUrl,
      publicKey: "pk-lf-v4",
      secretKey: "sk-lf-v4",
      pollIntervalMs: 20,
      pollTimeoutMs: 2_000,
    });
    const langfuseLegacySource = LangfuseTraceSource({
      baseUrl: legacyBaseUrl,
      publicKey: "pk-lf-test",
      secretKey: "sk-lf-test",
      pollIntervalMs: 20,
      pollTimeoutMs: 2_000,
    });
    const missingCredsSource = LangfuseTraceSource({
      baseUrl: v4BaseUrl,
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

    [langfuseV4Result, langfuseLegacyResult, missingCredsResult, failingSourceResult, customSourceResult] =
      await Promise.all([
        runScenario(defineConfig({ maxConcurrency: 1, telemetry: langfuseV4Source })),
        runScenario(defineConfig({ maxConcurrency: 1, telemetry: langfuseLegacySource })),
        runScenario(defineConfig({ maxConcurrency: 1, telemetry: missingCredsSource })),
        runScenario(defineConfig({ maxConcurrency: 1, telemetry: throwingSource })),
        runScenario(defineConfig({ maxConcurrency: 1, telemetry: customSource })),
      ]);
  }, 30_000);

  afterAll(async () => {
    await Promise.all([
      new Promise<void>((resolve) => v4Server.close(() => resolve())),
      new Promise<void>((resolve) => legacyServer.close(() => resolve())),
    ]);
  });

  test("LangfuseTraceSource works natively with Langfuse v4 v2/observations, cursor pagination, and server-side IO omission", () => {
    expect(langfuseV4Result.attempt.verdict).toBe("passed");
    expect(langfuseV4Result.observed).toHaveLength(2);

    const traceIds: string[] = [];
    for (const entry of langfuseV4Result.observed) {
      expect(entry.endpoint).toBeUndefined();
      const match = TRACEPARENT_PATTERN.exec(entry.traceparent);
      expect(match).not.toBeNull();
      traceIds.push(match![1]!);
    }
    expect(new Set(traceIds).size).toBe(2);

    const expectedAuth = `Basic ${Buffer.from("pk-lf-v4:sk-lf-v4").toString("base64")}`;
    expect(v4AuthHeaders.every((header) => header === expectedAuth)).toBe(true);
    expect(v4FieldsSeen.every((fields) => fields === "core,basic,time,model,usage,metadata")).toBe(true);
    for (const traceId of traceIds) {
      expect(v4PollCounts.get(traceId)).toBe(2);
    }

    const otlpTrace = langfuseV4Result.trace.execution.traces.find((item) => item.schema.id === "niceeval.otlp");
    expect(otlpTrace?.collection).toEqual({ state: "complete", limitations: [] });
    expect(langfuseV4Result.trace.execution.events).toHaveLength(4);

    const serialized = JSON.stringify({
      events: langfuseV4Result.trace.execution.events,
      details: langfuseV4Result.eventDetails,
    });
    expect(serialized).not.toContain("SHOULD_BE_REDACTED");

    const names = langfuseV4Result.trace.execution.events.map((event) => event.summary).sort();
    expect(names).toEqual(["chat gpt-6.3-astra", "chat gpt-6.3-astra", "search_book", "search_book"]);
  });

  test("LangfuseTraceSource falls back to legacy /api/public/traces/:traceId and strips prompt/output bodies", () => {
    expect(langfuseLegacyResult.attempt.verdict).toBe("passed");
    expect(langfuseLegacyResult.trace.execution.events).toHaveLength(4);

    const serialized = JSON.stringify({
      events: langfuseLegacyResult.trace.execution.events,
      details: langfuseLegacyResult.eventDetails,
    });
    expect(serialized).not.toContain("DO_NOT_LEAK_PROMPT_BODY");
    expect(serialized).not.toContain("DO_NOT_LEAK_OUTPUT_BODY");
    expect(serialized).not.toContain("DO_NOT_LEAK_TOOL_INPUT");
    expect(serialized).not.toContain("SHOULD_BE_REDACTED");

    const modelEvents = langfuseLegacyResult.eventDetails.filter(
      (detail) => detail.kind === "execution-event" && detail.event.summary === "ai.streamText.doStream",
    );
    const toolEvents = langfuseLegacyResult.eventDetails.filter(
      (detail) => detail.kind === "execution-event" && detail.event.summary === "ai.toolCall",
    );
    expect(modelEvents).toHaveLength(2);
    expect(toolEvents).toHaveLength(2);
    expect(JSON.stringify(modelEvents[0])).toContain('"kind":"model"');
    expect(JSON.stringify(toolEvents[0])).toContain('"kind":"tool"');
  });

  test("missing credentials or failing TraceSource emits warning diagnostic without failing Attempt verdict", () => {
    expect(missingCredsResult.attempt.verdict).toBe("passed");
    expect(
      missingCredsResult.trace.diagnostics.items.filter((item) => item.code === "telemetry-pull-incomplete"),
    ).toHaveLength(1);

    expect(failingSourceResult.attempt.verdict).toBe("passed");
    expect(failingSourceResult.trace.diagnostics.items.some((item) => item.code === "telemetry-pull-failed")).toBe(
      true,
    );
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

  test("mapLangfuseTraceToSpans handles Langfuse v4 flattened metadata and inclusive vs disjoint usage", () => {
    const v4 = mapLangfuseTraceToSpans(
      {
        observations: [
          {
            id: "obs-v4",
            type: "GENERATION",
            name: "chat gpt-6.3-astra",
            model: "gpt-6.3-astra",
            usageDetails: { input: 100, input_cached_tokens: 60, output: 40, total: 200 },
            metadata: {
              "attributes.gen_ai.operation.name": "chat",
              "attributes.gen_ai.response.model": "gpt-6.3-astra",
              "attributes.ai.prompt.messages": "SECRET",
            },
          },
        ],
      },
      "trace-v4",
      1000,
    );
    expect(v4[0]!.attributes?.["gen_ai.usage.input_tokens"]).toBe(100);
    expect(v4[0]!.attributes?.["gen_ai.usage.cache_read_input_tokens"]).toBe(60);
    expect(v4[0]!.attributes?.["gen_ai.operation.name"]).toBe("chat");
    expect(JSON.stringify(v4)).not.toContain("SECRET");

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
