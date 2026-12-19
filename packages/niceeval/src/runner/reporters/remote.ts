// Remote HTTP reporter: streams live progress events during `niceeval exp`
// and uploads the sealed portable `.niceeval` record on `invocation:saved`.
// Failures are best-effort and never interrupt or fail the local run.

import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Result, Schema } from "effect";
import type { Reporter, ReporterEvent } from "../../types.ts";
import { projectLifecyclePhase } from "../../inspection/lifecycle.ts";
import { reportActivity } from "../feedback/sink.ts";
import type { InvocationReceipt } from "../types.ts";

const REMOTE_REPORTER_TAG = Symbol.for("niceeval.reporter.remote");
export const REMOTE_PROJECT_NAME_HEADER = "X-NiceEval-Project-Name";

const RemoteUploadResponseSchema = Schema.Struct({
  importedRunIds: Schema.optional(Schema.Array(Schema.String)),
  updatedRunIds: Schema.optional(Schema.Array(Schema.String)),
  url: Schema.optional(Schema.String),
});

const decodeUploadResponse = Schema.decodeUnknownResult(RemoteUploadResponseSchema);

/** Configuration for the built-in Remote HTTP reporter. */
export interface RemoteConfig {
  /** Base URL of the remote receiver, e.g. "https://eval-report.example.com". Defaults to NICEEVAL_REPORT_URL. */
  url?: string | undefined;
  /** Project slug, e.g. "my-project". Defaults to NICEEVAL_REPORT_PROJECT or the project directory name. */
  project?: string | undefined;
  /** Optional display name sent to the receiver when creating or updating the project. */
  projectName?: string | undefined;
  /** Stream live progress events while the invocation runs. Defaults to true. */
  live?: boolean | undefined;
  /** Export and upload the sealed `.niceeval` record when the invocation is saved. Defaults to true. */
  uploadRecord?: boolean | undefined;
  /** Apply `--public` redaction (stripping `.env` secrets) before upload. Defaults to true. */
  redact?: boolean | undefined;
  /** Optional `.env` path relative to projectRoot used for secret redaction. Defaults to ".env". */
  envFile?: string | undefined;
  /** Optional extra HTTP headers included on every request. */
  headers?: Readonly<globalThis.Record<string, string>> | undefined;
  /** Timeout in ms for live progress POSTs. Defaults to 8000. */
  liveTimeoutMs?: number | undefined;
  /** Timeout in ms for `.niceeval` record uploads. Defaults to 120000. */
  uploadTimeoutMs?: number | undefined;
}

type TaggedReporter = Reporter & { readonly [REMOTE_REPORTER_TAG]?: true };

export function isRemoteReporter(reporter: Reporter): boolean {
  return (reporter as TaggedReporter)[REMOTE_REPORTER_TAG] === true;
}

function normalizeUrl(raw: string | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  return trimmed.replace(/\/+$/, "");
}

function sanitizeSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, "");
  return cleaned || "default";
}

function isDisabledByEnv(): boolean {
  const flag = process.env.NICEEVAL_REPORT_DISABLE;
  return flag === "1" || flag === "true";
}

/**
 * Built-in Remote reporter: pushes live execution progress and automatically
 * uploads the sealed `.niceeval` record once the invocation publishes locally.
 */
export function Remote(config: RemoteConfig = {}): Reporter {
  const baseUrl = normalizeUrl(config.url ?? process.env.NICEEVAL_REPORT_URL);
  const configuredProject = config.project ?? process.env.NICEEVAL_REPORT_PROJECT;
  const liveEnabled = config.live !== false;
  const uploadEnabled = config.uploadRecord !== false;
  const redact = config.redact !== false;
  const liveTimeoutMs = config.liveTimeoutMs ?? 8_000;
  const uploadTimeoutMs = config.uploadTimeoutMs ?? 120_000;

  const tagged = (reporter: Reporter): Reporter =>
    Object.defineProperty(reporter, REMOTE_REPORTER_TAG, { value: true, enumerable: false });

  if (!baseUrl || isDisabledByEnv()) {
    return tagged({});
  }

  let invocationId = `inv_${randomUUID()}`;
  let projectSlug = sanitizeSlug(configuredProject ?? basename(process.cwd()));
  let heartbeatTimer: NodeJS.Timeout | undefined;
  let pendingLive: Promise<void> = Promise.resolve();
  let completion: InvocationReceipt["completion"] = "completed";
  let uploaded = false;
  let uploadedRunIds: string[] = [];

  const postLive = async (payload: globalThis.Record<string, unknown>): Promise<void> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), liveTimeoutMs);
    timer.unref?.();
    try {
      await fetch(`${baseUrl}/api/projects/${encodeURIComponent(projectSlug)}/live`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...config.headers,
        },
        body: JSON.stringify(config.projectName ? { events: [payload], projectName: config.projectName } : payload),
        signal: controller.signal,
      });
    } catch {
      // Best-effort live stream: never break local evaluation.
    } finally {
      clearTimeout(timer);
    }
  };

  const enqueueLive = (payload: globalThis.Record<string, unknown>): void => {
    if (!liveEnabled) return;
    pendingLive = pendingLive.then(() => postLive(payload));
  };

  const stopHeartbeat = (): void => {
    if (heartbeatTimer !== undefined) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = undefined;
    }
  };

  return tagged({
    onInvocationStart(evals, shape) {
      invocationId = `inv_${randomUUID()}`;
      completion = "completed";
      uploaded = false;
      uploadedRunIds = [];
      const runIds: globalThis.Record<string, string> = {};
      if (shape?.runIds) {
        for (const [expId, runId] of shape.runIds.entries()) {
          runIds[expId] = runId;
        }
      }
      enqueueLive({
        type: "invocation:start",
        invocationId,
        startedAt: new Date().toISOString(),
        evalIds: evals.map((e) => e.id),
        totalAttempts: shape?.totalAttempts ?? evals.length,
        runIds,
      });
      if (liveEnabled) {
        stopHeartbeat();
        heartbeatTimer = setInterval(() => {
          enqueueLive({ type: "heartbeat", invocationId, at: new Date().toISOString() });
        }, 25_000);
        heartbeatTimer.unref?.();
      }
    },

    async onEvent(event: ReporterEvent) {
      switch (event.type) {
        case "eval:start":
          enqueueLive({
            type: "eval:start",
            invocationId,
            evalId: event.eval.id,
            experimentId: event.experimentId,
            attempt: event.attempt,
            model: event.model,
            at: new Date().toISOString(),
          });
          return;

        case "attempt:phase":
          enqueueLive({
            type: "attempt:phase",
            invocationId,
            evalId: event.evalId,
            experimentId: event.experimentId,
            attempt: event.attempt,
            phase: projectLifecyclePhase(event.phase),
            at: new Date().toISOString(),
          });
          return;

        case "eval:complete":
          enqueueLive({
            type: "eval:complete",
            invocationId,
            evalId: event.result.id,
            experimentId: event.result.experimentId,
            attempt: event.result.attempt,
            model: event.result.model,
            verdict: event.result.verdict,
            durationMs: event.result.durationMs,
            costUSD: event.result.estimatedCostUSD ?? event.result.usage?.costUSD,
            error: event.result.error?.message,
            at: new Date().toISOString(),
          });
          return;

        case "invocation:saved": {
          completion = event.receipt.completion;
          if (!configuredProject) {
            projectSlug = sanitizeSlug(basename(event.projectRoot));
          }
          if (!uploadEnabled || event.receipt.createdRunIds.length === 0) return;

          const tempDir = await mkdtemp(join(tmpdir(), "niceeval-remote-"));
          const outPath = join(tempDir, "runs.niceeval");
          try {
            await event.exportRecord(outPath, {
              public: redact,
              ...(config.envFile === undefined ? {} : { envFile: config.envFile }),
            });
            const bytes = await readFile(outPath);
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), uploadTimeoutMs);
            timer.unref?.();
            try {
              const headers: globalThis.Record<string, string> = {
                "Content-Type": "application/octet-stream",
                ...config.headers,
              };
              if (config.projectName) {
                headers[REMOTE_PROJECT_NAME_HEADER] = encodeURIComponent(config.projectName);
              }
              const res = await fetch(`${baseUrl}/api/projects/${encodeURIComponent(projectSlug)}/upload`, {
                method: "POST",
                headers,
                body: bytes,
                signal: controller.signal,
              });
              if (!res.ok) {
                const body = await res.text().catch(() => "");
                throw new Error(`HTTP ${res.status}: ${body.slice(0, 200)}`);
              }
              const rawPayload: unknown = await res.json().catch(() => ({}));
              const decoded = decodeUploadResponse(rawPayload);
              const payload = Result.isSuccess(decoded) ? decoded.success : {};
              uploadedRunIds = [...(payload.importedRunIds ?? []), ...(payload.updatedRunIds ?? [])];
              uploaded = true;
              const reportUrl = payload.url?.trim();
              reportActivity(
                reportUrl
                  ? `Remote report: ${reportUrl}`
                  : `Remote report: uploaded ${String(uploadedRunIds.length)} run(s) to ${baseUrl}`,
              );
            } finally {
              clearTimeout(timer);
            }
          } finally {
            await rm(tempDir, { recursive: true, force: true });
          }
          return;
        }
      }
    },

    async onInvocationComplete() {
      stopHeartbeat();
      enqueueLive({
        type: "invocation:complete",
        invocationId,
        status: completion,
        completedAt: new Date().toISOString(),
        uploadedRunIds: uploaded ? uploadedRunIds : [],
      });
      await pendingLive;
    },
  });
}
