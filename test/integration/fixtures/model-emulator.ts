import { createEmulator } from "emulate";

export type ModelFormat =
  | "openai-chat"
  | "openai-responses"
  | "anthropic-messages"
  | "gemini"
  | "gateway"
  | "openai-decisions"
  | "gemini-decisions"
  | "typesafe-systemone"
  | "openrouter-decisions"
  | "perplexity-decisions";

export type ModelTask = "text" | "decision" | "image" | "speech" | "transcription" | "video";

export type ModelFinishReason = "stop" | "tool_calls" | "length" | "refusal" | "content_filter";

export type ModelTiming = {
  ttftMs?: number;
  chunkDelayMs?: number | readonly number[];
};

export type ModelFault =
  | { kind: "disconnect"; afterChunks: number }
  | { kind: "stall"; afterChunks: number; stallMs: number };

export type ModelMatch = {
  task?: ModelTask;
  model?: string;
  format?: ModelFormat;
  stream?: boolean;
  textContains?: string;
  tool?: string;
  hasToolResult?: boolean;
  file?: boolean | string;
};

export type DecisionBox = {
  top: number;
  bottom: number;
  left: number;
  right: number;
};

export type DecisionLocateSpan = {
  start: number;
  end: number;
  text: string;
  score: number;
};

export type DecisionAnswer =
  | null
  | number
  | string
  | boolean
  | readonly number[]
  | Readonly<Record<string, number>>
  | DecisionBox
  | readonly DecisionLocateSpan[];

export type ModelReply =
  | { type: "text"; text: string }
  | { type: "reasoning"; text: string }
  | { type: "refusal"; text: string }
  | { type: "object"; value: unknown }
  | { type: "tool_call"; id?: string; name: string; arguments: Record<string, unknown> }
  | { type: "decision"; answers: Readonly<Record<string, DecisionAnswer>> };

export type ModelError = {
  status: number;
  message: string;
  type?: string;
  code?: string;
  param?: string;
  headers?: Record<string, string>;
};

export type ModelVariant =
  | { error: ModelError; reply?: never }
  | {
      reply: readonly ModelReply[];
      finish?: ModelFinishReason;
      timing?: ModelTiming;
      fault?: ModelFault;
      error?: never;
    };

export type ModelRule = { id: string; match?: ModelMatch; times?: number } & (
  | { error: ModelError; reply?: never; variants?: never }
  | {
      reply: readonly ModelReply[];
      finish?: ModelFinishReason;
      timing?: ModelTiming;
      fault?: ModelFault;
      error?: never;
      variants?: never;
    }
  | {
      variants: readonly ModelVariant[];
      finish?: ModelFinishReason;
      timing?: ModelTiming;
      fault?: ModelFault;
      error?: never;
      reply?: never;
    }
);

export type ModelEmulatorSeed = {
  strict?: boolean;
  timing?: ModelTiming;
  random?: { seed?: number };
  models?: readonly string[];
  rules?: readonly ModelRule[];
};

export type ModelEmulatorOptions = {
  hostname?: string;
  port?: number;
  baseUrl?: string;
};

export type ModelCallRecord = {
  seq: number;
  time: string;
  format: string;
  path: string;
  model: string;
  stream: boolean;
  status: number;
  fault: string;
  delivery: string;
  tools: readonly string[];
  matched: unknown;
  reply?: { finish: string; summary: string };
  warnings: readonly string[];
};

export type ModelEmulatorEndpoints = {
  /** Root emulator origin (e.g. for `@anthropic-ai/sdk` or `@google/genai`). */
  origin: string;
  /** OpenAI-compatible `/v1` base URL (Chat Completions, Responses, TypeSafe `/systemone`, OpenRouter `/alpha/decisions`). */
  openai: string;
  /** Anthropic Messages full endpoint (`POST /v1/messages`). */
  anthropicMessages: string;
  /** Gemini v1beta base URL (`.../v1beta`), plus `geminiModel()` for `:generateContent` / `:streamGenerateContent`. */
  gemini: string;
  geminiModel: (model: string, options?: { stream?: boolean; version?: "v1" | "v1beta" }) => string;
  /** Vercel AI Gateway v4 protocol base URL (`.../v4/ai`). */
  gateway: string;
  /** TypeSafe System One base URL (`.../v1`, where `TypesafeProvider` appends `/systemone`). */
  typesafe: string;
  /** OpenRouter base URL (`.../v1`, with `/chat/completions` and `/alpha/decisions`). */
  openrouter: string;
  /** Shared Decisions endpoint (`POST /v1/decisions` for OpenAI and Perplexity; `POST /v1beta/decisions` for Gemini). */
  decisions: string;
  geminiDecisions: string;
};

export type ModelEmulator = {
  url: string;
  baseUrl: string;
  endpoints: ModelEmulatorEndpoints;
  close: () => Promise<void>;
  reset: () => void;
  calls: () => Promise<readonly ModelCallRecord[]>;
  clearCalls: () => Promise<number>;
  replaceRules: (seed: ModelEmulatorSeed) => Promise<void>;
};

export type DecisionFormat =
  | "openai-decisions"
  | "gemini-decisions"
  | "typesafe-systemone"
  | "openrouter-decisions"
  | "perplexity-decisions"
  | "gateway";

export function decisionRule(
  input: {
    id: string;
    match?: Omit<ModelMatch, "task" | "format"> & { format?: DecisionFormat };
    times?: number;
  } & (
    | { answers: Readonly<Record<string, DecisionAnswer>>; timing?: ModelTiming; error?: never }
    | { error: ModelError; answers?: never }
  ),
): ModelRule {
  const match: ModelMatch = { ...input.match, task: "decision" };
  if ("error" in input && input.error !== undefined) {
    return {
      id: input.id,
      match,
      ...(input.times === undefined ? {} : { times: input.times }),
      error: input.error,
    };
  }
  return {
    id: input.id,
    match,
    ...(input.times === undefined ? {} : { times: input.times }),
    reply: [{ type: "decision", answers: input.answers }],
    ...(input.timing === undefined ? {} : { timing: input.timing }),
  };
}

export function geminiRule(
  input: {
    id: string;
    match?: Omit<ModelMatch, "format">;
    times?: number;
  } & (
    | { error: ModelError; reply?: never }
    | {
        reply: readonly ModelReply[];
        finish?: ModelFinishReason;
        timing?: ModelTiming;
        fault?: ModelFault;
        error?: never;
      }
  ),
): ModelRule {
  return {
    ...input,
    match: { ...input.match, format: "gemini" },
  };
}

export function anthropicRule(
  input: {
    id: string;
    match?: Omit<ModelMatch, "format">;
    times?: number;
  } & (
    | { error: ModelError; reply?: never }
    | {
        reply: readonly ModelReply[];
        finish?: ModelFinishReason;
        timing?: ModelTiming;
        fault?: ModelFault;
        error?: never;
      }
  ),
): ModelRule {
  return {
    ...input,
    match: { ...input.match, format: "anthropic-messages" },
  };
}

export function responsesRule(
  input: {
    id: string;
    match?: Omit<ModelMatch, "format">;
    times?: number;
  } & (
    | { error: ModelError; reply?: never }
    | {
        reply: readonly ModelReply[];
        finish?: ModelFinishReason;
        timing?: ModelTiming;
        fault?: ModelFault;
        error?: never;
      }
  ),
): ModelRule {
  return {
    ...input,
    match: { ...input.match, format: "openai-responses" },
  };
}

function normalizeSeed(rulesOrSeed: readonly ModelRule[] | ModelEmulatorSeed): ModelEmulatorSeed {
  if (Array.isArray(rulesOrSeed)) {
    return { strict: true, rules: rulesOrSeed };
  }
  const seed = rulesOrSeed as ModelEmulatorSeed;
  return {
    strict: seed.strict ?? true,
    ...(seed.timing === undefined ? {} : { timing: seed.timing }),
    ...(seed.random === undefined ? {} : { random: seed.random }),
    ...(seed.models === undefined ? {} : { models: seed.models }),
    rules: seed.rules ?? [],
  };
}

export async function startModelEmulator(
  rulesOrSeed: readonly ModelRule[] | ModelEmulatorSeed,
  options: ModelEmulatorOptions = {},
): Promise<ModelEmulator> {
  const aiSeed = normalizeSeed(rulesOrSeed);
  const emulator = await createEmulator({
    service: "ai",
    port: options.port ?? 0,
    ...(options.hostname === undefined ? {} : { hostname: options.hostname }),
    ...(options.baseUrl === undefined ? {} : { baseUrl: options.baseUrl }),
    seed: { ai: aiSeed },
  });
  const baseUrl = `${emulator.url}/v1`;
  const endpoints: ModelEmulatorEndpoints = {
    origin: emulator.url,
    openai: baseUrl,
    anthropicMessages: `${baseUrl}/messages`,
    gemini: `${emulator.url}/v1beta`,
    geminiModel: (model, opts) => {
      const version = opts?.version ?? "v1beta";
      const method = opts?.stream ? "streamGenerateContent" : "generateContent";
      return `${emulator.url}/${version}/models/${encodeURIComponent(model)}:${method}`;
    },
    gateway: `${emulator.url}/v4/ai`,
    typesafe: baseUrl,
    openrouter: baseUrl,
    decisions: `${baseUrl}/decisions`,
    geminiDecisions: `${emulator.url}/v1beta/decisions`,
  };
  return {
    url: emulator.url,
    baseUrl,
    endpoints,
    close: () => emulator.close(),
    reset: () => emulator.reset(),
    async calls(): Promise<readonly ModelCallRecord[]> {
      const response = await fetch(`${emulator.url}/_ai/calls`);
      if (!response.ok) throw new Error(`Cannot read emulator calls: HTTP ${response.status}`);
      const calls: unknown = await response.json();
      if (!Array.isArray(calls) || !calls.every((call) => typeof call?.time === "string")) {
        throw new Error("Expected emulator call records with timestamps");
      }
      return calls as readonly ModelCallRecord[];
    },
    async clearCalls(): Promise<number> {
      const response = await fetch(`${emulator.url}/_ai/calls`, { method: "DELETE" });
      if (!response.ok) throw new Error(`Cannot clear emulator calls: HTTP ${response.status}`);
      const body = (await response.json()) as { deleted?: unknown };
      if (typeof body.deleted !== "number") {
        throw new Error("Expected deleted call count from emulator");
      }
      return body.deleted;
    },
    async replaceRules(seed: ModelEmulatorSeed): Promise<void> {
      const response = await fetch(`${emulator.url}/_ai/rules`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(normalizeSeed(seed)),
      });
      if (!response.ok) {
        const text = await response.text();
        throw new Error(`Cannot replace emulator rules: HTTP ${response.status}: ${text}`);
      }
    },
  };
}
