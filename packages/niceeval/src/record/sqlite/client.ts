import { Worker } from "node:worker_threads";
import { createRequire } from "node:module";
import { SqliteRecordError } from "./errors.ts";
import { RunStorageError } from "../../run/storage/errors.ts";
import type {
  StageContentBatchInput,
  AppendContentChunksInput,
  AppendRunSourcesInput,
  AdmitAttachmentInput,
  AdmitAttemptInput,
  AdmitContentInput,
  AdmitGradingInput,
  DiscardAttemptInput,
  DiscardGradingInput,
  FinalizeAttachmentInput,
  SealAttemptInput,
  SealedClosure,
  SealGradingInput,
  StageAttachmentReferencesInput,
  StageCollectionItemsInput,
} from "./types.ts";
import {
  isStorageWorkerResponse,
  decodeStorageWorkerFailure,
  type CaseCoordinationCommand,
  type InvocationCommand,
  type RegistryCommand,
  type RunCommand,
  type StorageWorkerRequest,
  type StorageWorkerResult,
} from "./worker-protocol.ts";
import type { AdmissionInput } from "../../coordination/platform/node-record-admission-protocol.ts";
import { recordSqlitePath } from "./project-store.ts";

export interface StorageWorkerClient {
  readonly appendRunSources: (input: AppendRunSourcesInput) => Promise<void>;
  readonly admitAttempt: (input: AdmitAttemptInput) => Promise<void>;
  readonly discardAttempt: (input: DiscardAttemptInput) => Promise<void>;
  /** Freezes staged content and returns the digest its publication must name. Nothing becomes readable. */
  readonly sealAttempt: (input: SealAttemptInput) => Promise<SealedClosure>;
  readonly admitGrading: (input: AdmitGradingInput) => Promise<void>;
  readonly discardGrading: (input: DiscardGradingInput) => Promise<void>;
  readonly sealGrading: (input: SealGradingInput) => Promise<SealedClosure>;
  readonly finalizeAttachment: (input: FinalizeAttachmentInput) => Promise<void>;
  readonly admitAttachment: (input: AdmitAttachmentInput) => Promise<void>;
  readonly stageContentBatch: (input: StageContentBatchInput) => Promise<void>;
  readonly admitContent: (input: AdmitContentInput) => Promise<void>;
  readonly stageAttachmentReferences: (input: StageAttachmentReferencesInput) => Promise<void>;
  readonly stageCollectionItems: (input: StageCollectionItemsInput) => Promise<void>;
  /** Returns the exact transferred backing stores after SQLite has consumed them. */
  readonly appendContentChunks: (input: AppendContentChunksInput) => Promise<readonly Uint8Array[]>;
  readonly registry: <A extends StorageWorkerResult>(command: RegistryCommand, deadlineEpochMs: number) => Promise<A>;
  readonly caseCoordination: <A extends StorageWorkerResult>(command: CaseCoordinationCommand) => Promise<A>;
  readonly invocation: <A extends StorageWorkerResult>(command: InvocationCommand) => Promise<A>;
  readonly run: <A extends StorageWorkerResult>(command: RunCommand) => Promise<A>;
  readonly admission: <A extends StorageWorkerResult>(command: AdmissionInput) => Promise<A>;
  /** Runs that came from the archives because opening created the store. */
  readonly loadedRuns: number;
  readonly closed: boolean;
  readonly close: () => Promise<void>;
}

type RequestWithoutId = StorageWorkerRequest extends infer Request
  ? Request extends StorageWorkerRequest
    ? Omit<Request, "id">
    : never
  : never;

function ownedArrayBuffer(value: Uint8Array): ArrayBuffer | undefined {
  return value.buffer instanceof ArrayBuffer && value.byteOffset === 0 && value.byteLength === value.buffer.byteLength
    ? value.buffer
    : undefined;
}

/** Buffers listed here are immutable command payloads whose ownership ends at postMessage. */
function requestTransferList(message: RequestWithoutId): readonly ArrayBuffer[] {
  const buffers: ArrayBuffer[] = [];
  const add = (value: Uint8Array): void => {
    const buffer = ownedArrayBuffer(value);
    if (buffer !== undefined && !buffers.includes(buffer)) buffers.push(buffer);
  };
  if (message.operation === "stage-content-batch") {
    for (const command of message.input.commands) {
      if (command.kind === "append") for (const chunk of command.chunks) add(chunk.bytes);
    }
  } else if (message.operation === "append-content-chunks") {
    for (const chunk of message.input.chunks) add(chunk.bytes);
  } else if (message.operation === "stage-collection-items") {
    for (const item of message.input.items) add(item.canonicalBytes);
  } else if (message.operation === "stage-attachment-references") {
    for (const reference of message.input.references) add(reference.canonicalBytes);
  }
  return buffers;
}

/** Messages such as `run` carry many commands, and only the command tells what failed. */
const operationName = (message: RequestWithoutId): string =>
  "command" in message && "_tag" in message.command ? message.command._tag : message.operation;

function storageWorkerFailure(operation: string, cause: unknown): SqliteRecordError | RunStorageError {
  if (cause instanceof RunStorageError) cause.operation ??= operation;
  if (cause instanceof SqliteRecordError || cause instanceof RunStorageError) return cause;
  const code: unknown = cause instanceof Error ? Reflect.get(cause, "code") : undefined;
  const detail =
    cause instanceof Error
      ? `${cause.name}${typeof code === "string" ? ` [${code}]` : ""}: ${cause.message}`
      : typeof cause === "string"
        ? cause
        : `non-Error failure (${typeof cause})`;
  return new SqliteRecordError("record-sqlite-error", operation, `Record storage worker failed: ${detail}`, { cause });
}

export async function makeStorageWorkerClient(
  recordStorageRoot: string,
  busyTimeoutMs = 5_000,
  databasePath = recordSqlitePath(recordStorageRoot),
  initializationSignal?: AbortSignal,
): Promise<StorageWorkerClient> {
  initializationSignal?.throwIfAborted();
  const extension = import.meta.url.endsWith(".ts") ? "ts" : "js";
  const worker = new Worker(new URL(`./storage-worker.${extension}`, import.meta.url), {
    execArgv:
      extension === "ts"
        ? ["--import", createRequire(import.meta.url).resolve("tsx")]
        : process.execArgv.filter(
            (argument) =>
              !argument.startsWith("--input-type") &&
              argument !== "--expose-gc" &&
              !argument.startsWith("--max-old-space-size") &&
              !argument.startsWith("--max_old_space_size") &&
              !argument.startsWith("--max-semi-space-size") &&
              !argument.startsWith("--max_semi_space_size"),
          ),
  });
  let nextId = 1;
  let closed = false;
  let terminalFailure: unknown;
  let termination: Promise<number> | undefined;
  let closing: Promise<void> | undefined;
  const pending = new Map<
    number,
    { readonly resolve: (value: StorageWorkerResult) => void; readonly reject: (cause: unknown) => void }
  >();

  const rejectAll = (cause: unknown): void => {
    for (const request of pending.values()) request.reject(cause);
    pending.clear();
  };
  const terminate = (): Promise<number> => (termination ??= worker.terminate());
  const fail = (cause: unknown): void => {
    if (closed) return;
    closed = true;
    terminalFailure = cause;
    rejectAll(cause);
    void terminate().catch(() => undefined);
  };
  const protocolFailure = (value: unknown): SqliteRecordError =>
    new SqliteRecordError(
      "record-sqlite-error",
      "worker-protocol",
      "Record storage worker returned an invalid response",
      { cause: value },
    );

  worker.on("message", (value: unknown) => {
    if (!isStorageWorkerResponse(value)) {
      fail(protocolFailure(value));
      return;
    }
    const request = pending.get(value.id);
    if (request === undefined) {
      fail(protocolFailure(value));
      return;
    }
    pending.delete(value.id);
    if (value.state === "success") {
      request.resolve(value.result);
      return;
    }
    request.reject(decodeStorageWorkerFailure(value.error));
  });
  worker.on("error", fail);
  worker.on("exit", (code) => {
    if (!closed) fail(new Error(`Record storage worker exited unexpectedly with code ${code}`));
  });

  const request = <Result extends StorageWorkerResult>(message: RequestWithoutId): Promise<Result> => {
    if (closed)
      return Promise.reject(
        storageWorkerFailure(operationName(message), terminalFailure ?? new Error("Record storage worker is closed")),
      );
    const id = nextId++;
    return new Promise<Result>((resolve, reject) => {
      pending.set(id, {
        resolve: (value) => resolve(value as Result),
        reject: (cause) => reject(storageWorkerFailure(operationName(message), cause)),
      });
      try {
        worker.postMessage({ ...message, id }, requestTransferList(message));
      } catch (cause) {
        pending.delete(id);
        reject(storageWorkerFailure(operationName(message), cause));
      }
    });
  };

  let loadedRuns: number;
  const abortInitialization = () => fail(initializationSignal?.reason);
  initializationSignal?.addEventListener("abort", abortInitialization, { once: true });
  try {
    initializationSignal?.throwIfAborted();
    loadedRuns = await request<number>({ operation: "initialize", databasePath, busyTimeoutMs });
    initializationSignal?.throwIfAborted();
    if (closed) throw new Error("Record storage worker closed during initialization");
  } catch (cause) {
    fail(cause);
    await terminate().catch(() => undefined);
    throw cause;
  } finally {
    initializationSignal?.removeEventListener("abort", abortInitialization);
  }
  return {
    loadedRuns,
    admitAttempt: async (input: AdmitAttemptInput) => {
      await request<undefined>({ operation: "admit-attempt", input });
    },
    discardAttempt: async (input: DiscardAttemptInput) => {
      await request<undefined>({ operation: "discard-attempt", input });
    },
    sealAttempt: (input: SealAttemptInput) => request<SealedClosure>({ operation: "seal-attempt", input }),
    admitGrading: async (input: AdmitGradingInput) => {
      await request<undefined>({ operation: "admit-grading", input });
    },
    discardGrading: async (input: DiscardGradingInput) => {
      await request<undefined>({ operation: "discard-grading", input });
    },
    sealGrading: (input: SealGradingInput) => request<SealedClosure>({ operation: "seal-grading", input }),
    finalizeAttachment: async (input: FinalizeAttachmentInput) => {
      await request<undefined>({ operation: "finalize-attachment", input });
    },
    appendRunSources: async (input: AppendRunSourcesInput) => {
      await request<undefined>({ operation: "append-run-sources", input });
    },
    admitAttachment: async (input: AdmitAttachmentInput) => {
      await request<undefined>({ operation: "admit-attachment", input });
    },
    stageContentBatch: async (input: StageContentBatchInput) => {
      await request<undefined>({ operation: "stage-content-batch", input });
    },
    admitContent: async (input: AdmitContentInput) => {
      await request<undefined>({ operation: "admit-content", input });
    },
    stageAttachmentReferences: async (input: StageAttachmentReferencesInput) => {
      await request<undefined>({ operation: "stage-attachment-references", input });
    },
    stageCollectionItems: async (input: StageCollectionItemsInput) => {
      await request<undefined>({ operation: "stage-collection-items", input });
    },
    appendContentChunks: (input: AppendContentChunksInput) =>
      request<readonly Uint8Array[]>({ operation: "append-content-chunks", input }),
    registry: <A extends StorageWorkerResult>(command: RegistryCommand, deadlineEpochMs: number) =>
      request<A>({ operation: "registry", command, deadlineEpochMs }),
    caseCoordination: <A extends StorageWorkerResult>(command: CaseCoordinationCommand) =>
      request<A>({ operation: "case-coordination", command }),
    invocation: <A extends StorageWorkerResult>(command: InvocationCommand) =>
      request<A>({ operation: "invocation", command }),
    run: <A extends StorageWorkerResult>(command: RunCommand) => request<A>({ operation: "run", command }),
    admission: <A extends StorageWorkerResult>(command: AdmissionInput) =>
      request<A>({ operation: "admission", command }),
    get closed() {
      return closed;
    },
    close: () =>
      (closing ??= (async () => {
        if (closed) {
          await terminate();
          return;
        }
        try {
          await request<undefined>({ operation: "close" });
        } finally {
          closed = true;
          rejectAll(new Error("Record storage worker is closed"));
          await terminate();
        }
      })()),
  };
}
