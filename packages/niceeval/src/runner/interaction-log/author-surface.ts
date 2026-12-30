import type { JudgeAgentReview } from "../../assertions/agent-judge-definition.ts";
import type {
  AssertFirstSandbox,
  AssertFirstSessionHandle,
  AssertFirstTestContext,
  AssertFirstTurnHandle,
  AssertFirstTurnSandbox,
} from "../../context/assert-first.ts";
import type { UserHandle } from "../../simulated-user/definition.ts";

/**
 * How a replay answers each member an author can reach.
 *
 * - `turn`, `session`, `sandbox`, `agent-judge`, `clock`: recorded as an interaction.
 * - `handle`: returns an object with its own table below.
 * - `derived`: computed from recorded Turns.
 * - `scope-grading`: judges the facts of its own Attempt, Session or Turn when called.
 * - `planned`: comes from the plan of the Attempt.
 * - `grading`: judges or annotates; nothing leaves the process except Judge calls.
 * - `inert`: has no effect a grading can observe, or does not run in a replay.
 */
export type AuthorMemberRole =
  | "turn"
  | "session"
  | "sandbox"
  | "agent-judge"
  | "clock"
  | "handle"
  | "derived"
  | "scope-grading"
  | "planned"
  | "grading"
  | "inert";

/** Every member must be listed, optional ones included. A new author entry does not compile until it has a role. */
type Surface<Value> = { readonly [Member in keyof Required<Value>]: AuthorMemberRole };

const scopeAssertions = {
  check: "scope-grading",
  require: "scope-grading",
  judge: "scope-grading",
  grade: "scope-grading",
  succeeded: "scope-grading",
  calledTool: "scope-grading",
  notCalledTool: "scope-grading",
  toolOrder: "scope-grading",
  usedNoTools: "scope-grading",
  noFailedActions: "scope-grading",
  event: "scope-grading",
  notEvent: "scope-grading",
  eventOrder: "scope-grading",
  loadedSkill: "scope-grading",
  notLoadedSkill: "scope-grading",
  maxTokens: "scope-grading",
  maxCost: "scope-grading",
} as const;

const diffAssertions = {
  changedPaths: "grading",
  changedOnlyWithin: "grading",
  unchangedWithin: "grading",
  noChanges: "grading",
  fileChanged: "grading",
  fileDeleted: "grading",
  inDiff: "grading",
  notInDiff: "grading",
} as const;

export const AUTHOR_SURFACE = {
  context: {
    ...scopeAssertions,
    reply: "derived",
    sessionId: "derived",
    events: "derived",
    turns: "derived",
    sandbox: "handle",
    user: "handle",
    newSession: "session",
    send: "turn",
    sendFile: "turn",
    respond: "turn",
    respondAll: "turn",
    requireInputRequest: "derived",
    toolCalls: "derived",
    eventOccurrences: "derived",
    usage: "derived",
    observability: "derived",
    elapsedMs: "clock",
    evaluationKind: "planned",
    model: "planned",
    reasoningEffort: "planned",
    flags: "planned",
    signal: "inert",
    progress: "inert",
    diagnostic: "inert",
    log: "inert",
    onCleanup: "inert",
    sensitiveValues: "inert",
    note: "grading",
    skip: "grading",
    group: "grading",
    score: "grading",
  } satisfies Surface<AssertFirstTestContext<"score">>,
  session: {
    ...scopeAssertions,
    user: "handle",
    send: "turn",
    sendFile: "turn",
    respond: "turn",
    respondAll: "turn",
    requireInputRequest: "derived",
    reply: "derived",
    sessionId: "derived",
    events: "derived",
    turns: "derived",
    usage: "derived",
    toolCalls: "derived",
    eventOccurrences: "derived",
    elapsedMs: "clock",
    evaluationKind: "planned",
  } satisfies Surface<AssertFirstSessionHandle<"score">>,
  turn: {
    ...scopeAssertions,
    sandbox: "handle",
    input: "derived",
    events: "derived",
    inputRequests: "derived",
    toolCalls: "derived",
    eventOccurrences: "derived",
    status: "derived",
    reply: "derived",
    data: "derived",
    usage: "derived",
    elapsedMs: "clock",
    evaluationKind: "planned",
  } satisfies Surface<AssertFirstTurnHandle<"score">>,
  turnSandbox: diffAssertions satisfies Surface<AssertFirstTurnSandbox<"score">>,
  sandbox: {
    ...diffAssertions,
    accessedWorkspace: "grading",
    didNotAccessWorkspace: "grading",
    workdir: "sandbox",
    runCommand: "sandbox",
    runShell: "sandbox",
    runCommandOrThrow: "sandbox",
    runShellOrThrow: "sandbox",
    startCommand: "sandbox",
    startShell: "sandbox",
    readText: "sandbox",
    readBytes: "sandbox",
    pathExists: "sandbox",
    writeText: "sandbox",
    writeBytes: "sandbox",
    upload: "sandbox",
    uploadFile: "sandbox",
    uploadDirectory: "sandbox",
    downloadFile: "sandbox",
    downloadDirectory: "sandbox",
  } satisfies Surface<AssertFirstSandbox<"score">>,
  user: {
    replyCount: "derived",
    turns: "derived",
    reply: "turn",
    continue: "turn",
  } satisfies Surface<UserHandle<"score">>,
  /** Steps are queued here; the conversation itself is one `agentJudge` interaction. */
  agentJudgeReview: {
    judge: "agent-judge",
    grade: "agent-judge",
  } satisfies Surface<JudgeAgentReview<"score">>,
} as const;

/**
 * Reports each read of a fact that changes while a Turn is open, before the read. Built from the same table,
 * so a new member cannot be classified as a fact and stay unobserved. A method also reports each call, because
 * author code can take it from the object before the Turn starts and call it later.
 */
export function observeFactReads<Value extends object>(
  value: Value,
  surface: Readonly<Record<string, AuthorMemberRole>>,
  onRead: () => void,
): Value {
  for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(value))) {
    if (surface[key] !== "derived" && surface[key] !== "scope-grading") continue;
    const observed = "value" in descriptor ? observeCalls(descriptor.value, onRead) : undefined;
    Object.defineProperty(value, key, {
      enumerable: descriptor.enumerable === true,
      configurable: true,
      get() {
        onRead();
        return "value" in descriptor ? observed : descriptor.get?.call(value);
      },
    });
  }
  return value;
}

/** A Proxy keeps the name, the length and the own properties of the method. */
const observeCalls = (member: unknown, onRead: () => void): unknown =>
  typeof member !== "function"
    ? member
    : new Proxy(member, {
        apply(method, receiver, parameters) {
          onRead();
          return Reflect.apply(method, receiver, parameters) as unknown;
        },
      });
