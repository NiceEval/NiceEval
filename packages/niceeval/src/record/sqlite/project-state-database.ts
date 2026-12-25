import { Context, Effect, Layer } from "effect";
import { reportArchiveNotice } from "../../run/archive/notices.ts";
import { SqliteRecordError } from "./errors.ts";
import { makeStorageWorkerClient, type StorageWorkerClient } from "./client.ts";
import { finalizeInvocationPortable } from "./database.ts";
import type { SharedStateGenerationRow, TeardownObligationRow } from "./registry-repository.ts";
import type { StateLeaseAuthority, StateLeaseRegistryCommand } from "./state-lease-repository.ts";
import type { StateCommand } from "./state-repository.ts";
import type { StorageWorkerResult } from "./worker-protocol.ts";
import { recordSqlitePath } from "./project-store.ts";

const OPERATION_DEADLINE_MS = 5_000;

type CommandInput<Tag extends string, Input extends object = object> = Input & { readonly _tag: Tag };

export interface TeardownFacet {
  readonly put: (
    input: CommandInput<
      "teardown-put",
      {
        readonly id: string;
        readonly experimentId: string;
        readonly ownerPid: number;
        readonly ownerHost: string;
        readonly payload: Uint8Array;
        readonly leaseSet?: StateLeaseAuthority | undefined;
      }
    >,
  ) => Promise<number>;
  readonly get: (id: string) => Promise<TeardownObligationRow | undefined>;
  readonly list: () => Promise<readonly TeardownObligationRow[]>;
  readonly claim: (id: string) => Promise<boolean>;
}

export interface SharedStateFacet {
  readonly list: (key: string) => Promise<readonly SharedStateGenerationRow[]>;
  readonly set: <A extends StorageWorkerResult>(command: StateLeaseRegistryCommand) => Promise<A>;
  readonly sandbox: <A extends StorageWorkerResult>(command: StateCommand) => Promise<A>;
  readonly heartbeat: (
    input: CommandInput<
      "shared-heartbeat",
      { readonly key: string; readonly generation: number; readonly ownerToken: string; readonly heartbeatAt: string }
    >,
  ) => Promise<boolean>;
}

export interface CaseCoordinationFacet {
  readonly execute: <A extends import("./worker-protocol.ts").StorageWorkerResult>(
    command: import("./worker-protocol.ts").CaseCoordinationCommand,
  ) => Promise<A>;
}

export interface InvocationFacet {
  readonly execute: <A extends import("./worker-protocol.ts").StorageWorkerResult>(
    command: import("./worker-protocol.ts").InvocationCommand,
  ) => Promise<A>;
}

export interface RunFacet {
  readonly execute: <A extends import("./worker-protocol.ts").StorageWorkerResult>(
    command: import("./worker-protocol.ts").RunCommand,
  ) => Promise<A>;
}

export interface AdmissionFacet {
  readonly execute: <A extends import("./worker-protocol.ts").StorageWorkerResult>(
    command: import("../../coordination/platform/node-record-admission-protocol.ts").AdmissionInput,
  ) => Promise<A>;
}

export interface ProjectStateFacets {
  readonly record: StorageWorkerClient;
  readonly teardown: TeardownFacet;
  readonly sharedState: SharedStateFacet;
  readonly caseCoordination: CaseCoordinationFacet;
  readonly invocation: InvocationFacet;
  readonly run: RunFacet;
  readonly admission: AdmissionFacet;
}

export interface ProjectStateDatabaseService {
  /** Bind this composition's single storage worker to its one canonical root. */
  readonly bind: (portableRoot: string) => Effect.Effect<ProjectStateFacets, SqliteRecordError>;
  /** Invocation owner only: stop operational commands before its portable gate. */
  readonly closeOperational: (portableRoot: string) => Effect.Effect<void, SqliteRecordError>;
  /** Invocation outer owner only: operational shutdown followed by the unique portable gate. */
  readonly closeInvocationPortable: (portableRoot: string) => Effect.Effect<void, SqliteRecordError>;
}

export class ProjectStateDatabase extends Context.Service<ProjectStateDatabase, ProjectStateDatabaseService>()(
  "@niceeval/record/ProjectStateDatabase",
) {}

interface ProjectStateResource {
  readonly service: ProjectStateDatabaseService;
  readonly close: () => Promise<void>;
}

function makeProjectStateResource(): ProjectStateResource {
  let invocationPortableClosed = false;
  let closing: Promise<void> | undefined;
  let reportedLoad = false;
  let state:
    | { readonly kind: "unbound" }
    | {
        readonly kind: "opening";
        readonly root: string;
        readonly client: Promise<StorageWorkerClient>;
        readonly initialization: AbortController;
      }
    | { readonly kind: "open"; readonly root: string; readonly client: StorageWorkerClient }
    | { readonly kind: "closed" } = { kind: "unbound" };
  const currentState = () => state;

  const open = async (portableRoot: string): Promise<ProjectStateFacets> => {
    if (state.kind === "closed") throw new Error("ProjectStateDatabase is closed");
    if (state.kind !== "unbound" && state.root !== portableRoot) {
      throw new Error("ProjectStateDatabase is already bound to another canonical root");
    }
    const facets = (client: StorageWorkerClient): ProjectStateFacets => {
      const execute = <A extends import("./worker-protocol.ts").StorageWorkerResult>(
        command: import("./worker-protocol.ts").RegistryCommand,
      ) => client.registry<A>(command, Date.now() + OPERATION_DEADLINE_MS);
      const teardown: TeardownFacet = {
        put: (input: Parameters<TeardownFacet["put"]>[0]) => execute<number>(input),
        get: (id: string) => execute<TeardownObligationRow | undefined>({ _tag: "teardown-get", id }),
        list: () => execute<readonly TeardownObligationRow[]>({ _tag: "teardown-list" }),
        claim: (id: string) => execute<boolean>({ _tag: "teardown-claim", id }),
      };
      const sharedState: SharedStateFacet = {
        list: (key: string) => execute<readonly SharedStateGenerationRow[]>({ _tag: "shared-list", key }),
        set: <A extends StorageWorkerResult>(command: StateLeaseRegistryCommand) => execute<A>(command),
        sandbox: <A extends StorageWorkerResult>(state: StateCommand) => execute<A>({ _tag: "sandbox-state", state }),
        heartbeat: (input: Parameters<SharedStateFacet["heartbeat"]>[0]) => execute<boolean>(input),
      };
      const caseCoordination: CaseCoordinationFacet = {
        execute: <A extends import("./worker-protocol.ts").StorageWorkerResult>(
          command: import("./worker-protocol.ts").CaseCoordinationCommand,
        ) => client.caseCoordination<A>(command),
      };
      const invocation: InvocationFacet = {
        execute: <A extends import("./worker-protocol.ts").StorageWorkerResult>(
          command: import("./worker-protocol.ts").InvocationCommand,
        ) => client.invocation<A>(command),
      };
      const run: RunFacet = {
        execute: <A extends import("./worker-protocol.ts").StorageWorkerResult>(
          command: import("./worker-protocol.ts").RunCommand,
        ) => client.run<A>(command),
      };
      const admission: AdmissionFacet = {
        execute: <A extends import("./worker-protocol.ts").StorageWorkerResult>(
          command: import("../../coordination/platform/node-record-admission-protocol.ts").AdmissionInput,
        ) => client.admission<A>(command),
      };
      return {
        record: client,
        teardown,
        sharedState,
        caseCoordination,
        invocation,
        run,
        admission,
      };
    };
    if (state.kind === "open") return facets(state.client);
    if (state.kind === "opening") {
      const client = await state.client;
      if (currentState().kind === "closed") throw new Error("ProjectStateDatabase is closed");
      return facets(client);
    }
    const initialization = new AbortController();
    const pending = makeStorageWorkerClient(portableRoot, undefined, undefined, initialization.signal);
    state = { kind: "opening", root: portableRoot, client: pending, initialization };
    try {
      const client = await pending;
      if (currentState().kind === "closed") {
        await client.close();
        throw new Error("ProjectStateDatabase closed while its storage worker was opening");
      }
      state = { kind: "open", root: portableRoot, client };
      return facets(client);
    } catch (cause) {
      if (currentState().kind !== "closed") state = { kind: "unbound" };
      throw cause;
    }
  };

  const close = (expectedRoot?: string): Promise<void> => {
    const current = state;
    if (
      expectedRoot !== undefined &&
      current.kind !== "unbound" &&
      current.kind !== "closed" &&
      current.root !== expectedRoot
    ) {
      return Promise.reject(new Error("ProjectStateDatabase is bound to another canonical root"));
    }
    if (closing !== undefined) return closing;
    state = { kind: "closed" };
    const reason = new Error("ProjectStateDatabase closed while its storage worker was opening");
    if (current.kind === "opening") current.initialization.abort(reason);
    closing = (async () => {
      if (current.kind === "open") await current.client.close();
      if (current.kind === "opening") {
        try {
          await (await current.client).close();
        } catch (cause) {
          // Only our initialization cancellation is expected during release.
          if (cause !== reason) throw cause;
        }
      }
    })();
    return closing;
  };

  return {
    service: ProjectStateDatabase.of({
      bind: (portableRoot) =>
        Effect.tryPromise({
          try: () => open(portableRoot),
          catch: (cause) =>
            cause instanceof SqliteRecordError
              ? cause
              : new SqliteRecordError(
                  "record-sqlite-error",
                  "bind-project-state",
                  "failed to bind ProjectStateDatabase",
                  { cause },
                ),
        }).pipe(
          Effect.tap(({ record }) => {
            if (reportedLoad || record.loadedRuns === 0) return Effect.void;
            reportedLoad = true;
            return reportArchiveNotice({
              code: "archives-loaded",
              message: `Loaded ${record.loadedRuns} runs from .niceeval/archive`,
              data: { runs: record.loadedRuns },
            });
          }),
        ),
      closeOperational: (portableRoot) =>
        Effect.tryPromise({
          try: () => close(portableRoot),
          catch: (cause) =>
            cause instanceof SqliteRecordError
              ? cause
              : new SqliteRecordError(
                  "record-sqlite-error",
                  "close-project-state",
                  "failed to close ProjectStateDatabase operational worker",
                  { cause },
                ),
        }),
      closeInvocationPortable: (portableRoot) =>
        Effect.tryPromise({
          try: async () => {
            if (invocationPortableClosed) return;
            await close(portableRoot);
            // Another Invocation may still own project-local work. The database
            // stays open for that work, and the last Invocation to close will
            // attempt portability after its own terminal writes.
            finalizeInvocationPortable(recordSqlitePath(portableRoot));
            invocationPortableClosed = true;
          },
          catch: (cause) =>
            cause instanceof SqliteRecordError
              ? cause
              : new SqliteRecordError(
                  "record-sqlite-error",
                  "close-invocation-portable",
                  "failed to close the Invocation ProjectDatabase portable gate",
                  { cause },
                ),
        }),
    }),
    close,
  };
}

export const ProjectStateDatabaseLive = Layer.effect(
  ProjectStateDatabase,
  Effect.acquireRelease(Effect.sync(makeProjectStateResource), (resource) =>
    Effect.promise(() => resource.close().catch(() => undefined)),
  ).pipe(Effect.map((resource) => resource.service)),
);
