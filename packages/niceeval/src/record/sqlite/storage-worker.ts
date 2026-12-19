import { importRunsOnConnection, exportRunsOnConnection } from "../../run/storage/transfer.ts";
import { setTimeout } from "node:timers/promises";
import { isMainThread, parentPort } from "node:worker_threads";
import {
  closeRecordDatabase,
  openHostOwnedRecordWriter,
  recordStatement,
  validateExactSchema,
  type RecordDatabase,
} from "./database.ts";
import {
  stageContentBatch,
  appendContentChunks,
  appendRunSources,
  admitAttachment,
  admitAttempt,
  admitContent,
  discardAttempt,
  beginRun,
  finalizeRun,
  fenceRunFinalization,
  listSealedRunSummaries,
  persistSealedRun,
  publishRunSeal,
  prepareRunFinalization,
  readContentChunkPage,
  readCollectionItemPage,
  readSealedRunDocument,
  readSealedRunCore,
  readRecordCore,
  readSealedRunSummary,
  sealRun,
  stageAttachmentReferences,
  stageCollectionItems,
  stageRunFinalMetadata,
  stageRunPublicationMetadata,
  stageSealEntries,
  verifyAllSealedRuns,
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
  bindAttemptReferenceOnConnection,
  closeRunResourceOnConnection,
  createRunResourceOnConnection,
  currentPublicationCutoffOnConnection,
  deleteRunResourceOnConnection,
  publishOriginAttemptOnConnection,
  readPublishedAttemptOnConnection,
  readRunResourceOnConnection,
  recoverRunResourceOnConnection,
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
    case "validate":
    case "read-sealed-run-summary":
    case "list-sealed-run-summaries":
    case "read-collection-item-page":
    case "read-sealed-run-document":
    case "read-sealed-run-core":
    case "read-record-core":
    case "read-content-chunk-page":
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
        request.command._tag !== "run-export" &&
        request.command._tag !== "run-list" &&
        request.command._tag !== "run-read-attempt"
      );
    case "persist-sealed-run":
    case "begin-run":
    case "admit-attempt":
    case "discard-attempt":
    case "append-run-sources":
    case "admit-attachment":
    case "stage-content-batch":
    case "admit-content":
    case "finalize-run":
    case "stage-final-metadata":
    case "stage-publication-metadata":
    case "prepare-finalization":
    case "fence-finalization":
    case "stage-attachment-references":
    case "stage-collection-items":
    case "stage-seal-entries":
    case "append-content-chunks":
    case "seal-run":
    case "publish-run-seal":
      return true;
  }
}

function assertMutationAuthority(connection: RecordDatabase, request: StorageWorkerRequest): void {
  if (!isWorkerMutation(request)) return;
  const state = recordStatement(
    connection,
    `SELECT m.barrier_state,c.barrier_status
    FROM ne19_record_metadata m JOIN ne19_coordination_state c ON c.singleton=m.singleton
    WHERE m.singleton=1`,
  ).get() as { barrier_state: string; barrier_status: string | null } | undefined;
  // Invocation admission and Run maintenance own their atomic reopen. Keep
  // rejecting draining databases and active write freezes before dispatch.
  const reopensPortable =
    (request.operation === "run" &&
      (request.command._tag === "run-delete" ||
        request.command._tag === "run-import" ||
        request.command._tag === "run-recover")) ||
    (request.operation === "invocation" && request.command._tag === "invocation-create");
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
  if (state.barrier_status === "active") {
    throw sqliteError(
      "record-command-conflict",
      request.operation,
      "ProjectDatabase mutation is blocked by the active write freeze",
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
      return createRunResourceOnConnection(connection, command.input);
    case "run-publish-attempt":
      return publishOriginAttemptOnConnection(connection, command.input);
    case "run-bind-reference":
      return bindAttemptReferenceOnConnection(connection, command.input);
    case "run-close":
      return closeRunResourceOnConnection(connection, command.input);
    case "run-recover":
      return recoverRunResourceOnConnection(connection, command.input);
    case "run-delete":
      return deleteRunResourceOnConnection(connection, command.input);
    case "run-read":
      return readRunResourceOnConnection(connection, command.runId, command.cutoff);
    case "run-list":
      return listRunResourcesOnConnection(connection, command.input);
    case "run-read-attempt":
      return readPublishedAttemptOnConnection(connection, command.attemptId, command.cutoff);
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
  let queue = Promise.resolve();

  const requireConnection = (): RecordDatabase => {
    if (connection === undefined) throw new Error("Record storage worker is not initialized");
    return connection;
  };

  const execute = async (request: StorageWorkerRequest): Promise<StorageWorkerResult> => {
    if (request.operation === "invocation" && request.command._tag === "invocation-create") {
      // No Run exists yet. Admission may wait for a gate, but must never reopen
      // a draining database or write through a maintenance freeze.
      while (true) {
        const state = recordStatement(
          requireConnection(),
          `SELECT m.barrier_state,c.barrier_status FROM ne19_record_metadata m
          JOIN ne19_coordination_state c ON c.singleton=m.singleton WHERE m.singleton=1`,
        ).get() as { barrier_state: string; barrier_status: string | null } | undefined;
        if (state?.barrier_state !== "draining" && state?.barrier_status !== "active") {
          try {
            assertMutationAuthority(requireConnection(), request);
            return executeInvocation(requireConnection(), request.command);
          } catch (cause) {
            // A different connection may enter draining after the read above.
            // Only retry this uncommitted admission transaction, never a Run.
            if (
              state === undefined ||
              !(cause instanceof SqliteRecordError) ||
              cause.code !== "record-command-conflict" ||
              !["invocation", "reopen", "create-invocation"].includes(cause.operation)
            )
              throw cause;
          }
        }
        if (Date.now() >= request.command.input.deadlineEpochMs)
          throw sqliteError(
            "record-write-busy",
            "invocation",
            "Invocation admission timed out waiting for the portable gate",
          );
        await setTimeout(10);
      }
    }
    if (request.operation !== "initialize" && request.operation !== "close") {
      assertMutationAuthority(requireConnection(), request);
    }
    switch (request.operation) {
      case "initialize":
        if (connection !== undefined) throw new Error("Record storage worker is already initialized");
        connection = await openHostOwnedRecordWriter(request.databasePath, request.busyTimeoutMs);
        return undefined;
      case "persist-sealed-run":
        return persistSealedRun(requireConnection(), request.input);
      case "begin-run":
        beginRun(requireConnection(), request.input);
        return undefined;
      case "admit-attempt":
        admitAttempt(requireConnection(), request.input);
        return undefined;
      case "discard-attempt":
        discardAttempt(requireConnection(), request.input);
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
      case "finalize-run":
        return finalizeRun(requireConnection(), request.input);
      case "stage-final-metadata":
        stageRunFinalMetadata(requireConnection(), request.input);
        return undefined;
      case "stage-publication-metadata":
        stageRunPublicationMetadata(requireConnection(), request.input);
        return undefined;
      case "prepare-finalization":
        return prepareRunFinalization(requireConnection(), request.input);
      case "fence-finalization":
        return fenceRunFinalization(requireConnection(), request.input);
      case "stage-attachment-references":
        stageAttachmentReferences(requireConnection(), request.input);
        return undefined;
      case "stage-collection-items":
        stageCollectionItems(requireConnection(), request.input);
        return undefined;
      case "stage-seal-entries":
        return stageSealEntries(requireConnection(), request.input);
      case "append-content-chunks":
        appendContentChunks(requireConnection(), request.input);
        // SQLite has synchronously consumed these immutable buffers. Return
        // their ownership to the producer so a bounded pool can reuse them.
        return request.input.chunks.map((chunk) => chunk.bytes);
      case "seal-run":
        return sealRun(requireConnection(), request.input);
      case "publish-run-seal":
        publishRunSeal(requireConnection(), request.input);
        return undefined;
      case "read-sealed-run-summary":
        return readSealedRunSummary(requireConnection(), request.runId);
      case "list-sealed-run-summaries":
        return listSealedRunSummaries(requireConnection(), request.afterRunId, request.pageSize);
      case "read-collection-item-page":
        return readCollectionItemPage(
          requireConnection(),
          request.attachmentId,
          request.afterOrdinal,
          request.pageSize,
        );
      case "read-sealed-run-document":
        return readSealedRunDocument(requireConnection(), request.runId);
      case "read-sealed-run-core":
        return readSealedRunCore(requireConnection(), request.runId);
      case "read-record-core":
        return readRecordCore(requireConnection());
      case "read-content-chunk-page":
        return readContentChunkPage(requireConnection(), request.contentId, request.afterOrdinal, request.pageSize);
      case "validate":
        validateExactSchema(requireConnection());
        return verifyAllSealedRuns(requireConnection());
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
