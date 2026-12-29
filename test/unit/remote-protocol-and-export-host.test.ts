import { execFile } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { completeEvidenceCoverage } from "../../packages/niceeval/src/agents/index.ts";
import {
  exportInspectionBundle,
  exportRecord,
  exportRecordBytes,
  withInspectionReader,
  type ExportRecordBytesOptions,
  type ExportRecordOptions,
} from "../../packages/niceeval/src/inspection/host.ts";
import {
  REMOTE_PROJECT_NAME_HEADER,
  REMOTE_PROTOCOL_VERSION,
  REMOTE_PROTOCOL_VERSION_HEADER,
  Remote,
  RemoteEvalScoreSchema,
  RemoteEvalTokensSchema,
  RemoteLiveBatchPayloadSchema,
  RemoteLiveEventSchema,
  RemoteLivePayloadSchema,
  RemoteUploadResponseSchema,
  decodeRemoteLiveEvent,
  decodeRemoteLivePayload,
  decodeRemoteUploadResponse,
  type EvalResult,
  type InvocationSummary,
  type RemoteLiveEvent,
} from "../../packages/niceeval/src/runner/reporters/index.ts";
import { REMOTE_PROJECT_NAME_HEADER as REMOTE_HEADER_FROM_REMOTE } from "../../packages/niceeval/src/runner/reporters/remote.ts";

interface CapturedRequest {
  readonly path: string;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly body: Buffer;
}

async function startCaptureServer(options: { readonly liveStatus?: number; readonly uploadStatus?: number } = {}) {
  const requests: CapturedRequest[] = [];
  let liveStatus = options.liveStatus ?? 200;
  let uploadStatus = options.uploadStatus ?? 200;

  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const body = Buffer.concat(chunks);
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    requests.push({ path: url.pathname, headers: req.headers, body });

    if (url.pathname.endsWith("/live")) {
      res.writeHead(liveStatus, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: liveStatus < 400 }));
      return;
    }
    if (url.pathname.endsWith("/upload")) {
      res.writeHead(uploadStatus, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: uploadStatus < 400,
          importedRunIds: ["run_uploaded_1"],
          updatedRunIds: ["run_updated_1"],
          url: `http://127.0.0.1:${port}/projects/demo`,
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    setLiveStatus(status: number) {
      liveStatus = status;
    },
    setUploadStatus(status: number) {
      uploadStatus = status;
    },
    clear() {
      requests.length = 0;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function emptySummary(): InvocationSummary {
  return {
    name: undefined,
    startedAt: "2026-01-01T00:00:00.000Z",
    completedAt: "2026-01-01T00:00:01.000Z",
    passed: 0,
    failed: 0,
    skipped: 0,
    errored: 0,
    durationMs: 1000,
    usage: undefined,
    estimatedCostUSD: undefined,
    reusedAttempts: [],
    results: [],
    beforeCaches: { total: 0, hit: 0, prepared: 0, degraded: 0, failed: 0 },
  };
}

function baseEvalResult(overrides: Partial<EvalResult> = {}): EvalResult {
  return {
    id: "eval/alpha",
    experimentId: "study/alpha-exp",
    adapter: { name: "echo-agent", contract: "niceeval.agent/v1", behaviorRevision: "1" },
    model: "mock-model-v1",
    verdict: "passed",
    evaluationAlgorithm: "assert-first/v2",
    attempt: 1,
    durationMs: 250,
    failedAssertions: [],
    evaluationKind: "pass",
    evidenceCoverage: completeEvidenceCoverage,
    ...overrides,
  };
}

describe("Remote HTTP reporter protocol schemas and decoders", () => {
  test("exports canonical protocol constants and schemas from reporters barrel", () => {
    expect(REMOTE_PROTOCOL_VERSION).toBe("niceeval.remote/v1");
    expect(REMOTE_PROJECT_NAME_HEADER).toBe("X-NiceEval-Project-Name");
    expect(REMOTE_HEADER_FROM_REMOTE).toBe(REMOTE_PROJECT_NAME_HEADER);
    expect(REMOTE_PROTOCOL_VERSION_HEADER).toBe("X-NiceEval-Remote-Protocol");
    expect(RemoteEvalScoreSchema).toBeDefined();
    expect(RemoteEvalTokensSchema).toBeDefined();
    expect(RemoteLiveEventSchema).toBeDefined();
    expect(RemoteLiveBatchPayloadSchema).toBeDefined();
    expect(RemoteLivePayloadSchema).toBeDefined();
    expect(RemoteUploadResponseSchema).toBeDefined();
  });

  test("decodes all six live event variants individually and in batch envelopes", () => {
    const events: RemoteLiveEvent[] = [
      {
        type: "invocation:start",
        invocationId: "inv_1",
        startedAt: "2026-01-01T00:00:00.000Z",
        evalIds: ["eval/a", "eval/b"],
        totalAttempts: 2,
        runIds: { "exp/main": "run_1" },
      },
      {
        type: "eval:start",
        invocationId: "inv_1",
        evalId: "eval/a",
        experimentId: "exp/main",
        attempt: 1,
        model: "gpt-5",
        at: "2026-01-01T00:00:01.000Z",
      },
      {
        type: "attempt:phase",
        invocationId: "inv_1",
        evalId: "eval/a",
        experimentId: "exp/main",
        attempt: 1,
        phase: "eval.run",
        detail: "turn 1",
        at: "2026-01-01T00:00:02.000Z",
      },
      {
        type: "eval:complete",
        invocationId: "inv_1",
        evalId: "eval/a",
        experimentId: "exp/main",
        attempt: 1,
        model: "gpt-5",
        verdict: "scored",
        durationMs: 1234.5,
        costUSD: 0.042,
        score: { earned: 0, rawEarned: 8, possible: 10, zeroedByGate: true },
        tokens: { input: 500, output: 120, requests: 2 },
        at: "2026-01-01T00:00:03.000Z",
      },
      {
        type: "heartbeat",
        invocationId: "inv_1",
        at: "2026-01-01T00:00:04.000Z",
      },
      {
        type: "invocation:complete",
        invocationId: "inv_1",
        status: "completed",
        completedAt: "2026-01-01T00:00:05.000Z",
        uploadedRunIds: ["run_1"],
      },
    ];

    for (const event of events) {
      const single = decodeRemoteLiveEvent(event);
      expect(single.success).toBe(true);
      if (single.success) {
        expect(single.value).toEqual(event);
      }

      const normalized = decodeRemoteLivePayload(event);
      expect(normalized.success).toBe(true);
      if (normalized.success) {
        expect(normalized.value).toEqual({ events: [event] });
      }
    }

    const batch = decodeRemoteLivePayload({ events, projectName: "My Project" });
    expect(batch.success).toBe(true);
    if (batch.success) {
      expect(batch.value).toEqual({ events, projectName: "My Project" });
    }
  });

  test("rejects malformed live events, invalid numeric metrics, and invalid upload responses", () => {
    const invalidLiveInputs: unknown[] = [
      null,
      undefined,
      "heartbeat",
      42,
      {},
      { type: "unknown:event", invocationId: "inv_1" },
      { type: "heartbeat", invocationId: "inv_1" }, // missing `at`
      {
        type: "invocation:start",
        invocationId: "inv_1",
        startedAt: "2026-01-01T00:00:00.000Z",
        evalIds: ["a"],
        totalAttempts: -1,
        runIds: {},
      },
      {
        type: "eval:complete",
        invocationId: "inv_1",
        evalId: "a",
        attempt: 1,
        verdict: "scored",
        score: { earned: Number.NaN },
        at: "2026-01-01T00:00:00.000Z",
      },
      {
        type: "eval:complete",
        invocationId: "inv_1",
        evalId: "a",
        attempt: 1,
        verdict: "scored",
        score: { earned: 5, possible: -2 },
        at: "2026-01-01T00:00:00.000Z",
      },
      {
        type: "eval:complete",
        invocationId: "inv_1",
        evalId: "a",
        attempt: 1,
        verdict: "passed",
        tokens: { input: 12.5 },
        at: "2026-01-01T00:00:00.000Z",
      },
      {
        type: "eval:complete",
        invocationId: "inv_1",
        evalId: "a",
        attempt: 1,
        verdict: "passed",
        durationMs: -5,
        at: "2026-01-01T00:00:00.000Z",
      },
      { events: [{ type: "heartbeat", invocationId: "inv_1" }] },
    ];

    for (const bad of invalidLiveInputs) {
      expect(decodeRemoteLiveEvent(bad).success).toBe(false);
      expect(decodeRemoteLivePayload(bad).success).toBe(false);
    }

    expect(
      decodeRemoteUploadResponse({
        ok: true,
        importedRunIds: ["run_1"],
        updatedRunIds: [],
        url: "https://eval-center.example/projects/demo",
      }),
    ).toEqual({
      success: true,
      value: {
        importedRunIds: ["run_1"],
        updatedRunIds: [],
        url: "https://eval-center.example/projects/demo",
      },
    });
    expect(decodeRemoteUploadResponse({})).toEqual({ success: true, value: {} });
    expect(decodeRemoteUploadResponse(null).success).toBe(false);
    expect(decodeRemoteUploadResponse({ importedRunIds: "run_1" }).success).toBe(false);
    expect(decodeRemoteUploadResponse({ url: 123 }).success).toBe(false);
  });

  test("property: every valid generated RemoteLiveEvent normalizes losslessly through decodeRemoteLivePayload", () => {
    const scoreArb = fc.record(
      {
        earned: fc.double({ min: 0, max: 1000, noNaN: true, noDefaultInfinity: true }),
        rawEarned: fc.double({ min: 0, max: 1000, noNaN: true, noDefaultInfinity: true }),
        possible: fc.double({ min: 0, max: 1000, noNaN: true, noDefaultInfinity: true }),
        zeroedByGate: fc.boolean(),
      },
      { requiredKeys: ["earned"] },
    );
    const tokensArb = fc.record(
      {
        input: fc.nat(1_000_000),
        output: fc.nat(1_000_000),
        requests: fc.nat(1_000),
      },
      { requiredKeys: [] },
    );
    const eventArb: fc.Arbitrary<RemoteLiveEvent> = fc.oneof(
      fc.record({
        type: fc.constant("heartbeat" as const),
        invocationId: fc.string({ minLength: 1, maxLength: 24 }),
        at: fc.string({ minLength: 1, maxLength: 32 }),
      }),
      fc.record(
        {
          type: fc.constant("eval:complete" as const),
          invocationId: fc.string({ minLength: 1, maxLength: 24 }),
          evalId: fc.string({ minLength: 1, maxLength: 32 }),
          experimentId: fc.string({ minLength: 1, maxLength: 32 }),
          attempt: fc.nat(10),
          model: fc.string({ minLength: 1, maxLength: 32 }),
          verdict: fc.constantFrom("passed", "failed", "scored", "errored", "skipped"),
          durationMs: fc.double({ min: 0, max: 60_000, noNaN: true, noDefaultInfinity: true }),
          costUSD: fc.double({ min: 0, max: 100, noNaN: true, noDefaultInfinity: true }),
          score: scoreArb,
          tokens: tokensArb,
          error: fc.string({ maxLength: 64 }),
          at: fc.string({ minLength: 1, maxLength: 32 }),
        },
        { requiredKeys: ["type", "invocationId", "evalId", "attempt", "verdict", "at"] },
      ),
    );

    fc.assert(
      fc.property(eventArb, fc.option(fc.string({ minLength: 1, maxLength: 32 }), { nil: undefined }), (event, name) => {
        const single = decodeRemoteLivePayload(event);
        expect(single.success).toBe(true);
        if (single.success) {
          expect(single.value.events).toEqual([event]);
        }
        const batchInput = name === undefined ? { events: [event] } : { events: [event], projectName: name };
        const batch = decodeRemoteLivePayload(batchInput);
        expect(batch.success).toBe(true);
        if (batch.success) {
          expect(batch.value.events).toEqual([event]);
          expect(batch.value.projectName).toBe(name);
        }
      }),
      { numRuns: 30 },
    );
  });
});

describe("Remote() auth headers, protocol version header, and live score/tokens metrics", () => {
  let server: Awaited<ReturnType<typeof startCaptureServer>>;

  beforeAll(async () => {
    server = await startCaptureServer();
  });

  afterAll(async () => {
    await server.close();
  });

  test("sends protocol version and bearer token from config.token on both live and upload requests", async () => {
    server.clear();
    const reporter = Remote({
      url: server.url,
      project: "auth-demo",
      projectName: "Auth Demo",
      token: "  tok_config_secret  ",
      headers: { "X-Custom-Header": "yes" },
    });

    const summary = emptySummary();
    await reporter.onInvocationStart!([{ id: "eval/score" }]);
    await reporter.onEvent!({
      type: "eval:complete",
      result: baseEvalResult({
        id: "eval/score",
        verdict: "scored",
        evaluationKind: "score",
        durationMs: 420,
        estimatedCostUSD: 0.015,
        scoreResult: { status: "scored", score: 0, rawScore: 7.5, zeroedByGate: true },
        usage: {
          inputTokens: 100,
          cacheReadTokens: 250,
          cacheCreationTokens: 50,
          outputTokens: 80,
          requests: 3,
        },
      }),
    });
    await reporter.onEvent!({
      type: "eval:complete",
      result: baseEvalResult({
        id: "eval/pass-no-usage",
        verdict: "passed",
        evaluationKind: "pass",
        durationMs: 110,
      }),
    });
    await reporter.onEvent!({
      type: "invocation:saved",
      summary,
      projectRoot: "/tmp/demo-project",
      receipt: {
        invocationId: "inv_1",
        startedAt: summary.startedAt,
        completedAt: summary.completedAt,
        publicationCutoff: "cutoff",
        createdRunIds: ["run_1"],
        completion: "completed",
      },
      exportRecord: async (outPath) => {
        await writeFile(outPath, Buffer.from("portable-record-payload"));
      },
    });
    await reporter.onInvocationComplete!(summary);

    const liveReqs = server.requests.filter((req) => req.path.endsWith("/live"));
    const uploadReqs = server.requests.filter((req) => req.path.endsWith("/upload"));
    expect(liveReqs.length).toBeGreaterThanOrEqual(4);
    expect(uploadReqs).toHaveLength(1);

    for (const req of [...liveReqs, ...uploadReqs]) {
      expect(req.headers["authorization"]).toBe("Bearer tok_config_secret");
      expect(req.headers[REMOTE_PROTOCOL_VERSION_HEADER.toLowerCase()]).toBe(REMOTE_PROTOCOL_VERSION);
      expect(req.headers["x-custom-header"]).toBe("yes");
    }

    expect(uploadReqs[0]!.headers[REMOTE_PROJECT_NAME_HEADER.toLowerCase()]).toBe(encodeURIComponent("Auth Demo"));

    const decodedEvents: RemoteLiveEvent[] = [];
    for (const req of liveReqs) {
      const parsed: unknown = JSON.parse(req.body.toString("utf8"));
      const decoded = decodeRemoteLivePayload(parsed);
      expect(decoded.success).toBe(true);
      if (decoded.success) {
        expect(decoded.value.projectName).toBe("Auth Demo");
        decodedEvents.push(...decoded.value.events);
      }
    }

    const scoreEvent = decodedEvents.find((ev) => ev.type === "eval:complete" && ev.evalId === "eval/score");
    expect(scoreEvent).toBeDefined();
    if (scoreEvent && scoreEvent.type === "eval:complete") {
      expect(scoreEvent.score).toEqual({ earned: 0, rawEarned: 7.5, zeroedByGate: true });
      expect(scoreEvent.tokens).toEqual({ input: 400, output: 80, requests: 3 });
      expect(scoreEvent.costUSD).toBe(0.015);
      expect(scoreEvent.durationMs).toBe(420);
    }

    const passEvent = decodedEvents.find((ev) => ev.type === "eval:complete" && ev.evalId === "eval/pass-no-usage");
    expect(passEvent).toBeDefined();
    if (passEvent && passEvent.type === "eval:complete") {
      expect(passEvent.score).toBeUndefined();
      expect(passEvent.tokens).toBeUndefined();
    }

    const completeEvent = decodedEvents.find((ev) => ev.type === "invocation:complete");
    expect(completeEvent).toBeDefined();
    if (completeEvent && completeEvent.type === "invocation:complete") {
      expect(completeEvent.uploadedRunIds).toEqual(["run_uploaded_1", "run_updated_1"]);
    }
  });

  test("falls back to NICEEVAL_REPORT_TOKEN and preserves case-insensitive Authorization in config.headers", async () => {
    const prevToken = process.env.NICEEVAL_REPORT_TOKEN;
    process.env.NICEEVAL_REPORT_TOKEN = "env_secret_token";
    try {
      server.clear();
      const envReporter = Remote({ url: server.url, project: "env-token", uploadRecord: false });
      await envReporter.onInvocationStart!([]);
      await envReporter.onInvocationComplete!(emptySummary());
      expect(server.requests.length).toBeGreaterThanOrEqual(2);
      for (const req of server.requests) {
        expect(req.headers["authorization"]).toBe("Bearer env_secret_token");
        expect(req.headers[REMOTE_PROTOCOL_VERSION_HEADER.toLowerCase()]).toBe(REMOTE_PROTOCOL_VERSION);
      }

      // Lowercase `authorization` in config.headers must win over token/env without duplicating headers.
      server.clear();
      const headerOverrideReporter = Remote({
        url: server.url,
        project: "header-override",
        token: "ignored_token",
        headers: { authorization: "Basic dXNlcjpwYXNz" },
        uploadRecord: false,
      });
      await headerOverrideReporter.onInvocationStart!([]);
      await headerOverrideReporter.onInvocationComplete!(emptySummary());
      expect(server.requests.length).toBeGreaterThanOrEqual(2);
      for (const req of server.requests) {
        expect(req.headers["authorization"]).toBe("Basic dXNlcjpwYXNz");
      }

      // Explicit empty string token suppresses NICEEVAL_REPORT_TOKEN fallback.
      server.clear();
      const noAuthReporter = Remote({
        url: server.url,
        project: "no-auth",
        token: "   ",
        uploadRecord: false,
      });
      await noAuthReporter.onInvocationStart!([]);
      await noAuthReporter.onInvocationComplete!(emptySummary());
      expect(server.requests.length).toBeGreaterThanOrEqual(2);
      for (const req of server.requests) {
        expect(req.headers["authorization"]).toBeUndefined();
      }
    } finally {
      if (prevToken === undefined) delete process.env.NICEEVAL_REPORT_TOKEN;
      else process.env.NICEEVAL_REPORT_TOKEN = prevToken;
    }
  });

  test("omits score on non-scored ScoreFactAttemptOutcome and stays best-effort on live transport failure", async () => {
    server.clear();
    server.setLiveStatus(503);
    try {
      const reporter = Remote({ url: server.url, project: "best-effort", uploadRecord: false });
      await reporter.onInvocationStart!([{ id: "eval/err" }]);
      await reporter.onEvent!({
        type: "eval:complete",
        result: baseEvalResult({
          id: "eval/err",
          verdict: "errored",
          evaluationKind: "score",
          scoreResult: {
            status: "errored",
            rawScore: 0,
            errors: [
              {
                kind: "error",
                error: { class: "execution", code: "boom", message: "timed out" },
                factId: undefined,
                useSourceOrder: undefined,
              },
            ],
            issues: [],
          },
          error: {
            code: "boom",
            message: "timed out",
            origin: { scope: "attempt", phase: "eval.run" },
          },
        }),
      });
      await expect(reporter.onInvocationComplete!(emptySummary())).resolves.toBeUndefined();

      const completeReq = server.requests
        .map((req) => decodeRemoteLivePayload(JSON.parse(req.body.toString("utf8")) as unknown))
        .flatMap((res) => (res.success ? res.value.events : []))
        .find((ev) => ev.type === "eval:complete");
      expect(completeReq).toBeDefined();
      if (completeReq && completeReq.type === "eval:complete") {
        expect(completeReq.score).toBeUndefined();
        expect(completeReq.error).toBe("timed out");
      }
    } finally {
      server.setLiveStatus(200);
    }
  });
});

describe("Programmatic exportRecord() and exportRecordBytes() on niceeval/run/host", () => {
  let cwd = "";
  let studyRunId = "";
  let otherRunId = "";

  beforeAll(async () => {
    cwd = await mkdtemp(join(tmpdir(), "niceeval-export-host-"));
    await mkdir(join(cwd, "evals"), { recursive: true });
    await mkdir(join(cwd, "experiments", "study"), { recursive: true });
    await mkdir(join(cwd, "experiments", "other"), { recursive: true });

    const execFileAsync = promisify(execFile);
    const niceevalBin = fileURLToPath(new URL("../../packages/niceeval/bin/niceeval.js", import.meta.url));

    await writeFile(
      join(cwd, "niceeval.config.ts"),
      `import { defineConfig } from "niceeval";
export default defineConfig({ maxConcurrency: 1 });
`,
    );

    await writeFile(join(cwd, ".env"), "DEMO_API_KEY=export-host-secret-99887766\n");

    await writeFile(
      join(cwd, "agent.ts"),
      `import { completeEvidenceCoverage, defineAgent } from "niceeval/adapter";
export const echoAgent = defineAgent({
  name: "echo-agent",
  evidenceCoverage: completeEvidenceCoverage,
  async send(input) {
    const text = "Echo " + input.text + " secret=export-host-secret-99887766 path=/home/bob/work";
    return {
      status: "completed",
      data: text,
      events: [{ type: "message", role: "assistant", text }],
    };
  },
});
`,
    );

    await writeFile(
      join(cwd, "evals", "alpha.eval.ts"),
      `import { defineScoreEval } from "niceeval";
import { includes } from "niceeval/expect";

export default defineScoreEval({
  description: "Alpha score eval",
  async test(t) {
    const turn = await t.send("alpha");
    t.check(turn.reply, includes("alpha")).score(10).label("contains alpha");
  },
});
`,
    );

    await writeFile(
      join(cwd, "experiments", "study", "main.ts"),
      `import { defineExperiment } from "niceeval";
import { echoAgent } from "../../agent.ts";

export default defineExperiment({
  displayName: "Study Main",
  adapter: echoAgent,
  model: "mock-model-v1",
});
`,
    );

    await writeFile(
      join(cwd, "experiments", "other", "baseline.ts"),
      `import { defineExperiment } from "niceeval";
import { echoAgent } from "../../agent.ts";

export default defineExperiment({
  displayName: "Other Baseline",
  adapter: echoAgent,
  model: "mock-model-v0",
});
`,
    );

    const runExperiment = async (experimentSelector: string) => {
      const { stdout } = await execFileAsync(
        process.execPath,
        ["--conditions=niceeval-source", niceevalBin, "exp", "--experiment", experimentSelector, "--json"],
        { cwd, env: { ...process.env, NO_COLOR: "1" } },
      );
      for (const line of stdout.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("{")) continue;
        const parsed = JSON.parse(trimmed) as { type?: string; receipt?: { createdRunIds?: string[] }; createdRunIds?: string[] };
        const createdRunIds = parsed.receipt?.createdRunIds ?? parsed.createdRunIds;
        if (Array.isArray(createdRunIds) && createdRunIds.length > 0) {
          return createdRunIds[0]!;
        }
      }
      throw new Error(`Could not find createdRunIds in CLI output for ${experimentSelector}: ${stdout}`);
    };

    studyRunId = await runExperiment("study/main");
    otherRunId = await runExperiment("other/baseline");
  }, 60_000);

  afterAll(async () => {
    if (cwd) await rm(cwd, { recursive: true, force: true });
  });

  test("exportRecord exports selected runs by runIds or experimentPrefixes and enforces overwrite semantics", async () => {
    const outPath = join(cwd, "exports", "study.niceeval");
    const options: ExportRecordOptions = {
      cwd,
      outPath,
      experimentPrefixes: ["study"],
    };
    const receipt = await exportRecord(options);
    expect(receipt.runIds).toEqual([studyRunId]);
    expect(receipt.experimentIds).toEqual(["study/main"]);

    // Existing file without overwrite must fail cleanly.
    await expect(exportRecord(options)).rejects.toThrow(/already exists/i);

    // With overwrite: true, replaces atomically with a different selection.
    const replaced = await exportRecord({
      cwd,
      outPath,
      runIds: [otherRunId],
      overwrite: true,
    });
    expect(replaced.runIds).toEqual([otherRunId]);
    expect(replaced.experimentIds).toEqual(["other/baseline"]);

    const runs = await withInspectionReader({ cwd, recordPath: outPath }, (reader) => reader.listRuns());
    expect(runs.map((run) => run.runId)).toEqual([otherRunId]);
  });

  test("exportRecordBytes returns a valid portable SQLite Uint8Array, supports public redaction, and cleans up temp dirs", async () => {
    const tempDirsBefore = new Set(
      (await readdir(tmpdir())).filter((entry) => entry.startsWith("niceeval-export-bytes-")),
    );

    const bytesOptions: ExportRecordBytesOptions = {
      cwd,
      experimentPrefixes: ["study"],
      public: true,
      envFile: ".env",
    };
    const result = await exportRecordBytes(bytesOptions);
    expect(result.runIds).toEqual([studyRunId]);
    expect(result.experimentIds).toEqual(["study/main"]);
    expect(result.bytes).toBeInstanceOf(Uint8Array);
    expect(Buffer.isBuffer(result.bytes)).toBe(false);
    expect(result.bytes.byteOffset).toBe(0);
    expect(result.bytes.buffer.byteLength).toBe(result.bytes.byteLength);
    expect(Buffer.from(result.bytes.subarray(0, 16)).toString("utf8")).toBe("SQLite format 3\u0000");

    // Verify public redaction stripped secrets and host home paths.
    const rawLatin1 = Buffer.from(result.bytes).toString("latin1");
    expect(rawLatin1).not.toContain("export-host-secret-99887766");
    expect(rawLatin1).not.toContain("/home/bob/");

    // Verify the exported bytes form a valid readable portable Record.
    const verifyPath = join(cwd, "from-bytes.sqlite");
    await writeFile(verifyPath, result.bytes);
    const snapshot = await withInspectionReader({ cwd, recordPath: verifyPath }, (reader) =>
      reader.readRunSnapshot(studyRunId),
    );
    expect(snapshot.experimentId).toBe("study/main");
    expect(snapshot.score.earned).toBe(10);
    expect(snapshot.score.possible).toBe(10);

    // Failed exportRecordBytes must reject and still clean up its temporary directory.
    await expect(exportRecordBytes({ cwd, runIds: ["run_nonexistent_000"] })).rejects.toThrow();
    await expect(exportRecord({ cwd, outPath: join(cwd, "empty.sqlite") })).rejects.toThrow();

    const tempDirsAfter = (await readdir(tmpdir())).filter(
      (entry) => entry.startsWith("niceeval-export-bytes-") && !tempDirsBefore.has(entry),
    );
    expect(tempDirsAfter).toEqual([]);
  });
});
