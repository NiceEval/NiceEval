import { Effect, Exit, Scope } from "effect";
import { expect, test } from "vitest";
import {
  makeSandboxRequestExecutor,
  type SandboxRequestExecutor,
  SandboxRequestExecutorClosedError,
} from "../../packages/niceeval/src/sandbox/request-executor.ts";

test("executor stays open for LIFO finalizers registered after it, then interrupts in-flight work and rejects later calls", async () => {
  let cleanupResult: string | undefined;
  let capturedExecutor: SandboxRequestExecutor | undefined;
  let danglingRejected: unknown;
  let danglingStartedResolve: (() => void) | undefined;
  const danglingStarted = new Promise<void>((resolve) => {
    danglingStartedResolve = resolve;
  });

  await Effect.runPromise(
    Effect.gen(function* () {
      const ownerScope = yield* Scope.make();
      const executor = yield* makeSandboxRequestExecutor().pipe(Scope.provide(ownerScope));
      capturedExecutor = executor;

      // Normal execution while owner scope is open.
      const normal = yield* Effect.promise(() => executor.run(Effect.succeed("during-test")));
      expect(normal).toBe("during-test");
      expect(executor.inFlight()).toBe(0);

      // Start an unawaited in-flight request that should be interrupted when executor closes.
      const dangling = executor
        .run(
          Effect.suspend(() => {
            danglingStartedResolve?.();
            return Effect.never;
          }),
        )
        .catch((error) => {
          danglingRejected = error;
        });
      yield* Effect.promise(() => danglingStarted);
      expect(executor.inFlight()).toBe(1);

      // Register a LIFO finalizer after executor (modeling t.onCleanup running during Scope.close).
      yield* Scope.addFinalizer(
        ownerScope,
        Effect.promise(async () => {
          cleanupResult = await executor.run(Effect.succeed("during-cleanup"));
        }),
      );

      yield* Scope.close(ownerScope, Exit.void);
      yield* Effect.promise(() => dangling);
    }),
  );

  expect(cleanupResult).toBe("during-cleanup");
  expect(danglingRejected).toBeDefined();
  expect(capturedExecutor?.inFlight()).toBe(0);
  await expect(capturedExecutor!.run(Effect.succeed("after-close"))).rejects.toBeInstanceOf(
    SandboxRequestExecutorClosedError,
  );
});
