import type { SandboxCreationProvenance } from "../sandbox/creation-labels.ts";
import { applyCommandDeadline } from "../sandbox/deadline.ts";
import { sandboxReuseCapability, type SandboxProviderBackend } from "../sandbox/backend.ts";
import { makeSandboxAuthorFacade } from "../sandbox/paths.ts";
import { makeSandboxRequestExecutor } from "../sandbox/request-executor.ts";
import { createSandboxCommandTarget } from "../sandbox/operations.ts";
import { sandboxActionDataOf } from "../sandbox/action.ts";
import {
  restoreGroupState,
  SandboxStateFailure,
  type DurableGroupState,
  type GroupStateWriter,
} from "../state/execution.ts";
import type { StateFailureReason } from "../state/protocol.ts";
import { executeSandboxAction } from "./attempt.ts";
import type { LinkedRunPlan } from "../sandbox/plan.ts";
import type { BuildKey } from "../sandbox/identity.ts";
import type { MaterializedSandboxCase } from "../sandbox/case-types.ts";
import type { PreparedBeforeCacheUse } from "./before-cache-preparation.ts";
import {
  acquireSandboxRunPlan,
  prepareMaterializedSandboxRunPlan,
  liveSandboxRuntimeServices,
  sandboxRuntimeCapabilities,
  type SandboxRuntimeMaterializeInput,
  type SandboxRuntimeAdmission,
  type SandboxRuntimeDeadline,
  type SandboxRuntimeServices,
} from "../sandbox/runtime.ts";
import type {
  JsonValue,
  Sandbox,
  SandboxAgent,
  SandboxHookContext,
  SandboxReuseCapability,
  ScopedFeedback,
} from "../types.ts";
import { CLEANUP_TIMEOUT_MS, cleanupCallback } from "./cleanup-timeout.ts";
import { createChangeLedger, type ChangeLedger } from "./ledger.ts";
import { firstLine, formatThrown } from "../util.ts";
import { Cause, Deferred, Effect, Result, Exit, Scope } from "effect";
import type { GroupPluginContext, LinkedPluginLifecycle } from "../plugin/contracts.ts";
import { normalizeExternalCause } from "../shared/external-cause.ts";

export interface ReusableSandboxLease {
  readonly state: DurableGroupState | undefined;
  /** Provider-owned facade used only by Scope finalizers after the lease Scope starts closing. */
  readonly resourceSandbox: Sandbox;
  readonly sandbox: Sandbox;
  readonly reuseSandbox: number;
  readonly reuseOrdinal: number;
  readonly materializedCase: MaterializedSandboxCase;
  /** 提交本次 Attempt 的归还决策；Scope 退出负责实际 reset/retire，漏提交默认 Retire。 */
  commit(disposition: ReusableLeaseRelease): Effect.Effect<void>;
}

export type ReusableLeaseRelease = { readonly _tag: "Reset" } | { readonly _tag: "Retire" };

/** A post-attempt physical lifecycle failure observed after its result sealed. */
export interface ReusableSandboxPoolRuntimeFailure {
  readonly stage: "sandbox.reset";
  readonly error: Error;
}

/**
 * A physical Sandbox Scope or reset failure that must remain observable until
 * the owning Experiment has completed its one-and-only pool stop. Unlike
 * `runtimeFailures`, this ledger is deliberately never drained by Attempt
 * result sealing: an early retire may have already removed its entry from the
 * live pool, but it must still make Experiment cleanup fail.
 */
interface ReusableSandboxPoolCleanupFailure {
  readonly stage:
    | "sandbox.reset"
    | "sandbox.retire"
    | "sandbox.materialize-cleanup"
    | "sandbox.ensure-lifetime-cleanup"
    | "sandbox.prepare-cleanup"
    | "sandbox.lifecycle-diagnostic";
  readonly error: Error;
}

type EntryLifecycle = { readonly _tag: "Idle" } | { readonly _tag: "Leased" } | { readonly _tag: "Retired" };

interface Entry {
  readonly state: DurableGroupState | undefined;
  readonly skipStateSave: (reason: StateFailureReason | undefined) => void;
  readonly materializedCase: MaterializedSandboxCase;
  /** 资源面 Sandbox:registry / stop / suspend / ledger / lifetime / deadline 都用它。 */
  sandbox: Sandbox;
  /** 物化时的 raw provider backend:只用于逐次租借构建 author facade,不保存 facade/executor。 */
  authorBackend: SandboxProviderBackend;
  scope: Scope.Closeable;
  /** provider 自己实现的寿命确认;没有这条能力的实例根本进不来(见 create)。 */
  lifetime: SandboxReuseCapability;
  ledger: ChangeLedger;
  reuseSandbox: number;
  ordinal: number;
  lifecycle: EntryLifecycle;
}

/** Scope 尚未关闭前，lease 只能在这里两种归还意图之间演进。 */
type LeaseReleaseDecision =
  | { readonly _tag: "Uncommitted" }
  | { readonly _tag: "Committed"; readonly release: ReusableLeaseRelease };

/** 漏 commit 保持 Uncommitted，finalizer 因而 Retire；不再用 boolean 记账。 */
type LeaseLifecycle =
  | {
      readonly _tag: "Open";
      readonly release: LeaseReleaseDecision;
    }
  | { readonly _tag: "Finalized" };

/** 一个 pair-owned physical plan 的按需复用池；实例始终独占借给单条 Attempt。 */
export class ReusableSandboxPool {
  private readonly entries: Entry[] = [];
  private readonly waiters: Array<() => void> = [];
  private creating = 0;
  private stopped = false;
  /** One physical stop operation owns every instance/finalizer exactly once. */
  private stopCompletion: Deferred.Deferred<void, unknown> | undefined;
  private readonly runtimeFailures: ReusableSandboxPoolRuntimeFailure[] = [];
  /**
   * Whole-Experiment physical cleanup ledger. This is intentionally distinct
   * from `runtimeFailures`: the latter is a per-Attempt diagnostic channel and
   * is drained once that Attempt seals, whereas this collection is replayed by
   * the terminal `stop()` even if an entry was retired long before then.
   */
  private readonly cleanupFailures: ReusableSandboxPoolCleanupFailure[] = [];
  /** Provider 可观察的物理 owner；Group 池不能随首个未携入成员改用另一个 Eval ID。 */
  private readonly materializationOwnerId: string;
  /** 本次 Run 内的 Sandbox 编号计数器;淘汰的实例不让号,编号在结果里永远指向同一个实例。 */
  private created = 0;
  private groupPluginSetupStarted = false;
  private groupPluginSetupError: Error | undefined;
  private activatedGroupPlugins = 0;

  private readonly plan: Extract<LinkedRunPlan, { readonly _tag: "Sandbox" }>;
  private readonly capacity: number;
  private readonly feedback: ScopedFeedback;
  private readonly setupContext: SandboxHookContext;
  private readonly runtimeServices: SandboxRuntimeServices;
  private readonly agent: SandboxAgent | undefined;
  private readonly runTiming: import("./timing.ts").RunTimingRecorder | undefined;
  private readonly nextReuseSandboxNumber: (() => number) | undefined;
  private readonly groupPlugins: readonly LinkedPluginLifecycle[];
  private readonly groupPluginContext: GroupPluginContext | undefined;
  private readonly preparedBeforeCache: PreparedBeforeCacheUse | undefined;
  private readonly runId: string | undefined;
  private readonly sandboxState: GroupStateWriter | undefined;
  constructor(
    plan: Extract<LinkedRunPlan, { readonly _tag: "Sandbox" }>,
    capacity: number,
    feedback: ScopedFeedback,
    setupContext: SandboxHookContext,
    runtimeServices: SandboxRuntimeServices = liveSandboxRuntimeServices,
    agent?: SandboxAgent,
    runTiming?: import("./timing.ts").RunTimingRecorder,
    materializationOwnerId?: string,
    nextReuseSandboxNumber?: () => number,
    groupPlugins: readonly LinkedPluginLifecycle[] = [],
    groupPluginContext?: GroupPluginContext,
    preparedBeforeCache?: PreparedBeforeCacheUse,
    runId?: string,
    sandboxState?: GroupStateWriter,
  ) {
    this.plan = plan;
    this.capacity = capacity;
    this.feedback = feedback;
    this.setupContext = setupContext;
    this.runtimeServices = runtimeServices;
    this.agent = agent;
    this.runTiming = runTiming;
    this.nextReuseSandboxNumber = nextReuseSandboxNumber;
    this.groupPlugins = groupPlugins;
    this.groupPluginContext = groupPluginContext;
    this.preparedBeforeCache = preparedBeforeCache;
    this.runId = runId;
    this.sandboxState = sandboxState;
    this.materializationOwnerId = materializationOwnerId ?? plan.pair.evalId;
  }

  /**
   * Registers only an awaiter in the outer Invocation Scope. The real stop is
   * initiated by the Experiment lifecycle before its teardown; if the outer
   * Scope closes first it joins the same single-flight result rather than
   * repeating provider or plugin finalizers.
   */
  managed(): Effect.Effect<this, never, Scope.Scope> {
    return Effect.addFinalizer(() => this.stop().pipe(Effect.ignore)).pipe(Effect.as(this));
  }

  /** Closes admission before the Experiment starts physical cleanup. */
  freeze(): Effect.Effect<void> {
    return Effect.sync(() => {
      this.stopped = true;
      this.wake();
    });
  }

  /**
   * @param attemptDeadlineMs 这条 Attempt 实际生效的超时上限(解析链见 runner/timeout.ts)。
   * `undefined` = 四层都没声明上限:请求的寿命只能覆盖收尾预留——Attempt 本身没有 deadline,
   * 池无从知道它要跑多久,也不替它编一个数。此后实例被 provider 按自己的 `lifetimeMs` 回收
   * 就是「不声明上限」的代价(两种时间的分界见 docs/feature/sandbox/library/reuse.md)。
   */
  acquire<R = never>(
    attemptDeadlineMs: number | undefined,
    buildLocators: ReadonlyMap<BuildKey, JsonValue>,
    admission?: SandboxRuntimeAdmission,
    provenance?: SandboxCreationProvenance,
    onStateReady?: (state: DurableGroupState) => Effect.Effect<void, Error, R>,
  ): Effect.Effect<
    ReusableSandboxLease,
    Error | import("../sandbox/runtime.ts").SandboxRuntimeMaterializationError,
    Scope.Scope | R
  > {
    return Effect.gen({ self: this }, function* () {
      const minRemainingMs = (attemptDeadlineMs ?? 0) + CLEANUP_TIMEOUT_MS;
      /**
       * 借出期内单条命令的上限从这条线派生(`undefined` = 四层都没声明上限,照旧不发明一条线)。
       * 实例活得比 attempt 长,所以这条线必须**每次借出重设**——只在 create 时给一次的话,
       * 第二条 attempt 起就落回 provider SDK 的默认值(e2b 是 60 秒),实验声明的 timeoutMs
       * 完全不生效(见 sandbox/deadline.ts 的 `SandboxCommandDeadline`)。
       * 用 minRemainingMs 而不是 attemptDeadlineMs:归还时的分类账复位跑在同一条线下,
       * 不至于一还回来就撞一条已经过期的线。
       */
      const leaseDeadlineAt = attemptDeadlineMs === undefined ? undefined : () => Date.now() + minRemainingMs;
      for (;;) {
        if (this.stopped) return yield* Effect.fail(new Error("sandbox reuse pool has been stopped"));
        const ready = this.entries.find((entry) => entry.lifecycle._tag === "Idle");
        if (ready) {
          // 派发前确认:请求足以覆盖 Attempt deadline 与收尾预留的寿命。不 ready 就停掉这台、
          // 交给下一轮创建替代实例(替代实例在 create 里再确认一次,还不行就报错,不反复重建)。
          const lifetime = yield* externalPromise(() => ready.lifetime.ensureLifetime(minRemainingMs));
          // lifetime 检查是异步 provider I/O；其间 stop() 或另一条 release 可能已经退休这台。
          // 只有仍是 Idle 的实例才能真正借出，stop 后让下一轮在入口处统一失败。
          if (lifetime.ready && !this.stopped && ready.lifecycle._tag === "Idle") {
            if (ready.state !== undefined && onStateReady !== undefined) yield* onStateReady(ready.state);
            return yield* this.lease(ready, leaseDeadlineAt?.());
          }
          if (this.stopped || ready.lifecycle._tag !== "Idle") continue;
          yield* this.retire(ready);
          continue;
        }
        if (this.entries.length + this.creating < this.capacity) {
          this.creating += 1;
          return yield* Effect.gen({ self: this }, function* () {
            const created = yield* this.create(
              minRemainingMs,
              leaseDeadlineAt?.(),
              buildLocators,
              admission,
              provenance,
              onStateReady,
            );
            this.entries.push(created);
            // stop 可能在物化期间开始。把刚创建的 entry 先纳入池，再由唯一 retire 路径关闭
            // 它自己的 Scope；绝不能把它借给已停止的池，也不能让 stop 在 creating=0 时漏掉它。
            if (this.stopped) {
              yield* this.retire(created);
              return yield* Effect.fail(new Error("sandbox reuse pool has been stopped"));
            }
            return yield* this.lease(created, leaseDeadlineAt?.());
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                this.creating -= 1;
                this.wake();
              }),
            ),
          );
        }
        yield* this.awaitWakeWithReleasedSlot(admission);
      }
    });
  }

  stop(): Effect.Effect<void, unknown> {
    return Effect.uninterruptibleMask((restore) =>
      Effect.gen({ self: this }, function* () {
        const created = yield* Deferred.make<void, unknown>();
        const completion = yield* Effect.sync(() => {
          if (this.stopCompletion !== undefined) return this.stopCompletion;
          this.stopCompletion = created;
          this.stopped = true;
          this.wake();
          return created;
        });
        // A caller joining an already-started stop remains cancelable. The one
        // caller that starts it cannot be interrupted between publishing the
        // Deferred and recording its terminal Exit.
        if (completion !== created) return yield* restore(Deferred.await(completion));

        // Stop must finish every physical cleanup even if the initiating
        // Invocation is interrupted. Its recorded Exit is replayed to joiners.
        const exit = yield* Effect.exit(this.stopAll());
        yield* Deferred.done(created, exit);
        if (Exit.isFailure(exit)) return yield* Effect.failCause(exit.cause);
      }),
    );
  }

  private stopAll(): Effect.Effect<void, unknown> {
    return Effect.gen({ self: this }, function* () {
      // Leases own their Attempt scopes. Wait until each lease has returned
      // before closing provider scopes; this is also the barrier that makes
      // pool stop safe to place before Experiment teardown.
      while (this.creating > 0 || this.entries.some((entry) => entry.lifecycle._tag === "Leased")) {
        yield* this.awaitWake();
      }
      const exits: Exit.Exit<void, unknown>[] = [];
      const retired = yield* Effect.forEach([...this.entries], (entry) => Effect.exit(this.retire(entry)), {
        concurrency: "unbounded",
      });
      exits.push(...retired);
      if (this.groupPluginContext !== undefined) {
        const groupTeardowns = yield* Effect.forEach(
          this.groupPlugins.slice(0, this.activatedGroupPlugins).reverse(),
          (entry) =>
            entry.teardown === undefined
              ? Effect.succeed(Exit.void)
              : Effect.exit(
                  cleanupCallback((signal) =>
                    (entry.teardown as (context: GroupPluginContext) => void | Promise<void>)({
                      ...this.groupPluginContext!,
                      signal,
                    }),
                  ),
                ),
          { concurrency: 1 },
        );
        for (const exit of groupTeardowns) {
          if (Exit.isFailure(exit)) {
            if (this.sandboxState !== undefined) {
              this.recordCleanupFailure("sandbox.lifecycle-diagnostic", Cause.squash(exit.cause));
            }
            this.feedback.diagnostic({
              code: "plugin-lifecycle-teardown-failed",
              level: "warning",
              message: String(Cause.squash(exit.cause)),
            });
          }
        }
      }
      const failures: unknown[] = [];
      for (const exit of exits) {
        if (Exit.isFailure(exit)) failures.push(Cause.squash(exit.cause));
      }
      // An entry may have been removed by a failed Attempt release before this
      // terminal sweep. Replaying the durable pool-local ledger makes that
      // physical Scope/provider cleanup failure visible to Experiment teardown
      // and therefore to sharedState lease release.
      failures.push(...this.cleanupFailures.map((failure) => failure.error));
      if (failures.length > 0) {
        return yield* Effect.fail(new AggregateError([...new Set(failures)], "Sandbox reuse pool cleanup failed."));
      }
    });
  }

  /** Drained by the scheduler after the lease Scope sealed the prior result. */
  drainRuntimeFailures(): readonly ReusableSandboxPoolRuntimeFailure[] {
    return this.runtimeFailures.splice(0);
  }

  private create<R>(
    minRemainingMs: number,
    deadlineAt: number | undefined,
    buildLocators: ReadonlyMap<BuildKey, JsonValue>,
    admission?: SandboxRuntimeAdmission,
    provenance?: SandboxCreationProvenance,
    onStateReady?: (state: DurableGroupState) => Effect.Effect<void, Error, R>,
  ): Effect.Effect<Entry, Error | import("../sandbox/runtime.ts").SandboxRuntimeMaterializationError, R> {
    return Effect.gen({ self: this }, function* () {
      if (this.groupPluginSetupError !== undefined) return yield* Effect.fail(this.groupPluginSetupError);
      if (!this.groupPluginSetupStarted && this.groupPluginContext !== undefined) {
        this.groupPluginSetupStarted = true;
        const setup = yield* Effect.exit(
          Effect.forEach(
            this.groupPlugins,
            (entry, index) => {
              this.activatedGroupPlugins = index + 1;
              return entry.setup === undefined
                ? Effect.void
                : externalPromise(() =>
                    Promise.resolve(
                      (entry.setup as (context: GroupPluginContext) => void | Promise<void>)(this.groupPluginContext!),
                    ),
                  );
            },
            { discard: true },
          ),
        );
        if (Exit.isFailure(setup)) {
          const cause = Cause.squash(setup.cause);
          const external = normalizeExternalCause(cause);
          this.groupPluginSetupError =
            cause instanceof Error ? cause : new Error(external.message, { cause: external });
          return yield* Effect.fail(this.groupPluginSetupError);
        }
      }
      const capabilities = sandboxRuntimeCapabilities(this.plan);
      if (capabilities.reuse._tag === "Unsupported") {
        return yield* Effect.fail(
          new Error(
            `sandboxReuse is unsupported by provider ${JSON.stringify(capabilities.provider)}: ${capabilities.reuse.reason}`,
          ),
        );
      }
      const deadline: SandboxRuntimeDeadline =
        deadlineAt === undefined
          ? { _tag: "Unlimited" }
          : { _tag: "Bounded", timeoutMs: Math.max(1, minRemainingMs - CLEANUP_TIMEOUT_MS), deadlineAt };
      const entryScope = yield* Scope.make();
      // One wrapper per physical materialization. Both provider feedback and
      // SandboxLayer hook context must use this exact instance: runtime sends
      // provider release failures through `feedback`, while
      // `runTeardownHooks` reports through `hookContext.diagnostic`.
      const lifecycleFeedback = this.lifecycleFeedback();
      const lifecycleHookContext: SandboxHookContext = {
        ...this.setupContext,
        progress: lifecycleFeedback.progress,
        diagnostic: lifecycleFeedback.diagnostic,
      };
      let state: DurableGroupState | undefined;
      let skipStateSave: StateFailureReason | undefined;
      const materializeInput: SandboxRuntimeMaterializeInput = {
        preparesPrefix: false,
        runId: this.runId,
        attemptId: provenance?.attemptId,
        evalId: this.materializationOwnerId,
        sandboxLabels: provenance?.sandboxLabels,
        projectName: this.preparedBeforeCache?.context.projectName,
        creationEvalId: provenance?.evalId,
        plan: this.plan,
        deadline,
        // Runtime intentionally reports SandboxLayer/provider finalizer errors
        // as diagnostics so it can continue the remaining finalizers. The pool
        // must nevertheless retain those physical cleanup failures until its
        // terminal stop; otherwise an early retire can disappear from
        // `entries` and incorrectly permit sharedState release.
        feedback: lifecycleFeedback,
        signal: this.setupContext.signal,
        hookContext: lifecycleHookContext,
        buildLocators,
        beforeCacheArtifact: this.sandboxState === undefined ? this.preparedBeforeCache?.artifact : undefined,
        beforeCachePreparationContext: this.sandboxState === undefined ? this.preparedBeforeCache?.context : undefined,
        agent: this.agent,
        runTiming: this.runTiming,
        provisionSlot: { _tag: "Detached" as const },
        admission:
          admission === undefined ? { _tag: "Detached" as const } : { _tag: "Bound" as const, value: admission },
        services: this.runtimeServices,
        release: { _tag: "Stop" as const },
        ...(this.sandboxState === undefined
          ? {}
          : {
              finalizeState: (releaseResources) =>
                Effect.gen({ self: this }, function* () {
                  const deadlineAt = Date.now() + CLEANUP_TIMEOUT_MS;
                  const failuresBefore = this.cleanupFailures.length;
                  const released = yield* Effect.exit(releaseResources(deadlineAt));
                  if (Exit.isFailure(released)) {
                    this.recordCleanupFailure("sandbox.lifecycle-diagnostic", Cause.squash(released.cause));
                  }
                  if (state !== undefined) {
                    const reason = this.cleanupFailures.length > failuresBefore ? "resource-failed" : skipStateSave;
                    const saved = yield* Effect.exit(
                      externalPromise(() =>
                        state!.save(reason, AbortSignal.timeout(Math.max(0, deadlineAt - Date.now()))),
                      ),
                    );
                    if (Exit.isFailure(saved)) {
                      const failure = Cause.squash(saved.cause);
                      if (!(failure instanceof SandboxStateFailure) || failure.retainLease) {
                        this.recordCleanupFailure("sandbox.retire", failure);
                      }
                    }
                  }
                }),
            }),
      };
      const closeFailedStateCreate = (
        cause: Cause.Cause<unknown>,
        stage: "sandbox.materialize-cleanup" | "sandbox.prepare-cleanup" | "sandbox.ensure-lifetime-cleanup",
      ) => {
        const failure = Cause.squash(cause);
        if (failure instanceof SandboxStateFailure && failure.retainLease) this.recordCleanupFailure(stage, failure);
        skipStateSave = this.setupContext.signal.aborted ? "interrupted" : "prepare-failed";
        return this.closeFailedCreateScope(entryScope, Exit.failCause(cause), stage);
      };
      const materialized = yield* Scope.provide(
        acquireSandboxRunPlan(materializeInput).pipe(
          Effect.tap((owned) =>
            Effect.gen({ self: this }, function* () {
              if (this.sandboxState !== undefined) {
                const capability = owned.authorBackend.capabilities.state;
                if (capability?._tag !== "Supported") {
                  return yield* Effect.fail(new SandboxStateFailure("provider-lost", true));
                }
                const managed = owned.authorBackend.capabilities.managedProcess;
                const commandTarget = createSandboxCommandTarget(owned.sandbox);
                const restoreSignal = AbortSignal.any([
                  this.setupContext.signal,
                  ...(deadlineAt === undefined ? [] : [AbortSignal.timeout(Math.max(0, deadlineAt - Date.now()))]),
                ]);
                state = yield* externalPromise(() =>
                  restoreGroupState({
                    ...this.sandboxState!,
                    files: capability.value,
                    signal: restoreSignal,
                    workdir: owned.authorBackend.workdir,
                    initialize: (action) =>
                      executeSandboxAction(
                        sandboxActionDataOf(action),
                        commandTarget,
                        managed._tag === "Supported" ? managed.value : undefined,
                        restoreSignal,
                        lifecycleFeedback.progress,
                      ),
                  }),
                );
                if (onStateReady !== undefined) yield* onStateReady(state);
              }
              yield* prepareMaterializedSandboxRunPlan(materializeInput, owned);
            }),
          ),
        ),
        entryScope,
      ).pipe(Effect.onError((cause) => closeFailedStateCreate(cause, "sandbox.materialize-cleanup")));
      const sandbox = materialized.sandbox;
      // 能力只能来自 provider 实现:探不到就硬失败,没有通用记账兜底(见
      // docs/feature/sandbox/library/reuse.md「派发前确认」)。
      const lifetime = sandboxReuseCapability(sandbox);
      if (!lifetime) {
        skipStateSave = "prepare-failed";
        yield* this.closeFailedCreateScope(entryScope, Exit.void, "sandbox.ensure-lifetime-cleanup");
        return yield* Effect.fail(
          new Error(
            `sandboxReuse needs the "${capabilities.provider}" provider to confirm sandbox lifetime, but it does not implement ` +
              "ensureLifetime(minRemainingMs). Only a provider can prove the lifetime is set on its own backend; the runner " +
              "will not keep local books for it. Use a provider that implements it (docker / e2b), or drop sandboxReuse.",
          ),
        );
      }
      const confirmed = yield* externalPromise(() => lifetime.ensureLifetime(minRemainingMs)).pipe(
        Effect.onError((cause) => closeFailedStateCreate(cause, "sandbox.ensure-lifetime-cleanup")),
      );
      if (!confirmed.ready) {
        skipStateSave = "prepare-failed";
        yield* this.closeFailedCreateScope(entryScope, Exit.void, "sandbox.ensure-lifetime-cleanup");
        return yield* Effect.fail(
          new Error(`sandboxReuse cannot prepare the "${capabilities.provider}" sandbox: ${confirmed.reason}`),
        );
      }
      const prepared = yield* Effect.gen({ self: this }, function* () {
        const ledger = yield* externalPromise(() => createChangeLedger(sandbox, { retainResetState: true }));
        // root 执行身份下题间 reset 永不安全(Agent 能读上一条 Attempt 留下的私有分类账对象);
        // 在实例进池、第一条 Attempt 派发前就拒绝,而不是等到归还时才在 resetToAnchor() 里
        // 暴露(那样首条 Attempt 已经跑完,失败还可能被静默退休吞掉)。
        if (ledger.rootExecutionIdentity) {
          return yield* Effect.fail(
            new Error(
              `sandboxReuse cannot reuse the "${capabilities.provider}" sandbox: the Agent's execution identity is root and could read private ledger objects left by earlier attempts; ` +
                "use a non-root execution user (declare USER in the image) or disable sandboxReuse",
            ),
          );
        }
        // 建分类账会烧掉寿命:备好之后再确认一次。这次不够就报错收场——
        // 反复创建同样的替代实例只会反复烧同样的时间(见 reuse.md「派发前确认」)。
        const afterSetup = yield* externalPromise(() => lifetime.ensureLifetime(minRemainingMs));
        if (!afterSetup.ready) {
          return yield* Effect.fail(
            new Error(
              `sandboxReuse cannot use the "${capabilities.provider}" sandbox after baseline setup: ${afterSetup.reason}`,
            ),
          );
        }
        const reuseSandbox = this.nextReuseSandboxNumber === undefined ? ++this.created : this.nextReuseSandboxNumber();
        return {
          sandbox,
          state,
          skipStateSave: (reason: StateFailureReason | undefined) => {
            skipStateSave = reason;
          },
          materializedCase: materialized,
          authorBackend: materialized.authorBackend,
          scope: entryScope,
          lifetime,
          ledger,
          reuseSandbox,
          ordinal: 0,
          lifecycle: { _tag: "Idle" } satisfies EntryLifecycle,
        };
      }).pipe(Effect.onError((cause) => closeFailedStateCreate(cause, "sandbox.prepare-cleanup")));
      return prepared;
    });
  }

  private lease(entry: Entry, deadlineAt: number | undefined): Effect.Effect<ReusableSandboxLease, never, Scope.Scope> {
    return Effect.gen({ self: this }, function* () {
      entry.lifecycle = { _tag: "Leased" };
      entry.ordinal += 1;
      applyCommandDeadline(entry.sandbox, deadlineAt);
      let lifecycle: LeaseLifecycle = {
        _tag: "Open",
        release: { _tag: "Uncommitted" },
      };
      // 先登记 release/reset finalizer:executor/facade 的封闭 finalizer 在其后登记,Scope
      // 关闭时按 LIFO 先中断在飞请求、封闭旧 facade,再对资源面执行 reset/retire——reset
      // 期间不会再有旧 facade 的请求借道写入 ledger/workdir。
      yield* Effect.addFinalizer(() =>
        Effect.gen({ self: this }, function* () {
          if (lifecycle._tag === "Finalized") return;
          const settled = lifecycle;
          lifecycle = { _tag: "Finalized" };
          const release: ReusableLeaseRelease =
            settled.release._tag === "Committed" ? settled.release.release : { _tag: "Retire" };
          if (release._tag === "Retire") {
            // The Attempt has already sealed. Do not turn its return finalizer
            // into a defect; `retire` persists the physical failure and terminal
            // `stop()` replays it to Experiment cleanup/lease release.
            yield* this.retire(entry, this.setupContext.signal.aborted ? "interrupted" : "cleanup-failed").pipe(
              Effect.catch(() => Effect.void),
            );
          } else if (entry.lifecycle._tag !== "Retired") {
            const reset = yield* Effect.result(externalPromise(() => entry.ledger.resetToAnchor()));
            if (Result.isFailure(reset)) {
              this.runtimeFailures.push({ stage: "sandbox.reset", error: reset.failure });
              this.recordCleanupFailure("sandbox.reset", reset.failure);
              this.feedback.diagnostic({
                code: "sandbox-reset-failed",
                level: "warning",
                message: `Sandbox #${entry.reuseSandbox} reset to anchor failed, retiring the instance: ${firstLine(formatThrown(reset.failure))}`,
              });
              yield* this.retire(entry, "reset-failed").pipe(Effect.catch(() => Effect.void));
            } else {
              entry.lifecycle = { _tag: "Idle" };
            }
          }
          this.wake();
        }),
      );
      // 每次租借在当前 Attempt Scope 新建 executor 与 author facade:上一轮 facade/executor
      // 不跨租借复用,不把旧 Runtime 带进新 Attempt。
      const executor = yield* makeSandboxRequestExecutor();
      const authorSandbox = makeSandboxAuthorFacade(entry.authorBackend, executor, this.plan.providerPlan.provider);
      return {
        resourceSandbox: entry.sandbox,
        state: entry.state,
        sandbox: authorSandbox,
        reuseSandbox: entry.reuseSandbox,
        reuseOrdinal: entry.ordinal,
        materializedCase: entry.materializedCase,
        commit: (release) =>
          Effect.sync(() => {
            if (lifecycle._tag !== "Open") return;
            lifecycle = { ...lifecycle, release: { _tag: "Committed", release } };
          }),
      };
    });
  }

  /** 淘汰一台实例:停资源组并移出池——留在池里会占满容量,
   *  让后续 acquire 既等不到空闲实例、也创建不出替代实例(等待者永远醒不来)。 */
  private retire(entry: Entry, reason?: StateFailureReason): Effect.Effect<void, Error> {
    return Effect.gen({ self: this }, function* () {
      if (entry.lifecycle._tag === "Retired") return;
      entry.lifecycle = { _tag: "Retired" };
      const at = this.entries.indexOf(entry);
      if (at >= 0) this.entries.splice(at, 1);
      entry.skipStateSave(reason ?? (this.setupContext.signal.aborted ? "interrupted" : undefined));
      const failuresBefore = this.cleanupFailures.length;
      const exit = yield* Effect.exit(Scope.close(entry.scope, Exit.void));
      if (Exit.isFailure(exit)) {
        const error = this.recordCleanupFailure("sandbox.retire", Cause.squash(exit.cause));
        this.feedback.diagnostic({
          code: "sandbox-stop-failed",
          level: "warning",
          message: `Sandbox reuse case finalizer failed: ${String(error)}`,
        });
        this.wake();
        return yield* Effect.fail(error);
      }
      this.wake();
      const failure = this.cleanupFailures[failuresBefore];
      if (entry.state !== undefined && failure !== undefined) return yield* Effect.fail(failure.error);
    });
  }

  private wake(): void {
    this.waiters.splice(0).forEach((resolve) => resolve());
  }

  private awaitWake(): Effect.Effect<void> {
    return Effect.callback<void>((resume) => {
      const wake = () => resume(Effect.void);
      this.waiters.push(wake);
      return Effect.sync(() => {
        const index = this.waiters.indexOf(wake);
        if (index >= 0) this.waiters.splice(index, 1);
      });
    });
  }

  /** Pool availability is another queued wait; it must not retain Attempt scheduler permits. */
  private awaitWakeWithReleasedSlot(admission?: SandboxRuntimeAdmission): Effect.Effect<void> {
    if (admission?.slot === undefined) return this.awaitWake();
    return Effect.uninterruptible(admission.slot.release).pipe(
      Effect.andThen(this.awaitWake()),
      Effect.andThen(admission.slot.reacquire),
    );
  }

  /**
   * A create/ensureLifetime failure can still run provider and Sandbox Scope
   * finalizers. The entry is not yet in `entries`, so `stopAll()` cannot find
   * it later; record a close failure now and replay it from the Experiment
   * lifetime ledger instead of letting an `onError` cleanup failure vanish.
   */
  private closeFailedCreateScope(
    scope: Scope.Closeable,
    exit: Exit.Exit<unknown, unknown>,
    stage: Extract<
      ReusableSandboxPoolCleanupFailure["stage"],
      "sandbox.materialize-cleanup" | "sandbox.ensure-lifetime-cleanup" | "sandbox.prepare-cleanup"
    >,
  ): Effect.Effect<void> {
    return Effect.exit(Scope.close(scope, exit)).pipe(
      Effect.flatMap((close) =>
        Exit.isFailure(close)
          ? Effect.sync(() => {
              const error = this.recordCleanupFailure(stage, Cause.squash(close.cause));
              this.feedback.diagnostic({
                code: "sandbox-stop-failed",
                level: "warning",
                message: `Sandbox reuse setup cleanup failed: ${String(error)}`,
              });
            })
          : Effect.void,
      ),
    );
  }

  private recordCleanupFailure(stage: ReusableSandboxPoolCleanupFailure["stage"], cause: unknown): Error {
    const error = cause instanceof Error ? cause : new Error(String(cause));
    this.cleanupFailures.push({ stage, error });
    return error;
  }

  /**
   * `materializeSandboxRunPlan` deliberately converts hook/provider cleanup
   * failures into feedback and continues its Scope.close. Preserve that signal
   * beside thrown Scope close failures, without changing the public Sandbox
   * lifecycle API or its diagnostic-only finalizer contract.
   */
  private lifecycleFeedback(): ScopedFeedback {
    return {
      progress: (update) => this.feedback.progress(update),
      diagnostic: (input) => {
        this.feedback.diagnostic(input);
        if (
          input.code === "sandbox-teardown-failed" ||
          input.code === "sandbox-stop-failed" ||
          input.code === "plugin-lifecycle-teardown-failed"
        ) {
          this.recordCleanupFailure("sandbox.lifecycle-diagnostic", new Error(input.message));
        }
      },
    };
  }
}

function externalPromise<Value>(run: () => Promise<Value>): Effect.Effect<Value, Error> {
  return Effect.tryPromise({
    try: run,
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}
