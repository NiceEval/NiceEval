import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { afterEach, describe, expect, test, vi } from "vitest";
import { InstaboxApi, type SSHToken } from "../../packages/niceeval/src/sandbox/instabox/api.ts";
import {
  DEFAULT_INSTABOX_MAX_CONCURRENT_CHANNELS,
  InstaboxChannelClientClosed,
  InstaboxConnection,
  InstaboxLaunchAbortedError,
  type InstaboxChannelPermit,
} from "../../packages/niceeval/src/sandbox/instabox/connection.ts";
import { InstaboxBackend } from "../../packages/niceeval/src/sandbox/instabox/sandbox.ts";

type SshClientInstance = Awaited<ReturnType<InstaboxConnection["get"]>>;
type SshChannelInstance = Parameters<InstaboxChannelPermit["bind"]>[0];

const { Client: SshClient } = createRequire(new URL("../../packages/niceeval/package.json", import.meta.url))("ssh2") as {
  Client: { prototype: SshClientInstance };
};

const fakeToken: SSHToken = {
  id: "tok_test",
  machineId: "m_channel_limit",
  token: "secret-token",
  host: "127.0.0.1",
  port: 2222,
  hostKeyFingerprint: "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
};

class FakeChannel extends EventEmitter {}

function stubReadyClient() {
  vi.spyOn(SshClient.prototype, "connect").mockImplementation(function (this: SshClientInstance) {
    queueMicrotask(() => this.emit("ready"));
    return this;
  });
  vi.spyOn(SshClient.prototype, "destroy").mockImplementation(function (this: SshClientInstance) {
    return this;
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("InstaboxConnection channel concurrency limit", () => {
  test("defaults below OpenSSH MaxSessions=10 and rejects invalid limits", () => {
    expect(DEFAULT_INSTABOX_MAX_CONCURRENT_CHANNELS).toBe(8);
    expect(DEFAULT_INSTABOX_MAX_CONCURRENT_CHANNELS).toBeLessThan(10);
    expect(() => new InstaboxConnection(fakeToken, async () => fakeToken, { maxConcurrentChannels: 0 })).toThrow(
      RangeError,
    );
    expect(() => new InstaboxConnection(fakeToken, async () => fakeToken, { maxConcurrentChannels: -1 })).toThrow(
      RangeError,
    );
    expect(() => new InstaboxConnection(fakeToken, async () => fakeToken, { maxConcurrentChannels: 1.5 })).toThrow(
      RangeError,
    );
  });

  test("queues excess channel requests in FIFO order, prioritizes recovery, and releases on channel close", async () => {
    stubReadyClient();
    const connection = new InstaboxConnection(fakeToken, async () => fakeToken, { maxConcurrentChannels: 2 });
    const client = await connection.get();

    const p1 = await connection.acquireChannel(client);
    const p2 = await connection.acquireChannel(client);
    const ch1 = new FakeChannel();
    const ch2 = new FakeChannel();
    p1.bind(ch1 as unknown as SshChannelInstance);
    p2.bind(ch2 as unknown as SshChannelInstance);

    const order: string[] = [];
    const normal1 = connection.acquireChannel(client).then((permit) => {
      order.push("normal-1");
      return permit;
    });
    const normal2 = connection.acquireChannel(client).then((permit) => {
      order.push("normal-2");
      return permit;
    });
    const recovery = connection.acquireChannel(client, { priority: true }).then((permit) => {
      order.push("recovery");
      return permit;
    });

    // Neither waiter resolves while both permits are held.
    await Promise.resolve();
    expect(order).toEqual([]);

    ch1.emit("close");
    const rPermit = await recovery;
    expect(order).toEqual(["recovery"]);

    ch2.emit("close");
    const n1Permit = await normal1;
    expect(order).toEqual(["recovery", "normal-1"]);

    rPermit.release();
    const n2Permit = await normal2;
    expect(order).toEqual(["recovery", "normal-1", "normal-2"]);

    n1Permit.release();
    n2Permit.release();
    connection.close();
  });

  test("rejects queued waiters with InstaboxChannelClientClosed on invalidate and closed error on close", async () => {
    stubReadyClient();
    const connection = new InstaboxConnection(fakeToken, async () => fakeToken, { maxConcurrentChannels: 1 });
    const client1 = await connection.get();
    const permit1 = await connection.acquireChannel(client1);
    const waiting1 = connection.acquireChannel(client1);

    connection.invalidate(client1);
    await expect(waiting1).rejects.toBeInstanceOf(InstaboxChannelClientClosed);
    permit1.release();

    const client2 = await connection.get();
    const permit2 = await connection.acquireChannel(client2);
    const waiting2 = connection.acquireChannel(client2);

    connection.close();
    await expect(waiting2).rejects.toThrow("Instabox SSH connection is closed");
    await expect(connection.acquireChannel(client2)).rejects.toThrow("Instabox SSH connection is closed");
    permit2.release();
  });

  test("InstaboxBackend.runCommand does not retire the Machine when cancelled before launch", async () => {
    let deleteCalled = false;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === "/v1/machines" && init?.method === "POST") {
        return Response.json({ id: "op-create", machineId: "m_queued_cancel", state: "succeeded", error: null });
      }
      if (url.pathname === "/v1/machines/m_queued_cancel" && init?.method === "DELETE") {
        deleteCalled = true;
        return Response.json({ error: { code: "not_found" } }, { status: 404 });
      }
      throw new Error(`Unexpected request: ${init?.method ?? "GET"} ${url.pathname}`);
    });

    const backend = await InstaboxBackend.create(
      new InstaboxApi("test-api-key"),
      {
        source: { _tag: "Template", id: "universal" },
        resources: { vcpus: 2, memMiB: 4096 },
        explicitSize: false,
        pathPrepend: [],
        lifetimeMs: 600_000,
      },
      { failFast: false, deadlineAt: Date.now() + 30_000, signal: new AbortController().signal },
    );
    const controller = new AbortController();
    const startProcess = vi.spyOn(
      backend as unknown as {
        startProcess: (input: unknown, root?: boolean, launchSignal?: AbortSignal) => Promise<never>;
      },
      "startProcess",
    );
    startProcess.mockImplementation(
      (_input, _root, launchSignal) =>
        new Promise((_resolve, reject) => {
          launchSignal?.addEventListener(
            "abort",
            () => reject(new InstaboxLaunchAbortedError(launchSignal.reason)),
            { once: true },
          );
        }),
    );

    const pending = backend.runCommand("echo", ["hi"], { signal: controller.signal });
    await Promise.resolve();
    const reason = new DOMException("cancelled while queued", "AbortError");
    controller.abort(reason);

    await expect(pending).rejects.toBe(reason);
    expect(deleteCalled).toBe(false);
    expect((backend as unknown as { retirementCause: unknown }).retirementCause).toBeUndefined();
  });
});
