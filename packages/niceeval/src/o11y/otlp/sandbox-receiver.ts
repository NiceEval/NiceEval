// 在沙箱内部起一个轻量 OTLP/HTTP 接收器,供不承诺宿主回连的 provider 使用
// (Docker / e2b 等)。
// 流程:
//   1. writeText 把 collector 脚本上传到沙箱
//   2. runShell 在后台启动它(node ... & echo $!),拿 PID;collector 用内核分配端口
//      (listen 0)并把实际端口写回端口文件,host 轮询读回 —— 不写死 4318,沙箱里已有
//      服务占用端口时不会冲突
//   3. agent 往 http://127.0.0.1:<port>/v1/traces 发 span(sandbox 内 localhost)
//   4. settle() 轮询 spans 文件大小直到静默(而不是固定 sleep:等太久拖慢每个 eval,
//      等不够漏掉在途 batch)
//   5. drain() 分块取回文件，在宿主解码完整 envelope；collect() 返回已完成缓存
//   6. close() 尝试 kill PID(沙箱本身也会停,所以 best-effort)
//
// 文件路径带随机后缀:同一沙箱跨 eval 复用时,每个 receiver 实例的脚本 / spans /
// 端口文件互不串扰,collector 也不会读到上一个 eval 的 span。启动重试同样每轮换一套后缀
// (见 startCollector)。

import { randomUUID } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { Effect } from "effect";
import { externalCauseChain } from "../../shared/external-cause.ts";
import type { Sandbox, TraceSpan } from "../../types.ts";
import { decodeSpanEnvelopes } from "./decode.ts";
import type { TraceReceiver, TraceCollectionActivity, TraceSettleResult } from "./receiver.ts";

// collector 脚本:纯 Node.js CJS,无外部依赖。
// 每收一个 OTLP/HTTP 请求就把 { ct, body(base64) } 追加写一行到 spans 文件,
// 同时处理 gzip 解压——这样 host 侧直接复用 parseOtlpTraces 解析。
function collectorScript(spansPath: string, portPath: string): string {
  return /* js */ `
'use strict';
const http = require('http');
const fs   = require('fs');
const zlib = require('zlib');
const OUT  = ${JSON.stringify(spansPath)};
let pending = 0;
let disconnected = 0;
function writeStatus() {
  fs.writeFileSync(OUT + '.status.tmp', pending + ' ' + disconnected + '\\n');
  fs.renameSync(OUT + '.status.tmp', OUT + '.status');
}
writeStatus();
const server = http.createServer((req, res) => {
  if (req.method !== 'POST') { res.writeHead(405).end(); return; }
  pending++;
  writeStatus();
  req.once('close', () => {
    pending--;
    if (!req.complete) disconnected++;
    writeStatus();
  });
  const chunks = [];
  req.on('data', c => chunks.push(c));
  req.on('end', () => {
    let body = Buffer.concat(chunks);
    const ct = req.headers['content-type'] || '';
    const ce = req.headers['content-encoding'] || '';
    if (ce.includes('gzip') || (body[0] === 0x1f && body[1] === 0x8b)) {
      try { body = zlib.gunzipSync(body); } catch {}
    }
    try { fs.appendFileSync(OUT, JSON.stringify({ ct, b: body.toString('base64') }) + '\\n'); } catch {}
    if (ct.includes('json')) {
      res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
    } else {
      res.writeHead(200, { 'content-type': 'application/x-protobuf' }).end(Buffer.alloc(0));
    }
  });
  req.on('error', () => res.writeHead(400).end());
});
server.listen(0, '127.0.0.1', () => {
  try { fs.writeFileSync(${JSON.stringify(portPath)}, String(server.address().port)); } catch {}
});
`;
}

// 端口等待预算。这条路径外面没有任何一层重试兜着——`runShell` 不进 `withSandboxIoRetry`
// (命令执行有不可重复副作用),`withProvisionRetry` 只覆盖沙箱 create,runner 也没有
// attempt 级重试:等不到端口就是一条 errored attempt,agent 一次都没跑
// (memory/insandbox-otlp-port-wait-3s-no-retry.md)。所以预算按冷沙箱首次起 node 的最坏
// 情况给,而不是按热沙箱的常见值给。
const PORT_WAIT_MS = 20_000;
// 启动整体的重试次数。慢不需要重试(一次等满预算就够),这里兜的是 collector 起来就死
// (镜像里没有 node、脚本被 OOM kill 等)——那种情况下沙箱侧循环会立刻 break,重试很便宜。
const START_ATTEMPTS = 2;

// The collector already requires Node. Read more spool data per command when
// it compresses well, while keeping the same maximum base64 output as a 1 MiB
// read. High-entropy data falls back to a smaller raw chunk at the same offset.
const RAW_CHUNK_BYTES = 1024 * 1024;
const SPOOL_CHUNK_BYTES = 4 * RAW_CHUNK_BYTES;
const readSpoolScript = /* js */ `
const fs = require("node:fs");
const { gzipSync } = require("node:zlib");
const [path, offset] = process.argv.slice(1);
let fd;
try {
  fd = fs.openSync(path, "r");
} catch (error) {
  if (error.code === "ENOENT") process.exit(0);
  throw error;
}
const buffer = Buffer.allocUnsafe(${SPOOL_CHUNK_BYTES});
let size = 0;
try {
  while (size < buffer.length) {
    const read = fs.readSync(fd, buffer, size, buffer.length - size, Number(offset) + size);
    if (read === 0) break;
    size += read;
  }
} finally {
  fs.closeSync(fd);
}
if (size > 0) {
  const raw = buffer.subarray(0, size);
  let payload = raw.subarray(0, ${RAW_CHUNK_BYTES});
  let useGzip = false;
  try {
    const compressed = gzipSync(raw, { level: 1, maxOutputLength: payload.length });
    if (compressed.length < size) {
      payload = compressed;
      useGzip = true;
    }
  } catch (error) {
    if (error.code !== "ERR_BUFFER_TOO_LARGE") throw error;
  }
  const consumed = useGzip ? size : payload.length;
  const eof = consumed === size && size < buffer.length;
  process.stdout.write((useGzip ? "g" : "r") + (eof ? "!" : "+") + payload.toString("base64"));
}
`;

export function createInSandboxTraceReceiver(
  sandbox: Sandbox,
): Effect.Effect<TraceReceiver, unknown, import("effect/Scope").Scope> {
  return Effect.acquireRelease(makeInSandboxReceiver(sandbox), (receiver) => receiver.close);
}

interface StartedCollector {
  pid: number;
  port: number;
  spansPath: string;
}

/** Provider SDK Promise boundary; commands can consume the interruption signal. */
function sandboxPromise<Value>(operation: (signal: AbortSignal) => Promise<Value>): Effect.Effect<Value, unknown> {
  return Effect.tryPromise({ try: operation, catch: (cause) => cause });
}

/**
 * 上传脚本 + 后台起 collector + 等端口文件,失败重试。每一轮换一套带随机后缀的路径:
 * 上一轮那个「慢但还活着」的 collector 如果在重试之后才起来,会写回它自己那份端口 / spans
 * 文件,不会污染新一轮。
 */
function startCollector(sandbox: Sandbox): Effect.Effect<StartedCollector, unknown> {
  const attempt = (number: number, lastLog: string): Effect.Effect<StartedCollector, unknown> =>
    Effect.suspend(() => {
      const tag = randomUUID().slice(0, 8);
      const collectorPath = `/tmp/.niceeval-otlp-collector-${tag}.cjs`;
      const spansPath = `/tmp/.niceeval-otlp-spans-${tag}.jsonl`;
      const portPath = `/tmp/.niceeval-otlp-port-${tag}`;
      const logPath = `/tmp/.niceeval-otlp-collector-${tag}.log`;
      const writeCollector = sandboxPromise(() =>
        sandbox.writeText(collectorPath, collectorScript(spansPath, portPath)),
      ).pipe(
        Effect.catch((error) =>
          isWriteDeniedError(error)
            ? Effect.fail(
                new Error(
                  `the in-sandbox OTLP collector cannot write ${collectorPath}: the system temp directory is not writable by the sandbox's run user. This is an image environment defect, not an eval or niceeval configuration problem — a provider's writability guarantee must cover more than workdir, since the runner puts the collector and the change ledger outside it. fix: make /tmp writable for the run user (\`chmod 1777 /tmp\` in the image, or pick an image/user that does not mount /tmp read-only), then rerun — finished attempts carry over.`,
                  { cause: error },
                ),
              )
            : Effect.fail(error),
        ),
      );

      return Effect.gen(function* () {
        // 采集器脚本落在系统临时目录(workdir 之外的私有路径,契约见
        // docs/feature/sandbox/architecture/README.md「provider 的可写保证不止 workdir」)。/tmp 对运行
        // 用户不可写时,e2b 一类 provider 只抛一个 500 原始串,读到它的人无从下手:这里翻译成
        // 「点名路径 + 这是镜像环境缺陷 + 怎么修」,原始错误留在 cause 里做证据,不进消息。
        yield* writeCollector;

        // 后台启动 + 等端口文件,折进一次 shell 往返(远程沙箱一次 exec 要 100-500ms,
        // host 侧逐次轮询会把几秒的启动等待放大成 N 个 API round-trip)。循环两条退出边:
        //   · `kill -0` 失败 → collector 已经死了,别再空等满预算,立刻回 host 重试;
        //   · 到 deadline → 真的太慢。
        // 预算按 `date +%s` 的墙钟算而不是数 tick:`sleep` 的小数秒支持因镜像而异,数 tick 会让
        // 不支持小数的镜像瞬间跑完循环、伪装成「等了 20s」。
        // 输出两行:PID、端口(等不到则空)。
        const startResult = yield* sandboxPromise(() =>
          sandbox.runShell(
            `node ${collectorPath} >${logPath} 2>&1 & pid=$!; echo $pid; ` +
              `end=$(( $(date +%s) + ${Math.ceil(PORT_WAIT_MS / 1000)} )); ` +
              `while [ ! -s ${portPath} ]; do ` +
              `kill -0 $pid 2>/dev/null || break; ` +
              `[ "$(date +%s)" -lt "$end" ] || break; ` +
              `sleep 0.1 2>/dev/null || sleep 1; ` +
              `done; ` +
              `cat ${portPath} 2>/dev/null || true`,
          ),
        );
        const [pidLine, portLine] = startResult.stdout.trim().split("\n");
        const pid = parseInt((pidLine ?? "").trim(), 10);
        const port = parseInt((portLine ?? "").trim(), 10) || 0;
        if (port) return { pid, port, spansPath };

        const log = yield* sandboxPromise(() => sandbox.runShell(`cat ${logPath} 2>/dev/null || true`)).pipe(
          Effect.orElseSucceed(() => undefined),
        );
        const nextLastLog = log?.stdout.trim() ?? lastLog;
        // 这一轮可能只是慢、进程还活着:重试前先杀掉,不留孤儿 collector 占内存
        //(沙箱复用 / --keep-sandbox 下它会一直在)。
        if (Number.isFinite(pid) && pid > 0) {
          yield* sandboxPromise(() => sandbox.runShell(`kill ${pid} 2>/dev/null || true`)).pipe(Effect.ignore);
        }
        if (number >= START_ATTEMPTS) {
          // 等不到端口的两种常见死因分开报:镜像里没有 node(采集器日志会说),或系统临时目录对
          // 运行用户不可写——后者采集器自己的写入被静默吞掉,日志是空的,只报「等了 20s」等于让人
          // 对着空日志猜。探一次写权限,是环境缺陷就按环境缺陷报(点名路径 + 修法)。
          if (yield* tempDirWriteDenied(sandbox, portPath)) {
            return yield* Effect.fail(
              new Error(
                `the in-sandbox OTLP collector cannot write ${portPath}: the system temp directory is not writable by the sandbox's run user. This is an image environment defect, not an eval or niceeval configuration problem — a provider's writability guarantee must cover more than workdir, since the runner puts the collector and the change ledger outside it. fix: make /tmp writable for the run user (\`chmod 1777 /tmp\` in the image, or pick an image/user that does not mount /tmp read-only), then rerun — finished attempts carry over.`,
              ),
            );
          }
          return yield* Effect.fail(
            new Error(
              `in-sandbox OTLP collector failed to report its port within ${Math.round(PORT_WAIT_MS / 1000)}s ` +
                `(${number} attempts). Collector log:\n${nextLastLog || "(empty)"}`,
            ),
          );
        }
        return yield* attempt(number + 1, nextLastLog);
      });
    });
  return attempt(1, "");
}

/**
 * provider SDK 的写入被拒判定:沿 cause 链找权限词法。e2b envd 把 EACCES 包成 500 响应,
 * 所以不能只看状态码——认的是 `permission denied` / `EACCES` / 只读文件系统这类词法。
 */
function isWriteDeniedError(error: unknown): boolean {
  for (const current of externalCauseChain(error)) {
    const record = typeof current === "object" ? (current as globalThis.Record<string, unknown>) : undefined;
    const code = record && typeof record.code === "string" ? record.code : "";
    const message = current instanceof Error ? current.message : String(current);
    if (/^(EACCES|EPERM|EROFS)$/i.test(code)) return true;
    if (
      /EACCES|EPERM|EROFS|permission denied|operation not permitted|read-only file system|not writable/i.test(message)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * 采集器落点所在目录的写权限探测,只在启动已经失败的路径上跑一次(正常路径不付代价)。
 * 只有沙箱**明确**回答 `denied` 才算判定成立——探测本身失败 / 回答不了时不改结论,
 * 让调用方照原样报「等不到端口」,不拿一个猜测替换掉真实证据。
 */
function tempDirWriteDenied(sandbox: Sandbox, probeBasePath: string): Effect.Effect<boolean> {
  const dir = probeBasePath.slice(0, probeBasePath.lastIndexOf("/")) || "/tmp";
  const probe = `${dir}/.niceeval-write-probe-${randomUUID().slice(0, 8)}`;
  return sandboxPromise(() =>
    sandbox.runShell(`if touch ${probe} 2>/dev/null; then rm -f ${probe}; echo writable; else echo denied; fi`),
  ).pipe(
    Effect.map((result) => result.stdout.trim() === "denied"),
    Effect.orElseSucceed(() => false),
  );
}

function makeInSandboxReceiver(sandbox: Sandbox): Effect.Effect<TraceReceiver, unknown> {
  return startCollector(sandbox).pipe(
    Effect.map(({ pid, port, spansPath }) => {
      let cached: TraceSpan[] = [];
      const settle = (quietMs: number, maxMs: number): Effect.Effect<TraceSettleResult> => {
        const quietTicks = Math.max(1, Math.round(quietMs / 100));
        const maxTicks = Math.max(quietTicks, Math.round(maxMs / 100));
        // agent 结束后调:等 spans 文件大小连续 quietMs 无增长(exporter flush 完)再下载。
        // 等待循环整个跑在沙箱内(一次 shell 往返),不从 host 逐次轮询。
        return sandboxPromise((signal) =>
          sandbox.runShell(
            `prev=$(wc -c < ${spansPath} 2>/dev/null || echo 0); stable=0; i=0; ` +
              `settled=0; disconnected=0; ` +
              `while [ $i -lt ${maxTicks} ]; do ` +
              `sleep 0.1; i=$((i+1)); ` +
              `s=$(wc -c < ${spansPath} 2>/dev/null || echo 0); ` +
              `read -r pending disconnected < ${spansPath}.status || pending=1; ` +
              `if [ "$s" = "$prev" ] && [ "$pending" = 0 ]; then ` +
              `stable=$((stable+1)); if [ $stable -ge ${quietTicks} ]; then settled=1; break; fi; ` +
              `else stable=0; prev=$s; fi; ` +
              `done; printf '%s %s\\n' "$settled" "$disconnected"`,
            { signal, allowNonZero: true },
          ),
        ).pipe(
          Effect.map(({ exitCode, stdout }) => {
            const [settled, disconnected] = stdout.trim().split(" ");
            const count = Number(disconnected);
            return {
              settled: exitCode === 0 && settled === "1",
              disconnectedRequests: Number.isSafeInteger(count) && count > 0 ? count : 0,
            };
          }),
          Effect.orElseSucceed(() => ({ settled: false, disconnectedRequests: 0 })),
        );
      };
      const drain = (activity: TraceCollectionActivity): Effect.Effect<void, unknown> =>
        Effect.gen(function* () {
          let offset = 0;
          let pending: Buffer[] = [];
          for (;;) {
            const chunk = yield* activity(
              "telemetry.read",
              sandboxPromise(async (signal) => {
                const result = await sandbox.runCommand("node", ["-e", readSpoolScript, spansPath, String(offset)], {
                  signal,
                  allowNonZero: true,
                });
                if (result.exitCode !== 0) throw new Error(`Telemetry read failed: exit ${result.exitCode}`);
                const wireBytes = Buffer.byteLength(result.stdout);
                if (wireBytes === 0) return { bytes: Buffer.alloc(0), eof: true, wireBytes };
                const [encoding, boundary] = result.stdout;
                if ((encoding !== "g" && encoding !== "r") || (boundary !== "!" && boundary !== "+")) {
                  throw new Error("Invalid telemetry read header");
                }
                const payload = Buffer.from(result.stdout.slice(2), "base64");
                const bytes = encoding === "g" ? gunzipSync(payload, { maxOutputLength: SPOOL_CHUNK_BYTES }) : payload;
                if (bytes.length === 0) throw new Error("Empty telemetry read chunk");
                return { bytes, eof: boundary === "!", wireBytes };
              }),
              (chunk) => chunk.wireBytes,
            );
            offset += chunk.bytes.length;
            const end = chunk.eof ? chunk.bytes.length : chunk.bytes.lastIndexOf(10) + 1;
            if (end > 0 || (chunk.eof && pending.length > 0)) {
              const prefix = chunk.bytes.subarray(0, end);
              const envelopes = pending.length === 0 ? prefix : Buffer.concat([...pending, prefix]);
              yield* activity(
                "telemetry.decode",
                decodeSpanEnvelopes(envelopes).pipe(
                  Effect.tap((decoded) =>
                    Effect.sync(() => {
                      for (const span of decoded) cached.push(span);
                    }),
                  ),
                ),
                (decoded) => decoded.length,
              );
              pending = end === chunk.bytes.length ? [] : [chunk.bytes.subarray(end)];
            } else if (chunk.bytes.length > 0) {
              pending.push(chunk.bytes);
            }
            if (chunk.eof) break;
            yield* Effect.yieldNow;
          }
        });
      const close =
        Number.isFinite(pid) && pid > 0
          ? sandboxPromise(() => sandbox.runShell(`kill ${pid} 2>/dev/null || true`)).pipe(Effect.ignore)
          : Effect.void;
      return {
        endpoint: (_host: string) => `http://127.0.0.1:${port}/v1/traces`,
        collect: () => cached.slice(),
        settle,
        drain,
        close,
      };
    }),
  );
}
