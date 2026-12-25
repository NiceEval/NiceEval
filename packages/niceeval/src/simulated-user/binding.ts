import { mapEvidenceText, type RedactEvidenceText } from "../sandbox/redaction.ts";
import { randomUUID } from "node:crypto";
import type { TurnHandle } from "../context/types.ts";
import type { InputRequest, StreamEvent } from "../types.ts";
import {
  defineUser,
  SimulatedUserError,
  type ContinueUserOptions,
  type DriveOptions,
  type UserDefinition,
  type UserHandle,
  type UserOptions,
} from "./definition.ts";
import { parseSimulatedUserAnswer, type SimulatedUserAnswer } from "./answers.ts";
import type { SimulatedUserActivity, SimulatedUserGeneration } from "./audit.ts";

/** The Session owner supplies authentic Turn identity and atomic send/respond. */
export interface SimulatedUserSession<Kind extends "pass" | "score"> {
  assertCurrent(turn: TurnHandle<Kind>): { readonly sessionId: string; readonly turnId: string };
  acquire(): () => void;
  /** Starts one reply before its model runs. `reply` counts the replies of this user from 1. */
  begin(
    turnId: string,
    definition: UserDefinition,
    reply: number,
  ): { drive(answer: SimulatedUserAnswer): Promise<TurnHandle<Kind>>; readonly fail: () => void };
  /** Applies the Session's failed-Turn rule to the last Turn of one public call. */
  settle(turn: TurnHandle<Kind>, options: DriveOptions | undefined): Promise<TurnHandle<Kind>>;
  /** Keeps a public call the author did not `await` inside its Attempt. */
  drive<Value>(method: string, run: () => Promise<Value>): Promise<Value>;
}

/** The pi owner retains conversation history, but never drives an Agent Session. */
export interface SimulatedUserConversation {
  generate(input: {
    readonly question: string;
    readonly requests: readonly InputRequest[] | undefined;
    readonly signal: AbortSignal;
    readonly generations: SimulatedUserGeneration[];
    readonly submit: (candidate: unknown) => void;
  }): Promise<void>;
  close(): Promise<void>;
  snapshot(): Promise<string>;
}

const BOUND_USERS = new WeakSet<object>();

export function isBoundUserHandle<Kind extends "pass" | "score">(value: unknown): value is UserHandle<Kind> {
  return typeof value === "object" && value !== null && BOUND_USERS.has(value);
}

export function bindSimulatedUser<Kind extends "pass" | "score">(
  raw: UserDefinition | string,
  options: UserOptions | undefined,
  session: SimulatedUserSession<Kind>,
  deps: {
    readonly signal: AbortSignal;
    readonly assertOpen: () => void;
    readonly now: () => number;
    readonly deadlineAt: number | undefined;
    readonly createConversation: (definition: UserDefinition) => SimulatedUserConversation;
    readonly latchFailure: (error: SimulatedUserError) => void;
    readonly redact?: RedactEvidenceText | undefined;
    readonly capture: (activity: SimulatedUserActivity) => Promise<void>;
    readonly onClose: (close: () => Promise<void>) => void;
    /** The author reads a fact that the next Turn changes. */
    readonly onFactRead: () => void;
  },
): UserHandle<Kind> {
  const definition = typeof raw === "string" ? defineUser(raw, options) : defineUser(raw);
  let conversation: SimulatedUserConversation | undefined;
  let closed = false;
  let replies = 0;
  const producedTurns: TurnHandle<Kind>[] = [];
  deps.onClose(async () => {
    closed = true;
    await conversation?.close();
  });
  // Neither audit nor Session release depends on the failed-Turn rule: callers settle afterwards.
  const replyOnce = async (turn: TurnHandle<Kind>): Promise<TurnHandle<Kind>> => {
    try {
      deps.assertOpen();
    } catch {
      throw new SimulatedUserError("simulated-user-invalid-turn", "closed");
    }
    if (closed || deps.signal.aborted) throw new SimulatedUserError("simulated-user-invalid-turn", "closed");
    const source = session.assertCurrent(turn);
    if (turn.status === "waiting" && turn.inputRequests.length === 0)
      throw new SimulatedUserError("simulated-user-invalid-turn", "waiting-without-requests");
    const release = session.acquire();
    const interaction = session.begin(source.turnId, definition, replies + 1);
    const startOffsetMs = deps.now();
    const deadlineAt = Math.min(Date.now() + (definition.timeoutMs ?? 120_000), deps.deadlineAt ?? Infinity);
    const controller = new AbortController();
    const signal = AbortSignal.any([deps.signal, controller.signal]);
    const timer = setTimeout(
      () => controller.abort(new SimulatedUserError("simulated-user-failed", "timeout")),
      Math.max(1, deadlineAt - Date.now()),
    );
    const requests = turn.status === "waiting" ? turn.inputRequests : undefined;
    const assistantMessages = (turn.events ?? [])
      .filter(
        (event): event is Extract<StreamEvent, { readonly type: "message" }> =>
          event.type === "message" && event.role === "assistant",
      )
      .map((event) => event.text.trim())
      .filter((text) => text.length > 0);
    const question =
      assistantMessages.length > 1
        ? { reply: turn.reply, messages: assistantMessages, inputRequests: requests }
        : { reply: turn.reply, inputRequests: requests };
    const generations: SimulatedUserGeneration[] = [];
    let answer: SimulatedUserAnswer | undefined;
    let failure: SimulatedUserActivity["failure"] = null;
    let targetTurnId: string | undefined;
    try {
      try {
        conversation ??= deps.createConversation(definition);
        await conversation.generate({
          question: JSON.stringify(question),
          requests,
          signal,
          generations,
          submit(candidate) {
            if (answer !== undefined || signal.aborted || closed)
              throw new SimulatedUserError("simulated-user-invalid-turn", "closed");
            answer = parseSimulatedUserAnswer(candidate, requests);
          },
        });
        if (deps.signal.aborted) deps.signal.throwIfAborted();
        if (signal.aborted) throw new SimulatedUserError("simulated-user-failed", "timeout");
        if (answer === undefined) throw new SimulatedUserError("simulated-user-failed", "no-answer");
      } catch (cause) {
        if (deps.signal.aborted) throw cause;
        const error = signal.aborted
          ? new SimulatedUserError("simulated-user-failed", "timeout", cause)
          : cause instanceof SimulatedUserError
            ? cause
            : new SimulatedUserError("simulated-user-failed", "defect", cause, "Unexpected simulated user failure");
        failure = { code: error.code, reason: error.reason };
        deps.latchFailure(error);
        throw error;
      }
      // A concurrent author drive may have changed pending requests while pi ran.
      // The generation budget ends here; the Agent keeps its normal send deadline.
      clearTimeout(timer);
      session.assertCurrent(turn);
      deps.assertOpen();
      const next = await interaction.drive(answer);
      targetTurnId = session.assertCurrent(next).turnId;
      replies += 1;
      producedTurns.push(next);
      return next;
    } catch (cause) {
      interaction.fail();
      if (cause instanceof SimulatedUserError) {
        failure ??= { code: cause.code, reason: cause.reason };
        if (cause.code !== "simulated-user-invalid-turn") deps.latchFailure(cause);
      }
      throw cause;
    } finally {
      clearTimeout(timer);
      controller.abort();
      try {
        await deps.capture({
          id: `su_${randomUUID()}`,
          sessionId: source.sessionId,
          sourceTurnId: source.turnId,
          targetTurnId: targetTurnId ?? null,
          question: JSON.stringify(mapEvidenceText(question, deps.redact)),
          conversation: (await conversation?.snapshot()) ?? "[]",
          answer: answer === undefined ? null : JSON.stringify(mapEvidenceText(answer, deps.redact)),
          startOffsetMs,
          durationMs: Math.max(0, deps.now() - startOffsetMs),
          failure,
          generations,
        });
      } catch (cause) {
        if (deps.signal.aborted) throw cause;
        const error = new SimulatedUserError("simulated-user-failed", "storage", cause);
        deps.latchFailure(error);
        throw error;
      } finally {
        release();
      }
    }
  };
  const handle: UserHandle<Kind> = Object.freeze({
    get replyCount(): number {
      deps.onFactRead();
      return replies;
    },
    get turns(): readonly TurnHandle<Kind>[] {
      deps.onFactRead();
      return Object.freeze([...producedTurns]);
    },
    reply: (turn: TurnHandle<Kind>, options?: DriveOptions): Promise<TurnHandle<Kind>> =>
      session.drive("user.reply()", async () => await session.settle(await replyOnce(turn), options)),
    continue: (initialTurn: TurnHandle<Kind>, loopOptions?: ContinueUserOptions): Promise<TurnHandle<Kind>> =>
      session.drive("user.continue()", async () => {
        const maxReplies = loopOptions?.maxReplies ?? 6;
        if (!Number.isSafeInteger(maxReplies) || maxReplies < 0) {
          throw new TypeError("user.continue() maxReplies must be a non-negative safe integer.");
        }
        if (maxReplies === 0) return initialTurn;
        let current = await replyOnce(initialTurn);
        let count = 1;
        while (current.status === "waiting" && count < maxReplies) {
          current = await replyOnce(current);
          count += 1;
        }
        return await session.settle(current, loopOptions);
      }),
  });
  BOUND_USERS.add(handle);
  return handle;
}
