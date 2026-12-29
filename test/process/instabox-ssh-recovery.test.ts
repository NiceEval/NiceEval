// 跨进程保证：网络——Instabox 的 SSH 连接在命令启动前后任意时刻断开，目标进程都只启动一次，输出与退出码完整
import { spawn } from "node:child_process";
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  type KeyPairKeyObjectResult,
} from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  DEFAULT_INSTABOX_MAX_CONCURRENT_CHANNELS,
  InstaboxConnection,
  InstaboxLaunchAbortedError,
} from "../../packages/niceeval/src/sandbox/instabox/connection.ts";
import { startInstaboxProcess } from "../../packages/niceeval/src/sandbox/instabox/process.ts";

interface Channel extends NodeJS.ReadWriteStream {
  readonly stderr: NodeJS.WritableStream;
  exit(code: number): void;
  close(): void;
}
interface ServerClient {
  readonly _chanMgr: { readonly _count: number };
  on(event: "authentication", listener: (context: { accept(): void }) => void): this;
  on(event: "session", listener: (accept: () => ServerSession, reject: () => void) => void): this;
  on(event: "error", listener: () => void): this;
}
interface ServerSession {
  on(event: "exec", listener: (accept: () => Channel, reject: unknown, info: { command: string }) => void): this;
}
interface Ssh2 {
  Server: new (
    options: { hostKeys: string[] },
    listener: (client: ServerClient) => void,
  ) => {
    listen(port: number, host: string, ready: () => void): void;
    address(): AddressInfo;
    close(done: () => void): void;
    readonly _srv: { on(event: "connection", listener: (socket: Socket) => void): void };
  };
  utils: {
    parseKey(key: string): { getPublicSSH(): Buffer } | Error;
  };
}
const ssh2 = createRequire(new URL("../../packages/niceeval/package.json", import.meta.url))("ssh2") as Ssh2;

function encodeSshString(value: Buffer | string): Buffer {
  const body = typeof value === "string" ? Buffer.from(value, "utf8") : value;
  const length = Buffer.allocUnsafe(4);
  length.writeUInt32BE(body.length, 0);
  return Buffer.concat([length, body]);
}

/**
 * Encodes a Node Ed25519 key pair into OpenSSH `openssh-key-v1` PEM directly instead of calling
 * `ssh2.utils.generateKeyPairSync("ed25519")`, whose DER BitString parser strips all leading `0x00`
 * bytes and truncates valid 32-byte public keys that begin with `0x00` (1/256 chance).
 */
function encodeOpenSshEd25519(pair: KeyPairKeyObjectResult): {
  readonly private: string;
  readonly publicBlob: Buffer;
} {
  const spki = pair.publicKey.export({ type: "spki", format: "der" });
  const pkcs8 = pair.privateKey.export({ type: "pkcs8", format: "der" });
  const publicKey = spki.subarray(-32);
  const privateSeed = pkcs8.subarray(-32);
  const publicBlob = Buffer.concat([encodeSshString("ssh-ed25519"), encodeSshString(publicKey)]);
  const checkInt = Buffer.from([0x01, 0x02, 0x03, 0x04]);
  const privateInner = Buffer.concat([
    checkInt,
    checkInt,
    encodeSshString("ssh-ed25519"),
    encodeSshString(publicKey),
    encodeSshString(Buffer.concat([privateSeed, publicKey])),
    encodeSshString(Buffer.alloc(0)),
  ]);
  const padLength = (8 - (privateInner.length % 8)) % 8;
  const padding = Buffer.from(Array.from({ length: padLength }, (_, index) => index + 1));
  const payload = Buffer.concat([
    Buffer.from("openssh-key-v1\0", "utf8"),
    encodeSshString("none"),
    encodeSshString("none"),
    encodeSshString(Buffer.alloc(0)),
    Buffer.from([0, 0, 0, 1]),
    encodeSshString(publicBlob),
    encodeSshString(Buffer.concat([privateInner, padding])),
  ]);
  const base64 = payload.toString("base64").match(/.{1,64}/g)!.join("\n");
  return {
    private: `-----BEGIN OPENSSH PRIVATE KEY-----\n${base64}\n-----END OPENSSH PRIVATE KEY-----\n`,
    publicBlob,
  };
}

let root: string;
let cleanup: (() => Promise<void>)[];
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "niceeval-instabox-ssh-"));
  cleanup = [];
});
afterEach(async () => {
  for (const action of cleanup.toReversed()) await action();
  await rm(root, { recursive: true, force: true });
});

interface Exec {
  readonly index: number;
  readonly spool: string;
  /** Runs the real reader. Without a channel its output is lost, as after a dropped connection. */
  readonly run: (channel?: Channel) => Promise<void>;
  readonly accept: () => Channel;
  readonly disconnect: () => void;
}

/** A local SSH server that stands in for the gateway and runs the real reader and supervisor. */
async function gateway(input: {
  readonly maxSessions?: number;
  readonly maxConcurrentChannels?: number;
  readonly onConnection?: (index: number, socket: Socket) => void;
  readonly onExec: (exec: Exec) => void | Promise<void>;
}) {
  const key = encodeOpenSshEd25519(generateKeyPairSync("ed25519"));
  const sockets: Socket[] = [];
  const spools = new Set<string>();
  let execs = 0;
  let maxObservedSessions = 0;
  let rejectedSessions = 0;
  const server = new ssh2.Server({ hostKeys: [key.private] }, (client) => {
    const socket = sockets.at(-1)!;
    client.on("error", () => {});
    client.on("authentication", (context) => context.accept());
    client.on("session", (accept, reject) => {
      // ssh2 reserves the channel slot in _chanMgr before emitting "session" and
      // removes it synchronously on reject() or incoming SSH_MSG_CHANNEL_CLOSE,
      // matching OpenSSH's MaxSessions accounting.
      const openSessions = client._chanMgr._count;
      if (input.maxSessions !== undefined && openSessions > input.maxSessions) {
        rejectedSessions++;
        reject();
        return;
      }
      maxObservedSessions = Math.max(maxObservedSessions, openSessions);
      accept().on("exec", (acceptExec, _reject, { command }) => {
        const config = JSON.parse(Buffer.from(command.match(/'?([A-Za-z0-9+/=]+)'?$/)![1]!, "base64").toString());
        spools.add(config.spool);
        const local = command.slice(command.indexOf("-- node -e") + 3);
        void input.onExec({
          index: ++execs,
          spool: config.spool,
          accept: acceptExec,
          disconnect: () => socket.destroy(),
          run: (channel) =>
            new Promise((resolve) => {
              const reader = spawn("bash", ["-c", local], { stdio: ["pipe", "pipe", "pipe"] });
              reader.stdin.on("error", () => {});
              reader.stdout.on("error", () => {});
              const killReader = () => reader.kill();
              if (channel) {
                channel.on("error", () => {});
                channel.pipe(reader.stdin);
                reader.stdout.pipe(channel, { end: false });
                reader.stderr.pipe(channel.stderr, { end: false });
                socket.once("close", killReader);
              } else {
                reader.stdout.resume();
                reader.stderr.resume();
              }
              reader.once("close", (code) => {
                socket.removeListener("close", killReader);
                if (channel && !socket.destroyed) {
                  channel.exit(code ?? 1);
                  channel.close();
                }
                resolve();
              });
            }),
        });
      });
    });
  });
  server._srv.on("connection", (socket) => {
    socket.setMaxListeners(0);
    sockets.push(socket);
    socket.on("error", () => {});
    input.onConnection?.(sockets.length, socket);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const token = {
    host: "127.0.0.1",
    port: server.address().port,
    token: "fixture-token",
    machineId: "m_fixture",
    hostKeyFingerprint: `SHA256:${createHash("sha256").update(key.publicBlob).digest("base64")}`,
  } as ConstructorParameters<typeof InstaboxConnection>[0];
  const connection = new InstaboxConnection(
    token,
    async () => token,
    input.maxConcurrentChannels === undefined ? undefined : { maxConcurrentChannels: input.maxConcurrentChannels },
  );
  cleanup.push(async () => {
    connection.close();
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(resolve));
    for (const spool of spools) await rm(spool, { recursive: true, force: true });
  });
  return {
    token,
    connection,
    connections: () => sockets.length,
    maxObservedSessions: () => maxObservedSessions,
    rejectedSessions: () => rejectedSessions,
  };
}

const launches = () => readFile(join(root, "launches"), "utf8").catch(() => "");

async function start(target: Awaited<ReturnType<typeof gateway>>, body = "") {
  const retire = vi.fn(async () => {});
  const diagnostic = vi.fn();
  const program = `require('node:fs').appendFileSync(${JSON.stringify(join(root, "launches"))}, 'launched\\n');process.stdout.write('complete output');${body || "process.exitCode = 7;"}`;
  const started = startInstaboxProcess({
    token: target.token,
    connection: target.connection,
    process: { argv: [process.execPath, "-e", program], cwd: root, env: {} } as never,
    pathPrepend: [],
    root: false,
    retire,
    diagnostic,
  });
  return { started, retire, diagnostic };
}

async function outcome({ started, retire, diagnostic }: Awaited<ReturnType<typeof start>>) {
  const process = await started;
  let stdout = "";
  for await (const chunk of process.output) if (chunk._tag === "Stdout") stdout += Buffer.from(chunk.bytes).toString();
  const exit = await process.wait();
  expect(retire).not.toHaveBeenCalled();
  expect(diagnostic).toHaveBeenCalledWith(expect.objectContaining({ code: "sandbox-transport-reconnected" }));
  return { stdout, exitCode: exit.exitCode, launches: await launches() };
}
const once = { stdout: "complete output", exitCode: 7, launches: "launched\n" };

test("a connection lost before the command reached the Machine starts it once, even if the first request arrives late", async () => {
  let late: Exec | undefined;
  const target = await gateway({
    onExec: (exec) => {
      if (exec.index === 1) {
        late = exec;
        exec.disconnect();
      } else void exec.run(exec.accept());
    },
  });
  expect(await outcome(await start(target))).toEqual(once);
  await late!.run();
  expect(await launches()).toBe("launched\n");
});

test("a connection lost after launch but before the ready frame joins the running command", async () => {
  const target = await gateway({
    onExec: async (exec) => {
      if (exec.index > 1) return void exec.run(exec.accept());
      await exec.run();
      exec.disconnect();
    },
  });
  expect(await outcome(await start(target))).toEqual(once);
});

test("a first connection reset by the gateway is retried", async () => {
  const target = await gateway({
    onConnection: (index, socket) => {
      if (index === 1) socket.destroy();
    },
    onExec: (exec) => void exec.run(exec.accept()),
  });
  expect(await outcome(await start(target))).toEqual(once);
  expect(target.connections()).toBe(2);
});

test("a confirmed command whose spool disappears retires the Machine and is never started again", async () => {
  let first: Exec | undefined;
  const target = await gateway({
    onExec: (exec) => {
      first ??= exec;
      void exec.run(exec.accept());
    },
  });
  const { started, retire } = await start(target, "setInterval(() => {}, 1000);");
  const process = await started;
  await vi.waitFor(async () => expect(await launches()).toBe("launched\n"));
  const supervisor = Number(await readFile(join(first!.spool, "pid"), "utf8"));
  // The supervisor runs the target in its own group. Freeze it so that it cannot report the target's
  // exit, and kill the target while it is still findable as a child.
  globalThis.process.kill(supervisor, "SIGSTOP");
  first!.disconnect();
  const children = spawn("pkill", ["-KILL", "-P", String(supervisor)]);
  await new Promise((resolve) => children.once("close", resolve));
  globalThis.process.kill(supervisor, "SIGKILL");
  await rm(first!.spool, { recursive: true, force: true });
  await expect(process.wait()).rejects.toThrow(/retiring the Machine/);
  expect(retire).toHaveBeenCalledTimes(1);
  expect(await launches()).toBe("launched\n");
});

test("OpenSSH Ed25519 host key encoding preserves leading zero bytes in the 32-byte public key", () => {
  const pkcs8Prefix = Buffer.from("302e020100300506032b657004220420", "hex");
  const seed = Buffer.alloc(32);
  seed.writeUInt32BE(36, 28);
  const privateKey = createPrivateKey({ key: Buffer.concat([pkcs8Prefix, seed]), format: "der", type: "pkcs8" });
  const publicKey = createPublicKey(privateKey);
  expect(publicKey.export({ type: "spki", format: "der" }).subarray(-32)[0]).toBe(0);

  const encoded = encodeOpenSshEd25519({ privateKey, publicKey });
  expect(encoded.publicBlob).toHaveLength(51);

  const parsed = ssh2.utils.parseKey(encoded.private);
  expect(parsed).not.toBeInstanceOf(Error);
  expect((parsed as { getPublicSSH(): Buffer }).getPublicSSH()).toEqual(encoded.publicBlob);
  expect(() => new ssh2.Server({ hostKeys: [encoded.private] }, () => {})).not.toThrow();
});

test("more than 10 concurrent commands queue cleanly within OpenSSH MaxSessions without overflowing or reconnecting", async () => {
  const target = await gateway({
    maxSessions: 10,
    onExec: (exec) => void exec.run(exec.accept()),
  });
  const retire = vi.fn(async () => {});
  const diagnostic = vi.fn();

  // Keep one persistent managed process open (like an agent) while bursting 15 commands.
  const persistent = await startInstaboxProcess({
    token: target.token,
    connection: target.connection,
    process: { argv: [process.execPath, "-e", "process.stdin.pipe(process.stdout)"], cwd: root, env: {} } as never,
    pathPrepend: [],
    root: false,
    retire,
    diagnostic,
  });
  let persistentStdout = "";
  const persistentOutput = (async () => {
    for await (const chunk of persistent.output) {
      if (chunk._tag === "Stdout") persistentStdout += Buffer.from(chunk.bytes).toString("utf8");
    }
  })();
  await persistent.writeStdin(Buffer.from("before-burst\n"));

  const results = await Promise.all(
    Array.from({ length: 15 }, async (_, index) => {
      const proc = await startInstaboxProcess({
        token: target.token,
        connection: target.connection,
        process: {
          argv: [
            process.execPath,
            "-e",
            `setTimeout(() => { process.stdout.write(${JSON.stringify(`cmd-${index}`)}); process.exitCode = 0; }, 50);`,
          ],
          cwd: root,
          env: {},
        } as never,
        pathPrepend: [],
        root: false,
        retire,
        diagnostic,
      });
      let stdout = "";
      for await (const chunk of proc.output) {
        if (chunk._tag === "Stdout") stdout += Buffer.from(chunk.bytes).toString("utf8");
      }
      const exit = await proc.wait();
      return { index, stdout, exitCode: exit.exitCode };
    }),
  );

  await persistent.writeStdin(Buffer.from("after-burst\n"));
  await persistent.closeStdin();
  await persistentOutput;
  expect((await persistent.wait()).exitCode).toBe(0);
  expect(persistentStdout).toBe("before-burst\nafter-burst\n");
  expect(results).toEqual(Array.from({ length: 15 }, (_, index) => ({ index, stdout: `cmd-${index}`, exitCode: 0 })));
  expect(retire).not.toHaveBeenCalled();
  expect(diagnostic).not.toHaveBeenCalled();
  expect(target.connections()).toBe(1);
  expect(target.rejectedSessions()).toBe(0);
  expect(target.maxObservedSessions()).toBe(DEFAULT_INSTABOX_MAX_CONCURRENT_CHANNELS);
});

test("queued commands survive a transport disconnect and recover cleanly without exceeding the channel bound", async () => {
  let dropped = false;
  const target = await gateway({
    maxSessions: 3,
    maxConcurrentChannels: 3,
    onExec: (exec) => {
      if (!dropped && exec.index === 2) {
        dropped = true;
        exec.disconnect();
        return;
      }
      void exec.run(exec.accept());
    },
  });
  const retire = vi.fn(async () => {});
  const diagnostic = vi.fn();

  const results = await Promise.all(
    Array.from({ length: 6 }, async (_, index) => {
      const proc = await startInstaboxProcess({
        token: target.token,
        connection: target.connection,
        process: {
          argv: [
            process.execPath,
            "-e",
            `setTimeout(() => { process.stdout.write(${JSON.stringify(`queued-${index}`)}); }, 40);`,
          ],
          cwd: root,
          env: {},
        } as never,
        pathPrepend: [],
        root: false,
        retire,
        diagnostic,
      });
      let stdout = "";
      for await (const chunk of proc.output) {
        if (chunk._tag === "Stdout") stdout += Buffer.from(chunk.bytes).toString("utf8");
      }
      const exit = await proc.wait();
      return { index, stdout, exitCode: exit.exitCode };
    }),
  );

  expect(results).toEqual(Array.from({ length: 6 }, (_, index) => ({ index, stdout: `queued-${index}`, exitCode: 0 })));
  expect(retire).not.toHaveBeenCalled();
  expect(target.connections()).toBe(2);
  expect(target.rejectedSessions()).toBe(0);
  expect(target.maxObservedSessions()).toBeLessThanOrEqual(3);
});

test("cancelling a command while queued for a channel slot rejects cleanly without launching it or retiring the Machine", async () => {
  const target = await gateway({
    maxSessions: 2,
    maxConcurrentChannels: 2,
    onExec: (exec) => void exec.run(exec.accept()),
  });
  const retire = vi.fn(async () => {});
  const diagnostic = vi.fn();
  const holders = await Promise.all(
    [0, 1].map(() =>
      startInstaboxProcess({
        token: target.token,
        connection: target.connection,
        process: { argv: [process.execPath, "-e", "process.stdin.pipe(process.stdout)"], cwd: root, env: {} } as never,
        pathPrepend: [],
        root: false,
        retire,
        diagnostic,
      }),
    ),
  );

  const marker = join(root, "never-launched");
  const abortController = new AbortController();
  const queued = startInstaboxProcess({
    token: target.token,
    connection: target.connection,
    process: {
      argv: [process.execPath, "-e", `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'launched');`],
      cwd: root,
      env: {},
    } as never,
    pathPrepend: [],
    root: false,
    launchSignal: abortController.signal,
    retire,
    diagnostic,
  });

  await new Promise((resolve) => setTimeout(resolve, 40));
  abortController.abort(new DOMException("Aborted while queued", "AbortError"));
  await expect(queued).rejects.toBeInstanceOf(InstaboxLaunchAbortedError);
  await expect(readFile(marker, "utf8")).rejects.toThrow();

  for (const [index, holder] of holders.entries()) {
    let stdout = "";
    const reading = (async () => {
      for await (const chunk of holder.output) {
        if (chunk._tag === "Stdout") stdout += Buffer.from(chunk.bytes).toString("utf8");
      }
    })();
    await holder.writeStdin(Buffer.from(`ok-${index}\n`));
    await holder.closeStdin();
    await reading;
    expect((await holder.wait()).exitCode).toBe(0);
    expect(stdout).toBe(`ok-${index}\n`);
  }

  expect(retire).not.toHaveBeenCalled();
  expect(diagnostic).not.toHaveBeenCalled();
  expect(target.connections()).toBe(1);
  expect(target.rejectedSessions()).toBe(0);
  expect(target.maxObservedSessions()).toBe(2);
});
