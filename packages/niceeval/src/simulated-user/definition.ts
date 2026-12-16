import * as Schema from "effect/Schema";
import { normalizeExternalCause, type ExternalCause } from "../shared/external-cause.ts";
import type { TurnHandle } from "../context/types.ts";

/** Author-provided facts used by a simulated user. */
export interface SimulatedUserDefinition {
  readonly instructions: string;
  /** Answer generation budget; the subsequent Agent Turn uses its normal deadline. */
  readonly timeoutMs?: number | undefined;
}

/** Options for `defineSimulatedUser(instructions, options)` string shorthand. */
export interface SimulatedUserOptions {
  /** Answer generation budget; the subsequent Agent Turn uses its normal deadline. */
  readonly timeoutMs?: number | undefined;
}

/** Options for `SimulatedUser.replyWhileWaiting(turn, options)`. */
export interface ReplyWhileWaitingOptions<Kind extends "pass" | "score" = "pass" | "score"> {
  /** Maximum automatic replies while the agent remains in `waiting` status (default 6). */
  readonly maxReplies?: number | undefined;
  /** Called after each reply produces a new Turn. */
  readonly onTurn?: ((turn: TurnHandle<Kind>, replyCount: number) => void | Promise<void>) | undefined;
}

/** One Attempt-local simulated user bound to an Agent Session. */
export interface SimulatedUser<Kind extends "pass" | "score" = "pass" | "score"> {
  /** Total completed replies sent by this simulated user so far. */
  readonly replyCount: number;
  reply(turn: TurnHandle<Kind>): Promise<TurnHandle<Kind>>;
  /** Repeatedly calls `reply(turn)` while `turn.status === "waiting"`, up to `maxReplies` (default 6). */
  replyWhileWaiting(turn: TurnHandle<Kind>, options?: ReplyWhileWaitingOptions<Kind>): Promise<TurnHandle<Kind>>;
}

const Definition = Schema.Struct({
  instructions: Schema.String.check(Schema.isPattern(/\S/u)),
  timeoutMs: Schema.optional(
    Schema.Number.check(Schema.makeFilter((value) => Number.isSafeInteger(value) && value > 0)),
  ),
});

/** Defines and freezes the facts a simulated user may use when answering. */
export function defineSimulatedUser(definition: SimulatedUserDefinition): SimulatedUserDefinition;
export function defineSimulatedUser(instructions: string, options?: SimulatedUserOptions): SimulatedUserDefinition;
export function defineSimulatedUser(
  definitionOrInstructions: SimulatedUserDefinition | string,
  options?: SimulatedUserOptions,
): SimulatedUserDefinition {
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
