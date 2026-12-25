import * as Schema from "effect/Schema";
import type { TurnHandle } from "../context/types.ts";
import { normalizeExternalCause, type ExternalCause } from "../shared/external-cause.ts";

/** Author-provided facts used by a simulated user. */
export interface UserDefinition {
  readonly instructions: string;
  /** Answer generation budget; the subsequent Agent Turn uses its normal deadline. */
  readonly timeoutMs?: number | undefined;
}

/** Options for `defineUser(instructions, options)` string shorthand. */
export interface UserOptions {
  /** Answer generation budget; the subsequent Agent Turn uses its normal deadline. */
  readonly timeoutMs?: number | undefined;
}

/** Options shared by every method that drives a Session: `send`, `sendFile`, `respond`, `respondAll`, `reply` and `continue`. */
export interface DriveOptions {
  /** Keep running after a `status: "failed"` Turn instead of failing and stopping immediately (default false). */
  readonly allowFailed?: boolean | undefined;
}

/** Options for `UserHandle.continue(turn, options)`. */
export interface ContinueUserOptions extends DriveOptions {
  /** Maximum replies sent during this `continue()` call (default 6). */
  readonly maxReplies?: number | undefined;
}

/** Options for `t.send(input, options)` / `session.send(input, options)`. */
export interface SendOptions<Kind extends "pass" | "score" = "pass" | "score"> extends DriveOptions {
  /** Simulated user that automatically answers whenever the agent enters `waiting` status. */
  readonly user?: string | UserDefinition | UserHandle<Kind> | undefined;
  /** Maximum automatic replies while `waiting` (default 6). Only used when `user` is provided. */
  readonly maxReplies?: number | undefined;
}

/** One Attempt-local simulated user bound to an Agent Session. */
export interface UserHandle<Kind extends "pass" | "score" = "pass" | "score"> {
  /** Total completed replies sent by this simulated user so far. */
  readonly replyCount: number;
  /** All turns produced by this simulated user's replies, in order. */
  readonly turns: readonly TurnHandle<Kind>[];
  /** Sends a single reply to `turn` (handling both `waiting` requests and plain text turns). */
  reply(turn: TurnHandle<Kind>, options?: DriveOptions): Promise<TurnHandle<Kind>>;
  /** Replies to `turn` and keeps answering while subsequent turns stay in `waiting` status (default maxReplies: 6). */
  continue(turn: TurnHandle<Kind>, options?: ContinueUserOptions): Promise<TurnHandle<Kind>>;
}

/** @deprecated Internal alias for `UserDefinition`. */
export type SimulatedUserDefinition = UserDefinition;
/** @deprecated Internal alias for `UserHandle`. */
export type SimulatedUser<Kind extends "pass" | "score" = "pass" | "score"> = UserHandle<Kind>;

const Definition = Schema.Struct({
  instructions: Schema.String.check(Schema.isPattern(/\S/u)),
  timeoutMs: Schema.optional(
    Schema.Number.check(Schema.makeFilter((value) => Number.isSafeInteger(value) && value > 0)),
  ),
});

/** Defines and freezes the facts a simulated user may use when answering. */
export function defineUser(definition: UserDefinition): UserDefinition;
export function defineUser(instructions: string, options?: UserOptions): UserDefinition;
export function defineUser(definitionOrInstructions: UserDefinition | string, options?: UserOptions): UserDefinition {
  const definition: unknown =
    typeof definitionOrInstructions === "string"
      ? options === undefined
        ? { instructions: definitionOrInstructions }
        : { instructions: definitionOrInstructions, ...options }
      : definitionOrInstructions;
  if (
    definition === null ||
    typeof definition !== "object" ||
    Array.isArray(definition) ||
    !Object.hasOwn(definition, "instructions") ||
    Reflect.ownKeys(definition).some((key) => {
      const descriptor = Object.getOwnPropertyDescriptor(definition, key)!;
      return (
        typeof key !== "string" ||
        !["instructions", "timeoutMs"].includes(key) ||
        !("value" in descriptor) ||
        !descriptor.enumerable
      );
    })
  )
    throw new TypeError(
      "Invalid simulated user definition: only data properties instructions and timeoutMs are accepted.",
    );
  return Object.freeze(Schema.decodeUnknownSync(Definition, { onExcessProperty: "error" })(definition));
}

export class SimulatedUserError extends Error {
  override readonly cause: ExternalCause | undefined;
  readonly phase = "eval.run";
  readonly retryable = false;
  readonly scope = "attempt";
  readonly code: "simulated-user-invalid-turn" | "simulated-user-unsupported-provider" | "simulated-user-failed";
  readonly reason: string;
  constructor(
    code: "simulated-user-invalid-turn" | "simulated-user-unsupported-provider" | "simulated-user-failed",
    reason: string,
    cause?: unknown,
    diagnostic?: string,
  ) {
    super(
      `${code}: ${reason}${diagnostic === undefined ? "" : `: ${diagnostic}`}`,
      cause === undefined ? undefined : { cause: normalizeExternalCause(cause) },
    );
    this.code = code;
    this.reason = reason;
    this.name = "SimulatedUserError";
    this.cause = cause === undefined ? undefined : normalizeExternalCause(cause);
  }
}
