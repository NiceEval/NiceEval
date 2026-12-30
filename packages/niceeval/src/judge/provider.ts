import { Predicate } from "effect";
import { resolveEnvCredential } from "../credentials/index.ts";
import {
  CF_ACCESS_CLIENT_ID_HEADER,
  CF_ACCESS_CLIENT_SECRET_HEADER,
  hasHeaderCaseInsensitive,
  resolveCloudflareAccessCredentials,
} from "../shared/cloudflare-access.ts";
import { omitUndefined } from "../shared/omit-undefined.ts";

const judgeProviderBrand: unique symbol = Symbol("niceeval.judge.provider");

/** An opaque, frozen Judge capability created by a provider factory; plain objects, spread copies and deserialized JSON cannot substitute for it. */
export interface JudgeProvider {
  readonly [judgeProviderBrand]: true;
}

/** Overrides either the model string or the complete Provider; a string preserves the selected Provider's endpoint, credentials and limits. */
export type JudgeSelection = string | JudgeProvider;

/** Selects an inline key or one/more fallback environment variables, never both; environment credentials are resolved only when a request is needed. */
export type JudgeCredentials =
  | { readonly apiKey?: never | undefined; readonly apiKeyEnv?: string | readonly string[] | undefined }
  | { readonly apiKey: string; readonly apiKeyEnv?: never | undefined };

/** Selects the Judge model, endpoint and bounded execution settings; timeoutMs is in milliseconds and maxResponseBytes caps bytes before JSON parsing. */
export interface JudgeProviderSettings {
  readonly model: string;
  readonly baseUrl?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly maxResponseBytes?: number | undefined;
  /** Per-Attempt Judge scheduling limit; excluded from Provider identity. */
  readonly maxConcurrency?: number | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  /** Header-to-environment-variable mapping resolved lazily before each request. */
  readonly headersEnv?: Readonly<Record<string, string>> | undefined;
}

export const JUDGE_REASONING_EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh"] as const;
/** Reasoning effort forwarded as `reasoning_effort` on Chat Completions Judge requests. */
export type JudgeReasoningEffort = (typeof JUDGE_REASONING_EFFORTS)[number];

/** Configures a managed Chat Completions Judge; image support requires explicit opt-in and a model that supports images and forced tool output. */
export type ChatJudgeProviderOptions = JudgeProviderSettings &
  JudgeCredentials & {
    readonly maxOutputTokens?: number | undefined;
    /** Context tokens for pi coding-agent sessions; omitted values use the built-in model catalog. */
    readonly contextWindow?: number | undefined;
    readonly supportsImages?: boolean | undefined;
    /** Reasoning effort forwarded as `reasoning_effort` for ordinary and Agent Judge chat requests. */
    readonly reasoningEffort?: JudgeReasoningEffort | undefined;
  };

/** Configures TypeSafe System One credentials and execution limits; maxOutputTokens is not supported by this protocol. */
export type TypesafeProviderOptions = JudgeProviderSettings & JudgeCredentials;

/** Describes the selected Judge protocol and execution settings without secret key values; credential selectors identify a source rather than exposing credentials. */
export interface JudgeProviderIdentity {
  readonly provider: "openai" | "vercel" | "openrouter" | "typesafe";
  readonly model: string;
  readonly baseUrl: string;
  readonly credential: { readonly kind: "inline" } | { readonly kind: "environment"; readonly name: string };
  readonly timeoutMs: number;
  readonly maxResponseBytes: number;
  // Identity digest material: omitted capabilities and settings must not add canonical keys.
  readonly supportsImages?: boolean;
  readonly reasoningEffort?: JudgeReasoningEffort;
  readonly contextWindow?: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly headersEnv?: Readonly<Record<string, string>>;
  readonly protocol:
    | { readonly kind: "chat-completions"; readonly maxOutputTokens: number }
    | { readonly kind: "typesafe-system-one" };
}

export type ResolvedJudgeHeaders =
  | { readonly ok: true; readonly headers: Readonly<Record<string, string>> | undefined }
  | { readonly ok: false; readonly message: string };

interface ProviderPrivate {
  readonly maxConcurrency: number;
  readonly identity: JudgeProviderIdentity;
  readonly credential: () => string | undefined;
  readonly headers: () => ResolvedJudgeHeaders;
}

const providerPrivate = new WeakMap<object, ProviderPrivate>();
const resolvedPrivate = new WeakMap<object, ProviderPrivate>();
const utf8 = new TextEncoder();

const defaults = {
  openai: { baseUrl: "https://api.openai.com/v1", apiKeyEnv: "OPENAI_API_KEY" },
  vercel: { baseUrl: "https://ai-gateway.vercel.sh/v1", apiKeyEnv: "AI_GATEWAY_API_KEY" },
  openrouter: { baseUrl: "https://openrouter.ai/api/v1", apiKeyEnv: "OPENROUTER_API_KEY" },
  typesafe: { baseUrl: "https://api.typesafe.ai/v1", apiKeyEnv: "TYPESAFE_API_KEY" },
} as const;

function exactOptions(value: unknown, label: string, allowed: readonly string[]): Readonly<Record<string, unknown>> {
  if (!Predicate.isObject(value) || Array.isArray(value)) throw new TypeError(`${label} must be an object`);
  const captured: Record<string, unknown> = {};
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string" || !allowed.includes(key))
      throw new TypeError(`${label} has unknown option ${String(key)}`);
    const descriptor = Reflect.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || !descriptor.enumerable || !("value" in descriptor)) {
      throw new TypeError(`${label}.${key} must be an enumerable data property`);
    }
    captured[key] = descriptor.value;
  }
  return captured;
}

function boundedText(value: unknown, label: string, maximumBytes = Infinity): string {
  if (
    typeof value !== "string" ||
    value.trim() === "" ||
    (maximumBytes !== Infinity && utf8.encode(value).byteLength > maximumBytes) ||
    /\p{Cc}/u.test(value)
  ) {
    const bounds = maximumBytes === Infinity ? "" : ` and at most ${maximumBytes} UTF-8 bytes`;
    throw new TypeError(`${label} must be non-empty and control-free${bounds}`);
  }
  return value;
}

function positiveInteger(value: unknown, fallback: number, label: string, maximum: number): number {
  const candidate = value === undefined ? fallback : value;
  if (typeof candidate !== "number" || !Number.isSafeInteger(candidate) || candidate <= 0 || candidate > maximum) {
    throw new TypeError(`${label} must be a positive safe integer at most ${maximum}`);
  }
  return candidate;
}

function normalizedBaseUrl(value: unknown, fallback: string, label: string): string {
  const candidate = value === undefined ? fallback : boundedText(value, label, 8 * 1024);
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
  const pathname = parsed.pathname.replace(/\/+$/u, "");
  return `${parsed.origin}${pathname}`;
}

function environmentName(value: unknown, fallback: string, label: string): string {
  const candidate = value === undefined ? fallback : boundedText(value, label, 8 * 1024);
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(candidate))
    throw new TypeError(`${label} must be an environment variable name`);
  return candidate;
}

function environmentNames(value: unknown, fallback: string, label: string): readonly string[] {
  if (value === undefined) return [fallback];
  if (typeof value === "string") return [environmentName(value, fallback, label)];
  if (!Array.isArray(value) || value.length === 0) {
    throw new TypeError(`${label} must be an environment variable name or a non-empty array of names`);
  }
  const seen = new Set<string>();
  const names: string[] = [];
  for (let index = 0; index < value.length; index++) {
    const name = environmentName(value[index], "", `${label}[${index}]`);
    if (seen.has(name)) throw new TypeError(`${label} contains duplicate environment variable ${name}`);
    seen.add(name);
    names.push(name);
  }
  return names;
}

function normalizeHeaders(value: unknown, label: string): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  if (!Predicate.isObject(value) || Array.isArray(value)) throw new TypeError(`${label} must be an object`);
  const headers: Record<string, string> = {};
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string") throw new TypeError(`${label} keys must be strings`);
    const descriptor = Reflect.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || !descriptor.enumerable || !("value" in descriptor)) {
      throw new TypeError(`${label}.${key} must be an enumerable data property`);
    }
    const val = descriptor.value;
    if (key.trim() === "" || /\p{Cc}/u.test(key)) {
      throw new TypeError(`${label} keys must be non-empty and control-free`);
    }
    if (typeof val !== "string" || val.trim() === "" || /\p{Cc}/u.test(val)) {
      throw new TypeError(`${label}.${key} must be a non-empty and control-free string`);
    }
    headers[key] = val;
  }
  return headers;
}

function normalizeHeadersEnv(
  value: unknown,
  label: string,
  staticHeaders: Readonly<Record<string, string>> | undefined,
): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  if (!Predicate.isObject(value) || Array.isArray(value)) throw new TypeError(`${label} must be an object`);
  const headersEnv: Record<string, string> = {};
  const seenLower = new Set<string>(Object.keys(staticHeaders ?? {}).map((key) => key.toLowerCase()));
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string") throw new TypeError(`${label} keys must be strings`);
    const descriptor = Reflect.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || !descriptor.enumerable || !("value" in descriptor)) {
      throw new TypeError(`${label}.${key} must be an enumerable data property`);
    }
    if (key.trim() === "" || /\p{Cc}/u.test(key)) {
      throw new TypeError(`${label} keys must be non-empty and control-free`);
    }
    const lower = key.toLowerCase();
    if (seenLower.has(lower)) {
      throw new TypeError(`${label}.${key} duplicates a header already declared in headers or headersEnv`);
    }
    seenLower.add(lower);
    headersEnv[key] = environmentName(descriptor.value, "", `${label}.${key}`);
  }
  return Object.keys(headersEnv).length > 0 ? headersEnv : undefined;
}

function freezeIdentity(identity: JudgeProviderIdentity): JudgeProviderIdentity {
  return Object.freeze({
    ...identity,
    credential: Object.freeze({ ...identity.credential }),
    protocol: Object.freeze({ ...identity.protocol }),
    ...(identity.headers === undefined ? {} : { headers: Object.freeze({ ...identity.headers }) }),
    ...(identity.headersEnv === undefined ? {} : { headersEnv: Object.freeze({ ...identity.headersEnv }) }),
  });
}

function createProvider(
  provider: JudgeProviderIdentity["provider"],
  raw: unknown,
  protocolKind: "chat-completions" | "typesafe-system-one",
): JudgeProvider {
  function providerName(): string {
    switch (provider) {
      case "typesafe":
        return "Typesafe";
      case "openai":
        return "OpenAI";
      case "openrouter":
        return "OpenRouter";
      default:
        return "Vercel";
    }
  }
  const label = `${providerName()}Provider() options`;
  const allowed =
    protocolKind === "chat-completions"
      ? [
          "model",
          "baseUrl",
          "apiKey",
          "apiKeyEnv",
          "timeoutMs",
          "maxResponseBytes",
          "maxConcurrency",
          "maxOutputTokens",
          "contextWindow",
          "supportsImages",
          "reasoningEffort",
          "headers",
          "headersEnv",
        ]
      : [
          "model",
          "baseUrl",
          "apiKey",
          "apiKeyEnv",
          "timeoutMs",
          "maxResponseBytes",
          "maxConcurrency",
          "headers",
          "headersEnv",
        ];
  const input = exactOptions(raw, label, allowed);
  const maxConcurrency = positiveInteger(input.maxConcurrency, 4, `${label}.maxConcurrency`, 32);
  const model = boundedText(input.model, `${label}.model`);
  const baseUrl = normalizedBaseUrl(input.baseUrl, defaults[provider].baseUrl, `${label}.baseUrl`);
  const timeoutMs = positiveInteger(input.timeoutMs, 180_000, `${label}.timeoutMs`, Number.MAX_SAFE_INTEGER);
  const maxResponseBytes = positiveInteger(input.maxResponseBytes, 16_384, `${label}.maxResponseBytes`, 256 * 1024);
  if (input.supportsImages !== undefined && typeof input.supportsImages !== "boolean")
    throw new TypeError(`${label}.supportsImages must be boolean`);
  let reasoningEffort: JudgeReasoningEffort | undefined;
  if (input.reasoningEffort !== undefined) {
    if (
      typeof input.reasoningEffort !== "string" ||
      !(JUDGE_REASONING_EFFORTS as readonly string[]).includes(input.reasoningEffort)
    )
      throw new TypeError(`${label}.reasoningEffort must be one of ${JUDGE_REASONING_EFFORTS.join(", ")}`);
    reasoningEffort = input.reasoningEffort as JudgeReasoningEffort;
  }
  if (input.apiKey !== undefined && input.apiKeyEnv !== undefined)
    throw new TypeError(`${label}.apiKey and apiKeyEnv are mutually exclusive`);

  const parsedHeaders = normalizeHeaders(input.headers, `${label}.headers`);
  const parsedHeadersEnv = normalizeHeadersEnv(input.headersEnv, `${label}.headersEnv`, parsedHeaders);
  const staticHeaders =
    parsedHeaders !== undefined && Object.keys(parsedHeaders).length > 0
      ? Object.freeze({ ...parsedHeaders })
      : undefined;
  const headersEnv = parsedHeadersEnv === undefined ? undefined : Object.freeze({ ...parsedHeadersEnv });
  const resolveHeaders = (): ResolvedJudgeHeaders => {
    const effectiveHeaders: Record<string, string> = { ...(staticHeaders ?? {}) };
    if (headersEnv !== undefined) {
      for (const [headerName, envName] of Object.entries(headersEnv)) {
        const value = process.env[envName]?.trim() ?? "";
        if (value.length === 0 || /\p{Cc}/u.test(value)) {
          return {
            ok: false,
            message: `${provider} Judge header ${headerName} environment ${envName} is unresolved`,
          };
        }
        effectiveHeaders[headerName] = value;
      }
    }
    const hasClientId = hasHeaderCaseInsensitive(effectiveHeaders, CF_ACCESS_CLIENT_ID_HEADER);
    const hasClientSecret = hasHeaderCaseInsensitive(effectiveHeaders, CF_ACCESS_CLIENT_SECRET_HEADER);
    if (!hasClientId || !hasClientSecret) {
      const cf = resolveCloudflareAccessCredentials(process.env);
      if (cf.state === "incomplete") return { ok: false, message: cf.message };
      if (cf.state === "configured") {
        if (!hasClientId) effectiveHeaders[CF_ACCESS_CLIENT_ID_HEADER] = cf.credentials.clientId;
        if (!hasClientSecret) effectiveHeaders[CF_ACCESS_CLIENT_SECRET_HEADER] = cf.credentials.clientSecret;
      }
    }
    return {
      ok: true,
      headers: Object.keys(effectiveHeaders).length > 0 ? Object.freeze(effectiveHeaders) : undefined,
    };
  };

  let credential: JudgeProviderIdentity["credential"];
  let resolveCredential: () => string | undefined;
  if (input.apiKey !== undefined) {
    if (typeof input.apiKey !== "string" || input.apiKey.length === 0)
      throw new TypeError(`${label}.apiKey must be a non-empty string`);
    const apiKey = input.apiKey;
    credential = { kind: "inline" as const };
    resolveCredential = () => apiKey;
  } else {
    const names = environmentNames(input.apiKeyEnv, defaults[provider].apiKeyEnv, `${label}.apiKeyEnv`);
    credential = { kind: "environment" as const, name: names.join("|") };
    resolveCredential = () => resolveEnvCredential(names);
  }

  const protocol =
    protocolKind === "chat-completions"
      ? {
          kind: "chat-completions" as const,
          maxOutputTokens: positiveInteger(
            input.maxOutputTokens,
            1_024,
            `${label}.maxOutputTokens`,
            Number.MAX_SAFE_INTEGER,
          ),
        }
      : { kind: "typesafe-system-one" as const };
  const identity = freezeIdentity(
    omitUndefined({
      provider,
      model,
      baseUrl,
      credential,
      timeoutMs,
      maxResponseBytes,
      protocol,
      headers: staticHeaders,
      headersEnv,
      contextWindow:
        input.contextWindow === undefined
          ? undefined
          : positiveInteger(input.contextWindow, 1, `${label}.contextWindow`, Number.MAX_SAFE_INTEGER),
      supportsImages: input.supportsImages === true ? true : undefined,
      reasoningEffort,
    }),
  );
  const value = Object.create(null) as Record<PropertyKey, unknown>;
  Object.defineProperty(value, judgeProviderBrand, {
    value: true,
    enumerable: false,
    writable: false,
    configurable: false,
  });
  const frozen = Object.freeze(value) as unknown as JudgeProvider;
  providerPrivate.set(frozen, { identity, credential: resolveCredential, headers: resolveHeaders, maxConcurrency });
  return frozen;
}

/** Constructs a managed OpenAI Chat Completions Judge without making a request. Credentials default to OPENAI_API_KEY and are read at call time. */
export function OpenAIProvider(options: ChatJudgeProviderOptions): JudgeProvider {
  return createProvider("openai", options, "chat-completions");
}

/** Constructs a Judge using Vercel AI Gateway without making a request. This selects the Gateway protocol, not a Vercel Sandbox or an AI SDK model object. */
export function VercelProvider(options: ChatJudgeProviderOptions): JudgeProvider {
  return createProvider("vercel", options, "chat-completions");
}

/** Constructs a managed OpenRouter Judge without making a request. Credentials default to OPENROUTER_API_KEY; model availability is checked by actual calls. */
export function OpenRouterProvider(options: ChatJudgeProviderOptions): JudgeProvider {
  return createProvider("openrouter", options, "chat-completions");
}

/** Constructs a TypeSafe System One Judge without making a request. Extraction and more than ten scoring anchors are unavailable rather than emulated. */
export function TypesafeProvider(options: TypesafeProviderOptions): JudgeProvider {
  return createProvider("typesafe", options, "typesafe-system-one");
}

/** @internal Nominal runtime guard; structurally similar objects are not Providers. */
export function isJudgeProvider(value: unknown): value is JudgeProvider {
  return Predicate.isObject(value) && providerPrivate.has(value);
}

/** @internal Creates the credential-free execution projection while retaining the private credential resolver. */
export function resolveJudgeProvider(provider: JudgeProvider, model?: string): JudgeProviderIdentity {
  const data = providerPrivate.get(provider as object);
  if (data === undefined) throw new TypeError("Judge Provider must be created by niceeval/judge");
  const resolved = freezeIdentity({
    ...data.identity,
    ...(model === undefined ? {} : { model: boundedText(model, "Judge model override") }),
  });
  resolvedPrivate.set(resolved, data);
  return resolved;
}

/** @internal Resolves a credential only immediately before an admitted network call. */
export function resolveJudgeCredential(identity: JudgeProviderIdentity): string | undefined {
  return resolvedPrivate.get(identity as object)?.credential();
}

/** @internal Resolves static, env-backed, and Cloudflare Access headers immediately before an admitted network call. */
export function resolveJudgeHeaders(identity: JudgeProviderIdentity): ResolvedJudgeHeaders {
  const resolver = resolvedPrivate.get(identity as object)?.headers;
  if (resolver !== undefined) return resolver();
  return { ok: true, headers: identity.headers };
}

/** @internal Runtime-only scheduling settings follow the resolved Provider, never its identity material. */
export function judgeMaxConcurrency(identity: JudgeProviderIdentity | undefined): number {
  return identity === undefined ? 4 : (resolvedPrivate.get(identity)?.maxConcurrency ?? 4);
}
