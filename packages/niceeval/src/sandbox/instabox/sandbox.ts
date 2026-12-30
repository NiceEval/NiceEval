import { sandboxCreationMetadata } from "../cloud-lifetime.ts";
import { buildSandboxInstanceName } from "../remote-snapshot/naming.ts";
import { Effect, Schema } from "effect";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { openAsBlob } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { constants } from "node:os";
import { StringDecoder } from "node:string_decoder";
import type { DiagnosticInput } from "../../types.ts";
import {
  noSandboxBackendCapabilities,
  providerBoundaryEffect,
  supportedBackendCapability,
  type SandboxProviderBackend,
} from "../backend.ts";
import { linuxStraceWorkspaceAccessCollectorFactory } from "../../workspace-access/linux-strace-collector.ts";
import { commandLimit, SandboxCommandTimeoutError } from "../deadline.ts";
import { registerSandboxContent, registeredSandboxContentSnapshotOf } from "../content.ts";
import { shellQuote } from "../shell.ts";
import { successfulCommandResult } from "../operations.ts";
import { retireCommandInstance } from "../background-command.ts";
import { directoryArchive, expandDirectory, extractDirectory, type DirectorySnapshot } from "./archive.ts";
import { resolveLocalPath, resolveSandboxPath } from "../paths.ts";
import type {
  CommandOptions,
  CommandResult,
  ManagedProcessStart,
  ManagedProcess,
  SandboxOperations,
} from "../types.ts";
import type { InstaboxProviderPlan } from "../instabox.ts";
import {
  type InstaboxApi,
  InstaboxApiError,
  instaboxRequestError,
  type InstaboxRequestError,
  Machine,
  Operation,
  SSHToken,
} from "./api.ts";
import { startInstaboxProcess } from "./process.ts";
import {
  INSTABOX_MACHINE_DELETE_TIMEOUT_MS,
  INSTABOX_PROVISION_RETRY_DELAY_LIMIT_MS,
  InstaboxPreparationError,
  instaboxRetryDelayMs,
  isRetryableInstaboxReadError,
  preparationFailure,
  preparationRequest,
  provisionKind,
  serviceRetryKind,
} from "./provisioning.ts";
import { InstaboxConnection, InstaboxLaunchAbortedError } from "./connection.ts";

function recoveryForRequest(cause: InstaboxRequestError): "not-found" | "operation-conflict" | "other" {
  switch (cause._tag) {
    case "InstaboxApiError": {
      const reason = cause.reason;
      switch (reason._tag) {
        case "NotFound":
          return "not-found";
        case "OperationConflict":
          return "operation-conflict";
        case "RequestRejected":
        case "ServiceUnavailable":
          return "other";
        default:
          return reason satisfies never;
      }
    }
    case "InstaboxProtocolError":
    case "InstaboxTransportError":
      return "other";
    default:
      return cause satisfies never;
  }
}

const FileWritten = Schema.Struct({ size: Schema.Number, sha256: Schema.String });

export class InstaboxBackend implements SandboxProviderBackend {
  readonly workdir = "/data/home/workspace";
  readonly otlpHost = null;
  readonly capabilities = {
    ...noSandboxBackendCapabilities,
    rootCommands: supportedBackendCapability(true as const),
    managedProcess: supportedBackendCapability((input: ManagedProcessStart) => this.startProcess(input)),
    workspaceAccess: supportedBackendCapability(linuxStraceWorkspaceAccessCollectorFactory),
  };
  private token: SSHToken | undefined;
  private stopped = false;
  private stopping: Promise<void> | undefined;
  private connection: InstaboxConnection | undefined;
  private retirementCause: Error | undefined;
  private readonly deleteKey = randomUUID();

  private readonly api: InstaboxApi;
  private readonly options: InstaboxProviderPlan & { readonly lifetimeMs: number };
  private readonly operation: Operation;
  private readonly deadlineAt: number | undefined;
  private readonly diagnostic: (input: DiagnosticInput) => void;
  private constructor(
    api: InstaboxApi,
    options: InstaboxProviderPlan & { readonly lifetimeMs: number },
    operation: Operation,
    deadlineAt?: number,
    diagnostic: (input: DiagnosticInput) => void = () => {},
  ) {
    this.api = api;
    this.options = options;
    this.operation = operation;
    this.deadlineAt = deadlineAt;
    this.diagnostic = diagnostic;
  }

  get nativeInstanceId(): string {
    return this.instanceName;
  }
  private instanceName = "";
  get sandboxId(): string {
    return this.operation.machineId;
  }
  private get path(): string {
    return `/machines/${encodeURIComponent(this.sandboxId)}`;
  }

  static async create(
    api: InstaboxApi,
    options: InstaboxProviderPlan & { readonly lifetimeMs: number },
    allocation: { readonly failFast: boolean; readonly deadlineAt: number; readonly signal: AbortSignal },
    deadlineAt?: number,
    runId?: string,
    diagnostic?: (input: DiagnosticInput) => void,
    creationLabels?: Readonly<Record<string, string>>,
    naming?: {
      readonly projectName?: string | undefined;
      readonly evalId?: string | undefined;
      readonly purpose: "attempt" | "staging" | "run-only";
    },
  ): Promise<InstaboxBackend> {
    const idempotencyKey = randomUUID();
    const machineName =
      naming === undefined ? `niceeval-${idempotencyKey}` : buildSandboxInstanceName({ idempotencyKey, ...naming });
    const body = JSON.stringify({
      ...(options.source._tag === "Snapshot" ? { snapshotId: options.source.id } : { templateId: options.source.id }),
      ...(allocation.failFast ? { failFast: true } : {}),
      name: machineName,
      ...options.resources,
      deleteAfterSeconds: Math.ceil(options.lifetimeMs / 1000),
      autoSuspendAfterSeconds: 0,
      maxRunMinutes: -1,
      vault: false,
      secrets: [],
      metadata: { ...sandboxCreationMetadata(runId), ...creationLabels, "niceeval.provision": idempotencyKey },
    });
    const request = () => {
      const remaining = allocation.deadlineAt - Date.now();
      if (allocation.signal.aborted || remaining <= 0)
        throw new InstaboxPreparationError("allocation", {
          code: allocation.signal.aborted ? "request-cancelled" : "request-timeout",
        });
      return api.json(Operation, "/machines", {
        method: "POST",
        headers: { "Idempotency-Key": idempotencyKey },
        body,
        timeoutMs: Math.min(30_000, remaining),
      });
    };
    let operation: Operation;
    try {
      operation = await request();
    } catch (cause) {
      if (cause instanceof InstaboxPreparationError) throw cause;
      const kind = provisionKind(cause);
      if (cause instanceof InstaboxApiError) {
        if (cause.status < 500 || cause.detail.retryable === false) throw preparationFailure("allocation", cause, kind);
        // failFast capacity rejections leave no Machine, operation, or idempotency record.
        if (allocation.failFast && cause.status === 503 && cause.code === "no_capacity")
          throw preparationFailure("allocation", cause, "rejected");
      }
      if (kind === "rejected") throw preparationFailure("allocation", cause, kind);
      // Replay only the same allocation identity, never allocate a second machine.
      const unreconciled = (retryCause: unknown) => {
        const failure = preparationFailure(
          "allocation",
          retryCause instanceof InstaboxApiError ? retryCause : cause,
          "unknown",
        );
        return new InstaboxPreparationError("allocation", {
          ...failure.detail,
          message: [
            failure.detail.message,
            "Acceptance could not be reconciled. The declared deletion deadline bounds any allocated Machine.",
          ]
            .filter((part) => part !== undefined)
            .join(" "),
        });
      };
      const wait = cause instanceof InstaboxApiError ? instaboxRetryDelayMs(cause.detail) : 0;
      if (
        allocation.signal.aborted ||
        wait > INSTABOX_PROVISION_RETRY_DELAY_LIMIT_MS ||
        Date.now() + wait >= allocation.deadlineAt
      )
        throw unreconciled(cause);
      try {
        if (wait > 0) await delay(wait, undefined, { signal: allocation.signal });
        if (allocation.signal.aborted || Date.now() >= allocation.deadlineAt) throw unreconciled(cause);
        operation = await request();
      } catch (retryCause) {
        throw unreconciled(retryCause);
      }
    }
    const backend = new InstaboxBackend(api, options, operation, deadlineAt, diagnostic);
    backend.instanceName = machineName;
    return backend;
  }

  initialize() {
    return Effect.gen({ self: this }, function* () {
      let current = this.operation;
      while (current.state === "queued" || current.state === "running") {
        current = yield* preparationRequest("startup wait", (signal) =>
          this.api.json(Operation, `/operations/${encodeURIComponent(this.operation.id)}?wait=25s`, { signal }),
        );
        if (current.id !== this.operation.id || current.machineId !== this.sandboxId)
          return yield* Effect.fail(new InstaboxPreparationError("startup wait", { code: "operation-mismatch" }));
      }
      if (current.state !== "succeeded") {
        const detail = this.api.errorDetail(current.error);
        return yield* Effect.fail(
          new InstaboxPreparationError(
            "startup wait",
            { code: "operation-failed", ...detail },
            serviceRetryKind(detail),
          ),
        );
      }
      const machine = yield* preparationRequest("readiness", (signal) => this.api.json(Machine, this.path, { signal }));
      if (machine.id !== this.sandboxId)
        return yield* Effect.fail(new InstaboxPreparationError("readiness", { code: "machine-mismatch" }));
      if (machine.state !== "running" || !machine.runtime.ready) {
        const detail = this.api.errorDetail(machine.lastError);
        const code = detail.code ?? (machine.runtime.hostUnreachable ? "host_unavailable" : "runtime_not_ready");
        const failure = { ...detail, code };
        return yield* Effect.fail(new InstaboxPreparationError("readiness", failure, serviceRetryKind(failure)));
      }
      const requestToken = (signal: AbortSignal) =>
        this.api.json(SSHToken, `${this.path}/ssh-tokens`, {
          method: "POST",
          body: JSON.stringify({ name: "niceeval-attempt", ttlSeconds: Math.ceil(this.options.lifetimeMs / 1000) }),
          signal,
        });
      this.token = yield* preparationRequest("SSH grant", requestToken);
      if (this.token.machineId !== this.sandboxId)
        return yield* Effect.fail(new InstaboxPreparationError("SSH grant", { code: "machine-mismatch" }));
      this.connection = new InstaboxConnection(this.token, requestToken);
      const probe = yield* providerBoundaryEffect((signal) =>
        this.runShell(
          'test "$(uname -sm)" = "Linux x86_64" && getconf GNU_LIBC_VERSION && test "$(id -u)" != 0 && sudo -n true && git --version && mkdir -p /data/home/workspace',
          { cwd: "/data/home", signal },
        ),
      ).pipe(Effect.mapError(() => new InstaboxPreparationError("probe", { code: "probe-failed" })));
      if (probe.exitCode !== 0)
        return yield* Effect.fail(
          new InstaboxPreparationError("probe", {
            code: "probe-failed",
            message: `Workspace requirements check exited with code ${probe.exitCode}. Expected Linux x64 GNU, Bash, Git, and a non-root user with passwordless sudo.`,
          }),
        );
    });
  }

  private async startProcess(
    input: ManagedProcessStart,
    root = false,
    launchSignal?: AbortSignal,
  ): Promise<ManagedProcess> {
    this.assertAvailable();
    if (this.stopped || this.stopping || this.token === undefined || this.connection === undefined)
      throw new Error("Instabox Machine is not available");
    return startInstaboxProcess({
      token: this.token,
      process: { ...input, cwd: resolveSandboxPath(this.workdir, input.cwd) },
      pathPrepend: this.options.pathPrepend,
      root,
      launchSignal,
      retire: (cause) => {
        this.retirementCause ??= cause;
        return this.stop();
      },
      connection: this.connection,
      diagnostic: this.diagnostic,
    });
  }

  async runCommand(
    command: string,
    args: readonly string[] = [],
    options: CommandOptions = {},
  ): Promise<CommandResult> {
    this.assertAvailable();
    if (options.user !== undefined && options.user !== "root")
      throw new Error("Instabox supports only the snapshot login user or an explicit root override");
    options.signal?.throwIfAborted();
    const limit = commandLimit(options, {
      // Instabox has no provider command timeout separate from the Attempt deadline.
      commandTimeoutMs: undefined,
      deadlineAt: this.deadlineAt,
    });
    const timeout =
      limit.timeoutMs === undefined ? undefined : AbortSignal.timeout(Math.max(1, Math.ceil(limit.timeoutMs)));
    const signal = AbortSignal.any([...(options.signal ? [options.signal] : []), ...(timeout ? [timeout] : [])]);
    let rejectCancellation!: (cause: unknown) => void;
    const cancelled = new Promise<never>((_resolve, reject) => {
      rejectCancellation = reject;
    });
    void cancelled.catch(() => undefined);
    const owned = this.startProcess(
      { argv: [command, ...args], cwd: options.cwd, env: options.env },
      options.user === "root",
      signal,
    );
    const cancel = () => {
      const cause = timeout?.aborted
        ? new SandboxCommandTimeoutError("Instabox command timed out", limit.timeoutMs!, limit.explicit)
        : (options.signal?.reason ?? new DOMException("Instabox command cancelled", "AbortError"));
      void owned
        .then((process) => process.terminate())
        .then(
          () => rejectCancellation(cause),
          (error) => {
            if (error instanceof InstaboxLaunchAbortedError) {
              rejectCancellation(cause);
              return;
            }
            return retireCommandInstance(options.signal, () => this.stop()).then(
              () => rejectCancellation(cause),
              rejectCancellation,
            );
          },
        );
    };
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();
    const execute = async (): Promise<CommandResult> => {
      const process = await owned;
      await process.closeStdin();
      const stdoutDecoder = new StringDecoder("utf8"),
        stderrDecoder = new StringDecoder("utf8");
      let stdout = "",
        stderr = "";
      for await (const chunk of process.output) {
        if (chunk._tag === "Stdout") {
          const text = stdoutDecoder.write(Buffer.from(chunk.bytes));
          stdout += text;
          if (text) await options.onStdout?.(text);
        } else {
          const text = stderrDecoder.write(Buffer.from(chunk.bytes));
          stderr += text;
          if (text) await options.onStderr?.(text);
        }
      }
      const outTail = stdoutDecoder.end(),
        errTail = stderrDecoder.end();
      stdout += outTail;
      stderr += errTail;
      if (outTail) await options.onStdout?.(outTail);
      if (errTail) await options.onStderr?.(errTail);
      const result = await process.wait();
      const exitCode =
        result.exitCode ??
        (result.signal && result.signal in constants.signals
          ? 128 + constants.signals[result.signal as keyof typeof constants.signals]
          : undefined);
      if (exitCode === undefined) throw new Error("Instabox command exited without a numeric status or known signal");
      return { stdout, stderr, exitCode };
    };
    try {
      const result = await Promise.race([execute(), cancelled]);
      if (signal.aborted) return await cancelled;
      return result;
    } catch (cause) {
      if (signal.aborted) return await cancelled;
      try {
        await retireCommandInstance(options.signal, () => this.stop());
      } catch (cleanup) {
        const reason = this.retirementCause ?? cause;
        throw new AggregateError(
          [cause, cleanup],
          `${reason instanceof Error ? reason.message : String(reason)}; Machine cleanup failed`,
        );
      }
      throw cause;
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  }

  runShell(script: string, options?: CommandOptions): Promise<CommandResult> {
    return this.runCommand("bash", ["-c", script], options);
  }
  private assertAvailable(): void {
    if (this.retirementCause) throw this.retirementCause;
    if (this.stopped || this.stopping) throw new Error("Instabox Machine is not available");
  }
  private async fileRequest(...args: Parameters<InstaboxApi["request"]>): Promise<Response> {
    this.assertAvailable();
    try {
      return await this.api.request(...args);
    } catch (cause) {
      throw this.retirementCause ?? cause;
    }
  }
  /**
   * The service replaces the file only after every byte arrived and answers with
   * what it wrote. A timed-out write may still land later and replace newer
   * content, so only a path written once in its lifetime may ask for more than
   * one attempt.
   */
  private async putFile(path: string, body: Buffer | Blob, size: number, attempts = 1): Promise<void> {
    const target = `${this.path}/files?parents=true&path=${encodeURIComponent(resolveSandboxPath(this.workdir, path))}`;
    const timeoutMs = Math.max(attempts > 1 ? 30_000 : 60_000, Math.ceil(size / (64 * 1024)) * 1000);
    for (let attempt = 1; ; attempt++) {
      this.assertAvailable();
      try {
        const written = await this.api.json(FileWritten, target, {
          method: "PUT",
          headers: { "Content-Type": "application/octet-stream" },
          body: body as BodyInit,
          timeoutMs,
        });
        const sha256 = Buffer.isBuffer(body) ? createHash("sha256").update(body).digest("hex") : written.sha256;
        if (written.size !== size || written.sha256 !== sha256)
          throw new Error(`Instabox stored ${written.size} of ${size} uploaded bytes or changed their content`);
        return;
      } catch (cause) {
        if (this.retirementCause) throw this.retirementCause;
        // The shared Sandbox IO retry covers every other transient failure.
        if (attempt >= attempts || !(cause instanceof Error && cause.name === "TimeoutError")) throw cause;
      }
    }
  }
  async readBytes(path: string): Promise<Uint8Array> {
    const response = await this.fileRequest(
      `${this.path}/files/content?path=${encodeURIComponent(resolveSandboxPath(this.workdir, path))}`,
      {
        timeoutMs: 120_000,
      },
    );
    return new Uint8Array(await response.arrayBuffer());
  }
  async readText(path: string): Promise<string> {
    return Buffer.from(await this.readBytes(path)).toString("utf8");
  }
  async writeBytes(path: string, bytes: Uint8Array): Promise<void> {
    await this.putFile(path, Buffer.from(bytes), bytes.byteLength);
  }
  writeText(path: string, text: string): Promise<void> {
    return this.writeBytes(path, Buffer.from(text));
  }
  async pathExists(path: string): Promise<boolean> {
    try {
      const response = await this.fileRequest(
        `${this.path}/files?path=${encodeURIComponent(resolveSandboxPath(this.workdir, path))}`,
      );
      await response.arrayBuffer();
      return true;
    } catch (cause) {
      const failure = instaboxRequestError(cause);
      if (recoveryForRequest(failure) === "not-found") {
        // Distinguish an absent file from a deleted Machine.
        this.assertAvailable();
        try {
          await this.api.json(Machine, this.path);
        } catch (error) {
          throw this.retirementCause ?? error;
        }
        return false;
      }
      throw failure;
    }
  }
  async uploadFile(source: string | URL, target: string): Promise<void> {
    this.assertAvailable();
    const body = await openAsBlob(resolveLocalPath(undefined, source));
    await this.putFile(target, body, body.size);
  }
  async uploadDirectory(
    source: string | URL,
    target?: string,
    options: { readonly ignore?: readonly string[] } = {},
  ): Promise<void> {
    this.assertAvailable();
    const snapshot = registeredSandboxContentSnapshotOf(
      registerSandboxContent(resolveLocalPath(undefined, source), import.meta.url),
    );
    if (snapshot.kind !== "directory") throw new Error("uploadDirectory requires a directory");
    const ignored = new Set(options.ignore ?? []);
    await this.uploadContentDirectory(
      {
        ...snapshot,
        entries: snapshot.entries.filter((entry) => !entry.path.split("/").some((part) => ignored.has(part))),
      },
      resolveSandboxPath(this.workdir, target),
      {
        runCommand: (async (command: string, args?: readonly string[], opts?: CommandOptions) => {
          const result = await this.runCommand(command, args, opts);
          return opts?.allowNonZero === true ? result : successfulCommandResult(result, opts?.sensitiveValues);
        }) as SandboxOperations["runCommand"],
      },
    );
  }
  async uploadContentDirectory(
    snapshot: DirectorySnapshot,
    targetPath: string,
    commands: Pick<SandboxOperations, "runCommand">,
  ): Promise<void> {
    this.assertAvailable();
    const id = randomUUID();
    const target = resolveSandboxPath(this.workdir, targetPath).replace(/\/+$/, "");
    if (!target) throw new Error("Cannot replace the filesystem root with a directory archive");
    const archive = `/tmp/niceeval-upload-${id}.tar`;
    const bytes = await directoryArchive(snapshot);
    await this.putFile(archive, Buffer.from(bytes), bytes.byteLength, 3);
    const config = Buffer.from(
      JSON.stringify({
        target,
        archive,
        id,
        entries: snapshot.entries.map((entry) => ({ path: entry.path, kind: entry.kind })),
      }),
    ).toString("base64");
    await commands.runCommand("node", ["-e", expandDirectory, config], { cwd: "/tmp" });
  }
  async downloadFile(source: string, target: string | URL): Promise<void> {
    this.assertAvailable();
    const destination = resolveLocalPath(undefined, target);
    await mkdir(dirname(destination), { recursive: true });
    await writeFile(destination, await this.readBytes(source));
  }
  async downloadDirectory(
    source: string,
    target: string | URL,
    options: { readonly ignore?: readonly string[] } = {},
  ): Promise<void> {
    const remoteDir = resolveSandboxPath(this.workdir, source);
    // The archive is Machine-owned temporary data, reclaimed with its Scope.
    const archive = `/tmp/niceeval-download-${randomUUID()}.tar`;
    const result = await this.runShell(
      `tar --hard-dereference -cpf ${shellQuote(archive)} -C ${shellQuote(remoteDir)} .`,
    );
    successfulCommandResult(result);
    await extractDirectory(await this.readBytes(archive), resolveLocalPath(undefined, target), options.ignore ?? []);
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    if (this.stopping) return this.stopping;
    const pending = this.deleteMachine();
    this.stopping = pending;
    try {
      await pending;
      this.stopped = true;
    } finally {
      if (this.stopping === pending) this.stopping = undefined;
    }
  }

  private async deleteMachine(): Promise<void> {
    // Cloud teardown has its own budget, independent of the Attempt's deadline
    // and cancellation. A DELETE acknowledgment is not confirmation of deletion.
    const started = performance.now();
    const signal = AbortSignal.timeout(INSTABOX_MACHINE_DELETE_TIMEOUT_MS);
    let operation: Operation | undefined;
    let deletionAccepted = false;
    let machineState = "unknown";
    let operationState = "unknown";
    let operationId = "unknown";
    let shouldDelete = true;
    const retryTransient = async <Value>(run: () => Promise<Value>): Promise<Value> => {
      for (let attempt = 0; ; attempt++) {
        try {
          return await run();
        } catch (cause) {
          const failure = instaboxRequestError(cause);
          if (signal.aborted || attempt + 1 >= 3 || !isRetryableInstaboxReadError(failure)) {
            throw failure;
          }
          await delay(250 * 2 ** attempt, undefined, { signal });
        }
      }
    };
    try {
      while (true) {
        signal.throwIfAborted();
        if (shouldDelete) {
          try {
            operation = await retryTransient(() =>
              this.api.json(Operation, this.path, {
                method: "DELETE",
                signal,
                headers: { "Idempotency-Key": this.deleteKey, "X-Confirm-Delete": this.sandboxId },
              }),
            );
            deletionAccepted = true;
            operationId = operation.id;
            operationState = operation.state;
          } catch (cause) {
            const failure = instaboxRequestError(cause);
            switch (recoveryForRequest(failure)) {
              case "not-found":
                return;
              case "other":
                throw failure;
              case "operation-conflict":
                operationState = "operation-conflict";
                break;
            }
          }
          shouldDelete = false;
        }

        let machine: typeof Machine.Type;
        try {
          machine = await retryTransient(() => this.api.json(Machine, this.path, { signal }));
        } catch (cause) {
          const failure = instaboxRequestError(cause);
          if (recoveryForRequest(failure) === "not-found") return;
          throw failure;
        }
        machineState = machine.state;
        if (!deletionAccepted && !operation && machine.operationId !== null) {
          // A conflict can belong to an earlier create/start operation. Its
          // success alone must never be mistaken for successful deletion.
          operationId = machine.operationId;
          try {
            const conflictOperationId = machine.operationId;
            operation = await retryTransient(() =>
              this.api.json(Operation, `/operations/${encodeURIComponent(conflictOperationId)}`, {
                signal,
              }),
            );
            operationState = operation.state;
          } catch (cause) {
            const failure = instaboxRequestError(cause);
            if (recoveryForRequest(failure) !== "not-found") throw failure;
            operationState = "not-found";
          }
        }
        if (operation) {
          if (operation.state === "queued" || operation.state === "running") {
            try {
              const pendingOperationId = operation.id;
              operation = await retryTransient(() =>
                this.api.json(Operation, `/operations/${encodeURIComponent(pendingOperationId)}?wait=1s`, {
                  signal,
                }),
              );
              operationState = operation.state;
            } catch (cause) {
              const failure = instaboxRequestError(cause);
              // Operation retention and Machine existence are separate facts.
              // Only a Machine 404 confirms that the resource is absent.
              if (recoveryForRequest(failure) !== "not-found") throw failure;
              operationState = "not-found";
              operation = undefined;
            }
          }
          if (operation?.state === "succeeded" && deletionAccepted) return;
          if (operation?.state === "failed" && deletionAccepted)
            throw new Error(
              `Instabox deletion operation failed (${this.api.errorDetail(operation.error).code ?? "unknown"})`,
            );
          if (operation?.state === "succeeded" || operation?.state === "failed") {
            operation = undefined;
            shouldDelete = machineState !== "deleting";
          }
        } else if (!deletionAccepted && machineState !== "deleting") {
          shouldDelete = true;
        }
        await delay(1_000, undefined, { signal });
      }
    } catch (cause) {
      const waitedMs = Math.round(performance.now() - started);
      const reason = signal.aborted ? "confirmation timed out" : "confirmation failed";
      throw new Error(
        `Instabox deletion ${reason}: machineId=${this.sandboxId}, machineState=${machineState}, operationId=${operationId}, operationState=${operationState}, waitedMs=${waitedMs}`,
        { cause: instaboxRequestError(cause) },
      );
    } finally {
      this.connection?.close();
    }
  }
}
