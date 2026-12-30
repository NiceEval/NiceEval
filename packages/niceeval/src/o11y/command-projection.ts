// command projection 的唯一 normalizer，以及面向 shell-only Adapter 的严格单命令解析器。
// `commandProjection` 只消费 Adapter 已确认的 original argv；`projectShellCommand` 只在
// 协议仅交付单条 shell 文本时，按 POSIX 单命令子集严格还原 argv，对任何复合或动态语法一律
// 失败闭合为 opaque。

import type {
  CommandProjection,
  LogicalCommandInvocation,
  LogicalCommandNormalizer,
  OriginalCommandInvocation,
  OriginalCommandOpaqueReason,
  StreamEvent,
} from "./types.ts";

export const LOGICAL_COMMAND_NORMALIZER: LogicalCommandNormalizer = "logical-command/v1";
export const UNCLASSIFIED_TOOL_ACTIONS_REASON =
  "The source protocol did not classify every tool operation as command or not-command.";

type OpaqueOriginalCommandInvocation = Extract<OriginalCommandInvocation, { readonly state: "opaque" }>;

function isOpaqueOriginalCommand(original: OriginalCommandInvocation): original is OpaqueOriginalCommandInvocation {
  return original.state === "opaque";
}

/** 已确认不是 command 的 tool operation。 */
export function notCommandProjection(): CommandProjection {
  return { kind: "not-command" };
}

/**
 * 用 Adapter 已确认的 original invocation 创建完整投影。
 * original 是 opaque 时仍保留其原因；available 时一律走本文件的同一 normalizer。
 */
export function commandProjection(original: OriginalCommandInvocation): CommandProjection {
  const copiedOriginal = copyOriginal(original);
  return {
    kind: "command",
    original: copiedOriginal,
    logical: normalizeLogicalCommand(copiedOriginal),
  };
}

/** 原生协议只给 shell source、已脱敏或已截断时的 command 分类快捷入口。 */
export function opaqueCommandProjection(reason: OriginalCommandOpaqueReason): CommandProjection {
  return commandProjection({ state: "opaque", reason });
}

interface ShellToken {
  readonly value: string;
  readonly quoted: boolean;
  readonly hasUnquotedAssignmentPrefix: boolean;
}

type ShellTokenizeResult =
  | { readonly ok: true; readonly tokens: readonly ShellToken[] }
  | { readonly ok: false; readonly reason: "compound-shell" | "dynamic-shell" };

const COMPOUND_SHELL_KEYWORDS = new Set([
  "if",
  "then",
  "elif",
  "else",
  "fi",
  "for",
  "while",
  "until",
  "do",
  "done",
  "case",
  "esac",
  "select",
  "function",
  "coproc",
  "time",
  "!",
]);

const INLINE_SHELL_EXECUTABLES = new Set([
  "sh",
  "/bin/sh",
  "/usr/bin/sh",
  "bash",
  "/bin/bash",
  "/usr/bin/bash",
  "zsh",
  "/bin/zsh",
  "/usr/bin/zsh",
  "dash",
  "/bin/dash",
  "/usr/bin/dash",
  "ksh",
  "/bin/ksh",
  "/usr/bin/ksh",
  "ash",
  "/bin/ash",
  "/usr/bin/ash",
]);

/**
 * 面向仅交付 shell 文本的 Adapter 的严格单命令投影器。
 *
 * 仅在输入可以无歧义解析为单条静态 POSIX 命令（允许最多解包一层精确 shell wrapper）时
 * 产出 available argv，并经 `commandProjection(...)` 走同一 `logical-command/v1` normalizer；
 * 任何复合语法、动态展开、不安全 wrapper 或非字符串/空命令一律失败闭合为 opaque。
 */
export function projectShellCommand(rawCommand: unknown): CommandProjection {
  if (typeof rawCommand !== "string") return opaqueCommandProjection("unsupported-protocol");
  return projectParsedShellCommand(rawCommand, true);
}

function projectParsedShellCommand(source: string, allowWrapperUnwrap: boolean): CommandProjection {
  if (source.trim().length === 0) return opaqueCommandProjection("unsupported-protocol");

  const parsed = parseShellTokens(source);
  if (!parsed.ok) return opaqueCommandProjection(parsed.reason);

  const { tokens } = parsed;
  if (tokens.length === 0) return opaqueCommandProjection("unsupported-protocol");

  if (
    allowWrapperUnwrap &&
    tokens.length === 3 &&
    !tokens[0].quoted &&
    !tokens[1].quoted &&
    isExactShellWrapper(tokens[0].value, tokens[1].value)
  ) {
    return projectParsedShellCommand(tokens[2].value, false);
  }

  const [first, ...rest] = tokens;
  if (first.value.length === 0) return opaqueCommandProjection("unsupported-protocol");

  const args = rest.map((token) => token.value);
  if (isOpaqueInlineShellInvocation(first.value, args)) {
    return opaqueCommandProjection("compound-shell");
  }

  return commandProjection({
    state: "available",
    executable: first.value,
    args,
  });
}

function isExactShellWrapper(executable: string, flag: string): boolean {
  if (executable === "/bin/bash" || executable === "bash") return flag === "-lc" || flag === "-c";
  if (executable === "/bin/sh" || executable === "sh") return flag === "-c";
  return false;
}

function isOpaqueInlineShellInvocation(executable: string, args: readonly string[]): boolean {
  if (!INLINE_SHELL_EXECUTABLES.has(executable)) return false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--" || arg === "-" || arg === "+" || (!arg.startsWith("-") && !arg.startsWith("+"))) {
      return false;
    }
    if (arg.startsWith("--")) continue;
    if (arg === "-o" || arg === "+o") {
      i += 1;
      continue;
    }
    if (arg.startsWith("-") && arg.slice(1).includes("c")) return true;
  }
  return false;
}

function isShellNameStart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
}

function isShellNamePart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return isShellNameStart(ch) || (code >= 48 && code <= 57);
}

function parseShellTokens(source: string): ShellTokenizeResult {
  const tokens: ShellToken[] = [];
  let inToken = false;
  let current = "";
  let tokenQuoted = false;
  let assignmentState: "start" | "name" | "plus" | "matched" | "none" = "start";

  const flushToken = ():
    | { readonly ok: true }
    | { readonly ok: false; readonly reason: "compound-shell" | "dynamic-shell" } => {
    if (!inToken) return { ok: true };
    const token: ShellToken = {
      value: current,
      quoted: tokenQuoted,
      hasUnquotedAssignmentPrefix: assignmentState === "matched",
    };
    inToken = false;
    current = "";
    tokenQuoted = false;
    assignmentState = "start";

    if (tokens.length === 0) {
      if (token.hasUnquotedAssignmentPrefix) return { ok: false, reason: "compound-shell" };
      if (!token.quoted && COMPOUND_SHELL_KEYWORDS.has(token.value)) return { ok: false, reason: "compound-shell" };
      if (!token.quoted && token.value === "eval") return { ok: false, reason: "dynamic-shell" };
    }
    tokens.push(token);
    return { ok: true };
  };

  for (let i = 0; i < source.length; ) {
    const ch = source[i];

    if (ch === " " || ch === "\t") {
      const flushed = flushToken();
      if (!flushed.ok) return flushed;
      i += 1;
      continue;
    }

    if (ch === "\n" || ch === "\r") {
      return { ok: false, reason: "compound-shell" };
    }

    if (!inToken && ch === "#") {
      return { ok: false, reason: "compound-shell" };
    }

    if (
      ch === "|" ||
      ch === "&" ||
      ch === ";" ||
      ch === ">" ||
      ch === "<" ||
      ch === "(" ||
      ch === ")" ||
      ch === "{" ||
      ch === "}"
    ) {
      return { ok: false, reason: "compound-shell" };
    }

    if (ch === "$" || ch === "`" || ch === "*" || ch === "?" || ch === "[") {
      return { ok: false, reason: "dynamic-shell" };
    }

    if (!inToken && ch === "~") {
      return { ok: false, reason: "dynamic-shell" };
    }

    if (ch === "\\") {
      if (i + 1 >= source.length) return { ok: false, reason: "dynamic-shell" };
      const next = source[i + 1];
      if (next === "\n") {
        i += 2;
        continue;
      }
      if (next === "\r" && source[i + 2] === "\n") {
        i += 3;
        continue;
      }
      inToken = true;
      tokenQuoted = true;
      if (assignmentState !== "matched") assignmentState = "none";
      current += next;
      i += 2;
      continue;
    }

    if (ch === "'") {
      inToken = true;
      tokenQuoted = true;
      if (assignmentState !== "matched") assignmentState = "none";
      i += 1;
      while (i < source.length && source[i] !== "'") {
        current += source[i];
        i += 1;
      }
      if (i >= source.length) return { ok: false, reason: "dynamic-shell" };
      i += 1;
      continue;
    }

    if (ch === '"') {
      inToken = true;
      tokenQuoted = true;
      if (assignmentState !== "matched") assignmentState = "none";
      i += 1;
      while (i < source.length && source[i] !== '"') {
        const dch = source[i];
        if (dch === "$" || dch === "`") return { ok: false, reason: "dynamic-shell" };
        if (dch === "\\") {
          if (i + 1 >= source.length) return { ok: false, reason: "dynamic-shell" };
          const next = source[i + 1];
          if (next === '"' || next === "\\" || next === "$" || next === "`") {
            current += next;
            i += 2;
            continue;
          }
          if (next === "\n") {
            i += 2;
            continue;
          }
          if (next === "\r" && source[i + 2] === "\n") {
            i += 3;
            continue;
          }
          current += `\\${next}`;
          i += 2;
          continue;
        }
        current += dch;
        i += 1;
      }
      if (i >= source.length) return { ok: false, reason: "dynamic-shell" };
      i += 1;
      continue;
    }

    inToken = true;
    if (assignmentState === "start") {
      assignmentState = isShellNameStart(ch) ? "name" : "none";
    } else if (assignmentState === "name") {
      if (ch === "=") assignmentState = "matched";
      else if (ch === "+") assignmentState = "plus";
      else if (!isShellNamePart(ch)) assignmentState = "none";
    } else if (assignmentState === "plus") {
      assignmentState = ch === "=" ? "matched" : "none";
    }
    current += ch;
    i += 1;
  }

  const flushed = flushToken();
  if (!flushed.ok) return flushed;
  return { ok: true, tokens };
}

/**
 * 旧的或协议中立的 producer 没有给每笔 tool operation 分类时，不能继续声明 actions complete。
 * 它只检查 Adapter 是否已经交付 classification，不读取 name、input 或 command source。
 */
export function unclassifiedToolActionsCoverage(
  events: readonly StreamEvent[],
): { readonly actions: { readonly status: "partial"; readonly reason: string } } | undefined {
  const unclassified = events.some(
    (event) =>
      event.type === "operation.started" && event.operation.kind === "tool" && event.operation.command === undefined,
  );
  return unclassified
    ? {
        actions: {
          status: "partial",
          reason: UNCLASSIFIED_TOOL_ACTIONS_REASON,
        },
      }
    : undefined;
}

/**
 * `logical-command/v1` 的纯 normalizer。
 *
 * 仅 transparent 地处理 exact `pnpm exec`、`pnpm --silent exec` 和无 runner option 的
 * `npx <target>`；未识别 wrapper form 保留 original，但 logical 变为 opaque。
 */
export function normalizeLogicalCommand(original: OriginalCommandInvocation): LogicalCommandInvocation {
  if (isOpaqueOriginalCommand(original)) {
    return {
      state: "opaque",
      normalizer: LOGICAL_COMMAND_NORMALIZER,
      reason: "original-opaque",
      originalReason: original.reason,
    };
  }

  if (original.executable === "pnpm") return normalizePnpmExec(original.args);
  if (original.executable === "npx") return normalizeNpx(original.args);

  return availableLogicalCommand(original.executable, original.args, "identity");
}

function copyOriginal(original: OriginalCommandInvocation): OriginalCommandInvocation {
  if (isOpaqueOriginalCommand(original)) return { state: "opaque", reason: original.reason };
  if (original.executable.length === 0) {
    throw new TypeError("available original command executable must not be empty");
  }
  if (!Array.isArray(original.args) || !original.args.every((token) => typeof token === "string")) {
    throw new TypeError("available original command argv must contain only string tokens");
  }
  return {
    state: "available",
    executable: original.executable,
    args: [...original.args],
  };
}

function normalizePnpmExec(args: readonly string[]): LogicalCommandInvocation {
  if (args[0] === "exec") return pnpmTarget(args, 1);
  if (args[0] === "--silent" && args[1] === "exec") return pnpmTarget(args, 2);
  if (args.some(isRecursivePnpmOption)) return opaqueLogicalCommand("multiple-executions");
  return opaqueLogicalCommand("unsupported-wrapper-form");
}

function pnpmTarget(args: readonly string[], targetIndex: number): LogicalCommandInvocation {
  const target = args[targetIndex];
  if (target === undefined || target.length === 0 || target === "--" || target.startsWith("-")) {
    return opaqueLogicalCommand("ambiguous-wrapper-target");
  }
  return availableLogicalCommand(target, args.slice(targetIndex + 1), "pnpm-exec");
}

function normalizeNpx(args: readonly string[]): LogicalCommandInvocation {
  const target = args[0];
  if (target === undefined || target.length === 0 || target.startsWith("-")) {
    return opaqueLogicalCommand("unsupported-wrapper-form");
  }
  return availableLogicalCommand(target, args.slice(1), "npx");
}

function isRecursivePnpmOption(token: string): boolean {
  return token === "-r" || token === "--recursive";
}

function availableLogicalCommand(
  executable: string,
  args: readonly string[],
  normalization: "identity" | "pnpm-exec" | "npx",
): LogicalCommandInvocation {
  return {
    state: "available",
    executable,
    args: [...args],
    normalizer: LOGICAL_COMMAND_NORMALIZER,
    normalization,
  };
}

function opaqueLogicalCommand(
  reason: "unsupported-wrapper-form" | "ambiguous-wrapper-target" | "multiple-executions",
): LogicalCommandInvocation {
  return {
    state: "opaque",
    normalizer: LOGICAL_COMMAND_NORMALIZER,
    reason,
  };
}
