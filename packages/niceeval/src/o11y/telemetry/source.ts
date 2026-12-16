import { Effect, Predicate } from "effect";
import type { TraceSpan } from "../../types.ts";

const traceSourceBrand: unique symbol = Symbol("niceeval.telemetry.traceSource");

/** An opaque, frozen external trace pull provider configured in `defineConfig({ telemetry })`. */
export interface TraceSource {
  readonly [traceSourceBrand]: true;
  /** Stable provider identifier for logs and diagnostics (for example `"langfuse"`). */
  readonly name: string;
}

/** Input passed to a TraceSource when pulling spans for one recorded turn trace. */
export interface TraceSourceFetchInput {
  /** 32-hex W3C trace ID injected via `ctx.telemetry.headers.traceparent`. */
  readonly traceId: string;
  /** 16-hex W3C parent span ID injected via `ctx.telemetry.headers.traceparent`. */
  readonly parentSpanId: string;
  /** Host wall-clock boundaries of the turn that produced this trace. */
  readonly window: {
    readonly startMs: number;
    readonly endMs: number;
  };
  /** Cooperative abort signal bound to telemetry collection budget and attempt cancellation. */
  readonly signal: AbortSignal;
}

/** Result returned by a TraceSource for a single trace pull. */
export interface TraceSourceFetchResult {
  /** Normalized spans belonging to the requested trace. */
  readonly spans: readonly TraceSpan[];
  /** Optional supplemental warnings explaining partial or unavailable trace data. */
  readonly warnings?: readonly string[] | undefined;
}

/** Definition for creating a custom external pull TraceSource. */
export interface TraceSourceDefinition {
  /** Stable non-empty provider name used in logs and diagnostics. */
  readonly name: string;
  /** Pulls spans for one turn trace after the attempt finishes. */
  readonly fetchTrace: (input: TraceSourceFetchInput) => Promise<TraceSourceFetchResult | readonly TraceSpan[]>;
}

/** @internal Effect-native runtime backing a branded TraceSource. */
export interface TraceSourceRuntime {
  readonly name: string;
  readonly fetchTrace: (input: Omit<TraceSourceFetchInput, "signal">) => Effect.Effect<TraceSourceFetchResult, unknown>;
}

const sourcePrivate = new WeakMap<object, TraceSourceRuntime>();

function normalizeFetchResult(raw: TraceSourceFetchResult | readonly TraceSpan[]): TraceSourceFetchResult {
  if (Array.isArray(raw)) {
    return { spans: raw };
  }
  if (!Predicate.isObject(raw) || !Array.isArray(raw.spans)) {
    throw new TypeError("TraceSource.fetchTrace must resolve to a TraceSpan array or { spans, warnings? }");
  }
  const warnings =
    raw.warnings === undefined
      ? undefined
      : Array.isArray(raw.warnings)
        ? raw.warnings.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
        : undefined;
  return warnings && warnings.length > 0 ? { spans: raw.spans, warnings } : { spans: raw.spans };
}

/**
 * Defines a custom external trace pull provider for `defineConfig({ telemetry })`.
 * Pull providers inject per-turn W3C `traceparent` headers via `ctx.telemetry.headers` without
 * opening a local OTLP HTTP listener, then fetch spans asynchronously during `telemetry.collect`.
 */
export function defineTraceSource(def: TraceSourceDefinition): TraceSource {
  if (!Predicate.isObject(def) || Array.isArray(def)) {
    throw new TypeError("defineTraceSource() definition must be an object");
  }
  if (typeof def.name !== "string" || def.name.trim().length === 0 || /\p{Cc}/u.test(def.name)) {
    throw new TypeError("defineTraceSource() name must be a non-empty control-free string");
  }
  if (typeof def.fetchTrace !== "function") {
    throw new TypeError("defineTraceSource() fetchTrace must be a function");
  }
  const name = def.name.trim();
  const fetchCallback = def.fetchTrace;
  const source: TraceSource = Object.freeze({
    [traceSourceBrand]: true as const,
    name,
  });
  sourcePrivate.set(source, {
    name,
    fetchTrace: (input) =>
      Effect.tryPromise({
        try: async (signal) => normalizeFetchResult(await fetchCallback({ ...input, signal })),
        catch: (error) => error,
      }),
  });
  return source;
}

/** Checks whether a value is a branded TraceSource created by `niceeval/telemetry`. */
export function isTraceSource(value: unknown): value is TraceSource {
  return Predicate.isObject(value) && sourcePrivate.has(value);
}

/** @internal Retrieves the Effect runtime attached to a branded TraceSource. */
export function traceSourceRuntimeOf(source: TraceSource): TraceSourceRuntime {
  const runtime = sourcePrivate.get(source);
  if (runtime === undefined) {
    throw new TypeError("Expected a TraceSource created by niceeval/telemetry");
  }
  return runtime;
}
