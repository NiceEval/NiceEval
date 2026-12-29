import { createHash } from "node:crypto";
import { Client, type ClientChannel } from "ssh2";
import type { SSHToken } from "./api.ts";

/**
 * OpenSSH's default `MaxSessions` per connection is 10. Keep two sessions of
 * headroom below that limit so concurrent commands queue locally instead of
 * triggering `Channel open failure` cascades that invalidate the shared client.
 */
export const DEFAULT_INSTABOX_MAX_CONCURRENT_CHANNELS = 8;

export class InstaboxReconnectExhausted extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

/** Raised when the SSH client closes while a caller is waiting in its local channel queue. */
export class InstaboxChannelClientClosed extends Error {
  constructor(message = "SSH connection closed by peer") {
    super(message);
    this.name = "InstaboxChannelClientClosed";
  }
}

/** Raised when a command's signal aborts while queued locally before any remote launch occurred. */
export class InstaboxLaunchAbortedError extends Error {
  constructor(cause?: unknown) {
    super("Instabox command cancelled before launch", cause === undefined ? undefined : { cause });
    this.name = "InstaboxLaunchAbortedError";
  }
}

export interface InstaboxChannelPermit {
  readonly client: Client;
  /** Releases the slot once sshd confirms channel close (or immediately if already closed). */
  bind(channel: ClientChannel): void;
  /** Releases the slot immediately (idempotent). */
  release(): void;
}

export interface InstaboxConnectionOptions {
  readonly maxConcurrentChannels?: number | undefined;
}

export interface InstaboxChannelAcquireOptions {
  readonly priority?: boolean | undefined;
  readonly signal?: AbortSignal | undefined;
}

interface ChannelWaiter {
  readonly resolve: (permit: InstaboxChannelPermit) => void;
  readonly reject: (cause: unknown) => void;
  readonly cleanup: () => void;
}

class ChannelLimiter {
  private active = 0;
  private closedReason: Error | undefined;
  private readonly priorityWaiters: ChannelWaiter[] = [];
  private readonly normalWaiters: ChannelWaiter[] = [];
  private readonly client: Client;
  private readonly limit: number;

  constructor(client: Client, limit: number) {
    this.client = client;
    this.limit = limit;
  }

  acquire(options?: InstaboxChannelAcquireOptions): Promise<InstaboxChannelPermit> {
    if (this.closedReason) return Promise.reject(this.closedReason);
    if (options?.signal?.aborted) {
      return Promise.reject(new InstaboxLaunchAbortedError(options.signal.reason));
    }
    if (this.active < this.limit) {
      this.active++;
      return Promise.resolve(this.createPermit());
    }
    const queue = options?.priority ? this.priorityWaiters : this.normalWaiters;
    return new Promise<InstaboxChannelPermit>((resolve, reject) => {
      const signal = options?.signal;
      const onAbort = () => {
        const index = queue.indexOf(waiter);
        if (index !== -1) queue.splice(index, 1);
        waiter.cleanup();
        reject(new InstaboxLaunchAbortedError(signal?.reason));
      };
      const waiter: ChannelWaiter = {
        resolve,
        reject,
        cleanup: () => {
          signal?.removeEventListener("abort", onAbort);
        },
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      queue.push(waiter);
    });
  }

  close(reason: Error): void {
    if (this.closedReason) return;
    this.closedReason = reason;
    this.active = 0;
    const pending = [...this.priorityWaiters.splice(0), ...this.normalWaiters.splice(0)];
    for (const waiter of pending) {
      waiter.cleanup();
      waiter.reject(reason);
    }
  }

  private createPermit(): InstaboxChannelPermit {
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      if (this.closedReason) return;
      this.active--;
      this.drain();
    };
    return {
      client: this.client,
      bind: (channel: ClientChannel) => {
        if (released || this.closedReason) return;
        channel.once("close", release);
      },
      release,
    };
  }

  private drain(): void {
    while (!this.closedReason && this.active < this.limit) {
      const waiter = this.priorityWaiters.shift() ?? this.normalWaiters.shift();
      if (!waiter) return;
      waiter.cleanup();
      this.active++;
      waiter.resolve(this.createPermit());
    }
  }
}

/** One lazily authenticated connection owned by the Machine, never a process. */
export class InstaboxConnection {
  private current: { readonly client: Client; readonly ready: Promise<Client> } | undefined;
  private stopped = false;
  private recovery: Promise<Client> | undefined;
  private attempts = 0;
  private requests = 1;
  private readonly closed = new AbortController();
  private readonly secrets = new Set<string>();
  private readonly limiters = new WeakMap<Client, ChannelLimiter>();
  private readonly maxConcurrentChannels: number;
  private token: SSHToken;
  private readonly requestToken: (signal: AbortSignal) => Promise<SSHToken>;
  constructor(
    token: SSHToken,
    requestToken: (signal: AbortSignal) => Promise<SSHToken>,
    options: InstaboxConnectionOptions = {},
  ) {
    const limit = options.maxConcurrentChannels ?? DEFAULT_INSTABOX_MAX_CONCURRENT_CHANNELS;
    if (!Number.isInteger(limit) || limit < 1) {
      throw new RangeError(`Instabox maxConcurrentChannels must be a positive integer, got ${String(limit)}`);
    }
    this.maxConcurrentChannels = limit;
    this.token = token;
    this.requestToken = requestToken;
    this.secrets.add(token.token);
  }

  get tokenRequests(): number {
    return this.requests;
  }

  redact(message: string): string {
    for (const token of this.secrets) message = message.replaceAll(token, "[REDACTED]");
    return message;
  }

  get reconnectAttempts(): number {
    return this.attempts;
  }

  /**
   * All channels join the same bounded connection recovery, including backoff.
   * `failed` is absent when no connection was established.
   */
  reconnect(failed: Client | undefined, deadline: number, budget: number): Promise<Client> {
    if (this.recovery) return this.recovery;
    if (this.current && this.current.client !== failed) return this.current.ready;
    if (failed) this.invalidate(failed);
    const recovering = Promise.resolve().then(async () => {
      let last: unknown = new Error("Instabox SSH reconnect budget exhausted");
      let renewed = false;
      for (let attempt = 0; attempt < budget && performance.now() < deadline; attempt++) {
        if (this.stopped) {
          last = new Error("Instabox SSH connection is closed");
          break;
        }
        const delay = Math.min(250 * 2 ** attempt, Math.max(0, deadline - performance.now()));
        await new Promise((resolve) => setTimeout(resolve, delay));
        if (this.stopped || performance.now() >= deadline) break;
        this.attempts++;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          return await Promise.race([
            this.open(),
            new Promise<never>((_resolve, reject) => {
              timer = setTimeout(
                () => reject(new Error("Instabox SSH reconnect timed out")),
                Math.max(1, deadline - performance.now()),
              );
            }),
          ]);
        } catch (cause) {
          last = cause;
          if (this.current) this.invalidate(this.current.client);
          if (cause instanceof Error && "level" in cause && cause.level === "client-authentication") {
            last = new Error("Instabox SSH token rejected", { cause });
            if (renewed || this.stopped || performance.now() >= deadline) break;
            renewed = true;
            this.requests++;
            try {
              const token = await this.requestToken(
                AbortSignal.any([
                  this.closed.signal,
                  AbortSignal.timeout(Math.max(1, Math.ceil(deadline - performance.now()))),
                ]),
              );
              this.secrets.add(token.token);
              if (token.machineId !== this.token.machineId)
                throw new Error("Instabox SSH grant belongs to another Machine");
              if (this.stopped) throw new Error("Instabox SSH connection is closed");
              this.token = token;
            } catch (error) {
              last = new Error(
                `Instabox SSH token rejected; SSH token renewal failed: ${this.redact(error instanceof Error ? error.message : String(error))}`,
              );
              break;
            }
          }
        } finally {
          clearTimeout(timer);
        }
      }
      throw new InstaboxReconnectExhausted(
        new Error(
          `${this.redact(last instanceof Error ? last.message : String(last))}; tokenRequests=${this.requests}`,
        ),
      );
    });
    this.recovery = recovering;
    void recovering
      .finally(() => {
        if (this.recovery === recovering) this.recovery = undefined;
      })
      .catch(() => undefined);
    return recovering;
  }

  get(): Promise<Client> {
    return this.recovery ?? this.open();
  }

  /**
   * Acquires a bounded SSH session slot on `client` so open channels stay
   * below OpenSSH's `MaxSessions` limit. Recovery callers pass `priority: true`
   * so already-running processes reattach ahead of unlaunched queued commands.
   */
  acquireChannel(client: Client, options?: InstaboxChannelAcquireOptions): Promise<InstaboxChannelPermit> {
    if (this.stopped) return Promise.reject(new Error("Instabox SSH connection is closed"));
    const limiter = this.limiters.get(client);
    if (!limiter) return Promise.reject(new InstaboxChannelClientClosed("SSH connection closed by peer"));
    return limiter.acquire(options);
  }

  private open(): Promise<Client> {
    if (this.stopped) return Promise.reject(new Error("Instabox SSH connection is closed"));
    if (this.current) return this.current.ready;
    const client = new Client();
    // Bounded concurrent channels each attach error/close listeners to the shared Client.
    client.setMaxListeners(Math.max(20, this.maxConcurrentChannels * 2 + 4));
    this.limiters.set(client, new ChannelLimiter(client, this.maxConcurrentChannels));
    const token = this.token;
    const ready = new Promise<Client>((resolve, reject) => {
      client.once("ready", () => resolve(client));
      client.on("error", (error: Error) => {
        this.invalidate(client);
        reject(error);
      });
      client.once("close", () => {
        this.invalidate(client);
        reject(new Error("SSH connection closed by peer"));
      });
    });
    this.current = { client, ready };
    void ready.catch(() => undefined);
    try {
      client.connect({
        host: token.host,
        port: token.port,
        username: token.token,
        authHandler: ["none"],
        readyTimeout: 30_000,
        keepaliveInterval: 10_000,
        keepaliveCountMax: 3,
        hostVerifier: (key: Buffer) =>
          `SHA256:${createHash("sha256").update(key).digest("base64").replace(/=+$/, "")}` ===
          token.hostKeyFingerprint.replace(/=+$/, ""),
      });
    } catch (error) {
      this.invalidate(client);
      return Promise.reject(error);
    }
    return ready;
  }

  invalidate(client: Client): void {
    if (this.current?.client === client) this.current = undefined;
    this.limiters
      .get(client)
      ?.close(
        this.stopped
          ? new Error("Instabox SSH connection is closed")
          : new InstaboxChannelClientClosed("SSH connection closed by peer"),
      );
    client.destroy();
  }

  close(): void {
    this.stopped = true;
    this.closed.abort();
    const current = this.current;
    this.current = undefined;
    if (current) {
      this.limiters.get(current.client)?.close(new Error("Instabox SSH connection is closed"));
      current.client.destroy();
    }
  }
}
