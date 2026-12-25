import { Cause, Effect, Exit } from "effect";
import { AssertionAuthoringClosedError, type AssertionsRuntime } from "../assertions/api.ts";
import { settleUnawaitedControls } from "../assertions/runtime.ts";
import { assertionOperandRedactor } from "./assertions.ts";
import type { ScopedFeedback } from "../shared/types.ts";

/**
 * Settles the `.require()`, `t.group()` and Turn calls `test(t)` left without `await`, so their outcome
 * decides this Attempt and nothing else. A Turn is not waited for once the author's own error or stop
 * ended the test. The author's own error still wins, except for the closed handle error an unmet
 * `.require()` caused by itself.
 */
export function settleAuthorExit<Value>(
  exit: Exit.Exit<Value, unknown>,
  runtime: AssertionsRuntime<"pass" | "score"> | undefined,
  feedback: Pick<ScopedFeedback, "diagnostic">,
  sensitiveValues: ReadonlySet<string>,
): Effect.Effect<Exit.Exit<Value, unknown>> {
  if (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)) return Effect.succeed(exit);
  const authorError = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined;
  const closedByStop = authorError instanceof AssertionAuthoringClosedError && authorError.reason === "stop-latched";
  return Effect.promise(() => settleUnawaitedControls(runtime, Exit.isSuccess(exit) || closedByStop)).pipe(
    Effect.map((unawaited) => {
      if (unawaited === undefined) return exit;
      // A message quotes the Assertion's name, which may escape a registered value once more.
      const redact = assertionOperandRedactor(sensitiveValues) ?? ((text: string) => text);
      for (const message of unawaited.messages) {
        feedback.diagnostic({ code: "assertion-not-awaited", level: "warning", message: redact(message) });
      }
      if (Exit.isFailure(exit)) {
        return closedByStop && unawaited.stop !== undefined ? Exit.fail(unawaited.stop) : exit;
      }
      if (unawaited.failure !== undefined) return Exit.fail(unawaited.failure.error);
      return unawaited.stop === undefined ? exit : Exit.fail(unawaited.stop);
    }),
  );
}
