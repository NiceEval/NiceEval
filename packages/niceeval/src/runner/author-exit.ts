import { Cause, Effect, Exit } from "effect";
import { AssertionAuthoringClosedError, type AssertionsRuntime } from "../assertions/api.ts";
import { settleUnawaitedControls } from "../assertions/runtime.ts";
import { assertionOperandRedactor } from "./assertions.ts";
import type { ScopedFeedback } from "../shared/types.ts";

/**
 * Settles the `.require()` and `t.group()` calls `test(t)` left without `await`, so their outcome
 * decides this Attempt and nothing else. The author's own error still wins, except for the closed
 * handle error an unmet `.require()` caused by itself.
 */
export function settleAuthorExit<Value>(
  exit: Exit.Exit<Value, unknown>,
  runtime: AssertionsRuntime<"pass" | "score"> | undefined,
  feedback: Pick<ScopedFeedback, "diagnostic">,
  sensitiveValues: ReadonlySet<string>,
): Effect.Effect<Exit.Exit<Value, unknown>> {
  if (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)) return Effect.succeed(exit);
  return Effect.promise(() => settleUnawaitedControls(runtime)).pipe(
    Effect.map((unawaited) => {
      if (unawaited === undefined) return exit;
      // A message quotes the Assertion's name, which may escape a registered value once more.
      const redact = assertionOperandRedactor(sensitiveValues) ?? ((text: string) => text);
      for (const message of unawaited.messages) {
        feedback.diagnostic({ code: "assertion-not-awaited", level: "warning", message: redact(message) });
      }
      if (Exit.isFailure(exit)) {
        const error = Cause.squash(exit.cause);
        const causedByStop = error instanceof AssertionAuthoringClosedError && error.reason === "stop-latched";
        return causedByStop && unawaited.stop !== undefined ? Exit.fail(unawaited.stop) : exit;
      }
      if (unawaited.failure !== undefined) return Exit.fail(unawaited.failure.error);
      return unawaited.stop === undefined ? exit : Exit.fail(unawaited.stop);
    }),
  );
}
