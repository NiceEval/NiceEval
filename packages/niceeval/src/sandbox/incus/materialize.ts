import { beforeCacheFailureCause, beforeCacheFailureDetail } from "../remote-snapshot/failure.ts";
import { beforeCacheReplacementScope } from "../before-cache-replacement.ts";
import { sandboxCreationLabels } from "../creation-labels.ts";
import { sandboxCreationMetadata } from "../cloud-lifetime.ts";
import { randomUUID } from "node:crypto";
import { normalizeExternalCause } from "../../shared/external-cause.ts";
import { Effect, Option, Result, Schema, Scope } from "effect";
import type { JsonValue } from "../../shared/types.ts";
import { digestOf } from "../identity.ts";
import {
  decodeBeforeCacheKeyScope,
  BeforeCacheRegistryError,
  BeforeCacheLookupError,
  providerBoundaryEffect,
  type BeforeCacheStep,
  type SandboxProviderBackend,
} from "../backend.ts";
import { sandboxState } from "../action.ts";
import { normalizeSandboxPaths } from "../paths.ts";
import { registerSandbox, unregisterSandbox } from "../registry.ts";
import { withProvisionRetry } from "../retry.ts";
import type { MaterializedSandboxCase } from "../case-types.ts";
import type {
  BeforeCacheArtifact,
  BeforeCachePreparationContext,
  BeforeCacheSource,
  SandboxProviderCapabilities,
  SandboxProviderModule,
} from "../layer.ts";
import {
  SandboxRuntimeMaterializationError,
  type SandboxRuntimeBuildPreparation,
  type SandboxRuntimeMaterializeContext,
} from "../runtime.ts";
import {
  classifyIncusProvisionError,
  connectIncusMutation,
  IncusControl,
  INCUS_METADATA,
  isIncusCliTimeout,
  isIncusUnreachable,
  parseIncusSizeBytes,
} from "./control.ts";
import { incusError, isIncusProviderError, type IncusProviderError } from "./errors.ts";
import {
  acquireDomainAdmissionLock,
  currentOwner,
  destroyAllocation,
  executionIdFor,
  instanceNameFor,
  metadataMatchesIntent,
  nextGeneration,
  readAllocationIntent,
  reconcileDomain,
  reserveAllocationIntent,
  transitionAllocationIntent,
  unionActiveAllocationIds,
  volumeMetadataMatchesIntent,
  volumeNameFor,
  type AllocationIntent,
} from "./ledger.ts";
import type { IncusRuntimePlan } from "./plan.ts";
import { cappedReadinessTimeoutMs, IncusSandbox, waitForReadiness } from "./sandbox.ts";
import {
  cloneIncusArtifactConsumer,
  releaseIncusArtifactHold,
  decodeCommittedIncusArtifact,
  incusArtifactPreparationIdentity,
  lookupCommittedIncusArtifactForPrefixes,
  publishOrReuseIncusArtifact,
} from "./artifact.ts";
import { INCUS_GUEST_INIT_BLOCK_DOCKER_DATA } from "./image.ts";
import {
  artifactLocator,
  IncusArtifactLocatorSchema,
  incusRepositoryHost,
  type IncusRepository,
} from "./repository.ts";

export const INCUS_PLANNER_REVISION = "incus-vm-1";
export const INCUS_MODULE_ID = "niceeval/incus-vm";
const INCUS_CACHE_FORMAT = "niceeval-incus-cache/current";

function runtimeFailure(
  _context: SandboxRuntimeMaterializeContext,
  cause: unknown,
): SandboxRuntimeMaterializationError {
  const error = cause instanceof Error ? cause : new Error(String(cause));
  return new SandboxRuntimeMaterializationError({
    code: "sandbox.materialization-failed",
    provider: "incus",
    message: error.message,
    cause: error,
  });
}

function wrapBackend(
  backend: SandboxProviderBackend,
  context: SandboxRuntimeMaterializeContext,
  facts: JsonValue,
): MaterializedSandboxCase {
  const provider = context.plan.providerPlan.provider;
  const sandbox = normalizeSandboxPaths(backend, provider);
  registerSandbox(sandbox);
  let stopped = false;
  let stopping: Promise<void> | undefined;
  return {
    sandbox,
    beforeCache: { _tag: "None" as const },
    services: { _tag: "None" },
    authorBackend: backend,
    group: {
      get primary() {
        return { sandboxId: backend.sandboxId, provider };
      },
      get resources() {
        return { kind: "single", provider, sandboxId: backend.sandboxId };
      },
      async stop() {
        if (stopped) return;
        if (stopping !== undefined) return stopping;
        const pending = (async () => {
          await backend.stop();
          stopped = true;
          unregisterSandbox(sandbox);
        })();
        stopping = pending;
        try {
          await pending;
        } finally {
          if (stopping === pending) stopping = undefined;
        }
      },
    },
    caseKind: context.plan.providerPlan.caseKind,
    caseKey: context.plan.providerPlan.build.caseKey,
    buildKeys: context.plan.providerPlan.build.buildKeys,
    identity: context.plan.providerPlan.identity,
    facts,
  };
}

function requirementDigestOf(context: SandboxRuntimeMaterializeContext): string {
  return digestOf({
    requirements: context.plan.pair.requirements.map((entry) => ({
      owner: { kind: entry.owner.kind, id: entry.owner.id },
      requirement: {
        _tag: entry.requirement._tag,
        docker: {
          api: entry.requirement.docker.api,
          compose: entry.requirement.docker.compose,
          isolation: entry.requirement.docker.isolation,
          minimumDataBytes: entry.requirement.docker.minimumDataBytes,
        },
      },
    })),
  });
}

function preparationSemanticIdentity(plan: IncusRuntimePlan): JsonValue {
  return {
    domain: "niceeval.incus-before-cache",
    executionDomainId: plan.executionDomainId,
    runtimeProject: plan.project,
    artifactProject: plan.artifactProject,
    storage: {
      pool: plan.storagePool,
      driver: plan.storageDriver,
      mode: plan.storage,
    },
    network: plan.network,
    resources: {
      cpus: plan.resources.cpus ?? null,
      memoryBytes: plan.resources.memoryBytes ?? null,
      dockerDataBytes: plan.allocatedDockerDataBytes,
    },
    devices: {
      root: { type: "disk", pool: plan.storagePool, path: "/" },
      dockerData: { type: "disk", pool: plan.storagePool, contentType: "block", dependent: true },
      network: { type: "nic", parent: plan.network, nictype: "bridged" },
    },
    revisions: {
      provider: INCUS_PLANNER_REVISION,
      guestInit: INCUS_GUEST_INIT_BLOCK_DOCKER_DATA,
      capture: INCUS_CACHE_FORMAT,
    },
  };
}

function preparationFailure(cause: unknown): BeforeCacheRegistryError {
  return new BeforeCacheRegistryError({
    operation: "before-cache.prepare",
    reason: cause instanceof Error ? cause.message : String(cause),
    beforeCacheKey: undefined,
    domainId: undefined,
    cause: normalizeExternalCause(cause),
  });
}

function preparationLedgerFailure(cause: unknown, domainId: string | undefined): BeforeCacheLookupError {
  return new BeforeCacheLookupError({
    operation: "ledger",
    reason: "ledger-unavailable",
    beforeCacheKey: undefined,
    domainId,
    cause: beforeCacheFailureCause(cause),
  });
}

function configFor(intent: AllocationIntent): Record<string, string> {
  return {
    [INCUS_METADATA.allocationId]: intent.allocationId,
    [INCUS_METADATA.executionId]: intent.executionId,
    [INCUS_METADATA.generation]: String(intent.generation),
    [INCUS_METADATA.artifactDigest]: intent.artifactDigest,
    [INCUS_METADATA.executionDomainId]: intent.executionDomainId,
    [INCUS_METADATA.provisionToken]: intent.provisionToken,
    [INCUS_METADATA.host]: intent.owner.host,
    [INCUS_METADATA.pid]: String(intent.owner.pid),
    [INCUS_METADATA.startedAt]: intent.owner.startedAt,
  };
}

async function createReadySandbox(
  repository: IncusRepository,
  control: IncusControl,
  plan: IncusRuntimePlan,
  context: SandboxRuntimeMaterializeContext,
  signal?: AbortSignal,
): Promise<IncusSandbox> {
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error("Incus materialize aborted");
  }
  await control.assertGuestInitMountsBlockDockerData(plan.project, plan.imageFingerprint);
  const artifact = await decodeCommittedIncusArtifact(
    repository,
    context.beforeCacheArtifact?.locator,
    plan.artifactProject,
  );
  try {
    const lock = await acquireDomainAdmissionLock(repository, plan.executionDomainId);
    let reserved: AllocationIntent | undefined;
    try {
      const { intents, instances } = await reconcileDomain(repository, control, {
        executionDomainId: plan.executionDomainId,
        project: plan.project,
        storagePool: plan.storagePool,
      });
      const volumes = await control.listVolumes(plan.project, plan.storagePool);
      const active = unionActiveAllocationIds(
        intents,
        instances,
        {
          executionDomainId: plan.executionDomainId,
          project: plan.project,
        },
        volumes,
      ).size;
      if (active >= plan.maxInstances) {
        throw incusError(
          "sandbox-capacity-unavailable",
          `Incus domain ${JSON.stringify(plan.executionDomainId)} has no free allocation at create time.`,
          ["Wait for in-flight allocations to destroy."],
        );
      }
      const allocationId = randomUUID();
      const executionId = executionIdFor(allocationId);
      const previous = await readAllocationIntent(repository, allocationId);
      const generation = nextGeneration(previous);
      const provisionToken = randomUUID();
      reserved = await reserveAllocationIntent(repository, {
        allocationId,
        executionId,
        provider: "incus",
        generation,
        requirementDigest: requirementDigestOf(context),
        artifactDigest: plan.imageFingerprint,
        requestedDockerDataBytes: plan.allocatedDockerDataBytes,
        executionDomainId: plan.executionDomainId,
        project: plan.project,
        storagePool: plan.storagePool,
        provisionToken,
        owner: currentOwner(),
        expectedTerminal: "destroyed",
        phase: { state: "reserved" },
      });
    } finally {
      await lock.release();
    }

    if (reserved === undefined) {
      throw incusError("sandbox-allocation-lost", "Incus allocation was not reserved before create.", [
        "Retry materialize; do not create a VM without a durable ledger intent.",
      ]);
    }
    const name = instanceNameFor(reserved.allocationId);
    const volumeName = volumeNameFor(reserved.allocationId);
    const creating = await transitionAllocationIntent(repository, reserved, {
      ...reserved,
      phase: { state: "creating", resources: { providerLocator: name, dockerDataVolume: volumeName } },
    });
    const cpus = plan.resources.cpus;
    const memoryBytes = plan.resources.memoryBytes;
    const creationMetadata = Object.fromEntries(
      Object.entries({
        ...sandboxCreationMetadata(context.runId),
        ...sandboxCreationLabels({ ...context, evalId: context.creationEvalId ?? context.evalId }),
      }).map(([key, value]) => [`user.${key}`, value]),
    );
    let createStage: "volume-create" | "instance-create" | "known" = "volume-create";
    try {
      if (artifact === undefined) {
        await control.createVolume({
          project: plan.project,
          pool: plan.storagePool,
          name: volumeName,
          contentType: "block",
          sizeBytes: plan.allocatedDockerDataBytes,
          config: { ...configFor(creating), ...creationMetadata },
        });
      } else {
        await cloneIncusArtifactConsumer(repository, control, artifact, {
          project: plan.project,
          pool: plan.storagePool,
          network: plan.network,
          instance: name,
          volume: volumeName,
          config: { ...configFor(creating), ...creationMetadata },
        });
      }
      const createdVolume = await control.getVolume(plan.project, plan.storagePool, volumeName);
      if (
        createdVolume === undefined ||
        createdVolume.contentType !== "block" ||
        !volumeMetadataMatchesIntent(createdVolume, creating) ||
        parseIncusSizeBytes(createdVolume.config.size) !== plan.allocatedDockerDataBytes
      ) {
        throw incusError(
          "sandbox-artifact-unverified",
          `Incus Docker data volume ${JSON.stringify(volumeName)} did not round-trip type, size, and allocation metadata.`,
          ["Destroy the volume and retry; NiceEval will not attach an unverified Docker data disk."],
        );
      }
      createStage = "instance-create";
      if (artifact === undefined)
        await control.createInstance({
          name,
          project: plan.project,
          fingerprint: plan.imageFingerprint,
          storagePool: plan.storagePool,
          network: plan.network,
          config: {
            ...configFor(creating),
            ...creationMetadata,
            ...(cpus === undefined ? {} : { "limits.cpu": String(cpus) }),
            ...(memoryBytes === undefined ? {} : { "limits.memory": `${memoryBytes}` }),
          },
          dockerDataVolume: volumeName,
          dockerDataContentType: "block",
        });
      const created = await control.getInstance(plan.project, name);
      if (created === undefined) {
        throw incusError(
          "sandbox-allocation-lost",
          `Incus instance ${JSON.stringify(name)} was not present after create.`,
          ["Inspect Incus inventory; do not recreate from a guessed locator."],
        );
      }
      if (!metadataMatchesIntent(created, creating)) {
        throw incusError(
          "sandbox-artifact-unverified",
          `Incus instance ${JSON.stringify(name)} metadata did not round-trip allocation identity.`,
          ["Destroy the instance and retry; do not adopt an object with mismatched generation."],
        );
      }
      createStage = "known";
      await control.startInstance(plan.project, name);
      const located = await transitionAllocationIntent(repository, creating, {
        ...creating,
        phase: { state: "creating", resources: { providerLocator: name, dockerDataVolume: volumeName } },
      });
      const readyTimeout = cappedReadinessTimeoutMs(
        context.deadline._tag === "Unlimited" ? undefined : context.deadline.deadlineAt,
      );
      await waitForReadiness(control, plan, name, located, readyTimeout, signal);
      const ready = await transitionAllocationIntent(repository, located, {
        ...located,
        phase: { state: "ready", resources: { providerLocator: name, dockerDataVolume: volumeName } },
      });
      return new IncusSandbox(
        repository,
        control,
        plan,
        name,
        ready,
        context.deadline._tag === "Unlimited" ? undefined : context.deadline.timeoutMs,
        context.deadline._tag === "Unlimited" ? undefined : context.deadline.deadlineAt,
      );
    } catch (cause) {
      const toDestroy = (await readAllocationIntent(repository, creating.allocationId)) ?? creating;
      if (isIncusCliTimeout(cause) || isIncusUnreachable(cause)) {
        if (createStage !== "known") {
          await transitionAllocationIntent(repository, toDestroy, {
            ...toDestroy,
            phase: {
              state: "destroy-requested",
              resources: { providerLocator: name, dockerDataVolume: volumeName },
              acceptance: { kind: "unknown", stage: createStage },
            },
          });
          throw cause;
        }
      }
      try {
        await destroyAllocation(repository, control, toDestroy, plan.project);
      } catch (destroyCause) {
        throw destroyCause;
      }
      throw cause;
    }
  } finally {
    if (artifact?.consumerHoldId !== undefined) {
      await releaseIncusArtifactHold(
        repository,
        {
          holdId: artifact.consumerHoldId,
          artifactId: artifact.artifactId,
          generation: artifact.generation,
          owner: currentOwner(),
          acquiredAt: "",
        },
        control,
      );
    }
  }
}

export function materializeIncusProviderPlan(
  plan: IncusRuntimePlan,
  context: SandboxRuntimeMaterializeContext,
): Effect.Effect<MaterializedSandboxCase, SandboxRuntimeMaterializationError, Scope.Scope> {
  return Effect.gen(function* () {
    if (context.admission._tag === "Bound") yield* context.admission.value.granted;
    const repository = yield* incusRepositoryHost
      .open()
      .pipe(Effect.mapError((cause) => runtimeFailure(context, cause)));
    const control = yield* connectIncusMutation().pipe(Effect.mapError((cause) => runtimeFailure(context, cause)));
    const backend = yield* withProvisionRetry(
      providerBoundaryEffect((signal) => createReadySandbox(repository, control, plan, context, signal)),
      classifyIncusProvisionError,
      context.provisionSlot._tag === "Bound" ? context.provisionSlot.value : undefined,
      context.feedback,
      providerBoundaryEffect(async () => {
        await reconcileDomain(repository, control, {
          executionDomainId: plan.executionDomainId,
          project: plan.project,
          storagePool: plan.storagePool,
        });
      }),
    ).pipe(Effect.mapError((cause) => runtimeFailure(context, cause)));
    return yield* Effect.try({
      try: () => {
        if (backend.allocation.phase.state !== "ready")
          throw incusError("sandbox-artifact-unverified", "Incus allocation is not ready.", [
            "Reconcile the allocation before materialization.",
          ]);
        return wrapBackend(backend, context, {
          instance: backend.sandboxId,
          dockerDataVolume: backend.allocation.phase.resources.dockerDataVolume,
          project: plan.project,
          storagePool: plan.storagePool,
          executionDomainId: plan.executionDomainId,
          imageFingerprint: plan.imageFingerprint,
        });
      },
      catch: (cause) => runtimeFailure(context, cause),
    }).pipe(Effect.tapError(() => providerBoundaryEffect(() => backend.stop()).pipe(Effect.ignore)));
  }).pipe(Effect.mapError((cause) => runtimeFailure(context, cause)));
}

const holdRunArtifact = Effect.fn("holdRunIncusBeforeCacheArtifact")(function* (
  repository: IncusRepository,
  artifact: BeforeCacheArtifact,
) {
  const locator = yield* Schema.decodeUnknownEffect(IncusArtifactLocatorSchema)(artifact.locator).pipe(
    Effect.mapError(preparationFailure),
  );
  yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: () =>
        repository.acquireArtifactHold({
          holdId: randomUUID(),
          artifactId: locator.artifactId,
          generation: locator.generation,
          owner: currentOwner(),
          acquiredAt: new Date().toISOString(),
        }),
      catch: (cause) => preparationLedgerFailure(cause, undefined),
    }),
    (hold) => providerBoundaryEffect(() => releaseIncusArtifactHold(repository, hold)).pipe(Effect.orDie),
  );
});

export function incusProviderModule(
  dockerExecution: SandboxProviderCapabilities["dockerExecution"],
): SandboxProviderModule<IncusRuntimePlan> {
  return {
    id: INCUS_MODULE_ID,
    capabilities: {
      retention: { _tag: "DestroyOnly" as const },
      reuse: {
        _tag: "Unsupported" as const,
        reason: "Incus V1 sandboxes are disposable VMs and do not support reuse.",
      },
      sessionLimit: { _tag: "Unlimited" as const },
      workspaceAccess: { _tag: "Supported" as const },
      dockerExecution,
    },
    materialize: (plan: IncusRuntimePlan, context: SandboxRuntimeMaterializeContext) =>
      materializeIncusProviderPlan(plan, context),
    collectBuildPreparation: (): Effect.Effect<
      Option.Option<SandboxRuntimeBuildPreparation>,
      SandboxRuntimeMaterializationError
    > => Effect.succeed(Option.none()),
    beforeCache: {
      _tag: "RunPrepared" as const,
      coverage: sandboxState.all,
      preparer: {
        continuesStaging: false,
        requiresUserDatabase: true,
        supportsAgentDerived: false,
        materializeFrom: (
          plan: IncusRuntimePlan,
          preparationContext: BeforeCachePreparationContext,
          purpose: "staging" | "consumer",
          source: BeforeCacheSource,
          context: SandboxRuntimeMaterializeContext,
        ) =>
          (source._tag === "Base"
            ? preparationContext.materializeBase(context).pipe(
                Effect.map((sandbox) => ({
                  _tag: "Materialized" as const,
                  sandbox,
                  start: { _tag: "Restored" as const },
                })),
              )
            : materializeIncusProviderPlan(plan, { ...context, beforeCacheArtifact: source.artifact }).pipe(
                Effect.map((sandbox) => ({
                  _tag: "Materialized" as const,
                  sandbox,
                  start: { _tag: "Restored" as const },
                })),
                Effect.catch(() =>
                  preparationContext.materializeBase({ ...context, beforeCacheArtifact: undefined }).pipe(
                    Effect.map((sandbox) => ({
                      _tag: "Materialized" as const,
                      sandbox,
                      start: { _tag: "FellBackToBase" as const, reason: "parent-unavailable" },
                    })),
                  ),
                ),
              )
          ).pipe(
            Effect.catch((error) =>
              purpose === "consumer"
                ? Effect.fail(error)
                : Effect.succeed({
                    _tag: "Degraded" as const,
                    reason: "staging-failed" as const,
                    detail: "Incus staging is unavailable; reconcile orphan allocations with doctor and gc incus",
                  }),
            ),
          ),
        eligibility: (plan: IncusRuntimePlan, _context: BeforeCachePreparationContext) =>
          Effect.succeed({
            _tag: "Eligible" as const,
            persistence: "persistent" as const,
            dependency: "parent-backed" as const,
            coverage: sandboxState.all,
            baseIdentity: plan.imageFingerprint,
            keyScope: decodeBeforeCacheKeyScope({
              cacheFormat: INCUS_CACHE_FORMAT,
              semanticIdentity: preparationSemanticIdentity(plan),
            }),
            replacementScope: undefined,
          }),
        lookup: (
          plan: IncusRuntimePlan,
          _context: BeforeCachePreparationContext,
          operationsDeepestFirst: readonly BeforeCacheStep[],
        ) =>
          Effect.gen(function* () {
            const repository = yield* incusRepositoryHost
              .open()
              .pipe(Effect.mapError((cause) => preparationLedgerFailure(cause, plan.executionDomainId)));
            const lookup = yield* Effect.tryPromise({
              try: async () => {
                const found = await lookupCommittedIncusArtifactForPrefixes(
                  repository,
                  plan.executionDomainId,
                  operationsDeepestFirst.map((operation) => ({
                    beforeCacheKey: operation.declaration.beforeCacheKey,
                    manifestDigest: operation.declaration.declarationDigest,
                  })),
                );
                return found === undefined
                  ? { _tag: "Miss" as const }
                  : {
                      _tag: "Hit" as const,
                      artifact: {
                        locator: found,
                        beforeCacheKey: found.beforeCacheKey,
                        declarationDigest: found.manifestDigest,
                      },
                    };
              },
              catch: (cause) => preparationLedgerFailure(cause, plan.executionDomainId),
            });
            if (lookup._tag === "Hit") yield* holdRunArtifact(repository, lookup.artifact);
            return lookup;
          }).pipe(
            Effect.catch((error) =>
              Effect.succeed({
                _tag: "Degraded" as const,
                reason: "ledger-unavailable" as const,
                detail: beforeCacheFailureDetail(
                  error.cause,
                  "Incus artifact lookup is unavailable; before actions will run normally",
                ),
              }),
            ),
          ),
        capture: (
          plan: IncusRuntimePlan,
          _context: BeforeCachePreparationContext,
          owned: MaterializedSandboxCase,
          operation: BeforeCacheStep,
        ) =>
          Effect.gen(function* () {
            const opened = yield* Effect.result(incusRepositoryHost.open());
            if (Result.isFailure(opened))
              return {
                _tag: "Degraded" as const,
                reason: "ledger-unavailable" as const,
                detail: beforeCacheFailureDetail(
                  beforeCacheFailureCause(opened.failure),
                  "Incus artifact repository is unavailable; before actions will run normally",
                ),
              };
            const repository = opened.success;
            const artifact = yield* Effect.tryPromise({
              try: async () => {
                if (!(owned.authorBackend instanceof IncusSandbox)) {
                  throw incusError(
                    "sandbox-artifact-unverified",
                    "Incus before-cache capture received a foreign sandbox backend.",
                    ["Capture only the provider-owned prepare VM."],
                  );
                }
                const phase = owned.authorBackend.allocation.phase;
                if (phase.state !== "ready") {
                  throw incusError(
                    "sandbox-artifact-unverified",
                    "Incus prepare allocation has no Docker data volume locator.",
                    ["Reconcile the prepare allocation before capture."],
                  );
                }
                const dockerDataVolume = phase.resources.dockerDataVolume;
                const identity = incusArtifactPreparationIdentity(plan, {
                  beforeCacheKey: operation.declaration.beforeCacheKey,
                  manifestDigest: operation.declaration.declarationDigest,
                  providerRevision: INCUS_PLANNER_REVISION,
                  guestInitRevision: INCUS_GUEST_INIT_BLOCK_DOCKER_DATA,
                  cacheFormat: INCUS_CACHE_FORMAT,
                  coverage: sandboxState.all,
                  resourcesDigest: digestOf(preparationSemanticIdentity(plan)),
                  replacementScopeDigest: beforeCacheReplacementScope(
                    {
                      provider: "incus",
                      executionDomainId: plan.executionDomainId,
                      baseReference: plan.imageFingerprint,
                    },
                    operation,
                  ),
                });
                const control = await IncusControl.connectMutation();
                const committed = await publishOrReuseIncusArtifact(
                  repository,
                  control,
                  {
                    project: plan.project,
                    instance: owned.sandbox.sandboxId,
                    volume: dockerDataVolume,
                  },
                  identity,
                );
                const locator = artifactLocator(committed, undefined);
                return {
                  locator,
                  beforeCacheKey: locator.beforeCacheKey,
                  declarationDigest: locator.manifestDigest,
                };
              },
              catch: preparationFailure,
            });
            yield* holdRunArtifact(repository, artifact);
            return { _tag: "Published" as const, artifact };
          }).pipe(
            Effect.catch(() =>
              Effect.succeed({
                _tag: "Degraded" as const,
                reason: "snapshot-uncertain" as const,
                detail: "Incus artifact publication is unverified; reconcile orphan artifacts with doctor and gc incus",
              }),
            ),
          ),
      },
    },
  };
}

export function toPlanningError(cause: unknown): IncusProviderError {
  return isIncusProviderError(cause)
    ? cause
    : incusError(
        "incus-unreachable",
        cause instanceof Error ? cause.message : String(cause),
        ["Make the Incus control plane reachable and retry."],
        cause,
      );
}
