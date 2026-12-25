// 跨进程保证：网络——Remote reporter 通过真实 HTTP 端点推送实时事件与封口后的 .niceeval 记录
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import fc from "fast-check";
import type { InvocationSummary } from "niceeval/reporters";
import { withInspectionReader } from "niceeval/inspection/host";
import { Remote } from "niceeval/reporters";
import { afterAll, beforeAll, expect, test } from "vitest";
import { runCliInProcess } from "../../packages/niceeval/src/cli/in-process.ts";
import { createRecordProject } from "../integration/fixtures/record-harness/project.ts";

async function invoke(cwd: string, argv: string[], env: Record<string, string> = {}) {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const code = await runCliInProcess({
    cwd,
    argv,
    env: { NO_COLOR: "1", ...env },
    stdin: Readable.from([]),
    stdout,
    stderr,
  });
  return {
    code,
    stdout: stdout.read()?.toString() ?? "",
    stderr: stderr.read()?.toString() ?? "",
  };
}

async function startMockReceiver() {
  const liveEvents: { project: string; body: Record<string, unknown> }[] = [];
  const uploads: { project: string; bytes: Buffer; projectName: string | undefined }[] = [];

  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const body = Buffer.concat(chunks);
    const url = new URL(req.url ?? "/", "http://127.0.0.1");

    const liveMatch = url.pathname.match(/^\/api\/projects\/([^/]+)\/live$/);
    if (liveMatch && req.method === "POST") {
      const parsed = JSON.parse(body.toString("utf8")) as Record<string, unknown>;
      liveEvents.push({ project: decodeURIComponent(liveMatch[1]!), body: parsed });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    const uploadMatch = url.pathname.match(/^\/api\/projects\/([^/]+)\/upload$/);
    if (uploadMatch && req.method === "POST") {
      const rawName = req.headers["x-niceeval-project-name"];
      uploads.push({
        project: decodeURIComponent(uploadMatch[1]!),
        bytes: body,
        projectName: typeof rawName === "string" ? decodeURIComponent(rawName) : undefined,
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          importedRunIds: ["uploaded"],
          updatedRunIds: [],
          url: `http://127.0.0.1:${port}/projects/${decodeURIComponent(uploadMatch[1]!)}`,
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
    liveEvents,
    uploads,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

let receiver: Awaited<ReturnType<typeof startMockReceiver>>;
let configProject: string;
let envProject: string;
let verifyDir: string;

beforeAll(async () => {
  receiver = await startMockReceiver();
  [configProject, envProject, verifyDir] = await Promise.all([
    createRecordProject("niceeval-remote-reporter-", { held: false }),
    createRecordProject("niceeval-env-remote-", { held: false }),
    mkdtemp(join(tmpdir(), "niceeval-remote-verify-")),
  ]);
  await writeFile(
    join(configProject, "niceeval.config.ts"),
    `import { defineConfig } from "niceeval";
    import { Remote } from "niceeval/reporters";
    export default defineConfig({
      reporters: [
        Remote({
          url: ${JSON.stringify(receiver.url)},
          project: "demo-project",
          projectName: "Demo Project",
        }),
      ],
    });`,
  );
  // Warm up CLI/Jiti module loading outside test timing budget.
  await invoke(configProject, ["exp", "--experiment", "runs", "--dry", "--json"]);
});

afterAll(async () => {
  await receiver.close();
  await Promise.all([
    rm(configProject, { recursive: true, force: true }),
    rm(envProject, { recursive: true, force: true }),
    rm(verifyDir, { recursive: true, force: true }),
  ]);
});

test("Remote reporter streams live events and uploads sealed portable .niceeval record on invocation:saved", async () => {
  receiver.liveEvents.length = 0;
  receiver.uploads.length = 0;

  const res = await invoke(configProject, ["exp", "--experiment", "runs", "--json"]);
  expect(res.code, res.stderr).toBe(0);

  const types = receiver.liveEvents.flatMap((entry) => {
    const events = Array.isArray(entry.body.events)
      ? (entry.body.events as Record<string, unknown>[])
      : [entry.body];
    return events.map((e) => String(e.type));
  });
  expect(types).toContain("invocation:start");
  expect(types).toContain("eval:start");
  expect(types).toContain("attempt:phase");
  expect(types).toContain("eval:complete");
  expect(types).toContain("invocation:complete");

  expect(receiver.uploads).toHaveLength(1);
  const upload = receiver.uploads[0]!;
  expect(upload.project).toBe("demo-project");
  expect(upload.projectName).toBe("Demo Project");
  expect(upload.bytes.byteLength).toBeGreaterThan(0);

  const recordPath = join(verifyDir, "uploaded.sqlite");
  await writeFile(recordPath, upload.bytes);
  const runHeaders = await withInspectionReader({ cwd: verifyDir, recordPath }, (reader) => reader.listRuns());
  expect(runHeaders.length).toBe(1);
  expect(runHeaders[0]!.experimentId).toBe("runs");
  expect(runHeaders[0]!.state).toBe("completed");
});

// @feature docs/feature/experiments/README.md#invocation-session
test("Remote reports the saved completion even when no record is uploaded", async () => {
  const reporter = Remote({ url: receiver.url, project: "completion", uploadRecord: false });
  const summary: InvocationSummary = {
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
  await fc.assert(
    fc.asyncProperty(fc.constantFrom("completed", "interrupted", "failed"), async (completion) => {
      receiver.liveEvents.length = 0;
      await reporter.onInvocationStart!([]);
      await reporter.onEvent!({
        type: "invocation:saved",
        summary,
        projectRoot: configProject,
        receipt: {
          invocationId: "inv_test",
          startedAt: summary.startedAt,
          completedAt: summary.completedAt,
          publicationCutoff: "cutoff",
          createdRunIds: [],
          completion,
        },
        exportRecord: async () => {
          throw new Error("Unexpected export");
        },
      });
      await reporter.onInvocationComplete!(summary);
      expect(receiver.liveEvents.at(-1)?.body).toMatchObject({ type: "invocation:complete", status: completion });
    }),
    { numRuns: 6, examples: [["failed"], ["interrupted"], ["completed"]] },
  );
});

test("NICEEVAL_REPORT_URL auto-attaches Remote reporter without modifying niceeval.config.ts", async () => {
  receiver.liveEvents.length = 0;
  receiver.uploads.length = 0;
  const prevUrl = process.env.NICEEVAL_REPORT_URL;
  const prevProject = process.env.NICEEVAL_REPORT_PROJECT;
  process.env.NICEEVAL_REPORT_URL = receiver.url;
  process.env.NICEEVAL_REPORT_PROJECT = "auto-env-project";
  try {
    const res = await invoke(envProject, ["exp", "--experiment", "runs", "--json"]);
    expect(res.code, res.stderr).toBe(0);
    expect(receiver.uploads).toHaveLength(1);
    expect(receiver.uploads[0]!.project).toBe("auto-env-project");
    expect(receiver.liveEvents.some((e) => e.project === "auto-env-project")).toBe(true);
  } finally {
    if (prevUrl === undefined) delete process.env.NICEEVAL_REPORT_URL;
    else process.env.NICEEVAL_REPORT_URL = prevUrl;
    if (prevProject === undefined) delete process.env.NICEEVAL_REPORT_PROJECT;
    else process.env.NICEEVAL_REPORT_PROJECT = prevProject;
  }
});
