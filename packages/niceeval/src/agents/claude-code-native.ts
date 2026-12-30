import type { InputResponse, SandboxAgentContext, StreamEvent, Turn, TurnEvidenceCoverage, Usage } from "../types.ts";
import { createSessionKey } from "./session-key.ts";
import { ManagedJsonlDriver } from "./managed-jsonl.ts";
import { shared } from "./shared.ts";
import { unclassifiedToolActionsCoverage } from "../o11y/command-projection.ts";
import { makeSendFailure, sendAcceptanceFromEvents } from "../context/send-failures.ts";
import { normalizeExternalCause } from "../shared/external-cause.ts";
import { attemptResources } from "../context/attempt-resources.ts";
import { reportUpstreamFailure, upstreamHttpFailureStatus } from "./upstream-failure.ts";
import type { SandboxAgentSendContext } from "./types.ts";

type RecordValue = globalThis.Record<string, unknown>;
export const CLAUDE_API_KEY_ENV = "ANTHROPIC_API_KEY";
export const CLAUDE_OAUTH_TOKEN_ENV = "CLAUDE_CODE_OAUTH_TOKEN";
export interface ClaudeCodeAuthentication {
  readonly source: typeof CLAUDE_API_KEY_ENV | typeof CLAUDE_OAUTH_TOKEN_ENV;
  readonly value: string;
}

type PendingQuestion = {
  readonly requestId: string;
  readonly index: number;
  readonly question: string;
  readonly options: readonly string[];
};
type Pending = {
  readonly controlRequestId: string;
  readonly toolUseId: string;
  readonly input: RecordValue;
  readonly questions: readonly PendingQuestion[];
};
type ClaudeState = {
  readonly driver: ManagedJsonlDriver;
  cursor: number;
  session:
    | { readonly state: "uncaptured" }
    | { readonly state: "ready"; readonly id: string }
    | { readonly state: "waiting"; readonly id: string; readonly pending: Pending };
  readonly reported: Set<string>;
  readonly reportedToolProgress: Set<string>;
};

const slot = createSessionKey<ClaudeState>("claude-code/stream-json-native");
function record(value: unknown): RecordValue | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as RecordValue) : undefined;
}

const REPORTED_AUTH_SOURCES = new Set<unknown>([
  CLAUDE_API_KEY_ENV,
  CLAUDE_OAUTH_TOKEN_ENV,
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR",
  "CCR_OAUTH_TOKEN_FILE",
  "apiKeyHelper",
  "/login managed key",
  "claude.ai",
  "profile",
  "none",
  "bedrock",
  "vertex",
  "foundry",
  "anthropicAws",
  "anthropicGoogleCloud",
  "mantle",
  "gateway",
]);

function reportedAuthSource(payload: unknown): unknown {
  const account = record(record(payload)?.account);
  if (!account || account.apiProvider !== "firstParty") return account?.apiProvider;
  // The initialize receipt can report both fields. In print mode the bearer token
  // and API key take precedence over OAuth (Claude Code authentication precedence).
  if (account.tokenSource === "ANTHROPIC_AUTH_TOKEN") return account.tokenSource;
  if (account.apiKeySource !== undefined && account.apiKeySource !== "none") return account.apiKeySource;
  return account.tokenSource ?? (typeof account.subscriptionType === "string" ? "claude.ai" : undefined);
}

function claudeApiStatus(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  return upstreamHttpFailureStatus(/^API Error:\s*([45][0-9]{2})\b/u.exec(value)?.[1]);
}

function reportClaudeFailure(ctx: SandboxAgentSendContext, frame: RecordValue, frames: readonly unknown[]): void {
  const upstream = record(frame.error);
  const lastAssistantError = frames
    .map(record)
    .findLast((candidate) => candidate?.type === "assistant" && typeof candidate.error === "string")?.error;
  const errors: readonly unknown[] = Array.isArray(frame.errors) ? frame.errors : [];
  const httpStatus =
    upstreamHttpFailureStatus(upstream?.status) ??
    errors.map(claudeApiStatus).find((status) => status !== undefined) ??
    claudeApiStatus(frame.result);
  reportUpstreamFailure(ctx, "Claude Code", {
    reason: frame.subtype,
    code: upstream?.type ?? upstream?.code ?? lastAssistantError,
    httpStatus,
  });
}

async function resolveBin(ctx: SandboxAgentContext): Promise<string> {
  const result = await ctx.sandbox.runShell(
    'if [ -x "$HOME/.local/bin/claude" ]; then printf %s "$HOME/.local/bin/claude"; else command -v claude; fi',
    { allowNonZero: true },
  );
  const value = result.stdout.trim();
  if (result.exitCode !== 0 || !value) throw new Error(`Claude Code CLI path resolution failed: ${result.stderr}`);
  return value;
}

function eventKey(event: StreamEvent): string | undefined {
  return event.type === "operation.started" || event.type === "operation.finished"
    ? `${event.type}:${event.operationId}`
    : undefined;
}

function parseFrames(
  frames: readonly unknown[],
  reported: Set<string>,
): { events: StreamEvent[]; usage: Usage; parseSuccess: boolean } {
  const parsed = shared.parseClaudeCode(frames.map((frame) => JSON.stringify(frame)).join("\n"));
  // The terminal result owns aggregate usage for this send. Some native
  // versions omit usage from assistant messages; adding both would double count.
  const terminal = frames.map(record).findLast((frame) => frame?.type === "result");
  const resultUsage = record(terminal?.usage);
  const token = (name: string): number | undefined => {
    const value = resultUsage?.[name];
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  };
  const inputTokens = token("input_tokens");
  const outputTokens = token("output_tokens");
  const cacheReadTokens = token("cache_read_input_tokens");
  const cacheCreationTokens = token("cache_creation_input_tokens");
  const requests =
    typeof terminal?.num_turns === "number" && Number.isSafeInteger(terminal.num_turns) && terminal.num_turns >= 0
      ? terminal.num_turns
      : parsed.usage.requests;
  const usage: Usage =
    resultUsage === undefined
      ? parsed.usage
      : {
          inputTokens,
          outputTokens,
          cacheReadTokens,
          cacheCreationTokens,
          requests,
        };
  return {
    usage,
    parseSuccess: parsed.parseSuccess,
    events: parsed.events.filter((event) => {
      const key = eventKey(event);
      if (key === undefined) return true;
      if (reported.has(key)) return false;
      reported.add(key);
      return true;
    }),
  };
}

function coverage(frames: readonly unknown[], parsed: ReturnType<typeof parseFrames>): TurnEvidenceCoverage {
  if (frames.length === 0) {
    const reason = "Claude Code stream-json output was unavailable; tool trace was not observed.";
    return {
      events: { status: "unavailable", reason },
      actions: { status: "unavailable", reason },
      usage: { status: "unavailable", reason },
    };
  }
  if (!parsed.parseSuccess) {
    const reason = "Some Claude Code stream-json frames could not be parsed.";
    return { events: { status: "partial", reason }, actions: { status: "partial", reason } };
  }
  return unclassifiedToolActionsCoverage(parsed.events) ?? {};
}

function captureSession(state: ClaudeState, frame: RecordValue, ctx: SandboxAgentContext): void {
  const id = frame.session_id;
  if (typeof id !== "string" || id === "") return;
  if (state.session.state !== "uncaptured" && state.session.id !== id) {
    throw new Error(`Claude Code changed native session identity from ${state.session.id} to ${id}`);
  }
  if (state.session.state === "uncaptured") state.session = { state: "ready", id };
  ctx.session.capture(id);
}

function toolUseProgress(frame: unknown, reported: Set<string>): readonly string[] {
  const root = record(frame);
  if (root?.type !== "assistant") return [];
  const content = record(root.message)?.content;
  if (!Array.isArray(content)) return [];
  const details: string[] = [];
  for (const value of content) {
    const block = record(value);
    if (
      block?.type !== "tool_use" ||
      typeof block.id !== "string" ||
      block.id === "" ||
      typeof block.name !== "string" ||
      block.name === "" ||
      !Object.prototype.hasOwnProperty.call(block, "input") ||
      reported.has(block.id)
    )
      continue;
    let input: string | undefined;
    try {
      input = JSON.stringify(block.input);
    } catch {
      continue;
    }
    if (input === undefined) continue;
    reported.add(block.id);
    details.push(`tool: ${block.name} ${input}`);
  }
  return details;
}

function reportToolUseProgress(frame: unknown, state: ClaudeState, ctx: SandboxAgentContext): void {
  for (const detail of toolUseProgress(frame, state.reportedToolProgress)) {
    ctx.progress({ message: detail });
  }
}

function validate(pending: Pending, responses: readonly InputResponse[] | undefined): Record<string, string> {
  if (responses === undefined) throw new Error("Claude Code is waiting for a structured input response");
  const byId = new Map(responses.map((response) => [response.requestId, response]));
  if (byId.size !== responses.length) throw new Error("Claude Code input responses contain duplicate request ids");
  const expected = new Set(pending.questions.map((question) => question.requestId));
  for (const requestId of byId.keys())
    if (!expected.has(requestId)) throw new Error(`Unknown Claude Code input request ${requestId}`);
  if (byId.size !== expected.size)
    throw new Error("Claude Code input responses must answer the complete native question batch");
  const answers: Record<string, string> = {};
  for (const question of pending.questions) {
    const response = byId.get(question.requestId)!;
    const answer = "optionId" in response ? response.optionId : response.text;
    if (answer === undefined) throw new Error(`Claude Code input request ${question.requestId} has no answer`);
    if ("optionId" in response && response.optionId !== undefined && !question.options.includes(response.optionId)) {
      throw new Error(
        `Option ${response.optionId} is not available for Claude Code input request ${question.requestId}`,
      );
    }
    answers[question.question] = answer;
  }
  return answers;
}

async function createState(
  ctx: SandboxAgentContext,
  args: readonly string[],
  env: Readonly<Record<string, string>>,
  authentication: ClaudeCodeAuthentication,
): Promise<ClaudeState> {
  const resources = attemptResources(ctx);
  if (!resources) throw new Error("Claude Code structured transport requires an Attempt resource registry");
  const otherSource = authentication.source === CLAUDE_API_KEY_ENV ? CLAUDE_OAUTH_TOKEN_ENV : CLAUDE_API_KEY_ENV;
  const processEnv: Record<string, string> = {
    ...env,
    [authentication.source]: authentication.value,
    CLAUDE_CODE_ENTRYPOINT: "sdk-ts",
    CLAUDE_AGENT_SDK_VERSION: "0.3.226",
  };
  delete processEnv[otherSource];
  const driver = await ManagedJsonlDriver.start(ctx.sandbox, "claude-code", resources, {
    argv: [
      "env",
      "-u",
      otherSource,
      await resolveBin(ctx),
      "--output-format",
      "stream-json",
      "--verbose",
      "--input-format",
      "stream-json",
      "--permission-prompt-tool",
      "stdio",
      "--permission-mode",
      "default",
      ...args,
    ],
    cwd: ctx.sandbox.workdir,
    env: processEnv,
  });
  const requestId = "niceeval-initialize";
  await driver.write({ type: "control_request", request_id: requestId, request: { subtype: "initialize" } });
  const initialized = await driver.waitFor(
    0,
    (value) => {
      const frame = record(value);
      return frame?.type === "control_response" && record(frame.response)?.request_id === requestId;
    },
    ctx.signal,
  );
  const response = record(record(initialized.frame)?.response);
  if (response?.subtype !== "success") {
    throw new Error(`Claude Code initialization failed: ${String(response?.error ?? "invalid control response")}`);
  }
  const source = reportedAuthSource(response.response);
  if (source !== authentication.source) {
    await driver.shutdown();
    const reported = REPORTED_AUTH_SOURCES.has(source) ? String(source) : "unknown";
    throw makeSendFailure({
      acceptance: "rejected",
      message: `Claude Code authentication mismatch: expected ${authentication.source}, reported ${reported}.`,
    });
  }
  return {
    driver,
    cursor: initialized.cursor,
    session: { state: "uncaptured" },
    reported: new Set(),
    reportedToolProgress: new Set(),
  };
}

function pendingFrom(frame: RecordValue, sessionId: string): Pending | undefined {
  if (frame.type !== "control_request" || typeof frame.request_id !== "string") return undefined;
  const request = record(frame.request);
  if (request?.subtype !== "can_use_tool" || request.tool_name !== "AskUserQuestion") return undefined;
  if (typeof request.tool_use_id !== "string")
    throw new Error("Claude Code AskUserQuestion request has no native tool_use_id");
  const input = record(request.input) ?? {};
  const questions = Array.isArray(input.questions) ? input.questions : [];
  if (questions.length === 0) throw new Error("Claude Code AskUserQuestion request contained no questions");
  return {
    controlRequestId: frame.request_id,
    toolUseId: request.tool_use_id,
    input,
    questions: questions.map((value, index) => {
      const question = record(value) ?? {};
      const options = Array.isArray(question.options)
        ? question.options.map((option) => String(record(option)?.label ?? "")).filter(Boolean)
        : [];
      return {
        requestId: `${sessionId}:${request.tool_use_id}:${index}`,
        index,
        question: String(question.question ?? ""),
        options,
      };
    }),
  };
}

async function drive(state: ClaudeState, from: number, ctx: SandboxAgentSendContext): Promise<Turn> {
  for (;;) {
    const scanFrom = state.cursor;
    const receipt = await state.driver.waitFor(
      state.cursor,
      (value) => {
        const frame = record(value);
        return frame?.type === "control_request" || frame?.type === "result";
      },
      ctx.signal,
    );
    state.cursor = receipt.cursor;
    const frame = record(receipt.frame)!;
    for (const value of state.driver.framesSince(scanFrom).slice(0, receipt.cursor - scanFrom)) {
      const candidate = record(value);
      if (candidate) captureSession(state, candidate, ctx);
    }
    if (frame.type === "control_request") {
      const request = record(frame.request);
      if (state.session.state === "uncaptured")
        throw new Error("Claude Code control request arrived before native session identity");
      const pending = pendingFrom(frame, state.session.id);
      if (pending) {
        state.session = { state: "waiting", id: state.session.id, pending };
        const frames = state.driver.framesSince(from).slice(0, receipt.cursor - from);
        const parsed = parseFrames(frames, state.reported);
        return {
          status: "waiting",
          events: [
            ...parsed.events,
            ...pending.questions.map(
              (question): StreamEvent => ({
                type: "input.requested",
                request: {
                  id: question.requestId,
                  action: "AskUserQuestion",
                  prompt: question.question,
                  options: question.options.map((id) => ({ id })),
                },
              }),
            ),
          ],
          usage: parsed.usage,
          evidenceCoverage: coverage(frames, parsed),
        };
      }
      if (request?.subtype === "can_use_tool" && typeof frame.request_id === "string") {
        await state.driver.write({
          type: "control_response",
          response: {
            subtype: "success",
            request_id: frame.request_id,
            response: { behavior: "allow", updatedInput: record(request.input) ?? {} },
          },
        });
      }
      continue;
    }
    const frames = state.driver.framesSince(from).slice(0, receipt.cursor - from);
    const parsed = parseFrames(frames, state.reported);
    for (const value of frames) {
      const candidate = record(value);
      if (candidate) captureSession(state, candidate, ctx);
    }
    if (frame.is_error === true) {
      reportClaudeFailure(ctx, frame, frames);
      throw makeSendFailure({
        acceptance: sendAcceptanceFromEvents(parsed.events),
        message: String(frame.result ?? frame.subtype ?? "Claude Code turn failed"),
        cause: normalizeExternalCause(frame),
        events: parsed.events,
        usage: parsed.usage,
        process: state.driver.processReceipt(),
      });
    }
    return {
      status: "completed",
      events: parsed.events,
      usage: parsed.usage,
      evidenceCoverage: coverage(frames, parsed),
    };
  }
}

export async function sendClaudeCodeNative(
  input: { readonly text: string; readonly responses?: readonly InputResponse[] | undefined },
  ctx: SandboxAgentSendContext,
  args: readonly string[],
  env: Readonly<Record<string, string>>,
  authentication: ClaudeCodeAuthentication,
): Promise<Turn> {
  let state = ctx.session.get(slot);
  if (!state) {
    state = await createState(ctx, args, env, authentication);
    ctx.session.set(slot, state);
  }
  const from = state.cursor;
  let progressArmed = false;
  const bufferedProgress: unknown[] = [];
  const unsubscribe = state.driver.subscribeFrames((frame) => {
    if (progressArmed) reportToolUseProgress(frame, state, ctx);
    else bufferedProgress.push(frame);
  });
  try {
    if (state.driver.framesSince(state.cursor).length !== 0) {
      throw makeSendFailure({
        acceptance: state.session.state === "waiting" ? "started" : "rejected",
        message: "Claude Code produced frames after the prior result/control barrier; refusing an ambiguous send",
        process: state.driver.processReceipt(),
      });
    }
    if (state.session.state === "waiting") {
      const pending = state.session.pending;
      const answers = validate(pending, input.responses);
      await state.driver.write({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: pending.controlRequestId,
          response: { behavior: "allow", updatedInput: { ...pending.input, answers } },
        },
      });
      state.session = { state: "ready", id: state.session.id };
    } else {
      if (input.responses?.length)
        throw new Error("Claude Code received responses while no native request was pending");
      await state.driver.write({
        type: "user",
        session_id: state.session.state === "uncaptured" ? "" : state.session.id,
        message: { role: "user", content: [{ type: "text", text: input.text }] },
        parent_tool_use_id: null,
      });
    }
    progressArmed = true;
    for (const frame of bufferedProgress) reportToolUseProgress(frame, state, ctx);
    return await drive(state, from, ctx);
  } catch (cause) {
    if (typeof cause === "object" && cause !== null && (cause as { type?: unknown }).type === "agent-send-failed")
      throw cause;
    throw makeSendFailure({
      acceptance: state.session.state === "waiting" ? "started" : "unknown",
      message: `Claude Code structured transport failed: ${cause instanceof Error ? cause.message : String(cause)} (frames=${state.driver.frameKinds() || "none"})`,
      cause: normalizeExternalCause(cause),
      process: state.driver.processReceipt(),
    });
  } finally {
    unsubscribe();
  }
}
