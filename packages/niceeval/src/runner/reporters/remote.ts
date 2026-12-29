// Remote HTTP reporter: streams live progress events during `niceeval exp`
// and uploads the sealed portable `.niceeval` record on `invocation:saved`.
// Failures are best-effort and never interrupt or fail the local run.

import { randomUUID } from "node:crypto";
import { chmod, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { EvalResult, Reporter, ReporterEvent } from "../../types.ts";
import { projectLifecyclePhase } from "../../inspection/lifecycle.ts";
import { reportActivity } from "../feedback/sink.ts";
import type { InvocationReceipt } from "../types.ts";
import {
  REMOTE_PROJECT_NAME_HEADER,
  REMOTE_PROTOCOL_VERSION,
  REMOTE_PROTOCOL_VERSION_HEADER,
  decodeRemoteUploadResponse,
  type RemoteEvalScore,
  type RemoteEvalTokens,
  type RemoteLiveEvent,
  type RemoteLivePayload,
} from "./remote-protocol.ts";

export { REMOTE_PROJECT_NAME_HEADER } from "./remote-protocol.ts";

const REMOTE_REPORTER_TAG = Symbol.for("niceeval.reporter.remote");

/** Configuration for the built-in Remote HTTP reporter. */
export interface RemoteConfig {
  /** Base URL of the remote receiver, e.g. "https://eval-report.example.com". Defaults to NICEEVAL_REPORT_URL. */
  url?: string | undefined;
  /** Project slug, e.g. "my-project". Defaults to NICEEVAL_REPORT_PROJECT or the project directory name. */
  project?: string | undefined;
  /** Optional display name sent to the receiver when creating or updating the project. */
  projectName?: string | undefined;
  /** Optional bearer token sent as `Authorization: Bearer <token>`. Defaults to NICEEVAL_REPORT_TOKEN. */
  token?: string | undefined;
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

/** Returns whether a Reporter instance was created by {@link Remote}. */
export function isRemoteReporter(reporter: Reporter): boolean {
  return (reporter as TaggedReporter)[REMOTE_REPORTER_TAG] === true;
}

function normalizeUrl(raw: string | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  return trimmed.replace(/\/+$/, "");
}

function normalizeToken(raw: string | undefined): string | null {
  const trimmed = raw?.trim();
  return trimmed ? trimmed : null;
}

function hasHeaderCaseInsensitive(
  headers: Readonly<globalThis.Record<string, string>> | undefined,
  name: string,
): boolean {
  if (!headers) return false;
  const target = name.toLowerCase();
  return Object.keys(headers).some((key) => key.toLowerCase() === target);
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

function nonNegativeFinite(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function nonNegativeSafeInt(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function extractRemoteScore(result: EvalResult): RemoteEvalScore | undefined {
  const scoreResult = result.scoreResult;
  if (scoreResult?.status !== "scored" || !Number.isFinite(scoreResult.score)) return undefined;
  return {
    earned: scoreResult.score,
    ...(Number.isFinite(scoreResult.rawScore) ? { rawEarned: scoreResult.rawScore } : {}),
    zeroedByGate: scoreResult.zeroedByGate,
  };
}

function extractRemoteTokens(usage: EvalResult["usage"]): RemoteEvalTokens | undefined {
  if (!usage) return undefined;
  const inputBuckets = [usage.inputTokens, usage.cacheReadTokens, usage.cacheCreationTokens].filter(
    (value): value is number => nonNegativeSafeInt(value) !== undefined,
  );
  const inputSum = inputBuckets.length > 0 ? inputBuckets.reduce((sum, value) => sum + value, 0) : undefined;
  const input = nonNegativeSafeInt(inputSum);
  const output = nonNegativeSafeInt(usage.outputTokens);
  const requests = nonNegativeSafeInt(usage.requests);
  if (input === undefined && output === undefined && requests === undefined) return undefined;
  return {
    ...(input === undefined ? {} : { input }),
    ...(output === undefined ? {} : { output }),
    ...(requests === undefined ? {} : { requests }),
  };
}

/**
 * Built-in Remote reporter: pushes live execution progress and automatically
 * uploads the sealed `.niceeval` record once the invocation publishes locally.
 */
export function Remote(config: RemoteConfig = {}): Reporter {
  const baseUrl = normalizeUrl(config.url ?? process.env.NICEEVAL_REPORT_URL);
  const configuredProject = config.project ?? process.env.NICEEVAL_REPORT_PROJECT;
  const token = normalizeToken(config.token ?? process.env.NICEEVAL_REPORT_TOKEN);
  const hasExplicitAuthorization = hasHeaderCaseInsensitive(config.headers, "authorization");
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

  const buildHeaders = (contentType: string, projectNameHeader?: string): globalThis.Record<string, string> => {
    const headers: globalThis.Record<string, string> = {
      "Content-Type": contentType,
      [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION,
      ...(token !== null && !hasExplicitAuthorization ? { Authorization: `Bearer ${token}` } : {}),
      ...config.headers,
    };
    if (projectNameHeader !== undefined) {
      headers[REMOTE_PROJECT_NAME_HEADER] = projectNameHeader;
    }
    return headers;
  };

  const postLive = async (event: RemoteLiveEvent): Promise<void> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), liveTimeoutMs);
    timer.unref?.();
    const payload: RemoteLivePayload = config.projectName
      ? { events: [event], projectName: config.projectName }
      : event;
    try {
      await fetch(`${baseUrl}/api/projects/${encodeURIComponent(projectSlug)}/live`, {
        method: "POST",
        headers: buildHeaders("application/json"),
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
    } catch {
      // Best-effort live stream: never break local evaluation.
    } finally {
      clearTimeout(timer);
    }
  };

  const enqueueLive = (event: RemoteLiveEvent): void => {
    if (!liveEnabled) return;
    pendingLive = pendingLive.then(() => postLive(event));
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
            ...(event.experimentId === undefined ? {} : { experimentId: event.experimentId }),
            attempt: event.attempt,
            ...(event.model === undefined ? {} : { model: event.model }),
            at: new Date().toISOString(),
          });
          return;

        case "attempt:phase":
          enqueueLive({
            type: "attempt:phase",
            invocationId,
            evalId: event.evalId,
            ...(event.experimentId === undefined ? {} : { experimentId: event.experimentId }),
            attempt: event.attempt,
            phase: projectLifecyclePhase(event.phase),
            at: new Date().toISOString(),
          });
          return;

        case "eval:complete": {
          const durationMs = nonNegativeFinite(event.result.durationMs);
          const costUSD = nonNegativeFinite(event.result.estimatedCostUSD ?? event.result.usage?.costUSD);
          const score = extractRemoteScore(event.result);
          const tokens = extractRemoteTokens(event.result.usage);
          const errorMessage = event.result.error?.message;
          enqueueLive({
            type: "eval:complete",
            invocationId,
            evalId: event.result.id,
            ...(event.result.experimentId === undefined ? {} : { experimentId: event.result.experimentId }),
            attempt: event.result.attempt,
            ...(event.result.model === undefined ? {} : { model: event.result.model }),
            verdict: event.result.verdict,
            ...(durationMs === undefined ? {} : { durationMs }),
            ...(costUSD === undefined ? {} : { costUSD }),
            ...(score === undefined ? {} : { score }),
            ...(tokens === undefined ? {} : { tokens }),
            ...(errorMessage === undefined ? {} : { error: errorMessage }),
            at: new Date().toISOString(),
          });
          return;
        }

        case "invocation:saved": {
          completion = event.receipt.completion;
          if (!configuredProject) {
            projectSlug = sanitizeSlug(basename(event.projectRoot));
          }
          if (!uploadEnabled || event.receipt.createdRunIds.length === 0) return;

          const tempDir = await mkdtemp(join(tmpdir(), "niceeval-remote-"));
          const outPath = join(tempDir, "runs.niceeval");
          try {
            await chmod(tempDir, 0o700);
            await event.exportRecord(outPath, {
              public: redact,
              ...(config.envFile === undefined ? {} : { envFile: config.envFile }),
            });
            const bytes = await readFile(outPath);
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), uploadTimeoutMs);
            timer.unref?.();
            try {
              const headers = buildHeaders(
                "application/octet-stream",
                config.projectName ? encodeURIComponent(config.projectName) : undefined,
              );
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
              const decoded = decodeRemoteUploadResponse(rawPayload);
              const payload = decoded.success ? decoded.value : {};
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
            await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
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
