import { Predicate, Result, Schema } from "effect";
import type { JsonValue, TraceSpan } from "../../types.ts";
import { GENAI_OP, OP_CHAT, OP_EMBEDDINGS, OP_EXECUTE_TOOL, OP_INVOKE_AGENT } from "../otlp/canonical.ts";
import {
  defineTraceSource,
  type TraceSource,
  type TraceSourceFetchInput,
  type TraceSourceFetchResult,
} from "./source.ts";

const DEFAULT_LANGFUSE_BASE_URL = "https://cloud.langfuse.com";
const DEFAULT_PUBLIC_KEY_ENV = "LANGFUSE_PUBLIC_KEY";
const DEFAULT_SECRET_KEY_ENV = "LANGFUSE_SECRET_KEY";
const DEFAULT_POLL_TIMEOUT_MS = 8_000;
const DEFAULT_POLL_INTERVAL_MS = 500;
const MAX_POLL_TIMEOUT_MS = 30_000;
const MAX_POLL_INTERVAL_MS = 5_000;
const MAX_URL_BYTES = 8 * 1024;
const MAX_OBSERVATION_PAGES = 20;
const V2_OBSERVATION_FIELDS = "core,basic,time,model,usage,metadata";
const utf8 = new TextEncoder();

/** Options for pulling OpenTelemetry traces from Langfuse Public API (v4 `/api/public/v2/observations` with v2/v3 `/api/public/traces/:traceId` fallback). */
export interface LangfuseTraceSourceOptions {
  /**
   * Langfuse base URL (for example `"https://cloud.langfuse.com"` or a self-hosted instance).
   * Omit to use `"https://cloud.langfuse.com"`. Pass `process.env.LANGFUSE_BASE_URL` in
   * `niceeval.config.ts` when configuring a self-hosted endpoint from environment variables.
   */
  readonly baseUrl?: string | undefined;
  /** Environment variable name holding the Langfuse public key; defaults to `"LANGFUSE_PUBLIC_KEY"`. */
  readonly publicKeyEnv?: string | undefined;
  /** Environment variable name holding the Langfuse secret key; defaults to `"LANGFUSE_SECRET_KEY"`. */
  readonly secretKeyEnv?: string | undefined;
  /** Inline Langfuse public key (mutually exclusive with `publicKeyEnv`); mainly for tests. */
  readonly publicKey?: string | undefined;
  /** Inline Langfuse secret key (mutually exclusive with `secretKeyEnv`); mainly for tests. */
  readonly secretKey?: string | undefined;
  /** Extra HTTP headers sent to Langfuse (for example proxy or access headers). */
  readonly headers?: Readonly<Record<string, string>> | undefined;
  /** Maximum milliseconds to poll Langfuse for each trace's observations (default `8000`, max `30000`). */
  readonly pollTimeoutMs?: number | undefined;
  /** Polling interval in milliseconds while waiting for Langfuse ingestion (default `500`, max `5000`). */
  readonly pollIntervalMs?: number | undefined;
}

const NullableString = Schema.NullOr(Schema.String);
const NullableNumber = Schema.NullOr(Schema.Number);

const LangfuseUsageSchema = Schema.Struct({
  input: Schema.optional(NullableNumber),
  output: Schema.optional(NullableNumber),
  total: Schema.optional(NullableNumber),
  promptTokens: Schema.optional(NullableNumber),
  completionTokens: Schema.optional(NullableNumber),
});

const LangfuseObservationSchema = Schema.Struct({
  id: Schema.String,
  traceId: Schema.optional(NullableString),
  parentObservationId: Schema.optional(NullableString),
  type: Schema.optional(NullableString),
  name: Schema.optional(NullableString),
  startTime: Schema.optional(NullableString),
  endTime: Schema.optional(NullableString),
  model: Schema.optional(NullableString),
  providedModelName: Schema.optional(NullableString),
  level: Schema.optional(NullableString),
  statusMessage: Schema.optional(NullableString),
  usageDetails: Schema.optional(Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown))),
  usage: Schema.optional(Schema.NullOr(LangfuseUsageSchema)),
  metadata: Schema.optional(Schema.NullOr(Schema.Unknown)),
});

const LangfuseTracePayloadSchema = Schema.Struct({
  id: Schema.optional(NullableString),
  name: Schema.optional(NullableString),
  timestamp: Schema.optional(NullableString),
  observations: Schema.optional(Schema.NullOr(Schema.Array(LangfuseObservationSchema))),
});

const LangfuseV2ObservationsPayloadSchema = Schema.Struct({
  data: Schema.Array(LangfuseObservationSchema),
  meta: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        cursor: Schema.optional(NullableString),
      }),
    ),
  ),
});

type LangfuseObservation = Schema.Schema.Type<typeof LangfuseObservationSchema>;
type LangfuseTracePayload = Schema.Schema.Type<typeof LangfuseTracePayloadSchema>;

const ALLOWED_OPTIONS = new Set([
  "baseUrl",
  "publicKeyEnv",
  "secretKeyEnv",
  "publicKey",
  "secretKey",
  "headers",
  "pollTimeoutMs",
  "pollIntervalMs",
]);

function boundedText(value: unknown, label: string, maxBytes = MAX_URL_BYTES): string {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    utf8.encode(value).byteLength > maxBytes ||
    /\p{Cc}/u.test(value)
  ) {
    throw new TypeError(`${label} must be a non-empty control-free string`);
  }
  return value;
}

function normalizedBaseUrl(value: unknown, label: string): string {
  const candidate = value === undefined ? DEFAULT_LANGFUSE_BASE_URL : boundedText(value, label);
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new TypeError(`${label} must be an absolute http(s) URL without userinfo, query, or fragment`);
  }
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    throw new TypeError(`${label} must be an absolute http(s) URL without userinfo, query, or fragment`);
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/u, "")}`;
}

function normalizedEnvName(value: unknown, fallback: string, label: string): string {
  const candidate = value === undefined ? fallback : boundedText(value, label);
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(candidate)) {
    throw new TypeError(`${label} must be a valid environment variable name`);
  }
  return candidate;
}

function normalizedPositiveInt(value: unknown, fallback: number, max: number, label: string): number {
  const candidate = value === undefined ? fallback : value;
  if (typeof candidate !== "number" || !Number.isSafeInteger(candidate) || candidate <= 0 || candidate > max) {
    throw new TypeError(`${label} must be a positive safe integer at most ${max}`);
  }
  return candidate;
}

function normalizedHeaders(value: unknown, label: string): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  if (!Predicate.isObject(value) || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object`);
  }
  const headers: Record<string, string> = {};
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string" || key.trim().length === 0 || /\p{Cc}/u.test(key)) {
      throw new TypeError(`${label} keys must be non-empty control-free strings`);
    }
    const val = Reflect.get(value, key);
    if (typeof val !== "string" || val.trim().length === 0 || /\p{Cc}/u.test(val)) {
      throw new TypeError(`${label}.${key} must be a non-empty control-free string`);
    }
    headers[key] = val;
  }
  return headers;
}

function parseIsoMs(iso: string | null | undefined): number | undefined {
  if (typeof iso !== "string" || iso.length === 0) return undefined;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : undefined;
}

function finiteNonNegative(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function firstPositive(...values: readonly unknown[]): number | undefined {
  for (const value of values) {
    const num = finiteNonNegative(value);
    if (num !== undefined && num > 0) return num;
  }
  return undefined;
}

function toJsonScalar(value: unknown): JsonValue | undefined {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return undefined;
}

function isRedactedAttributeKey(key: string): boolean {
  const lower = key.toLowerCase();
  if (lower.startsWith("gen_ai.usage.")) return false;
  return (
    lower.includes("prompt") ||
    lower.includes("completion") ||
    lower.includes("input") ||
    lower.includes("output") ||
    lower.includes("messages") ||
    lower.includes("response.text") ||
    lower.includes("toolcall.args") ||
    lower.includes("toolcall.result") ||
    lower.includes("tool.args") ||
    lower.includes("tool.result")
  );
}

function collectSafeAttribute(result: Record<string, JsonValue>, key: string, rawValue: unknown): void {
  if (isRedactedAttributeKey(key)) return;
  if (
    key === "call_id" ||
    key === "tool_name" ||
    key.startsWith("gen_ai.") ||
    key.startsWith("ai.toolCall.") ||
    key.startsWith("ai.model.") ||
    key.startsWith("ai.operationId") ||
    key.startsWith("ai.telemetry.functionId")
  ) {
    const scalar = toJsonScalar(rawValue);
    if (scalar !== undefined) result[key] = scalar;
  }
}

function extractSafeMetadataAttributes(metadata: unknown): Record<string, JsonValue> {
  const result: Record<string, JsonValue> = {};
  if (!Predicate.isObject(metadata) || Array.isArray(metadata)) return result;

  // Langfuse v4 v2/observations flattens OTel attributes as `"attributes.<key>"` on metadata.
  for (const [key, rawValue] of Object.entries(metadata)) {
    if (key.startsWith("attributes.")) {
      collectSafeAttribute(result, key.slice("attributes.".length), rawValue);
    }
  }

  // Langfuse v2/v3 stores OTel attributes nested under `metadata.attributes`.
  const rawAttrs = Reflect.get(metadata, "attributes");
  if (Predicate.isObject(rawAttrs) && !Array.isArray(rawAttrs)) {
    for (const [key, rawValue] of Object.entries(rawAttrs)) {
      collectSafeAttribute(result, key, rawValue);
    }
  }

  return result;
}

function extractUsageAttributes(
  obs: LangfuseObservation,
  metaAttrs: Readonly<Record<string, JsonValue>>,
): Record<string, JsonValue> {
  const attrs: Record<string, JsonValue> = {};
  const details = obs.usageDetails ?? undefined;
  const legacy = obs.usage ?? undefined;

  const rawInput = firstPositive(
    details?.input,
    details?.input_tokens,
    details?.prompt_tokens,
    legacy?.input,
    legacy?.promptTokens,
    metaAttrs["gen_ai.usage.input_tokens"],
  );
  const output = firstPositive(
    details?.output,
    details?.output_tokens,
    details?.completion_tokens,
    legacy?.output,
    legacy?.completionTokens,
    metaAttrs["gen_ai.usage.output_tokens"],
  );
  const cacheRead = firstPositive(
    details?.input_cache_read,
    details?.input_cached_tokens,
    details?.cache_read_input_tokens,
    details?.cached_tokens,
    details?.prompt_tokens_details_cached_tokens,
    metaAttrs["gen_ai.usage.cache_read_input_tokens"],
    metaAttrs["gen_ai.usage.cache_read.input_tokens"],
  );
  const cacheCreation = firstPositive(
    details?.input_cache_creation,
    details?.cache_creation_input_tokens,
    metaAttrs["gen_ai.usage.cache_creation_input_tokens"],
    metaAttrs["gen_ai.usage.cache_creation.input_tokens"],
  );
  const reasoning = firstPositive(
    details?.output_reasoning,
    details?.reasoning_tokens,
    details?.completion_tokens_details_reasoning_tokens,
    metaAttrs["gen_ai.usage.reasoning_tokens"],
  );
  const total = firstPositive(details?.total, legacy?.total);

  let inputTokens = rawInput;
  if (rawInput !== undefined && cacheRead !== undefined && rawInput >= cacheRead) {
    // Disambiguate inclusive vs disjoint input counts using total when available.
    // Langfuse v3/v4 OTel ingestion splits `input` and cached input disjointly
    // (`total == input + cacheRead + output`), whereas some legacy writers
    // report inclusive `input` (`total == input + output`).
    const looksInclusive =
      total !== undefined &&
      output !== undefined &&
      Math.abs(rawInput + output - total) <= 1 &&
      Math.abs(rawInput + cacheRead + output - total) > 1;
    if (looksInclusive) {
      inputTokens = rawInput - cacheRead;
    }
  }

  if (inputTokens !== undefined && inputTokens > 0) attrs["gen_ai.usage.input_tokens"] = inputTokens;
  if (output !== undefined && output > 0) attrs["gen_ai.usage.output_tokens"] = output;
  if (cacheRead !== undefined && cacheRead > 0) attrs["gen_ai.usage.cache_read_input_tokens"] = cacheRead;
  if (cacheCreation !== undefined && cacheCreation > 0) {
    attrs["gen_ai.usage.cache_creation_input_tokens"] = cacheCreation;
  }
  if (reasoning !== undefined && reasoning > 0) attrs["gen_ai.usage.reasoning_tokens"] = reasoning;

  return attrs;
}

/** @internal Pure mapper converting Langfuse observations into canonical NiceEval TraceSpan[]. */
export function mapLangfuseTraceToSpans(
  payload: LangfuseTracePayload,
  fallbackTraceId: string,
  fallbackStartMs: number,
): TraceSpan[] {
  const observations = payload.observations ?? [];
  const spans: TraceSpan[] = [];

  for (const obs of observations) {
    const startMs = parseIsoMs(obs.startTime) ?? fallbackStartMs;
    const endMs = Math.max(startMs, parseIsoMs(obs.endTime) ?? startMs);
    const metaAttrs = extractSafeMetadataAttributes(obs.metadata);
    const attributes: Record<string, JsonValue> = {
      ...metaAttrs,
      ...extractUsageAttributes(obs, metaAttrs),
    };

    const obsType = typeof obs.type === "string" && obs.type.length > 0 ? obs.type.toUpperCase() : undefined;
    if (obsType !== undefined) attributes["langfuse.observation.type"] = obsType;

    // Normalize Vercel AI SDK tool-call OTel attributes onto NiceEval's correlation keys.
    const aiToolCallId = attributes["ai.toolCall.id"];
    if (typeof aiToolCallId === "string" && aiToolCallId.length > 0) {
      if (attributes["gen_ai.tool.call.id"] === undefined) attributes["gen_ai.tool.call.id"] = aiToolCallId;
      if (attributes.call_id === undefined) attributes.call_id = aiToolCallId;
    }
    const aiToolCallName = attributes["ai.toolCall.name"];
    if (typeof aiToolCallName === "string" && aiToolCallName.length > 0) {
      if (attributes["gen_ai.tool.name"] === undefined) attributes["gen_ai.tool.name"] = aiToolCallName;
      if (attributes.tool_name === undefined) attributes.tool_name = aiToolCallName;
    }
    if (typeof attributes["gen_ai.tool.call.id"] === "string" && attributes.call_id === undefined) {
      attributes.call_id = attributes["gen_ai.tool.call.id"];
    }
    if (typeof attributes["gen_ai.tool.name"] === "string" && attributes.tool_name === undefined) {
      attributes.tool_name = attributes["gen_ai.tool.name"];
    }

    const modelName =
      typeof obs.model === "string" && obs.model.length > 0
        ? obs.model
        : typeof obs.providedModelName === "string" && obs.providedModelName.length > 0
          ? obs.providedModelName
          : undefined;
    if (modelName !== undefined) {
      if (attributes["gen_ai.response.model"] === undefined) attributes["gen_ai.response.model"] = modelName;
      if (attributes["gen_ai.request.model"] === undefined) attributes["gen_ai.request.model"] = modelName;
    }

    if (attributes[GENAI_OP] === undefined) {
      if (obsType === "GENERATION") attributes[GENAI_OP] = OP_CHAT;
      else if (obsType === "EMBEDDING") attributes[GENAI_OP] = OP_EMBEDDINGS;
      else if (obsType === "TOOL" || attributes.tool_name !== undefined) attributes[GENAI_OP] = OP_EXECUTE_TOOL;
      else if (obsType === "AGENT") attributes[GENAI_OP] = OP_INVOKE_AGENT;
    }

    const status: TraceSpan["status"] = obs.level === "ERROR" ? "error" : obs.level === "DEFAULT" ? "unset" : "ok";
    if (status === "error" && typeof obs.statusMessage === "string" && obs.statusMessage.length > 0) {
      attributes["langfuse.status_message"] = obs.statusMessage;
    }

    spans.push({
      traceId: obs.traceId && obs.traceId.length > 0 ? obs.traceId : fallbackTraceId,
      spanId: obs.id,
      ...(obs.parentObservationId ? { parentSpanId: obs.parentObservationId } : {}),
      name: obs.name && obs.name.length > 0 ? obs.name : (obsType ?? "span"),
      startMs,
      endMs,
      status,
      ...(Object.keys(attributes).length > 0 ? { attributes } : {}),
    });
  }

  return spans;
}

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

type PollOutcome =
  | { readonly kind: "ok"; readonly observations: readonly LangfuseObservation[] }
  | { readonly kind: "retry"; readonly detail: string }
  | { readonly kind: "unsupported" }
  | { readonly kind: "terminal"; readonly warning: string };

/**
 * Creates a Langfuse external trace pull source for `defineConfig({ telemetry })`.
 *
 * NiceEval injects a fresh W3C `traceparent` header on every turn via `ctx.telemetry.headers`,
 * then fetches the corresponding observations from Langfuse during `telemetry.collect` without
 * opening a local OTLP receiver port. Uses Langfuse v4 `/api/public/v2/observations` (requesting
 * `core,basic,time,model,usage,metadata` so prompt/completion `io` is omitted server-side), and
 * falls back automatically to `/api/public/traces/:traceId` on Langfuse v2/v3 deployments.
 */
export function LangfuseTraceSource(options: LangfuseTraceSourceOptions = {}): TraceSource {
  if (!Predicate.isObject(options) || Array.isArray(options)) {
    throw new TypeError("LangfuseTraceSource() options must be an object");
  }
  for (const key of Reflect.ownKeys(options)) {
    if (typeof key !== "string" || !ALLOWED_OPTIONS.has(key)) {
      throw new TypeError(`LangfuseTraceSource() has unknown option ${String(key)}`);
    }
  }
  if (options.publicKey !== undefined && options.publicKeyEnv !== undefined) {
    throw new TypeError("LangfuseTraceSource() cannot specify both publicKey and publicKeyEnv");
  }
  if (options.secretKey !== undefined && options.secretKeyEnv !== undefined) {
    throw new TypeError("LangfuseTraceSource() cannot specify both secretKey and secretKeyEnv");
  }

  const baseUrl = normalizedBaseUrl(options.baseUrl, "LangfuseTraceSource() baseUrl");
  const publicKeyInline =
    options.publicKey === undefined ? undefined : boundedText(options.publicKey, "LangfuseTraceSource() publicKey");
  const secretKeyInline =
    options.secretKey === undefined ? undefined : boundedText(options.secretKey, "LangfuseTraceSource() secretKey");
  const publicKeyEnv =
    publicKeyInline === undefined
      ? normalizedEnvName(options.publicKeyEnv, DEFAULT_PUBLIC_KEY_ENV, "LangfuseTraceSource() publicKeyEnv")
      : undefined;
  const secretKeyEnv =
    secretKeyInline === undefined
      ? normalizedEnvName(options.secretKeyEnv, DEFAULT_SECRET_KEY_ENV, "LangfuseTraceSource() secretKeyEnv")
      : undefined;
  const extraHeaders = normalizedHeaders(options.headers, "LangfuseTraceSource() headers");
  const pollTimeoutMs = normalizedPositiveInt(
    options.pollTimeoutMs,
    DEFAULT_POLL_TIMEOUT_MS,
    MAX_POLL_TIMEOUT_MS,
    "LangfuseTraceSource() pollTimeoutMs",
  );
  const pollIntervalMs = normalizedPositiveInt(
    options.pollIntervalMs,
    DEFAULT_POLL_INTERVAL_MS,
    MAX_POLL_INTERVAL_MS,
    "LangfuseTraceSource() pollIntervalMs",
  );

  let preferLegacyTracesApi = false;

  const resolveCredentials = (): { publicKey: string; secretKey: string } | { missing: readonly string[] } => {
    const publicKey = publicKeyInline ?? process.env[publicKeyEnv!]?.trim();
    const secretKey = secretKeyInline ?? process.env[secretKeyEnv!]?.trim();
    const missing: string[] = [];
    if (!publicKey) missing.push(publicKeyEnv ?? "publicKey");
    if (!secretKey) missing.push(secretKeyEnv ?? "secretKey");
    if (missing.length > 0) return { missing };
    return { publicKey: publicKey!, secretKey: secretKey! };
  };

  const pollV2Observations = async (
    traceId: string,
    requestHeaders: Record<string, string>,
    signal: AbortSignal,
  ): Promise<PollOutcome> => {
    const observations: LangfuseObservation[] = [];
    let cursor: string | undefined;

    for (let page = 0; page < MAX_OBSERVATION_PAGES; page++) {
      const params = new URLSearchParams({
        traceId,
        fields: V2_OBSERVATION_FIELDS,
        limit: "100",
      });
      if (cursor !== undefined) params.set("cursor", cursor);
      const response = await fetch(`${baseUrl}/api/public/v2/observations?${params.toString()}`, {
        method: "GET",
        headers: requestHeaders,
        signal,
      });

      if (response.status === 401 || response.status === 403) {
        await response.body?.cancel();
        return {
          kind: "terminal",
          warning: `Langfuse trace pull rejected with HTTP ${response.status} for ${baseUrl}.`,
        };
      }
      if (response.status === 404) {
        await response.body?.cancel();
        return { kind: "unsupported" };
      }
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status >= 500 || response.status === 429) {
          return { kind: "retry", detail: `HTTP ${response.status}` };
        }
        return {
          kind: "terminal",
          warning: `Langfuse trace pull failed with HTTP ${response.status} for trace ${traceId}.`,
        };
      }

      const json: unknown = await response.json();
      const decoded = Schema.decodeUnknownResult(LangfuseV2ObservationsPayloadSchema)(json);
      if (Result.isFailure(decoded)) {
        return {
          kind: "terminal",
          warning: `Langfuse returned an unexpected observations payload for trace ${traceId}.`,
        };
      }
      observations.push(...decoded.success.data);
      const nextCursor = decoded.success.meta?.cursor;
      if (typeof nextCursor !== "string" || nextCursor.length === 0 || decoded.success.data.length === 0) {
        break;
      }
      cursor = nextCursor;
    }

    if (observations.length === 0) {
      return { kind: "retry", detail: "trace has 0 observations" };
    }
    return { kind: "ok", observations };
  };

  const pollLegacyTrace = async (
    traceId: string,
    requestHeaders: Record<string, string>,
    signal: AbortSignal,
  ): Promise<PollOutcome> => {
    const response = await fetch(`${baseUrl}/api/public/traces/${encodeURIComponent(traceId)}`, {
      method: "GET",
      headers: requestHeaders,
      signal,
    });

    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel();
      return {
        kind: "terminal",
        warning: `Langfuse trace pull rejected with HTTP ${response.status} for ${baseUrl}.`,
      };
    }
    if (response.status === 404 || response.status >= 500 || response.status === 429) {
      await response.body?.cancel();
      return { kind: "retry", detail: `HTTP ${response.status}` };
    }
    if (!response.ok) {
      await response.body?.cancel();
      return {
        kind: "terminal",
        warning: `Langfuse trace pull failed with HTTP ${response.status} for trace ${traceId}.`,
      };
    }

    const json: unknown = await response.json();
    const decoded = Schema.decodeUnknownResult(LangfuseTracePayloadSchema)(json);
    if (Result.isFailure(decoded)) {
      return {
        kind: "terminal",
        warning: `Langfuse returned an unexpected trace payload for trace ${traceId}.`,
      };
    }
    const observations = decoded.success.observations ?? [];
    if (observations.length === 0) {
      return { kind: "retry", detail: "trace exists with 0 observations" };
    }
    return { kind: "ok", observations };
  };

  const fetchTrace = async (input: TraceSourceFetchInput): Promise<TraceSourceFetchResult> => {
    const creds = resolveCredentials();
    if ("missing" in creds) {
      return {
        spans: [],
        warnings: [`Langfuse trace pull skipped because credentials are missing (${creds.missing.join(", ")}).`],
      };
    }

    const requestHeaders: Record<string, string> = {
      ...extraHeaders,
      accept: "application/json",
      authorization: `Basic ${Buffer.from(`${creds.publicKey}:${creds.secretKey}`).toString("base64")}`,
    };
    const deadline = Date.now() + pollTimeoutMs;
    let lastError: string | undefined;

    for (;;) {
      if (input.signal.aborted) {
        return {
          spans: [],
          warnings: [`Langfuse trace pull aborted for trace ${input.traceId}.`],
        };
      }

      try {
        let outcome = preferLegacyTracesApi
          ? await pollLegacyTrace(input.traceId, requestHeaders, input.signal)
          : await pollV2Observations(input.traceId, requestHeaders, input.signal);

        if (outcome.kind === "unsupported") {
          preferLegacyTracesApi = true;
          outcome = await pollLegacyTrace(input.traceId, requestHeaders, input.signal);
        }

        if (outcome.kind === "ok") {
          return {
            spans: mapLangfuseTraceToSpans({ observations: outcome.observations }, input.traceId, input.window.startMs),
          };
        }
        if (outcome.kind === "terminal") {
          return { spans: [], warnings: [outcome.warning] };
        }
        if (outcome.kind === "retry") {
          lastError = outcome.detail;
        }
      } catch (error) {
        if (input.signal.aborted) {
          return {
            spans: [],
            warnings: [`Langfuse trace pull aborted for trace ${input.traceId}.`],
          };
        }
        lastError = error instanceof Error ? error.message : String(error);
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        return {
          spans: [],
          warnings: [
            `Langfuse trace ${input.traceId} returned no observations within ${pollTimeoutMs} ms (${lastError ?? "no response"}).`,
          ],
        };
      }
      await sleepWithAbort(Math.min(pollIntervalMs, remaining), input.signal);
    }
  };

  return defineTraceSource({
    name: "langfuse",
    fetchTrace,
  });
}
