import { randomUUID } from "node:crypto";
import type { Client, ClientChannel } from "ssh2";
import { ManagedProcessOutput } from "../managed-process.ts";
import type { ManagedProcess, ManagedProcessExit, ManagedProcessStart } from "../types.ts";
import { shellQuote } from "../shell.ts";
import type { SSHToken } from "./api.ts";
import {
  InstaboxChannelClientClosed,
  InstaboxConnection,
  InstaboxLaunchAbortedError,
  InstaboxReconnectExhausted,
  type InstaboxChannelPermit,
} from "./connection.ts";
import { spoolReader, spoolSupervisor } from "./spool.ts";
import type { DiagnosticInput } from "../../types.ts";
import { Schema } from "effect";
import { normalizeExternalCause, type ExternalCause } from "../../shared/external-cause.ts";

const RECOVERY_ATTACH_TIMEOUT_MS = 20_000;

const decodeProcessExit = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      exitCode: Schema.NullOr(Schema.Number),
      signal: Schema.optionalKey(Schema.String),
      stdoutSize: Schema.Number,
      stderrSize: Schema.Number,
    }),
  ),
);
const decodeMissingSpool = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ reason: Schema.String })));

const decodeStdinReceipt = Schema.decodeUnknownSync(
  Schema.Struct({
    id: Schema.optionalKey(Schema.Number),
    offset: Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
    eof: Schema.Boolean,
    error: Schema.optionalKey(Schema.String),
  }),
);

export async function startInstaboxProcess(input: {
  readonly token: SSHToken;
  readonly connection: InstaboxConnection;
  readonly process: ManagedProcessStart;
  readonly pathPrepend: readonly string[];
  readonly root: boolean;
  readonly launchSignal?: AbortSignal | undefined;
  readonly retire: (cause?: Error) => Promise<void>;
  readonly diagnostic: (input: DiagnosticInput) => void;
}): Promise<ManagedProcess> {
  const output = new ManagedProcessOutput();
  const startedAt = performance.now();
  const spool = `/tmp/niceeval-process-${randomUUID()}`;
  let stdoutBytes = 0,
    stderrBytes = 0;
  const initialReconnects = input.connection.reconnectAttempts;
  let terminal = false,
    stdinClosed = false,
    stdinClosing: Promise<void> | undefined;
  let channel: ClientChannel | undefined;
  let lastAttachedClient: Client | undefined;
  // Set by the first ready frame. Until then the target may never have been launched.
  let launched = false;
  let detach: (() => void) | undefined;
  let reconnecting: Promise<void> | undefined;
  let queuedRecovery: { reason: ExternalCause; client: Client | undefined } | undefined;
  let originalReason: ExternalCause | undefined;
  let termination: Promise<void> | undefined;
  let terminationRequested = false;
  let failure: Promise<void> | undefined;
  let sequence = 0;
  let stdinOffset = 0,
    confirmedStdinOffset = 0,
    readyForInput = false;
  type Pending = {
    readonly eof: boolean;
    readonly offset: number;
    readonly bytes: Buffer;
    readonly resolve: () => void;
    readonly reject: (cause: unknown) => void;
  };
  const pending = new Map<number, Pending>();
  let resolveDone!: (exit: ManagedProcessExit) => void;
  let rejectDone!: (cause: unknown) => void;
  const done = new Promise<ManagedProcessExit>((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });
  void done.catch(() => undefined);
  const detail = (reason: unknown): string => input.connection.redact(normalizeExternalCause(reason).message);
  const counters = () => ({
    processId: spool.slice(spool.lastIndexOf("/") + 1),
    executable: input.process.argv[0],
    reconnectAttempts: input.connection.reconnectAttempts - initialReconnects,
    tokenRequests: input.connection.tokenRequests,
    elapsedMs: Math.round(performance.now() - startedAt),
    stdoutBytes,
    stderrBytes,
  });
  const closeChannel = () => {
    readyForInput = false;
    detach?.();
    detach = undefined;
    if (channel) {
      // Drain any unread bytes after detaching handlers so ssh2 emits "close"
      // as soon as sshd replies with SSH_MSG_CHANNEL_CLOSE and frees the slot.
      channel.resume();
      channel.destroy();
      channel = undefined;
    }
  };
  const rejectPending = (cause: unknown) => {
    for (const item of pending.values()) item.reject(cause);
    pending.clear();
  };
  const fail = (reason: unknown): Promise<void> =>
    (failure ??= (async () => {
      if (terminal) return;
      terminal = true;
      closeChannel();
      const stats = counters();
      let cause: Error = new Error(
        `Instabox SSH process lost its confirmed exit; retiring the Machine; processId=${stats.processId}; executable=${detail(stats.executable)}; stage=${terminationRequested ? "terminate" : "recover"}; reason=${detail(originalReason ?? reason)}; recovery=${detail(reason)}; reconnectAttempts=${stats.reconnectAttempts}; tokenRequests=${stats.tokenRequests}; elapsedMs=${stats.elapsedMs}; stdoutBytes=${stdoutBytes}; stderrBytes=${stderrBytes}`,
      );
      try {
        await input.retire(cause);
      } catch (cleanup) {
        cause = new AggregateError([cause, cleanup], `${cause.message}; Machine cleanup failed: ${detail(cleanup)}`);
      }
      output.end();
      rejectPending(cause);
      rejectDone(cause);
    })());

  const recover = (reason: unknown, client: Client | undefined): void => {
    if (terminal) return;
    const normalizedReason = normalizeExternalCause(reason);
    if (reconnecting) {
      queuedRecovery = { reason: normalizedReason, client };
      return;
    }
    originalReason ??= normalizedReason;
    const recoveryDeadline = performance.now() + 60_000;
    const initialAttempts = input.connection.reconnectAttempts;
    closeChannel();
    reconnecting = (async () => {
      let lastReason = normalizedReason;
      let failedClient = client;
      while (
        !terminal &&
        input.connection.reconnectAttempts - initialAttempts < 3 &&
        performance.now() < recoveryDeadline
      ) {
        try {
          const connected = await input.connection.reconnect(
            failedClient,
            recoveryDeadline,
            3 - (input.connection.reconnectAttempts - initialAttempts),
          );
          failedClient = connected;
          // One silent channel must not use up the time of the remaining attempts.
          const remaining = Math.max(1, recoveryDeadline - performance.now());
          await attach(Math.min(RECOVERY_ATTACH_TIMEOUT_MS, remaining), connected);
          // A short-lived target may already have exited while disconnected.
          input.diagnostic({
            code: "sandbox-transport-reconnected",
            level: "warning",
            message: `Instabox SSH transport reconnected: ${detail(originalReason)}`,
            data: { reason: detail(originalReason), ...counters() },
          });
          return;
        } catch (error) {
          lastReason = normalizeExternalCause(error);
          if (error instanceof InstaboxReconnectExhausted) break;
        }
      }
      if (!terminal) await fail(lastReason);
    })().finally(() => {
      reconnecting = undefined;
      const queued = queuedRecovery;
      queuedRecovery = undefined;
      originalReason = undefined;
      if (queued && !terminal) recover(queued.reason, queued.client);
    });
    void reconnecting.catch(fail);
  };

  const confirmStdin = (receipt: ReturnType<typeof decodeStdinReceipt>): void => {
    if (receipt.offset > stdinOffset || receipt.offset < confirmedStdinOffset) {
      if (receipt.offset < confirmedStdinOffset && !receipt.error) return;
      throw new Error("Invalid Instabox stdin receipt offset");
    }
    confirmedStdinOffset = receipt.offset;
    if (receipt.eof) stdinClosed = true;
    if (receipt.error && receipt.id !== undefined) {
      pending.get(receipt.id)?.reject(new Error(detail(receipt.error)));
      pending.delete(receipt.id);
    }
    for (const [id, item] of pending) {
      if (item.eof ? receipt.eof : item.offset + item.bytes.length <= receipt.offset) {
        pending.delete(id);
        item.resolve();
      }
    }
  };

  const send = (id: number, item: Pending): void => {
    if (!readyForInput || !channel) return;
    const current = channel;
    const offset = Math.max(item.offset, confirmedStdinOffset);
    current.write(
      JSON.stringify({
        id,
        offset,
        kind: item.eof ? "eof" : "write",
        ...(!item.eof ? { bytes: item.bytes.subarray(offset - item.offset).toString("base64") } : {}),
      }) + "\n",
      (error?: Error | null) => {
        if (error && channel === current) current.emit("error", error);
      },
    );
  };

  const sendTermination = (): void => {
    if (!readyForInput || !channel || !terminationRequested) return;
    const current = channel;
    current.write(JSON.stringify({ kind: "terminate" }) + "\n", (error?: Error | null) => {
      if (error && channel === current) current.emit("error", error);
    });
  };

  const raceLaunchAbort = async <T>(promise: Promise<T>): Promise<T> => {
    const signal = input.launchSignal;
    if (!signal) return promise;
    if (signal.aborted) throw new InstaboxLaunchAbortedError(signal.reason);
    let onAbort: (() => void) | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_resolve, reject) => {
          onAbort = () => reject(new InstaboxLaunchAbortedError(signal.reason));
          signal.addEventListener("abort", onAbort, { once: true });
        }),
      ]);
    } finally {
      if (onAbort) signal.removeEventListener("abort", onAbort);
    }
  };

  const acquirePermit = async (timeoutMs: number, connected?: Client): Promise<InstaboxChannelPermit> => {
    if (connected) {
      // Recovery reattaches an already-launched (or in-flight) process with
      // priority ahead of unlaunched commands waiting in the local queue.
      const waitSignal = AbortSignal.timeout(Math.max(1, Math.ceil(timeoutMs)));
      try {
        return await input.connection.acquireChannel(connected, { priority: true, signal: waitSignal });
      } catch (error) {
        if (error instanceof InstaboxLaunchAbortedError && waitSignal.aborted) {
          throw new Error("SSH spool attachment timed out");
        }
        throw error;
      }
    }
    for (let retries = 0; ; retries++) {
      if (terminal) throw new Error("Instabox process is already terminal");
      if (input.launchSignal?.aborted) throw new InstaboxLaunchAbortedError(input.launchSignal.reason);
      const client = await raceLaunchAbort(input.connection.get());
      lastAttachedClient = client;
      try {
        return await input.connection.acquireChannel(client, { signal: input.launchSignal });
      } catch (error) {
        // If the connection closed while this unlaunched command waited in the
        // local channel queue, follow the replacement connection instead of
        // treating local queueing as a transport fault.
        if (error instanceof InstaboxChannelClientClosed && retries < 3 && !terminal) continue;
        throw error;
      }
    }
  };

  const attach = async (timeoutMs = 30_000, connected?: Client): Promise<void> => {
    const permit = await acquirePermit(timeoutMs, connected);
    const attachedClient = permit.client;
    lastAttachedClient = attachedClient;
    if (terminal) {
      permit.release();
      throw new Error("Instabox process is already terminal");
    }
    if (!connected && input.launchSignal?.aborted) {
      permit.release();
      throw new InstaboxLaunchAbortedError(input.launchSignal.reason);
    }
    let permitBound = false;
    let rejectAttach!: (cause: unknown) => void;
    let attached = false,
      active = true;
    const fault = (reason: unknown) => {
      if (terminal || !active) return;
      if (!attached) {
        rejectAttach(reason);
        return;
      }
      recover(reason, attachedClient);
    };
    const attempt = new Promise<void>((resolve, reject) => {
      rejectAttach = reject;
      const onError = (error: Error) => fault(error);
      const onClose = () => fault(new Error("SSH connection closed by peer"));
      attachedClient.on("error", onError);
      attachedClient.on("close", onClose);
      detach = () => {
        active = false;
        attachedClient.removeListener("error", onError);
        attachedClient.removeListener("close", onClose);
      };
      const config = Buffer.from(
        JSON.stringify({
          ...input.process,
          pathPrepend: input.pathPrepend,
          spool,
          launch: !launched,
          stdoutOffset: stdoutBytes,
          stderrOffset: stderrBytes,
          ...(launched ? {} : { supervisor: spoolSupervisor }),
        }),
      ).toString("base64");
      // New channels on a shared SSH connection inherit its original groups.
      // Re-enter the current account through sudo so each command receives
      // today's primary/supplementary groups, including before-action edits.
      // Keep the SSH environment; command env/cwd/argv are applied by the
      // supervisor. Recovery still attaches to the existing target spool.
      const identity = input.root ? "" : '-E -u "$(id -un)" ';
      const command = `sudo -n ${identity}-- node -e ${shellQuote(spoolReader)} ${shellQuote(config)}`;
      try {
        attachedClient.exec(command, { pty: false }, (error, opened) => {
          if (opened) {
            permitBound = true;
            permit.bind(opened);
          } else {
            permit.release();
          }
          if (!active || terminal) {
            if (opened) {
              opened.resume();
              opened.destroy();
            }
            return;
          }
          if (error || !opened) {
            fault(error ?? new Error("SSH channel did not open"));
            return;
          }
          channel = opened;
          let buffered: Buffer = Buffer.alloc(0);
          let readerError = "";
          opened.stderr.on("data", (bytes: Buffer) => {
            readerError = (readerError + bytes.toString("utf8")).slice(-2048);
          });
          opened.on("data", (bytes: Buffer) => {
            if (!active || terminal) return;
            buffered = buffered.length ? Buffer.concat([buffered, bytes]) : bytes;
            try {
              while (buffered.length >= 5) {
                const tag = buffered[0]!,
                  size = buffered.readUInt32BE(1);
                if (size > 16 * 1024 * 1024) throw new Error("Invalid Instabox spool frame length");
                if (buffered.length < 5 + size) return;
                const payload = buffered.subarray(5, 5 + size);
                buffered = buffered.subarray(5 + size);
                if (tag === 1 || tag === 2) {
                  if (tag === 1) stdoutBytes += size;
                  else stderrBytes += size;
                  output.push({ _tag: tag === 1 ? "Stdout" : "Stderr", bytes: payload });
                } else if (tag === 3) {
                  confirmStdin(decodeStdinReceipt(JSON.parse(payload.toString("utf8"))));
                  attached = true;
                  launched = true;
                  readyForInput = true;
                  for (const [id, item] of pending) send(id, item);
                  sendTermination();
                  resolve();
                } else if (tag === 4) {
                  confirmStdin(decodeStdinReceipt(JSON.parse(payload.toString("utf8"))));
                } else if (tag === 5) {
                  const exit = decodeProcessExit(payload.toString("utf8"));
                  if (
                    (exit.exitCode !== null && !Number.isInteger(exit.exitCode)) ||
                    stdoutBytes !== exit.stdoutSize ||
                    stderrBytes !== exit.stderrSize
                  )
                    throw new Error("Incomplete Instabox spool exit");
                  terminal = true;
                  for (const item of pending.values()) {
                    if (item.eof) item.resolve();
                    else item.reject(new Error("Instabox process exited before stdin acknowledgement"));
                  }
                  pending.clear();
                  closeChannel();
                  output.end();
                  resolveDone({ exitCode: exit.exitCode, signal: exit.signal || undefined });
                  return;
                } else if (tag === 6) {
                  const missing = decodeMissingSpool(payload.toString("utf8"));
                  reject(new Error(missing.reason));
                  void fail(missing.reason);
                  return;
                } else throw new Error("Invalid Instabox spool frame type");
              }
            } catch (error) {
              fault(error);
            }
          });
          opened.on("error", (error: Error) => fault(error));
          opened.once("close", () => {
            if (active && !terminal) fault(new Error(readerError || "channel closed without a spool exit"));
          });
        });
      } catch (error) {
        if (!permitBound) permit.release();
        fault(error);
      }
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        attempt,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error("SSH spool attachment timed out")), Math.ceil(timeoutMs));
        }),
      ]);
    } catch (error) {
      active = false;
      if (!permitBound) permit.release();
      closeChannel();
      input.connection.invalidate(attachedClient);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  };

  try {
    await attach();
  } catch (error) {
    if (error instanceof InstaboxLaunchAbortedError) {
      terminal = true;
      output.end();
      throw error;
    }
    // The target may or may not have been launched before the ready frame was
    // lost. The reader claims the spool directory atomically, so it launches
    // the target only when no earlier request did.
    recover(error, lastAttachedClient);
    await reconnecting;
    if (terminal) await done;
  }

  const write = (eof: boolean, bytes?: Uint8Array): Promise<void> =>
    new Promise((resolve, reject) => {
      if (terminal || terminationRequested) {
        if (eof) resolve();
        else reject(new Error("Instabox process stdin is closed"));
        return;
      }
      if (stdinClosed || (!eof && stdinClosing)) {
        reject(new Error("Instabox process stdin is closed"));
        return;
      }
      const id = ++sequence;
      const item: Pending = { eof, offset: stdinOffset, bytes: Buffer.from(bytes ?? []), resolve, reject };
      stdinOffset += item.bytes.length;
      pending.set(id, item);
      send(id, item);
    });
  return {
    output,
    writeStdin: (bytes) => write(false, bytes),
    closeStdin: () => (stdinClosing ??= write(true)),
    wait: () => done,
    terminate: () =>
      (termination ??= (async () => {
        if (terminal) {
          await done;
          return;
        }
        terminationRequested = true;
        rejectPending(new Error("Instabox process terminated"));
        sendTermination();
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            done,
            new Promise<never>((_resolve, reject) => {
              // A disconnect may already own the shared 60 s recovery budget.
              // Leave that recovery and the supervisor's 5 s quiescence check
              // time to finish before retirement becomes the last resort.
              timer = setTimeout(() => reject(new Error("Instabox process group termination timed out")), 70_000);
            }),
          ]);
        } catch (cause) {
          await fail(cause);
          await done;
        } finally {
          clearTimeout(timer);
        }
      })()),
  };
}
