import { importRunsOnConnection, exportRunsOnConnection } from "../../run/storage/transfer.ts";
import { setTimeout } from "node:timers/promises";
import { isMainThread, parentPort } from "node:worker_threads";
import { closeRecordDatabase, openHostOwnedRecordWriter, recordStatement, type RecordDatabase } from "./database.ts";
import {
  stageContentBatch,
  appendContentChunks,
  appendRunSources,
  admitAttachment,
  admitAttempt,
  admitContent,
  admitGrading,
  discardAttempt,
  discardGrading,
  finalizeAttachment,
  sealAttempt,
  sealGrading,
  stageAttachmentReferences,
  stageCollectionItems,
} from "./storage.ts";
import {
  encodeStorageWorkerFailure,
  type StorageWorkerRequest,
  type StorageWorkerResponse,
  type StorageWorkerResult,
} from "./worker-protocol.ts";
import { withRecordTransaction } from "./transaction.ts";
import {
  claimTeardownObligation,
  getTeardownObligation,
  listSharedStateGenerations,
  listTeardownObligations,
  putTeardownObligation,
  updateSharedStateHeartbeat,
} from "./registry-repository.ts";
import {
  finishStateLeaseAfter,
  listPendingStateLeaseSets,
  readStateLeaseSet,
  registerStateLeaseAfter,
  startStateLeaseAfter,
  transitionStateLeaseSet,
} from "./state-lease-repository.ts";
import { executeStateCommand, isStateRead } from "./state-repository.ts";
import type { RegistryCommand } from "./worker-protocol.ts";
import { executeCaseCommand } from "./case-repository.ts";
import {
  closeInvocationOnConnection,
  createInvocationOnConnection,
  listInvocationsOnConnection,
  updateInvocationActiveProjectionOnConnection,
} from "./coordination-repository.ts";
import type { InvocationCommand } from "./worker-protocol.ts";
import type { RunCommand } from "./worker-protocol.ts";
import {
  bindReferenceOnConnection,
  closeRunOnConnection,
  createRunOnConnection,
  currentPublicationCutoffOnConnection,
  deleteRunOnConnection,
  placeRunArchiveOnConnection,
  readRunArchiveIndexOnConnection,
  readRunDamageOnConnection,
  publishExecutionOnConnection,
  publishRegradeOnConnection,
  readRunResourceOnConnection,
  recoverRunOnConnection,
  stateRunClock,
  listRunResourcesOnConnection,
} from "../../run/storage/sqlite.ts";
import { executeAdmissionCommand } from "./admission-repository.ts";
import { SqliteRecordError, sqliteError } from "./errors.ts";

function isRegistryMutation(command: RegistryCommand): boolean {
  switch (command._tag) {
    case "sandbox-state":
      return !isStateRead(command.state);
    case "teardown-get":
    case "teardown-list":
    case "shared-list":
    case "lease-set-get":
    case "lease-set-pending":
      return false;
    case "teardown-put":
    case "teardown-claim":
    case "lease-set-acquire":
    case "lease-set-fence":
    case "lease-set-release":
    case "lease-set-start-after":
    case "lease-set-finish-after":
    case "shared-heartbeat":
      return true;
  }
}

function isWorkerMutation(request: StorageWorkerRequest): boolean {
  switch (request.operation) {
    case "initialize":
    case "close":
    case "admission":
      return false;
    case "registry":
      return isRegistryMutation(request.command);
    case "case-coordination":
      return request.command._tag !== "case-read";
    case "invocation":
      return request.command._tag !== "invocation-list";
    case "run":
      return (
        request.command._tag !== "run-cutoff" &&
        request.command._tag !== "run-read" &&
        request.command._tag !== "run-damage" &&
        request.command._tag !== "run-archive-index" &&
        // Takes the write lock, but changes files only.
        request.command._tag !== "run-archive-place" &&
        request.command._tag !== "run-export" &&
        request.command._tag !== "run-list"
      );
    case "admit-attempt":
    case "discard-attempt":
    case "seal-attempt":
    case "admit-grading":
    case "discard-grading":
    case "seal-grading":
    case "append-run-sources":
    case "admit-attachment":
    case "finalize-attachment":
    case "stage-content-batch":
    case "admit-content":
    case "stage-attachment-references":
    case "stage-collection-items":
    case "append-content-chunks":
      return true;
  }
}

/** The deadline of the first write for a new Run, sent alone or together with its Invocation Session. */
function admissionDeadline(request: StorageWorkerRequest): number | undefined {
  if (request.operation === "invocation" && request.command._tag === "invocation-create")
    return request.command.input.deadlineEpochMs;
  if (request.operation === "run" && request.command._tag === "run-create")
    return request.command.input.deadlineEpochMs;
  return undefined;
}

function assertMutationAuthority(connection: RecordDatabase, request: StorageWorkerRequest): void {
  if (!isWorkerMutation(request)) return;
  const state = recordStatement(connection, "SELECT barrier_state FROM ne19_record_metadata WHERE singleton=1").get();
  // Invocation admission and Run maintenance own their atomic reopen. Keep
  // rejecting draining databases before dispatch.
  const reopensPortable =
    admissionDeadline(request) !== undefined ||
    (request.operation === "run" &&
      (request.command._tag === "run-delete" ||
        request.command._tag === "run-import" ||
        request.command._tag === "run-recover"));
  if (
    state === undefined ||
    (state.barrier_state !== "open" && !(reopensPortable && state.barrier_state === "portable"))
  ) {
    throw sqliteError(
      "record-command-conflict",
      request.operation,
      "ProjectDatabase mutation is blocked by the portable barrier",
    );
  }
}

function executeRegistry(connection: RecordDatabase, command: RegistryCommand): StorageWorkerResult {
  switch (command._tag) {
    case "sandbox-state":
      return executeStateCommand(connection, stateRunClock, command.state);
    case "teardown-put":
      if (command.leaseSet !== undefined) {
        registerStateLeaseAfter(connection, command.leaseSet, command.id, command);
      }
      return putTeardownObligation({ connection, ...command });
    case "teardown-get":
      return getTeardownObligation(connection, command.id);
    case "teardown-list":
      return listTeardownObligations(connection);
    case "teardown-claim":
      return claimTeardownObligation(connection, command.id);
    case "shared-list":
      return listSharedStateGenerations(connection, command.key);
    case "lease-set-get":
      return readStateLeaseSet(connection, command.id);
    case "lease-set-pending":
      return listPendingStateLeaseSets(connection, command.experimentId);
    case "lease-set-acquire":
    case "lease-set-fence":
    case "lease-set-release":
      return transitionStateLeaseSet(connection, command);
    case "lease-set-start-after":
      return startStateLeaseAfter(connection, command.expected);
    case "lease-set-finish-after":
      return finishStateLeaseAfter(connection, command.expected, command.retirement);
    case "shared-heartbeat":
      return updateSharedStateHeartbeat({ connection, ...command });
  }
}

function executeInvocation(connection: RecordDatabase, command: InvocationCommand): StorageWorkerResult {
  switch (command._tag) {
    case "invocation-create":
      return createInvocationOnConnection(connection, command.input);
    case "invocation-list":
      return listInvocationsOnConnection(connection);
    case "invocation-update-projection":
      updateInvocationActiveProjectionOnConnection(
        connection,
        command.invocationId,
        command.owner,
        command.at,
        command.projection,
        command.deadlineEpochMs,
      );
      return undefined;
    case "invocation-close":
      closeInvocationOnConnection(
        connection,
        command.invocationId,
        command.owner,
        command.state,
        command.at,
        command.projection,
        command.deadlineEpochMs,
      );
      return undefined;
  }
}

function executeRun(connection: RecordDatabase, command: RunCommand): StorageWorkerResult {
  switch (command._tag) {
    case "run-import":
      return importRunsOnConnection(connection, command.path, command.deadlineEpochMs);
    case "run-export":
      return exportRunsOnConnection(
        connection,
        command.runIds,
        command.path,
        command.deadlineEpochMs,
        command.experimentPrefixes,
        command.publicExport,
      );
    case "run-cutoff":
      return currentPublicationCutoffOnConnection(connection);
    case "run-create":
      return createRunOnConnection(connection, command.input);
    case "run-publish-execution":
      return publishExecutionOnConnection(connection, command.input);
    case "run-publish-regrade":
      return publishRegradeOnConnection(connection, command.input);
    case "run-bind-reference":
      return bindReferenceOnConnection(connection, command.input);
    case "run-close":
      return closeRunOnConnection(connection, command.input);
    case "run-recover":
      return recoverRunOnConnection(connection, command.input);
    case "run-damage":
      return readRunDamageOnConnection(connection, command.runId);
    case "run-archive-index":
      return readRunArchiveIndexOnConnection(connection);
    case "run-archive-place":
      return placeRunArchiveOnConnection(connection, command.input);
    case "run-delete":
      return deleteRunOnConnection(connection, command.input, command.archiveRoot);
    case "run-read":
      return readRunResourceOnConnection(connection, command.runId, command.cutoff);
    case "run-list":
      return listRunResourcesOnConnection(connection, command.input);
  }
}

function responseTransferList(value: unknown): readonly ArrayBuffer[] {
  const buffers: ArrayBuffer[] = [];
  const seen = new Set<object>();
  const visit = (current: unknown): void => {
    if (typeof current !== "object" || current === null || seen.has(current)) return;
    seen.add(current);
    if (current instanceof Uint8Array) {
      if (current.buffer instanceof ArrayBuffer && !buffers.includes(current.buffer)) {
        buffers.push(current.buffer);
      }
      return;
    }
    if (Array.isArray(current)) {
      for (const item of current) visit(item);
      return;
    }
    for (const item of Object.values(current)) visit(item);
  };
  visit(value);
  return buffers;
}

if (!isMainThread && parentPort !== null) {
  let connection: RecordDatabase | undefined;
  let loadedRuns = 0;
  let queue = Promise.resolve();

  const requireConnection = (): RecordDatabase => {
    if (connection === undefined) throw new Error("Record storage worker is not initialized");
    return connection;
  };

  const execute = async (request: StorageWorkerRequest): Promise<StorageWorkerResult> => {
    const admissionDeadlineEpochMs = admissionDeadline(request);
    if (admissionDeadlineEpochMs !== undefined) {
      // No Run exists yet. Admission may wait for a gate, but must never reopen
      // a draining database or write through a maintenance freeze.
      while (true) {
        const state = recordStatement(
          requireConnection(),
          "SELECT barrier_state FROM ne19_record_metadata WHERE singleton=1",
        ).get();
        if (state?.barrier_state !== "draining") {
          try {
            return await dispatch(request);
          } catch (cause) {
            // A different connection may enter draining after the read above.
            // Only retry this uncommitted admission transaction, never a Run.
            if (
              state === undefined ||
              !(cause instanceof SqliteRecordError) ||
              cause.code !== "record-command-conflict" ||
              !["invocation", "run", "reopen", "create-invocation"].includes(cause.operation)
            )
              throw cause;
          }
        }
        if (Date.now() >= admissionDeadlineEpochMs)
          throw sqliteError(
            "record-write-busy",
            request.operation,
            "Run admission timed out waiting for the portable gate",
          );
        await setTimeout(10);
      }
    }
    return dispatch(request);
  };

  const dispatch = async (request: StorageWorkerRequest): Promise<StorageWorkerResult> => {
    if (request.operation !== "initialize" && request.operation !== "close") {
      assertMutationAuthority(requireConnection(), request);
    }
    switch (request.operation) {
      case "initialize":
        if (connection !== undefined) throw new Error("Record storage worker is already initialized");
        connection = await openHostOwnedRecordWriter(request.databasePath, request.busyTimeoutMs, ({ runs }) => {
          loadedRuns = runs.length;
        });
        return loadedRuns;
      case "admit-attempt":
        admitAttempt(requireConnection(), request.input);
        return undefined;
      case "discard-attempt":
        discardAttempt(requireConnection(), request.input);
        return undefined;
      case "seal-attempt":
        return sealAttempt(requireConnection(), request.input);
      case "admit-grading":
        admitGrading(requireConnection(), request.input);
        return undefined;
      case "discard-grading":
        discardGrading(requireConnection(), request.input);
        return undefined;
      case "seal-grading":
        return sealGrading(requireConnection(), request.input);
      case "finalize-attachment":
        finalizeAttachment(requireConnection(), request.input);
        return undefined;
      case "append-run-sources":
        appendRunSources(requireConnection(), request.input);
        return undefined;
      case "admit-attachment":
        admitAttachment(requireConnection(), request.input);
        return undefined;
      case "stage-content-batch":
        stageContentBatch(requireConnection(), request.input);
        return undefined;
      case "admit-content":
        admitContent(requireConnection(), request.input);
        return undefined;
      case "stage-attachment-references":
        stageAttachmentReferences(requireConnection(), request.input);
        return undefined;
      case "stage-collection-items":
        stageCollectionItems(requireConnection(), request.input);
        return undefined;
      case "append-content-chunks":
        appendContentChunks(requireConnection(), request.input);
        // SQLite has synchronously consumed these immutable buffers. Return
        // their ownership to the producer so a bounded pool can reuse them.
        return request.input.chunks.map((chunk) => chunk.bytes);
      case "registry": {
        const database = requireConnection();
        const command = request.command;
        return withRecordTransaction(
          database,
          request.deadlineEpochMs,
          command._tag,
          isRegistryMutation(command) ? "write" : "read",
          () => executeRegistry(database, command),
        );
      }
      case "case-coordination":
        return executeCaseCommand(requireConnection(), request.command);
      case "invocation":
        return executeInvocation(requireConnection(), request.command);
      case "run":
        return executeRun(requireConnection(), request.command);
      case "admission":
        return executeAdmissionCommand(requireConnection(), request.command) as StorageWorkerResult;
      case "close":
        if (connection !== undefined) closeRecordDatabase(connection);
        connection = undefined;
        return undefined;
    }
  };

  parentPort.on("message", (request: StorageWorkerRequest) => {
    queue = queue.then(async () => {
      let response: StorageWorkerResponse;
      try {
        response = { id: request.id, state: "success", result: await execute(request) };
      } catch (cause) {
        response = {
          id: request.id,
          state: "failure",
          error: encodeStorageWorkerFailure(cause, request.operation),
        };
      }
      // Successful read buffers are handed to main rather than cloned. The
      // worker must not retain or reuse them after this response.
      parentPort!.postMessage(response, responseTransferList(response));
    });
  });
}
