// Scope-bound Sandbox 请求执行器:公开 Sandbox Promise 方法内部唯一的 Effect 运行入口。
//
// executor 在所属 Effect 内创建,捕获当时的 Context 与 owner Scope,并持有独立的子 Scope
// (`executorScope`)。每个请求 fork 成 `executorScope` 的子 fiber 并登记追踪:
// - 当 owner Scope 开始关闭时,登记在 executor 之后的 finalizer(如 `t.onCleanup`)按 LIFO
//   顺序先于 executor 自己的 finalizer 运行,此时 `executorScope` 仍保持开启,收尾回调可正常
//   调用 `t.sandbox.*`;
// - 轮到 executor 自己的 finalizer 运行时,先将 `closed` 置位再关闭 `executorScope`,统一
//   中断所有在飞请求;关闭后的新调用稳定以 SandboxRequestExecutorClosedError 拒绝。
//
// 这里不使用 Effect.runPromise*（关闭中的 Scope 下语义不受控）、
// 默认 Runtime、daemon fiber 或原生 timer;Promise 桥接沿用 FiberHandle.runtimePromise
// 的 observer 模式(Fiber 退出时 resolve/reject)。

import { Cause, Effect, Exit, Fiber, Scope } from "effect";

export class SandboxRequestExecutorClosedError extends Error {
  override readonly name = "SandboxRequestExecutorClosedError";

  constructor() {
    super("sandbox request executor is closed; new requests are rejected");
  }
}

export interface SandboxRequestExecutor {
  /** 把请求 Effect 作为 executor 自有子 Scope 的子 fiber 启动,返回公开 Promise。 */
  run<A, E>(operation: Effect.Effect<A, E>): Promise<A>;
  /** 当前在飞请求数;用于诊断与验收,不承担调度。 */
  readonly inFlight: () => number;
}

/**
 * 只能在所属 Effect 内创建(需要当前 Context 与 owner Scope)。返回的 executor 供
 * Promise facade 边界同步调用;Effect 运行只经由捕获的 Context 与自有子 Scope,不落默认 runtime。
 */
export function makeSandboxRequestExecutor(): Effect.Effect<SandboxRequestExecutor, never, Scope.Scope> {
  return Effect.gen(function* () {
    const context = yield* Effect.context<never>();
    const scope = yield* Effect.scope;
    const executorScope = yield* Scope.make();
    const inFlight = new Set<Fiber.Fiber<unknown, unknown>>();
    let closed = false;

    yield* Scope.addFinalizer(
      scope,
      Effect.suspend(() => {
        closed = true;
        return Scope.close(executorScope, Exit.void);
      }),
    );

    const run = <A, E>(operation: Effect.Effect<A, E>): Promise<A> => {
      if (closed) return Promise.reject(new SandboxRequestExecutorClosedError());
      // 外层 fiber 只负责把请求 fork 进 executor 自有子 Scope 后立即结束;真正的请求 fiber 是
      // executorScope 子节点,在 executor 自身 finalizer 关闭 executorScope 时被统一中断。
      const outer = Effect.runForkWith(context)(Effect.forkIn(operation, executorScope));
      return new Promise<A>((resolve, reject) => {
        outer.addObserver((outerExit) => {
          if (Exit.isFailure(outerExit)) {
            reject(Cause.squash(outerExit.cause));
            return;
          }
          const child = outerExit.value;
          inFlight.add(child);
          child.addObserver((exit) => {
            inFlight.delete(child);
            if (Exit.isSuccess(exit)) resolve(exit.value);
            else reject(Cause.squash(exit.cause));
          });
        });
      });
    };

    return { run, inFlight: () => inFlight.size };
  });
}
