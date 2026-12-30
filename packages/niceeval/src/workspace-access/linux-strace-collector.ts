import { randomBytes } from "node:crypto";
import { posix } from "node:path";
import {
  inheritSandboxCapabilities,
  registerSandboxCapabilities,
  sandboxCapabilities,
  supportedBackendCapability,
} from "../sandbox/backend.ts";
import { resolveSandboxPath } from "../sandbox/paths.ts";
import type { CommandOptions, ManagedProcessStart, Sandbox } from "../sandbox/types.ts";
import { sealWorkspaceAccessOperations } from "./evaluate.ts";
import { assertWorkspaceRelativePath } from "./validation.ts";
import type {
  WorkspaceAccessAction,
  WorkspaceAccessCollectorFactory,
  WorkspaceAccessCollectorSeal,
  WorkspaceAccessCollectorSession,
  WorkspaceAccessNonRenameAction,
  WorkspaceAccessOperation,
  WorkspaceAccessOutcome,
  WorkspaceAccessPartialLimitation,
  WorkspaceAccessPathEscape,
} from "./types.ts";

export const LINUX_STRACE_TRACE_EXPR =
  "openat,openat2,creat,unlink,unlinkat,rename,renameat,renameat2,execve,execveat,getdents,getdents64,stat,lstat,newfstatat,statx,chmod,fchmodat,chown,fchownat,utimensat,truncate";

export interface ParsedStraceEvent {
  readonly pid: string;
  readonly syscall: string;
  readonly action: WorkspaceAccessAction;
  readonly outcome: WorkspaceAccessOutcome;
  /** Kernel-resolved path from returned FD `-y` when available (for example `openat` success). */
  readonly returnedFdPath?: string | undefined;
  /** Base directory from `-y` dirfd (`3</path>`) or `"AT_FDCWD"`. */
  readonly dirfdPath?: string | undefined;
  readonly rawPath?: string | undefined;
  readonly fromDirfdPath?: string | undefined;
  readonly rawFrom?: string | undefined;
  readonly toDirfdPath?: string | undefined;
  readonly rawTo?: string | undefined;
  readonly allowNonExistentLeaf?: boolean | undefined;
}

const LINE_RE = /^(\d+)\s+([a-zA-Z0-9_]+)\((.*)\)\s+=\s+(-?\d+|0x[0-9a-fA-F]+|\?)(.*)$/;
const UNFINISHED_RE = /^(\d+)\s+([a-zA-Z0-9_]+)\((.*)\s+<unfinished \.\.\.>$/;
const RESUMED_RE = /^(\d+)\s+<\.\.\.\s+([a-zA-Z0-9_]+)\s+resumed>(.*)\)\s+=\s+(-?\d+|0x[0-9a-fA-F]+|\?)(.*)$/;

function parseOutcome(ret: string, tail: string): WorkspaceAccessOutcome {
  if (ret === "-1") {
    if (/\b(?:EACCES|EPERM)\b/.test(tail)) return "denied";
    return "failed";
  }
  return "succeeded";
}

function extractReturnedFdPath(tail: string): string | undefined {
  const m = tail.match(/^<([^>]+)>/);
  return m?.[1];
}

function unescapeStraceString(raw: string): string {
  return raw.replace(/\\(x[0-9a-fA-F]{2}|[0-7]{1,3}|n|r|t|\\|"|')/g, (_match, seq: string) => {
    if (seq === "n") return "\n";
    if (seq === "r") return "\r";
    if (seq === "t") return "\t";
    if (seq === "\\" || seq === '"' || seq === "'") return seq;
    if (seq.startsWith("x")) return String.fromCharCode(Number.parseInt(seq.slice(1), 16));
    return String.fromCharCode(Number.parseInt(seq, 8));
  });
}

function splitTopLevelArgs(argStr: string): string[] {
  const args: string[] = [];
  let cur = "";
  let inQuote = false;
  let escape = false;
  let depth = 0;
  for (let i = 0; i < argStr.length; i++) {
    const ch = argStr[i]!;
    if (escape) {
      cur += ch;
      escape = false;
      continue;
    }
    if (inQuote) {
      cur += ch;
      if (ch === "\\") escape = true;
      else if (ch === '"') inQuote = false;
      continue;
    }
    if (ch === '"') {
      inQuote = true;
      cur += ch;
    } else if (ch === "(" || ch === "[" || ch === "{" || ch === "<") {
      depth++;
      cur += ch;
    } else if (ch === ")" || ch === "]" || ch === "}" || ch === ">") {
      depth = Math.max(0, depth - 1);
      cur += ch;
    } else if (ch === "," && depth === 0) {
      args.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur.trim().length > 0) args.push(cur.trim());
  return args;
}

function parseQuotedArg(token: string | undefined): string | undefined {
  if (token === undefined) return undefined;
  const m = token.match(/^"((?:[^"\\]|\\.)*)"(?:\.\.\.)?$/);
  if (!m) return undefined;
  return unescapeStraceString(m[1]!);
}

function parseDirfdArg(token: string | undefined): string | undefined {
  if (token === undefined) return undefined;
  if (token === "AT_FDCWD") return "AT_FDCWD";
  const m = token.match(/^\d+<([^>]+)>$/);
  return m?.[1];
}

function classifyOpenAction(
  flags: string,
  outcome: WorkspaceAccessOutcome,
): WorkspaceAccessNonRenameAction | undefined {
  if (flags.includes("O_DIRECTORY")) {
    // Succeeded directory opens are recorded on getdents/getdents64 so opening a dir for fchdir/stat does not fake list;
    // failed/denied O_DIRECTORY opens still represent a denied/failed list attempt.
    return outcome === "succeeded" ? undefined : "list";
  }
  if (flags.includes("O_CREAT")) return "create";
  if (
    flags.includes("O_WRONLY") ||
    flags.includes("O_RDWR") ||
    flags.includes("O_TRUNC") ||
    flags.includes("O_APPEND")
  ) {
    return "write";
  }
  return "read";
}

function parseCompleteSyscall(
  pid: string,
  syscall: string,
  argsText: string,
  ret: string,
  tail: string,
): ParsedStraceEvent | undefined {
  if (ret === "?") return undefined;
  const outcome = parseOutcome(ret, tail);
  const args = splitTopLevelArgs(argsText);

  switch (syscall) {
    case "openat":
    case "openat2": {
      const dirfdPath = parseDirfdArg(args[0]);
      const rawPath = parseQuotedArg(args[1]);
      if (rawPath === undefined) return undefined;
      const flags = args[2] ?? "";
      const action = classifyOpenAction(flags, outcome);
      if (action === undefined) return undefined;
      return {
        pid,
        syscall,
        action,
        outcome,
        dirfdPath,
        rawPath,
        returnedFdPath: outcome === "succeeded" ? extractReturnedFdPath(tail) : undefined,
        allowNonExistentLeaf: action === "create",
      };
    }
    case "creat": {
      const rawPath = parseQuotedArg(args[0]);
      if (rawPath === undefined) return undefined;
      return {
        pid,
        syscall,
        action: "create",
        outcome,
        dirfdPath: "AT_FDCWD",
        rawPath,
        returnedFdPath: outcome === "succeeded" ? extractReturnedFdPath(tail) : undefined,
        allowNonExistentLeaf: true,
      };
    }
    case "truncate": {
      const rawPath = parseQuotedArg(args[0]);
      if (rawPath === undefined) return undefined;
      return { pid, syscall, action: "write", outcome, dirfdPath: "AT_FDCWD", rawPath };
    }
    case "unlink": {
      const rawPath = parseQuotedArg(args[0]);
      if (rawPath === undefined) return undefined;
      return { pid, syscall, action: "delete", outcome, dirfdPath: "AT_FDCWD", rawPath, allowNonExistentLeaf: true };
    }
    case "unlinkat": {
      const dirfdPath = parseDirfdArg(args[0]);
      const rawPath = parseQuotedArg(args[1]);
      if (rawPath === undefined) return undefined;
      return { pid, syscall, action: "delete", outcome, dirfdPath, rawPath, allowNonExistentLeaf: true };
    }
    case "rename": {
      const rawFrom = parseQuotedArg(args[0]);
      const rawTo = parseQuotedArg(args[1]);
      if (rawFrom === undefined || rawTo === undefined) return undefined;
      return {
        pid,
        syscall,
        action: "rename",
        outcome,
        fromDirfdPath: "AT_FDCWD",
        rawFrom,
        toDirfdPath: "AT_FDCWD",
        rawTo,
        allowNonExistentLeaf: true,
      };
    }
    case "renameat":
    case "renameat2": {
      const fromDirfdPath = parseDirfdArg(args[0]);
      const rawFrom = parseQuotedArg(args[1]);
      const toDirfdPath = parseDirfdArg(args[2]);
      const rawTo = parseQuotedArg(args[3]);
      if (rawFrom === undefined || rawTo === undefined) return undefined;
      return {
        pid,
        syscall,
        action: "rename",
        outcome,
        fromDirfdPath,
        rawFrom,
        toDirfdPath,
        rawTo,
        allowNonExistentLeaf: true,
      };
    }
    case "execve": {
      const rawPath = parseQuotedArg(args[0]);
      if (rawPath === undefined) return undefined;
      return { pid, syscall, action: "execute", outcome, dirfdPath: "AT_FDCWD", rawPath };
    }
    case "execveat": {
      const dirfdPath = parseDirfdArg(args[0]);
      const rawPath = parseQuotedArg(args[1]);
      if (rawPath === undefined) return undefined;
      return { pid, syscall, action: "execute", outcome, dirfdPath, rawPath };
    }
    case "getdents":
    case "getdents64": {
      // Only record non-zero directory reads (or failures) to avoid double-counting final EOF 0-byte read.
      if (ret === "0") return undefined;
      const fdPath = parseDirfdArg(args[0]);
      if (fdPath === undefined || fdPath === "AT_FDCWD") return undefined;
      return { pid, syscall, action: "list", outcome, returnedFdPath: fdPath, rawPath: fdPath };
    }
    case "stat":
    case "lstat":
    case "chmod":
    case "chown": {
      const rawPath = parseQuotedArg(args[0]);
      if (rawPath === undefined) return undefined;
      return { pid, syscall, action: "metadata", outcome, dirfdPath: "AT_FDCWD", rawPath };
    }
    case "newfstatat":
    case "statx":
    case "fchmodat":
    case "fchownat":
    case "utimensat": {
      const dirfdPath = parseDirfdArg(args[0]);
      const rawPath = parseQuotedArg(args[1]);
      if (rawPath === undefined || rawPath === "") return undefined;
      return { pid, syscall, action: "metadata", outcome, dirfdPath, rawPath };
    }
    default:
      return undefined;
  }
}

/** Parses complete `strace -f -qq -y -s 0` log text, reassembling unfinished/resumed per-PID calls. */
export function parseLinuxStraceOutput(text: string): readonly ParsedStraceEvent[] {
  const events: ParsedStraceEvent[] = [];
  const pending = new Map<string, { syscall: string; argsPrefix: string }>();

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;

    const unfinished = UNFINISHED_RE.exec(line);
    if (unfinished) {
      pending.set(unfinished[1]!, { syscall: unfinished[2]!, argsPrefix: unfinished[3]! });
      continue;
    }

    const resumed = RESUMED_RE.exec(line);
    if (resumed) {
      const pid = resumed[1]!;
      const prev = pending.get(pid);
      if (prev !== undefined && prev.syscall === resumed[2]) {
        pending.delete(pid);
        const parsed = parseCompleteSyscall(
          pid,
          prev.syscall,
          `${prev.argsPrefix}${resumed[3]!}`,
          resumed[4]!,
          resumed[5]!,
        );
        if (parsed !== undefined) events.push(parsed);
      }
      continue;
    }

    const complete = LINE_RE.exec(line);
    if (complete) {
      const parsed = parseCompleteSyscall(complete[1]!, complete[2]!, complete[3]!, complete[4]!, complete[5]!);
      if (parsed !== undefined) events.push(parsed);
    }
  }
  return events;
}

function isInsideRoot(root: string, candidate: string): boolean {
  const normRoot = posix.normalize(root).replace(/\/+$/u, "") || "/";
  const normCand = posix.normalize(candidate).replace(/\/+$/u, "") || "/";
  if (normCand === normRoot) return true;
  const prefix = normRoot === "/" ? "/" : `${normRoot}/`;
  return normCand.startsWith(prefix);
}

function relativeToRoot(root: string, candidate: string): string | undefined {
  const normRoot = posix.normalize(root).replace(/\/+$/u, "") || "/";
  const normCand = posix.normalize(candidate).replace(/\/+$/u, "") || "/";
  if (normCand === normRoot) return undefined;
  const prefix = normRoot === "/" ? "/" : `${normRoot}/`;
  if (!normCand.startsWith(prefix)) return undefined;
  const rel = normCand.slice(prefix.length);
  try {
    return assertWorkspaceRelativePath(rel);
  } catch {
    return undefined;
  }
}

interface AnchoredCandidate {
  readonly anchoredToWorkspace: boolean;
  readonly candidatePath: string;
}

function anchorCandidatePath(input: {
  readonly rawPath: string;
  readonly dirfdPath: string | undefined;
  readonly commandCwd: string;
  readonly rawWorkdir: string;
  readonly canonicalRoot: string;
}): AnchoredCandidate {
  const base = input.dirfdPath === undefined || input.dirfdPath === "AT_FDCWD" ? input.commandCwd : input.dirfdPath;
  if (input.rawPath.startsWith("/")) {
    const norm = posix.normalize(input.rawPath);
    const anchored = isInsideRoot(input.canonicalRoot, norm) || isInsideRoot(input.rawWorkdir, norm);
    return { anchoredToWorkspace: anchored, candidatePath: norm };
  }
  const baseInside = isInsideRoot(input.canonicalRoot, base) || isInsideRoot(input.rawWorkdir, base);
  const candidatePath = posix.normalize(posix.join(base, input.rawPath));
  return { anchoredToWorkspace: baseInside, candidatePath };
}

/**
 * Pure folding of parsed strace events + sandbox-resolved canonical paths into a sealed collector result.
 * Exported for deterministic unit testing.
 */
export function foldParsedStraceEvents(input: {
  readonly attemptId: string;
  readonly rawWorkdir: string;
  readonly canonicalRoot: string;
  readonly invocations: readonly {
    readonly commandCwd: string;
    readonly events: readonly ParsedStraceEvent[];
  }[];
  /** Pre-resolved map of `candidatePath` -> canonical realpath inside the sandbox (or `null` when unresolved). */
  readonly resolvedPaths: ReadonlyMap<string, string | null>;
}): WorkspaceAccessCollectorSeal {
  const operations: WorkspaceAccessOperation[] = [];
  const limitations: WorkspaceAccessPartialLimitation[] = [];
  const seenListKeys = new Set<string>();
  let pathEscape: WorkspaceAccessPathEscape | undefined;
  let seq = 0;

  const resolveEndpoint = (
    rawPath: string,
    dirfdPath: string | undefined,
    returnedFdPath: string | undefined,
    commandCwd: string,
  ):
    | { readonly state: "ignore" }
    | { readonly state: "inside"; readonly path: string }
    | { readonly state: "escape" }
    | { readonly state: "unresolved" } => {
    const anchored = anchorCandidatePath({
      rawPath,
      dirfdPath,
      commandCwd,
      rawWorkdir: input.rawWorkdir,
      canonicalRoot: input.canonicalRoot,
    });
    const kernelOrResolved = returnedFdPath ?? input.resolvedPaths.get(anchored.candidatePath);
    if (!anchored.anchoredToWorkspace) {
      if (kernelOrResolved !== undefined && kernelOrResolved !== null) {
        const rel = relativeToRoot(input.canonicalRoot, kernelOrResolved);
        if (rel !== undefined) return { state: "inside", path: rel };
      }
      return { state: "ignore" };
    }
    if (kernelOrResolved === undefined || kernelOrResolved === null) {
      // Check if syntactic path itself climbed outside canonical root (for example `../outside/file`).
      if (
        !isInsideRoot(input.canonicalRoot, anchored.candidatePath) &&
        !isInsideRoot(input.rawWorkdir, anchored.candidatePath)
      ) {
        return { state: "escape" };
      }
      return { state: "unresolved" };
    }
    const normResolved = posix.normalize(kernelOrResolved);
    if (!isInsideRoot(input.canonicalRoot, normResolved)) {
      return { state: "escape" };
    }
    const rel = relativeToRoot(input.canonicalRoot, normResolved);
    if (rel === undefined) {
      // Workspace root directory itself (for example `ls .` / `stat .`): ignore root metadata/list rather than escape.
      return { state: "ignore" };
    }
    return { state: "inside", path: rel };
  };

  for (const inv of input.invocations) {
    for (const ev of inv.events) {
      if (ev.action === "rename") {
        if (ev.rawFrom === undefined || ev.rawTo === undefined) continue;
        const fromRes = resolveEndpoint(ev.rawFrom, ev.fromDirfdPath, undefined, inv.commandCwd);
        const toRes = resolveEndpoint(ev.rawTo, ev.toDirfdPath, undefined, inv.commandCwd);
        if (fromRes.state === "ignore" && toRes.state === "ignore") continue;
        if (fromRes.state === "escape" || (fromRes.state === "ignore" && toRes.state === "inside")) {
          pathEscape ??= { action: "rename", endpoint: "from" };
          continue;
        }
        if (toRes.state === "escape" || (toRes.state === "ignore" && fromRes.state === "inside")) {
          pathEscape ??= { action: "rename", endpoint: "to" };
          continue;
        }
        if (fromRes.state === "unresolved" || toRes.state === "unresolved") {
          limitations.push("path-unresolved");
          continue;
        }
        if (fromRes.state !== "inside" || toRes.state !== "inside") continue;
        operations.push({
          operationId: `${input.attemptId}:${++seq}`,
          action: "rename",
          outcome: ev.outcome,
          from: fromRes.path,
          to: toRes.path,
        });
        continue;
      }

      if (ev.rawPath === undefined) continue;
      const res = resolveEndpoint(ev.rawPath, ev.dirfdPath, ev.returnedFdPath, inv.commandCwd);
      if (res.state === "ignore") continue;
      if (res.state === "escape") {
        pathEscape ??= { action: ev.action, endpoint: "path" };
        continue;
      }
      if (res.state === "unresolved") {
        limitations.push("path-unresolved");
        continue;
      }
      if (ev.action === "list") {
        const listKey = `${ev.pid}:${res.path}:${ev.outcome}`;
        if (seenListKeys.has(listKey)) continue;
        seenListKeys.add(listKey);
      }
      operations.push({
        operationId: `${input.attemptId}:${++seq}`,
        action: ev.action,
        outcome: ev.outcome,
        path: res.path,
      });
    }
  }

  const collection = sealWorkspaceAccessOperations({
    operations,
    limitations,
  });
  return pathEscape === undefined ? { collection } : { collection, pathEscape };
}

async function resolvePathsInSandbox(
  sandbox: Sandbox,
  paths: ReadonlyArray<{ readonly candidatePath: string; readonly allowNonExistentLeaf: boolean }>,
): Promise<Map<string, string | null>> {
  const result = new Map<string, string | null>();
  if (paths.length === 0) return result;
  const payload = JSON.stringify(paths);
  const script = `node -e '
const fs = require("node:fs");
const path = require("node:path");
const items = JSON.parse(process.argv[1]);
const out = {};
for (const item of items) {
  const cand = item.candidatePath;
  try {
    out[cand] = fs.realpathSync(cand);
    continue;
  } catch (e) {
    if (!item.allowNonExistentLeaf || !e || e.code !== "ENOENT") {
      out[cand] = null;
      continue;
    }
  }
  const tail = [];
  let cur = cand;
  let resolved = null;
  while (cur.length > 1) {
    const base = path.posix.basename(cur);
    const parent = path.posix.dirname(cur);
    if (!base || base === "." || base === "..") break;
    tail.unshift(base);
    if (parent === cur) break;
    cur = parent;
    try {
      const anc = fs.realpathSync(cur);
      resolved = path.posix.join(anc, ...tail);
      break;
    } catch (e) {
      if (!e || e.code !== "ENOENT") break;
    }
  }
  out[cand] = resolved;
}
process.stdout.write(JSON.stringify(out));
' ${JSON.stringify(payload)}`;
  const res = await sandbox.runShell(script);
  if (res.exitCode === 0 && res.stdout.trim().length > 0) {
    const parsed = JSON.parse(res.stdout) as Record<string, string | null>;
    for (const [k, v] of Object.entries(parsed)) result.set(k, v);
  }
  return result;
}

/**
 * Provider-neutral OS-level workspace access collector backed by Linux `strace -f -qq -y -s 0`.
 *
 * Traces ONLY Agent runtime commands & child processes dispatched through `agentSandbox`;
 * Eval prepare, test Sandbox API, build, cache, and cleanup commands never enter this collector.
 */
export const linuxStraceWorkspaceAccessCollectorFactory: WorkspaceAccessCollectorFactory = async ({
  attemptId,
  workdir,
  sandbox,
}): Promise<WorkspaceAccessCollectorSession> => {
  const traceDir = `/tmp/.niceeval-wsa-${randomBytes(8).toString("hex")}`;
  const probe = await sandbox.runShell(
    `set -eu
command -v strace >/dev/null
strace -f -qq -e trace=openat -o /dev/null -- true
mkdir -p ${JSON.stringify(traceDir)}
chmod 777 ${JSON.stringify(traceDir)}
realpath ${JSON.stringify(workdir)}`,
  );
  if (probe.exitCode !== 0) {
    throw new Error(`strace workspace access collector unavailable: ${probe.stderr || probe.stdout}`);
  }
  const canonicalRoot = probe.stdout.trim().split(/\r?\n/).at(-1)?.trim();
  if (!canonicalRoot || !canonicalRoot.startsWith("/")) {
    throw new Error(`Could not resolve canonical workspace root for ${workdir}`);
  }

  let commandSeq = 0;
  const recordedLogs: { readonly logPath: string; readonly commandCwd: string }[] = [];
  const nextLog = (cwd?: string): string => {
    const logPath = `${traceDir}/cmd-${++commandSeq}.log`;
    recordedLogs.push({ logPath, commandCwd: resolveSandboxPath(workdir, cwd) });
    return logPath;
  };
  const straceArgsFor = (logPath: string, cmd: string, args: readonly string[] = []): string[] => [
    "-f",
    "-qq",
    "-y",
    "-s",
    "0",
    "-e",
    LINUX_STRACE_TRACE_EXPR,
    "-o",
    logPath,
    "--",
    cmd,
    ...args,
  ];

  const agentSandbox: Sandbox = {
    get workdir() {
      return sandbox.workdir;
    },
    get nativeInstanceId() {
      return sandbox.nativeInstanceId;
    },
    get sandboxId() {
      return sandbox.sandboxId;
    },
    get otlpHost() {
      return sandbox.otlpHost;
    },
    runCommand(cmd: string, args?: readonly string[], opts?: CommandOptions) {
      const logPath = nextLog(opts?.cwd);
      return sandbox.runCommand("strace", straceArgsFor(logPath, cmd, args), opts);
    },
    runShell(script: string, opts?: CommandOptions) {
      const logPath = nextLog(opts?.cwd);
      return sandbox.runCommand("strace", straceArgsFor(logPath, "bash", ["-c", script]), opts);
    },
    runCommandOrThrow(cmd: string, args?: readonly string[], opts?: CommandOptions) {
      const logPath = nextLog(opts?.cwd);
      return sandbox.runCommandOrThrow("strace", straceArgsFor(logPath, cmd, args), opts);
    },
    runShellOrThrow(script: string, opts?: CommandOptions) {
      const logPath = nextLog(opts?.cwd);
      return sandbox.runCommandOrThrow("strace", straceArgsFor(logPath, "bash", ["-c", script]), opts);
    },
    startCommand(cmd: string, args?: readonly string[], opts?: CommandOptions) {
      const logPath = nextLog(opts?.cwd);
      return sandbox.startCommand("strace", straceArgsFor(logPath, cmd, args), opts);
    },
    startShell(script: string, opts?: CommandOptions) {
      const logPath = nextLog(opts?.cwd);
      return sandbox.startCommand("strace", straceArgsFor(logPath, "bash", ["-c", script]), opts);
    },
    readText: (path) => sandbox.readText(path),
    writeText: (path, content) => sandbox.writeText(path, content),
    readBytes: (path) => sandbox.readBytes(path),
    writeBytes: (path, content) => sandbox.writeBytes(path, content),
    pathExists: (path) => sandbox.pathExists(path),
    upload: (content, targetPath) => sandbox.upload(content, targetPath),
    uploadFile: (source, targetPath) => sandbox.uploadFile(source, targetPath),
    uploadDirectory: (sourceDir, targetDir, options) => sandbox.uploadDirectory(sourceDir, targetDir, options),
    downloadFile: (sourcePath, target) => sandbox.downloadFile(sourcePath, target),
    downloadDirectory: (sourceDir, targetDir, options) => sandbox.downloadDirectory(sourceDir, targetDir, options),
    stop: () => sandbox.stop(),
    ...(sandbox.appendLog === undefined ? {} : { appendLog: (line: string) => sandbox.appendLog!(line) }),
  };

  inheritSandboxCapabilities(sandbox, agentSandbox);
  try {
    const caps = sandboxCapabilities(sandbox);
    if (caps.managedProcess._tag === "Supported") {
      const baseStart = caps.managedProcess.value;
      registerSandboxCapabilities(agentSandbox, {
        ...caps,
        managedProcess: supportedBackendCapability((input: ManagedProcessStart) => {
          const logPath = nextLog(input.cwd);
          const [cmd, ...rest] = input.argv;
          return baseStart({
            ...input,
            argv: ["strace", ...straceArgsFor(logPath, cmd, rest)],
          });
        }),
      });
    }
  } catch {
    // Raw custom sandboxes without registered backend capabilities keep inherited defaults.
  }

  return {
    agentSandbox,
    async seal(): Promise<WorkspaceAccessCollectorSeal> {
      try {
        const invocations: { readonly commandCwd: string; readonly events: readonly ParsedStraceEvent[] }[] = [];
        const toResolve = new Map<string, boolean>();
        let streamLost = false;

        for (const entry of recordedLogs) {
          let logText: string;
          try {
            logText = await sandbox.readText(entry.logPath);
          } catch {
            streamLost = true;
            continue;
          }
          const events = parseLinuxStraceOutput(logText);
          invocations.push({ commandCwd: entry.commandCwd, events });
          for (const ev of events) {
            if (ev.action === "rename") {
              if (ev.rawFrom !== undefined) {
                const a = anchorCandidatePath({
                  rawPath: ev.rawFrom,
                  dirfdPath: ev.fromDirfdPath,
                  commandCwd: entry.commandCwd,
                  rawWorkdir: workdir,
                  canonicalRoot,
                });
                toResolve.set(a.candidatePath, true);
              }
              if (ev.rawTo !== undefined) {
                const a = anchorCandidatePath({
                  rawPath: ev.rawTo,
                  dirfdPath: ev.toDirfdPath,
                  commandCwd: entry.commandCwd,
                  rawWorkdir: workdir,
                  canonicalRoot,
                });
                toResolve.set(a.candidatePath, true);
              }
            } else if (ev.rawPath !== undefined && ev.returnedFdPath === undefined) {
              const a = anchorCandidatePath({
                rawPath: ev.rawPath,
                dirfdPath: ev.dirfdPath,
                commandCwd: entry.commandCwd,
                rawWorkdir: workdir,
                canonicalRoot,
              });
              if (a.anchoredToWorkspace) {
                const prev = toResolve.get(a.candidatePath) ?? false;
                toResolve.set(a.candidatePath, prev || ev.allowNonExistentLeaf === true);
              }
            }
          }
        }

        if (streamLost && invocations.length === 0 && recordedLogs.length > 0) {
          return {
            collection: { state: "unavailable", reason: "stream-lost-before-first-operation" },
          };
        }

        const resolvedPaths = await resolvePathsInSandbox(
          sandbox,
          [...toResolve.entries()].map(([candidatePath, allowNonExistentLeaf]) => ({
            candidatePath,
            allowNonExistentLeaf,
          })),
        );

        const folded = foldParsedStraceEvents({
          attemptId,
          rawWorkdir: workdir,
          canonicalRoot,
          invocations,
          resolvedPaths,
        });

        if (streamLost) {
          if (folded.collection.state === "complete") {
            return {
              ...folded,
              collection: {
                state: "partial",
                operations: folded.collection.operations,
                limitations: ["stream-lost"],
              },
            };
          }
          if (folded.collection.state === "partial") {
            const merged = folded.collection.limitations.includes("stream-lost")
              ? folded.collection.limitations
              : ([...folded.collection.limitations, "stream-lost"] as const);
            return {
              ...folded,
              collection: { ...folded.collection, limitations: merged },
            };
          }
        }
        return folded;
      } finally {
        await sandbox.runShell(`rm -rf ${JSON.stringify(traceDir)}`).catch(() => {});
      }
    },
  };
};
