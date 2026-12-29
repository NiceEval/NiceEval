// Composable, before-cacheable Sandbox preset actions & host-side endpoint preflight helpers.
//
// Keeps common environment setup (CLI tools, pinned Node.js, pinned Codex CLI, workspace
// instructions, and pre-allocation gateway reachability checks) declarative, deterministic,
// and eligible for RunPrepared before-cache snapshots across Docker, E2B, OpenSandbox, and
// InstaBox so downstream benchmarks do not duplicate shell boilerplate.

import { createHash } from "node:crypto";
import { posix } from "node:path";
import { DEFAULT_CODEX_CLI_VERSION, resolveExactCliVersion } from "../agents/coding-cli-versions.ts";
import {
  CF_ACCESS_CLIENT_ID_HEADER,
  CF_ACCESS_CLIENT_SECRET_HEADER,
  hasHeaderCaseInsensitive,
  resolveCloudflareAccessCredentials,
} from "../shared/cloudflare-access.ts";
import { changeFrequency, type SandboxAction, type SandboxActionRef, type SandboxCapability } from "./action.ts";
import { shell } from "./commands.ts";
import { sandboxLayer, type SandboxLayer } from "./layer.ts";
import { redactSensitiveText } from "./redaction.ts";
import { shellQuote } from "./shell.ts";

// ───────────────────────── Shared validation & shell helpers ─────────────────────────

const CONTROL_CHARS = /[\x00-\x1f\x7f]/;
const DEBIAN_PACKAGE_NAME = /^[a-z0-9][a-z0-9+.-]*$/;
const ENV_VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const SAFE_POSIX_BIN_DIR = /^\/(?:[A-Za-z0-9._+-]+\/)*[A-Za-z0-9._+-]+$/;
const EXACT_SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const BUILTIN_COMMON_CLI_TOOLS = new Set<CommonCliTool>(["ripgrep", "jq", "python3"]);
const DEFAULT_COMMON_CLI_TOOLS: readonly CommonCliTool[] = ["jq", "python3", "ripgrep"];
const DEFAULT_NPM_REGISTRY_URL = "https://registry.npmjs.org";
const DEFAULT_BIN_DIR = "/usr/local/bin";
const DEFAULT_ENDPOINT_TIMEOUT_MS = 10_000;
const PRESET_ACTION_KEYS = ["id", "label", "changeFrequency", "dependsOn", "requires", "provides"] as const;

/** Shared optional scheduling metadata for declarative preset {@link SandboxAction} factories. */
export interface PresetActionOptions {
  /** Action identifier used for DAG references (`actionRef`), diagnostics, and identity. */
  readonly id?: string | undefined;
  /** Human-readable display label shown in progress lines and `--dry=steps`; does not affect identity. */
  readonly label?: string | undefined;
  /** Scheduling hint controlling order among dependency-ready before-actions (for example, `changeFrequency.rare`). */
  readonly changeFrequency?: number | undefined;
  /** Explicit action dependencies that must complete before this action runs. */
  readonly dependsOn?: readonly SandboxActionRef[] | undefined;
  /** Capabilities required before this action runs. */
  readonly requires?: readonly SandboxCapability[] | undefined;
  /** Capabilities provided after this action completes. */
  readonly provides?: readonly SandboxCapability[] | undefined;
}

function assertPlainRecord(value: unknown, path: string): asserts value is globalThis.Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${path} must be an object`);
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError(`${path} must be a plain object`);
  }
}

function assertOnlyKeys(value: globalThis.Record<string, unknown>, allowed: ReadonlySet<string>, path: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new TypeError(`${path}.${key} is not supported`);
  }
}

function assertNonEmptyControlFreeString(value: unknown, path: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new TypeError(`${path} must be a non-empty string`);
  }
  if (CONTROL_CHARS.test(value)) {
    throw new TypeError(`${path} must not contain control characters`);
  }
  return value;
}

function assertOptionalBoolean(value: unknown, path: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw new TypeError(`${path} must be a boolean`);
  }
  return value;
}

function buildRunRootHelper(): string {
  return 'run_root() { if [ "$(id -u)" -eq 0 ]; then "$@"; elif command -v sudo >/dev/null 2>&1; then sudo -n "$@"; else "$@"; fi; }';
}

function buildInstallCmdHelper(): readonly string[] {
  return [
    "install_cmd() {",
    '  if [ -d "$BIN_DIR" ]; then',
    '    if [ -w "$BIN_DIR" ]; then "$@"; return; fi',
    "  else",
    '    PARENT=$(dirname "$BIN_DIR")',
    '    if [ -d "$PARENT" ] && [ -w "$PARENT" ]; then "$@"; return; fi',
    "  fi",
    '  run_root "$@"',
    "}",
  ];
}

function normalizeRegistryUrl(value: unknown, factory: string): string {
  if (value === undefined) return DEFAULT_NPM_REGISTRY_URL;
  const raw = assertNonEmptyControlFreeString(value, `${factory} options.registryUrl`).trim();
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new TypeError(`${factory} options.registryUrl must be a valid HTTP or HTTPS URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new TypeError(`${factory} options.registryUrl must use http or https`);
  }
  if (parsed.username || parsed.password) {
    throw new TypeError(`${factory} options.registryUrl must not embed credentials`);
  }
  if (parsed.search || parsed.hash) {
    throw new TypeError(`${factory} options.registryUrl must not include a query or fragment`);
  }
  const pathname = parsed.pathname.replace(/\/+$/u, "");
  return `${parsed.origin}${pathname}`;
}

function normalizeBinDir(value: unknown, factory: string): string {
  if (value === undefined) return DEFAULT_BIN_DIR;
  const raw = assertNonEmptyControlFreeString(value, `${factory} options.binDir`);
  if (!posix.isAbsolute(raw)) {
    throw new TypeError(`${factory} options.binDir must be an absolute POSIX path`);
  }
  if (raw.split("/").includes("..")) {
    throw new TypeError(`${factory} options.binDir must not contain '..' segments`);
  }
  const normalized = posix.normalize(raw).replace(/\/+$/u, "");
  if (normalized === "" || normalized === "/" || !SAFE_POSIX_BIN_DIR.test(normalized)) {
    throw new TypeError(
      `${factory} options.binDir must be a safe absolute POSIX directory path, got ${JSON.stringify(value)}`,
    );
  }
  return normalized;
}

function buildPresetShellAction(params: {
  readonly defaultId: string;
  readonly defaultLabel: string;
  readonly defaultChangeFrequency: number;
  readonly defaultUser?: string | undefined;
  readonly options: (PresetActionOptions & { readonly user?: string | undefined }) | undefined;
  readonly command: string;
}): SandboxAction {
  const opts = params.options;
  const id = opts?.id === undefined ? params.defaultId : opts.id;
  const label = opts?.label === undefined ? params.defaultLabel : opts.label;
  const freq = opts?.changeFrequency === undefined ? params.defaultChangeFrequency : opts.changeFrequency;
  const user = opts?.user === undefined ? params.defaultUser : opts.user;
  return shell({
    id,
    label,
    changeFrequency: freq,
    ...(user !== undefined ? { user } : {}),
    ...(opts?.dependsOn !== undefined ? { dependsOn: opts.dependsOn } : {}),
    ...(opts?.requires !== undefined ? { requires: opts.requires } : {}),
    ...(opts?.provides !== undefined ? { provides: opts.provides } : {}),
    command: params.command,
  });
}

// ───────────────────────── 1. commonCliTools ─────────────────────────

/** Supported built-in CLI tools installed by {@link commonCliTools}. */
export type CommonCliTool = "ripgrep" | "jq" | "python3";

/** Options for {@link commonCliTools} and {@link commonCliToolsLayer}. */
export interface CommonCliToolsOptions extends PresetActionOptions {
  /**
   * Built-in CLI tools to ensure are available inside the Sandbox.
   * Defaults to `["ripgrep", "jq", "python3"]` and is sorted and deduplicated for stable identity.
   */
  readonly tools?: readonly CommonCliTool[] | undefined;
  /**
   * Ensure `python` resolves to `python3` (symlinking `/usr/local/bin/python` when absent).
   * Defaults to `true` when `"python3"` is included in `tools`, otherwise `false`.
   */
  readonly pythonSymlink?: boolean | undefined;
  /**
   * Additional Debian/Ubuntu apt packages to ensure are installed alongside `tools`.
   * Each name must match `^[a-z0-9][a-z0-9+.-]*$`; sorted and deduplicated for stable identity.
   */
  readonly extraAptPackages?: readonly string[] | undefined;
  /** Sandbox user under which the tool check and installation runs; defaults to `"root"`. */
  readonly user?: string | undefined;
}

interface NormalizedCommonCliToolsOptions {
  readonly tools: readonly CommonCliTool[];
  readonly pythonSymlink: boolean;
  readonly extraAptPackages: readonly string[];
}

function normalizeCommonCliToolsOptions(options: CommonCliToolsOptions | undefined): NormalizedCommonCliToolsOptions {
  if (options !== undefined) {
    assertPlainRecord(options, "commonCliTools options");
    assertOnlyKeys(
      options,
      new Set(["tools", "pythonSymlink", "extraAptPackages", "user", ...PRESET_ACTION_KEYS]),
      "commonCliTools options",
    );
  }

  let tools: CommonCliTool[];
  if (options?.tools === undefined) {
    tools = [...DEFAULT_COMMON_CLI_TOOLS];
  } else {
    if (!Array.isArray(options.tools)) {
      throw new TypeError("commonCliTools options.tools must be an array");
    }
    const unique = new Set<CommonCliTool>();
    for (let index = 0; index < options.tools.length; index++) {
      const entry = options.tools[index];
      if (typeof entry !== "string" || !BUILTIN_COMMON_CLI_TOOLS.has(entry as CommonCliTool)) {
        throw new TypeError(
          `commonCliTools options.tools[${index}] must be one of "ripgrep", "jq", or "python3", got ${JSON.stringify(entry)}`,
        );
      }
      unique.add(entry as CommonCliTool);
    }
    tools = [...unique].sort();
  }

  const explicitPythonSymlink = assertOptionalBoolean(options?.pythonSymlink, "commonCliTools options.pythonSymlink");
  const pythonSymlink = explicitPythonSymlink ?? tools.includes("python3");

  let extraAptPackages: string[];
  if (options?.extraAptPackages === undefined) {
    extraAptPackages = [];
  } else {
    if (!Array.isArray(options.extraAptPackages)) {
      throw new TypeError("commonCliTools options.extraAptPackages must be an array");
    }
    const unique = new Set<string>();
    for (let index = 0; index < options.extraAptPackages.length; index++) {
      const pkg = options.extraAptPackages[index];
      if (typeof pkg !== "string" || !DEBIAN_PACKAGE_NAME.test(pkg)) {
        throw new TypeError(
          `commonCliTools options.extraAptPackages[${index}] must be a valid Debian package name matching /^[a-z0-9][a-z0-9+.-]*$/, got ${JSON.stringify(pkg)}`,
        );
      }
      unique.add(pkg);
    }
    extraAptPackages = [...unique].sort();
  }

  if (tools.length === 0 && extraAptPackages.length === 0 && !pythonSymlink) {
    throw new TypeError("commonCliTools requires at least one tool, extraAptPackages entry, or pythonSymlink");
  }

  return { tools, pythonSymlink, extraAptPackages };
}

function buildCommonCliToolsScript(normalized: NormalizedCommonCliToolsOptions): string {
  const toolSet = new Set<string>(normalized.tools);
  const extraOnly = normalized.extraAptPackages.filter((pkg) => !toolSet.has(pkg));

  const checkLines: string[] = [];
  const missingChecks: string[] = ['MISSING=""'];

  if (toolSet.has("jq")) {
    checkLines.push("  command -v jq >/dev/null 2>&1 || return 1");
    missingChecks.push('command -v jq >/dev/null 2>&1 || MISSING="$MISSING jq"');
  }
  if (toolSet.has("python3")) {
    checkLines.push("  command -v python3 >/dev/null 2>&1 || return 1");
    missingChecks.push('command -v python3 >/dev/null 2>&1 || MISSING="$MISSING python3"');
  }
  if (toolSet.has("ripgrep")) {
    checkLines.push("  command -v rg >/dev/null 2>&1 || return 1");
    missingChecks.push('command -v rg >/dev/null 2>&1 || MISSING="$MISSING ripgrep"');
  }
  if (normalized.pythonSymlink) {
    checkLines.push("  command -v python >/dev/null 2>&1 || return 1");
  }
  for (const pkg of extraOnly) {
    const check = `dpkg-query -W -f='\${Status}\\n' ${shellQuote(pkg)} 2>/dev/null | grep -qx 'install ok installed'`;
    checkLines.push(`  ${check} || return 1`);
    missingChecks.push(`${check} || MISSING="$MISSING ${pkg}"`);
  }

  const lines: string[] = [
    "set -eu",
    buildRunRootHelper(),
    "check_tools() {",
    ...checkLines,
    "}",
    "if check_tools; then exit 0; fi",
    ...missingChecks,
  ];
  if (normalized.tools.length > 0 || extraOnly.length > 0) {
    lines.push(
      'if [ -n "$MISSING" ]; then',
      "  command -v apt-get >/dev/null 2>&1 || { printf '%s\\n' \"commonCliTools requires apt-get to install missing packages:$MISSING\" >&2; exit 127; }",
      "  run_root apt-get update -qq && run_root env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends $MISSING && run_root rm -rf /var/lib/apt/lists/*",
      "fi",
    );
  }
  if (normalized.pythonSymlink) {
    lines.push(
      "if ! command -v python >/dev/null 2>&1; then",
      "  PY3=$(command -v python3 || true)",
      '  [ -n "$PY3" ] || { printf \'%s\\n\' "commonCliTools could not locate python3 to create python symlink" >&2; exit 1; }',
      "  if [ -d /usr/local/bin ] && [ -w /usr/local/bin ]; then",
      '    ln -sfn "$PY3" /usr/local/bin/python',
      "  else",
      "    run_root mkdir -p /usr/local/bin",
      '    run_root ln -sfn "$PY3" /usr/local/bin/python',
      "  fi",
      "fi",
    );
  }
  lines.push(
    "check_tools || { printf '%s\\n' \"commonCliTools finished install but verification probe still failed\" >&2; exit 1; }",
  );

  return lines.join("\n");
}

/**
 * Declarative, before-cacheable {@link SandboxAction} built on `shell()` that idempotently ensures
 * common CLI tools (`rg`, `jq`, `python3`, optional `python` symlink, and validated extra Debian
 * packages) are present in the Sandbox. Probes first, runs `apt-get` only on miss, and rechecks.
 */
export function commonCliTools(options?: CommonCliToolsOptions): SandboxAction {
  const normalized = normalizeCommonCliToolsOptions(options);
  const toolSet = new Set<string>(normalized.tools);
  const summaryItems = [...normalized.tools, ...normalized.extraAptPackages.filter((pkg) => !toolSet.has(pkg))];
  const summary = summaryItems.length > 0 ? summaryItems.join(", ") : "python symlink";
  return buildPresetShellAction({
    defaultId: "niceeval.common-cli-tools",
    defaultLabel: `Install common CLI tools (${summary})`,
    defaultChangeFrequency: changeFrequency.rare,
    defaultUser: "root",
    options,
    command: buildCommonCliToolsScript(normalized),
  });
}

/**
 * Command-only {@link SandboxLayer} wrapping {@link commonCliTools} so benchmarks can compose
 * before-cacheable common CLI tool preparation declaratively on a Sandbox or Eval.
 */
export function commonCliToolsLayer(options?: CommonCliToolsOptions): SandboxLayer<"command-only"> {
  return sandboxLayer(commonCliTools(options));
}

// ───────────────────────── 2. codexCli ─────────────────────────

/** Options for {@link codexCli} and {@link codexCliLayer}. */
export interface CodexCliInstallOptions extends PresetActionOptions {
  /**
   * Exact `@openai/codex` CLI version to install.
   * Defaults to NiceEval's {@link DEFAULT_CODEX_CLI_VERSION}; floating tags and version ranges are rejected.
   */
  readonly version?: string | undefined;
  /**
   * Base npm registry URL used to download the native `@openai/codex` platform tarball.
   * Defaults to `"https://registry.npmjs.org"`. Must not embed credentials, query strings, or fragments.
   */
  readonly registryUrl?: string | undefined;
  /**
   * Absolute POSIX directory where the `codex` binary (and optional `apply_patch` symlink) is installed.
   * Defaults to `"/usr/local/bin"`.
   */
  readonly binDir?: string | undefined;
  /**
   * When `true` (default), creates an `apply_patch` symlink pointing to the native `codex` binary in `binDir`.
   */
  readonly linkApplyPatch?: boolean | undefined;
  /** Sandbox user under which the check and installation runs; defaults to `"root"`. */
  readonly user?: string | undefined;
}

interface NormalizedCodexCliInstallOptions {
  readonly version: string;
  readonly registryUrl: string;
  readonly binDir: string;
  readonly linkApplyPatch: boolean;
}

function normalizeCodexCliInstallOptions(
  options: CodexCliInstallOptions | undefined,
): NormalizedCodexCliInstallOptions {
  if (options !== undefined) {
    assertPlainRecord(options, "codexCli options");
    assertOnlyKeys(
      options,
      new Set(["version", "registryUrl", "binDir", "linkApplyPatch", "user", ...PRESET_ACTION_KEYS]),
      "codexCli options",
    );
  }

  const rawVersion = options?.version;
  if (rawVersion !== undefined && typeof rawVersion !== "string") {
    throw new TypeError("codexCli options.version must be a string");
  }
  const version = resolveExactCliVersion(rawVersion, DEFAULT_CODEX_CLI_VERSION, "codexCli");
  if (CONTROL_CHARS.test(version) || version.includes("/") || version.includes("\\")) {
    throw new TypeError(`codexCli options.version must not contain control characters or path separators`);
  }

  return {
    version,
    registryUrl: normalizeRegistryUrl(options?.registryUrl, "codexCli"),
    binDir: normalizeBinDir(options?.binDir, "codexCli"),
    linkApplyPatch: assertOptionalBoolean(options?.linkApplyPatch, "codexCli options.linkApplyPatch") ?? true,
  };
}

function buildCodexCliScript(normalized: NormalizedCodexCliInstallOptions): string {
  const codexTarget = `${normalized.binDir}/codex`;
  const applyPatchTarget = `${normalized.binDir}/apply_patch`;
  const allowPathFallback = normalized.binDir === DEFAULT_BIN_DIR;

  const checkLines: string[] = [
    '  CODEX_BIN=""',
    `  if [ -x ${shellQuote(codexTarget)} ]; then`,
    `    CODEX_BIN=${shellQuote(codexTarget)}`,
    ...(allowPathFallback
      ? ["  elif command -v codex >/dev/null 2>&1; then", "    CODEX_BIN=$(command -v codex)"]
      : []),
    "  else",
    "    return 1",
    "  fi",
    "  ACTUAL=$(\"$CODEX_BIN\" --version 2>/dev/null | head -n 1 | tr -d '\\r' | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')",
    '  case "$ACTUAL" in',
    `    ${shellQuote(normalized.version)}|${shellQuote(`codex-cli ${normalized.version}`)}|${shellQuote(`codex ${normalized.version}`)}|*" "${shellQuote(normalized.version)}) ;;`,
    "    *) return 1 ;;",
    "  esac",
  ];

  if (normalized.linkApplyPatch) {
    checkLines.push(
      `  if [ -x ${shellQuote(applyPatchTarget)} ]; then`,
      "    :",
      ...(allowPathFallback ? ["  elif command -v apply_patch >/dev/null 2>&1; then", "    :"] : []),
      "  else",
      "    return 1",
      "  fi",
    );
  }

  // Matches codexPlatformPackage() in packages/niceeval/src/agents/codex.ts:
  // `@openai/codex@<ver>-<suffix>` tarball with binary at `vendor/<triple>/bin/codex`
  // inside npm's top-level `package/` directory.
  const lines: string[] = [
    "set -eu",
    buildRunRootHelper(),
    "check_codex() {",
    ...checkLines,
    "}",
    "if check_codex; then exit 0; fi",
    "OS=$(uname -s)",
    "ARCH=$(uname -m)",
    'case "$OS:$ARCH" in',
    "  Linux:x86_64|Linux:amd64)",
    '    SUFFIX="linux-x64"',
    '    TRIPLE="x86_64-unknown-linux-musl"',
    "    ;;",
    "  Linux:aarch64|Linux:arm64)",
    '    SUFFIX="linux-arm64"',
    '    TRIPLE="aarch64-unknown-linux-musl"',
    "    ;;",
    "  Darwin:x86_64)",
    '    SUFFIX="darwin-x64"',
    '    TRIPLE="x86_64-apple-darwin"',
    "    ;;",
    "  Darwin:arm64|Darwin:aarch64)",
    '    SUFFIX="darwin-arm64"',
    '    TRIPLE="aarch64-apple-darwin"',
    "    ;;",
    "  *)",
    "    printf '%s\\n' \"codexCli does not support platform ${OS}/${ARCH}\" >&2",
    "    exit 1",
    "    ;;",
    "esac",
    "command -v curl >/dev/null 2>&1 || { printf '%s\\n' \"codexCli requires curl to download @openai/codex\" >&2; exit 127; }",
    "command -v tar >/dev/null 2>&1 || { printf '%s\\n' \"codexCli requires tar to extract @openai/codex\" >&2; exit 127; }",
    "TMP_DIR=$(mktemp -d)",
    'cleanup() { rm -rf "$TMP_DIR"; }',
    "trap cleanup EXIT INT TERM",
    'TARBALL="$TMP_DIR/codex.tgz"',
    `URL=${shellQuote(`${normalized.registryUrl}/@openai/codex/-/codex-${normalized.version}-`)}"\${SUFFIX}.tgz"`,
    'curl -fsSL --retry 3 --retry-delay 2 --output "$TARBALL" "$URL"',
    'tar -tzf "$TARBALL" >/dev/null',
    'tar -xzf "$TARBALL" -C "$TMP_DIR" --strip-components=1',
    'SRC="$TMP_DIR/vendor/$TRIPLE/bin/codex"',
    '[ -f "$SRC" ] || { printf \'%s\\n\' "codexCli tarball did not contain expected binary vendor/$TRIPLE/bin/codex" >&2; exit 1; }',
    'chmod 0755 "$SRC"',
    `BIN_DIR=${shellQuote(normalized.binDir)}`,
    ...buildInstallCmdHelper(),
    'install_cmd mkdir -p "$BIN_DIR"',
    'install_cmd cp "$SRC" "$BIN_DIR/codex.tmp.$$"',
    'install_cmd chmod 0755 "$BIN_DIR/codex.tmp.$$"',
    'install_cmd mv -f "$BIN_DIR/codex.tmp.$$" "$BIN_DIR/codex"',
  ];

  if (normalized.linkApplyPatch) {
    lines.push('install_cmd ln -sfn "$BIN_DIR/codex" "$BIN_DIR/apply_patch"');
  }

  lines.push(
    `check_codex || { printf '%s\\n' ${shellQuote(`codexCli finished install but verification failed for version ${normalized.version}`)} >&2; exit 1; }`,
  );

  return lines.join("\n");
}

/**
 * Declarative, before-cacheable {@link SandboxAction} built on `shell()` that idempotently
 * installs the pinned native `@openai/codex` CLI binary (synced to {@link DEFAULT_CODEX_CLI_VERSION}
 * by default) and optional `apply_patch` symlink without requiring Node/npm in the Sandbox.
 */
export function codexCli(options?: CodexCliInstallOptions): SandboxAction {
  const normalized = normalizeCodexCliInstallOptions(options);
  return buildPresetShellAction({
    defaultId: `niceeval.codex-cli-${normalized.version}`,
    defaultLabel: `Install Codex CLI ${normalized.version}`,
    defaultChangeFrequency: changeFrequency.rare,
    defaultUser: "root",
    options,
    command: buildCodexCliScript(normalized),
  });
}

/**
 * Command-only {@link SandboxLayer} wrapping {@link codexCli} for declarative, before-cacheable
 * Codex CLI installation inside a Sandbox.
 */
export function codexCliLayer(options?: CodexCliInstallOptions): SandboxLayer<"command-only"> {
  return sandboxLayer(codexCli(options));
}

// ───────────────────────── 2b. nodeRuntime ─────────────────────────

/** Options for {@link nodeRuntime} and {@link nodeRuntimeLayer}. */
export interface NodeRuntimeInstallOptions extends PresetActionOptions {
  /**
   * Exact Node.js version to install (for example, `"26.15.1"` or `"24.15.0"`).
   * An optional single leading `"v"` is accepted and normalized away for stable identity;
   * floating tags and version ranges are rejected.
   */
  readonly version: string;
  /**
   * Base npm registry URL used to download the official `node-<os>-<arch>` tarball.
   * Defaults to `"https://registry.npmjs.org"`. Must not embed credentials, query strings, or fragments.
   */
  readonly registryUrl?: string | undefined;
  /**
   * Absolute POSIX directory where the `node` binary is installed.
   * Defaults to `"/usr/local/bin"`.
   */
  readonly binDir?: string | undefined;
  /** Sandbox user under which the check and installation runs; defaults to `"root"`. */
  readonly user?: string | undefined;
}

interface NormalizedNodeRuntimeInstallOptions {
  readonly version: string;
  readonly registryUrl: string;
  readonly binDir: string;
}

function normalizeNodeVersion(value: unknown): string {
  const raw = assertNonEmptyControlFreeString(value, "nodeRuntime options.version").trim();
  const stripped = raw.startsWith("v") || raw.startsWith("V") ? raw.slice(1) : raw;
  const validated = resolveExactCliVersion(stripped, "", "nodeRuntime");
  if (!EXACT_SEMVER.test(validated)) {
    throw new TypeError(
      `nodeRuntime options.version must be an exact Node.js semver (for example "24.15.0"), got ${JSON.stringify(value)}`,
    );
  }
  return validated;
}

function normalizeNodeRuntimeInstallOptions(options: NodeRuntimeInstallOptions): NormalizedNodeRuntimeInstallOptions {
  assertPlainRecord(options, "nodeRuntime options");
  assertOnlyKeys(
    options,
    new Set(["version", "registryUrl", "binDir", "user", ...PRESET_ACTION_KEYS]),
    "nodeRuntime options",
  );

  return {
    version: normalizeNodeVersion(options.version),
    registryUrl: normalizeRegistryUrl(options.registryUrl, "nodeRuntime"),
    binDir: normalizeBinDir(options.binDir, "nodeRuntime"),
  };
}

function buildNodeRuntimeScript(normalized: NormalizedNodeRuntimeInstallOptions): string {
  const nodeTarget = `${normalized.binDir}/node`;
  const allowPathFallback = normalized.binDir === DEFAULT_BIN_DIR;

  const lines: string[] = [
    "set -eu",
    buildRunRootHelper(),
    "check_node() {",
    '  NODE_BIN=""',
    `  if [ -x ${shellQuote(nodeTarget)} ]; then`,
    `    NODE_BIN=${shellQuote(nodeTarget)}`,
    ...(allowPathFallback ? ["  elif command -v node >/dev/null 2>&1; then", "    NODE_BIN=$(command -v node)"] : []),
    "  else",
    "    return 1",
    "  fi",
    "  ACTUAL=$(\"$NODE_BIN\" -v 2>/dev/null | head -n 1 | tr -d '\\r' | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')",
    `  test "$ACTUAL" = ${shellQuote(`v${normalized.version}`)}`,
    "}",
    "if check_node; then exit 0; fi",
    "OS=$(uname -s)",
    "ARCH=$(uname -m)",
    'case "$OS:$ARCH" in',
    "  Linux:x86_64|Linux:amd64)",
    '    PKG="node-linux-x64"',
    "    ;;",
    "  Linux:aarch64|Linux:arm64)",
    '    PKG="node-linux-arm64"',
    "    ;;",
    "  Darwin:x86_64)",
    '    PKG="node-darwin-x64"',
    "    ;;",
    "  Darwin:arm64|Darwin:aarch64)",
    '    PKG="node-darwin-arm64"',
    "    ;;",
    "  *)",
    "    printf '%s\\n' \"nodeRuntime does not support platform ${OS}/${ARCH}\" >&2",
    "    exit 1",
    "    ;;",
    "esac",
    "command -v curl >/dev/null 2>&1 || { printf '%s\\n' \"nodeRuntime requires curl to download ${PKG}\" >&2; exit 127; }",
    "command -v tar >/dev/null 2>&1 || { printf '%s\\n' \"nodeRuntime requires tar to extract ${PKG}\" >&2; exit 127; }",
    "TMP_DIR=$(mktemp -d)",
    'cleanup() { rm -rf "$TMP_DIR"; }',
    "trap cleanup EXIT INT TERM",
    'TARBALL="$TMP_DIR/node.tgz"',
    `URL=${shellQuote(`${normalized.registryUrl}/`)}"\${PKG}/-/\${PKG}-"${shellQuote(`${normalized.version}.tgz`)}`,
    'curl -fsSL --retry 3 --retry-delay 2 --output "$TARBALL" "$URL"',
    'tar -tzf "$TARBALL" >/dev/null',
    'tar -xzf "$TARBALL" -C "$TMP_DIR" --strip-components=1',
    'SRC="$TMP_DIR/bin/node"',
    '[ -f "$SRC" ] || { printf \'%s\\n\' "nodeRuntime tarball did not contain expected binary package/bin/node" >&2; exit 1; }',
    'chmod 0755 "$SRC"',
    `BIN_DIR=${shellQuote(normalized.binDir)}`,
    ...buildInstallCmdHelper(),
    'install_cmd mkdir -p "$BIN_DIR"',
    'install_cmd cp "$SRC" "$BIN_DIR/node.tmp.$$"',
    'install_cmd chmod 0755 "$BIN_DIR/node.tmp.$$"',
    'install_cmd mv -f "$BIN_DIR/node.tmp.$$" "$BIN_DIR/node"',
    `check_node || { printf '%s\\n' ${shellQuote(`nodeRuntime finished install but node -v did not match v${normalized.version}`)} >&2; exit 1; }`,
  ];

  return lines.join("\n");
}

/**
 * Declarative, before-cacheable {@link SandboxAction} built on `shell()` that idempotently installs
 * a pinned Node.js binary from the official npm `node-<os>-<arch>` package without needing nvm or
 * a pre-existing Node runtime.
 */
export function nodeRuntime(options: NodeRuntimeInstallOptions): SandboxAction {
  const normalized = normalizeNodeRuntimeInstallOptions(options);
  return buildPresetShellAction({
    defaultId: `niceeval.node-runtime-${normalized.version}`,
    defaultLabel: `Install Node.js ${normalized.version}`,
    defaultChangeFrequency: changeFrequency.rare,
    defaultUser: "root",
    options,
    command: buildNodeRuntimeScript(normalized),
  });
}

/**
 * Command-only {@link SandboxLayer} wrapping {@link nodeRuntime} for declarative, before-cacheable
 * pinned Node.js installation inside a Sandbox.
 */
export function nodeRuntimeLayer(options: NodeRuntimeInstallOptions): SandboxLayer<"command-only"> {
  return sandboxLayer(nodeRuntime(options));
}

// ───────────────────────── 3. workspaceInstructions ─────────────────────────

/** Write mode for {@link workspaceInstructions}. */
export type WorkspaceInstructionsMode = "append" | "replace" | "create-if-missing";

/** Options for {@link workspaceInstructions}. */
export interface WorkspaceInstructionsOptions extends PresetActionOptions {
  /** Non-empty instruction text to write or append into the workspace file. */
  readonly content: string;
  /**
   * Workdir-relative path of the instruction file (for example, `"AGENTS.md"` or `".codex/AGENTS.md"`).
   * Defaults to `"AGENTS.md"`. Must be relative and must not escape the workdir.
   */
  readonly path?: string | undefined;
  /**
   * Strategy when the target file already exists:
   * - `"append"` (default): appends `content` separated by a blank line.
   * - `"replace"`: overwrites the file with `content`.
   * - `"create-if-missing"`: leaves an existing file untouched.
   */
  readonly mode?: WorkspaceInstructionsMode | undefined;
  /**
   * When `true` (default) and the target file did not exist prior to writing, appends its path
   * to `.git/info/exclude` (when `.git` exists) so newly created instruction files do not pollute
   * `workspace.diff`, while pre-existing repository files remain tracked.
   */
  readonly excludeFromDiff?: boolean | undefined;
}

const WORKSPACE_INSTRUCTIONS_MODES = new Set<WorkspaceInstructionsMode>(["append", "replace", "create-if-missing"]);

interface NormalizedWorkspaceInstructionsOptions {
  readonly content: string;
  readonly path: string;
  readonly mode: WorkspaceInstructionsMode;
  readonly excludeFromDiff: boolean;
  readonly contentSha256: string;
}

function normalizeRelativeFilePath(value: unknown, label: string): string {
  if (value === undefined) return "AGENTS.md";
  const raw = assertNonEmptyControlFreeString(value, label);
  if (raw.includes("\\")) {
    throw new TypeError(`${label} must use POSIX forward slashes`);
  }
  if (posix.isAbsolute(raw)) {
    throw new TypeError(`${label} must be relative to the Sandbox workdir`);
  }
  if (raw.endsWith("/")) {
    throw new TypeError(`${label} must point to a file, not a directory`);
  }
  const normalized = posix.normalize(raw);
  if (normalized === "." || normalized === ".." || normalized.startsWith("../")) {
    throw new TypeError(`${label} must not escape the Sandbox workdir`);
  }
  return normalized;
}

function normalizeWorkspaceInstructionsOptions(
  options: WorkspaceInstructionsOptions,
): NormalizedWorkspaceInstructionsOptions {
  assertPlainRecord(options, "workspaceInstructions options");
  assertOnlyKeys(
    options,
    new Set(["content", "path", "mode", "excludeFromDiff", ...PRESET_ACTION_KEYS]),
    "workspaceInstructions options",
  );

  if (typeof options.content !== "string" || options.content.trim() === "") {
    throw new TypeError("workspaceInstructions options.content must be a non-empty string");
  }
  if (options.content.includes("\0")) {
    throw new TypeError("workspaceInstructions options.content must not contain NUL bytes");
  }

  const path = normalizeRelativeFilePath(options.path, "workspaceInstructions options.path");
  const modeRaw = options.mode ?? "append";
  if (typeof modeRaw !== "string" || !WORKSPACE_INSTRUCTIONS_MODES.has(modeRaw as WorkspaceInstructionsMode)) {
    throw new TypeError(
      `workspaceInstructions options.mode must be "append", "replace", or "create-if-missing", got ${JSON.stringify(modeRaw)}`,
    );
  }
  const excludeFromDiff =
    assertOptionalBoolean(options.excludeFromDiff, "workspaceInstructions options.excludeFromDiff") ?? true;
  const contentSha256 = createHash("sha256").update(options.content, "utf8").digest("hex");

  return {
    content: options.content,
    path,
    mode: modeRaw as WorkspaceInstructionsMode,
    excludeFromDiff,
    contentSha256,
  };
}

function deterministicHeredocDelimiter(content: string, contentSha256: string): string {
  const base = `NICEEVAL_WS_INSTRUCTIONS_${contentSha256.slice(0, 16).toUpperCase()}`;
  let candidate = base;
  let suffix = 0;
  while (content.includes(candidate)) {
    suffix += 1;
    candidate = `${base}_${suffix}`;
  }
  return candidate;
}

function buildWorkspaceInstructionsScript(normalized: NormalizedWorkspaceInstructionsOptions): string {
  const delim = deterministicHeredocDelimiter(normalized.content, normalized.contentSha256);
  const body = normalized.content.endsWith("\n") ? normalized.content : `${normalized.content}\n`;
  const parentDir = posix.dirname(normalized.path);

  const lines: string[] = [
    "set -eu",
    `TARGET=${shellQuote(normalized.path)}`,
    "EXISTED=0",
    'if [ -e "$TARGET" ]; then',
    "  EXISTED=1",
    "fi",
  ];

  if (normalized.mode === "create-if-missing") {
    lines.push('if [ "$EXISTED" -eq 1 ]; then', "  exit 0", "fi");
  }

  if (parentDir !== "." && parentDir !== "/") {
    lines.push(`mkdir -p ${shellQuote(parentDir)}`);
  }

  if (normalized.mode === "append") {
    lines.push(
      'if [ "$EXISTED" -eq 1 ] && [ -s "$TARGET" ]; then',
      "  LAST_TWO=$(tail -c 2 \"$TARGET\" 2>/dev/null | od -An -tx1 | tr -d ' \\n')",
      "  LAST_ONE=$(tail -c 1 \"$TARGET\" 2>/dev/null | od -An -tx1 | tr -d ' \\n')",
      '  if [ "$LAST_TWO" = "0a0a" ]; then',
      "    :",
      '  elif [ "$LAST_ONE" = "0a" ]; then',
      "    printf '\\n' >> \"$TARGET\"",
      "  else",
      "    printf '\\n\\n' >> \"$TARGET\"",
      "  fi",
      "fi",
      `cat >> "$TARGET" <<'${delim}'\n${body}${delim}`,
    );
  } else {
    lines.push(`cat > "$TARGET" <<'${delim}'\n${body}${delim}`);
  }

  if (normalized.excludeFromDiff) {
    lines.push(
      'if [ "$EXISTED" -eq 0 ] && [ -d .git ]; then',
      "  mkdir -p .git/info",
      '  if [ ! -f .git/info/exclude ] || ! grep -Fqx -- "$TARGET" .git/info/exclude 2>/dev/null; then',
      "    if [ -s .git/info/exclude ]; then",
      "      EXCL_LAST=$(tail -c 1 .git/info/exclude 2>/dev/null | od -An -tx1 | tr -d ' \\n')",
      '      if [ "$EXCL_LAST" != "0a" ]; then printf \'\\n\' >> .git/info/exclude; fi',
      "    fi",
      "    printf '%s\\n' \"$TARGET\" >> .git/info/exclude",
      "  fi",
      "fi",
    );
  }

  return lines.join("\n");
}

/**
 * Declarative, before-cacheable {@link SandboxAction} built on `shell()` that writes or appends
 * workspace instructions (such as `AGENTS.md` or `.codex/AGENTS.md`) using a collision-free
 * single-quoted heredoc (zero shell expansion), creates nested parent directories, and
 * automatically excludes newly created files via `.git/info/exclude` to keep `workspace.diff` clean.
 */
export function workspaceInstructions(options: WorkspaceInstructionsOptions): SandboxAction {
  const normalized = normalizeWorkspaceInstructionsOptions(options);
  return buildPresetShellAction({
    defaultId: "niceeval.workspace-instructions",
    defaultLabel: `Write workspace instructions (${normalized.path})`,
    defaultChangeFrequency: changeFrequency.normal,
    options,
    command: buildWorkspaceInstructionsScript(normalized),
  });
}

// ───────────────────────── 4. checkEndpointReachable ─────────────────────────

/** Machine-readable failure category for {@link EndpointReachabilityError}. */
export type EndpointReachabilityFailureReason =
  | "status"
  | "timeout"
  | "network"
  | "configuration"
  | "invalid-response"
  | "missing-models";

/** Options for host-side preflight checks via {@link checkEndpointReachable}. */
export interface CheckEndpointReachableOptions {
  /** Base HTTP/HTTPS URL of the model endpoint or gateway (for example, `"https://gateway.example.com/v1"`). */
  readonly baseUrl: string;
  /**
   * Relative path appended to `baseUrl` for the reachability check; defaults to `"/models"`.
   * Pass `""` to probe `baseUrl` directly.
   */
  readonly path?: string | undefined;
  /** Human-readable endpoint label included in results and errors; defaults to `"model endpoint"`. */
  readonly label?: string | undefined;
  /** Explicit bearer API key sent in `Authorization: Bearer <key>` when `Authorization` is not already in `headers`. */
  readonly apiKey?: string | undefined;
  /** Host environment variable name containing the bearer API key (used when `apiKey` is omitted). */
  readonly apiKeyEnv?: string | undefined;
  /** Additional static HTTP headers; values are never echoed into error messages. */
  readonly headers?: Readonly<globalThis.Record<string, string>> | undefined;
  /**
   * When `true` (default), automatically attaches `CF-Access-Client-Id` and `CF-Access-Client-Secret`
   * from `CF_ACCESS_CLIENT_ID` / `CF_ACCESS_CLIENT_SECRET` when configured in `process.env` and not
   * already present in `headers`.
   */
  readonly cloudflareAccess?: boolean | undefined;
  /** Probe timeout in milliseconds; defaults to `10_000`. */
  readonly timeoutMs?: number | undefined;
  /**
   * Optional explicit HTTP status codes accepted as reachable.
   * By default, accepts `200..399`, `401`, and `404` when `requireOk` is not `true`, or `200..299`
   * when `requireOk` is `true`. HTTP `403`, `5xx`, timeouts, and network errors are always rejected.
   */
  readonly allowedStatuses?: readonly number[] | undefined;
  /** When `true`, requires an HTTP `2xx` (`200..299`) status; defaults to `false`. */
  readonly requireOk?: boolean | undefined;
  /**
   * Optional list of model IDs that must be advertised in the endpoint's OpenAI-compatible
   * `{ data: [{ id: string }] }` JSON response. When non-empty, implicitly requires an HTTP `2xx`
   * response and fails with `reason: "invalid-response"` or `"missing-models"` if verification fails.
   */
  readonly requiredModels?: readonly string[] | undefined;
  /** Optional `fetch` override for deterministic unit testing. */
  readonly fetch?: typeof globalThis.fetch | undefined;
}

/** Successful result returned by {@link checkEndpointReachable}. */
export interface EndpointReachabilityResult {
  /** Sanitized target URL that was probed (without embedded credentials or query strings). */
  readonly url: string;
  /** Human-readable endpoint label. */
  readonly label: string;
  /** HTTP status code returned by the endpoint. */
  readonly status: number;
  /** `true` when `status` is in the `200..299` range. */
  readonly ok: boolean;
  /** Elapsed probe latency in milliseconds. */
  readonly latencyMs: number;
  /** Model IDs parsed from `{ data: [{ id: string }] }` when `requiredModels` was verified. */
  readonly availableModels?: readonly string[] | undefined;
}

/** Error thrown by {@link checkEndpointReachable} when a host-side endpoint preflight check fails. */
export class EndpointReachabilityError extends Error {
  /**
   * Machine-readable failure reason (`"status"`, `"timeout"`, `"network"`, `"configuration"`,
   * `"invalid-response"`, or `"missing-models"`).
   */
  readonly reason: EndpointReachabilityFailureReason;
  /** Human-readable endpoint label. */
  readonly label: string;
  /** Sanitized target URL probed (userinfo and query string stripped). */
  readonly url: string;
  /** HTTP status code returned by the endpoint, or `undefined` when no response was received. */
  readonly status: number | undefined;
  /** Elapsed time in milliseconds before failure. */
  readonly latencyMs: number;
  /** Requested model IDs missing from the endpoint's model list when `reason === "missing-models"`. */
  readonly missingModels: readonly string[] | undefined;

  constructor(
    message: string,
    details: {
      readonly reason: EndpointReachabilityFailureReason;
      readonly label: string;
      readonly url: string;
      readonly status?: number | undefined;
      readonly latencyMs: number;
      readonly missingModels?: readonly string[] | undefined;
      readonly cause?: unknown;
    },
  ) {
    super(message, details.cause !== undefined ? { cause: details.cause } : undefined);
    this.name = "EndpointReachabilityError";
    this.reason = details.reason;
    this.label = details.label;
    this.url = details.url;
    this.status = details.status;
    this.latencyMs = details.latencyMs;
    this.missingModels = details.missingModels;
  }
}

function buildProbeUrls(baseUrl: string, path: string): { readonly targetUrl: string; readonly safeUrl: string } {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new TypeError("checkEndpointReachable options.baseUrl must be a valid HTTP or HTTPS URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new TypeError("checkEndpointReachable options.baseUrl must use http or https");
  }

  const trimmedPath = path.trim();
  if (trimmedPath !== "") {
    const basePath = parsed.pathname.replace(/\/+$/u, "");
    const relPath = trimmedPath.startsWith("/") ? trimmedPath : `/${trimmedPath}`;
    const queryIndex = relPath.indexOf("?");
    if (queryIndex >= 0) {
      parsed.pathname = `${basePath}${relPath.slice(0, queryIndex)}`;
      const extraParams = new URLSearchParams(relPath.slice(queryIndex + 1));
      for (const [key, value] of extraParams.entries()) {
        parsed.searchParams.append(key, value);
      }
    } else {
      parsed.pathname = `${basePath}${relPath}`;
    }
  }

  const targetUrl = parsed.toString();
  const safeUrl = `${parsed.origin}${parsed.pathname}`;
  return { targetUrl, safeUrl };
}

function isStatusAllowed(status: number, requireOk: boolean, allowedStatuses: readonly number[] | undefined): boolean {
  if (status === 403 || status >= 500) return false;
  if (allowedStatuses !== undefined) {
    if (requireOk && (status < 200 || status > 299)) return false;
    return allowedStatuses.includes(status);
  }
  if (requireOk) return status >= 200 && status <= 299;
  return (status >= 200 && status <= 399) || status === 401 || status === 404;
}

/**
 * Host-side HTTP/HTTPS preflight check for OpenAI-compatible or custom model gateways.
 * Runs in Node before allocating cloud sandboxes, optionally attaches bearer auth and
 * Cloudflare Access service-token headers, and never echoes secret values into error messages.
 */
export async function checkEndpointReachable(
  options: CheckEndpointReachableOptions,
): Promise<EndpointReachabilityResult> {
  assertPlainRecord(options, "checkEndpointReachable options");
  assertOnlyKeys(
    options,
    new Set([
      "baseUrl",
      "path",
      "label",
      "apiKey",
      "apiKeyEnv",
      "headers",
      "cloudflareAccess",
      "timeoutMs",
      "allowedStatuses",
      "requireOk",
      "requiredModels",
      "fetch",
    ]),
    "checkEndpointReachable options",
  );

  const rawBaseUrl = assertNonEmptyControlFreeString(options.baseUrl, "checkEndpointReachable options.baseUrl").trim();
  const rawPath = options.path === undefined ? "/models" : options.path;
  if (typeof rawPath !== "string" || CONTROL_CHARS.test(rawPath)) {
    throw new TypeError("checkEndpointReachable options.path must be a control-free string");
  }
  const label =
    options.label === undefined
      ? "model endpoint"
      : assertNonEmptyControlFreeString(options.label, "checkEndpointReachable options.label").trim();

  if (options.apiKey !== undefined && typeof options.apiKey !== "string") {
    throw new TypeError("checkEndpointReachable options.apiKey must be a string");
  }
  let apiKeyEnv: string | undefined;
  if (options.apiKeyEnv !== undefined) {
    const candidate = assertNonEmptyControlFreeString(
      options.apiKeyEnv,
      "checkEndpointReachable options.apiKeyEnv",
    ).trim();
    if (!ENV_VAR_NAME.test(candidate)) {
      throw new TypeError("checkEndpointReachable options.apiKeyEnv must be a valid environment variable name");
    }
    apiKeyEnv = candidate;
  }

  const headers: Record<string, string> = {};
  const secrets = new Set<string>();
  const registerSecret = (value: string | undefined): void => {
    if (value !== undefined && value.length > 0) secrets.add(value);
  };

  if (options.headers !== undefined) {
    assertPlainRecord(options.headers, "checkEndpointReachable options.headers");
    for (const [name, value] of Object.entries(options.headers)) {
      assertNonEmptyControlFreeString(name, "checkEndpointReachable options.headers key");
      if (typeof value !== "string" || CONTROL_CHARS.test(value)) {
        throw new TypeError(`checkEndpointReachable options.headers.${name} must be a control-free string`);
      }
      headers[name] = value;
      registerSecret(value);
    }
  }

  const cloudflareAccess =
    assertOptionalBoolean(options.cloudflareAccess, "checkEndpointReachable options.cloudflareAccess") ?? true;
  const requireOk = assertOptionalBoolean(options.requireOk, "checkEndpointReachable options.requireOk") ?? false;

  let requiredModels: readonly string[] | undefined;
  if (options.requiredModels !== undefined) {
    if (!Array.isArray(options.requiredModels)) {
      throw new TypeError("checkEndpointReachable options.requiredModels must be an array of model IDs");
    }
    const seenModels = new Set<string>();
    const normalizedModels: string[] = [];
    for (let index = 0; index < options.requiredModels.length; index++) {
      const modelId = assertNonEmptyControlFreeString(
        options.requiredModels[index],
        `checkEndpointReachable options.requiredModels[${index}]`,
      ).trim();
      if (!seenModels.has(modelId)) {
        seenModels.add(modelId);
        normalizedModels.push(modelId);
      }
    }
    if (normalizedModels.length > 0) {
      requiredModels = normalizedModels;
    }
  }
  const effectiveRequireOk = requireOk || requiredModels !== undefined;

  const timeoutMs = options.timeoutMs ?? DEFAULT_ENDPOINT_TIMEOUT_MS;
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new TypeError("checkEndpointReachable options.timeoutMs must be a positive finite number");
  }

  let allowedStatuses: readonly number[] | undefined;
  if (options.allowedStatuses !== undefined) {
    if (!Array.isArray(options.allowedStatuses) || options.allowedStatuses.length === 0) {
      throw new TypeError("checkEndpointReachable options.allowedStatuses must be a non-empty array of HTTP statuses");
    }
    for (let index = 0; index < options.allowedStatuses.length; index++) {
      const code = options.allowedStatuses[index];
      if (typeof code !== "number" || !Number.isInteger(code) || code < 100 || code > 599) {
        throw new TypeError(
          `checkEndpointReachable options.allowedStatuses[${index}] must be an integer HTTP status code (100-599)`,
        );
      }
    }
    allowedStatuses = [...options.allowedStatuses];
  }

  const fetchFn = options.fetch ?? globalThis.fetch;
  if (typeof fetchFn !== "function") {
    throw new TypeError("checkEndpointReachable options.fetch must be a function");
  }

  const { targetUrl, safeUrl } = buildProbeUrls(rawBaseUrl, rawPath);
  const parsedForSecrets = new URL(targetUrl);
  registerSecret(parsedForSecrets.password);
  registerSecret(parsedForSecrets.username);

  const explicitKey = options.apiKey?.trim() || undefined;
  const envKey =
    explicitKey === undefined && apiKeyEnv !== undefined ? process.env[apiKeyEnv]?.trim() || undefined : undefined;
  const resolvedApiKey = explicitKey ?? envKey;
  if (resolvedApiKey !== undefined) {
    registerSecret(resolvedApiKey);
    const bearer = `Bearer ${resolvedApiKey}`;
    registerSecret(bearer);
    if (!hasHeaderCaseInsensitive(headers, "Authorization")) {
      headers["Authorization"] = bearer;
    }
  }

  const startedAt = performance.now();

  if (cloudflareAccess) {
    const cfOverridden =
      hasHeaderCaseInsensitive(headers, CF_ACCESS_CLIENT_ID_HEADER) ||
      hasHeaderCaseInsensitive(headers, CF_ACCESS_CLIENT_SECRET_HEADER);
    if (!cfOverridden) {
      const cf = resolveCloudflareAccessCredentials(process.env);
      if (cf.state === "incomplete") {
        throw new EndpointReachabilityError(`${label} preflight configuration error: ${cf.message}`, {
          reason: "configuration",
          label,
          url: safeUrl,
          status: undefined,
          latencyMs: 0,
        });
      }
      if (cf.state === "configured") {
        headers[CF_ACCESS_CLIENT_ID_HEADER] = cf.credentials.clientId;
        headers[CF_ACCESS_CLIENT_SECRET_HEADER] = cf.credentials.clientSecret;
        registerSecret(cf.credentials.clientId);
        registerSecret(cf.credentials.clientSecret);
      }
    }
  }

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`timed out after ${timeoutMs}ms`));
  }, timeoutMs);

  let response: Response;
  let rawBody: string | undefined;
  try {
    response = await fetchFn(targetUrl, {
      method: "GET",
      headers,
      signal: controller.signal,
    });
    if (requiredModels !== undefined && isStatusAllowed(response.status, effectiveRequireOk, allowedStatuses)) {
      rawBody = await response.text();
    } else {
      await response.body?.cancel().catch(() => undefined);
    }
  } catch (cause) {
    const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
    if (timedOut || (cause instanceof Error && cause.name === "AbortError")) {
      throw new EndpointReachabilityError(`${label} preflight timed out after ${timeoutMs}ms (${safeUrl})`, {
        reason: "timeout",
        label,
        url: safeUrl,
        status: undefined,
        latencyMs,
      });
    }
    const rawDetail = cause instanceof Error ? cause.message : String(cause);
    const sanitizedDetail = redactSensitiveText(rawDetail, secrets);
    const safeCause = rawDetail === sanitizedDetail ? cause : new Error(sanitizedDetail);
    throw new EndpointReachabilityError(`${label} is unreachable (${safeUrl}): ${sanitizedDetail}`, {
      reason: "network",
      label,
      url: safeUrl,
      status: undefined,
      latencyMs,
      cause: safeCause,
    });
  } finally {
    clearTimeout(timer);
  }

  const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
  const status = response.status;

  if (!isStatusAllowed(status, effectiveRequireOk, allowedStatuses)) {
    let reasonDetail: string;
    if (status === 403) {
      reasonDetail =
        "HTTP 403 Forbidden (blocked by gateway or access policy; check credentials and Cloudflare Access headers)";
    } else if (status >= 500) {
      reasonDetail = `HTTP ${status} server error`;
    } else if (effectiveRequireOk) {
      reasonDetail = `expected HTTP 2xx, received HTTP ${status}`;
    } else {
      reasonDetail = `unexpected HTTP ${status}`;
    }
    throw new EndpointReachabilityError(`${label} is unreachable (${safeUrl}): ${reasonDetail}`, {
      reason: "status",
      label,
      url: safeUrl,
      status,
      latencyMs,
    });
  }

  if (requiredModels !== undefined) {
    let parsedBody: unknown;
    try {
      parsedBody = JSON.parse(rawBody ?? "");
    } catch (cause) {
      throw new EndpointReachabilityError(`${label} returned non-JSON models response (${safeUrl})`, {
        reason: "invalid-response",
        label,
        url: safeUrl,
        status,
        latencyMs,
        cause,
      });
    }

    if (
      parsedBody === null ||
      typeof parsedBody !== "object" ||
      Array.isArray(parsedBody) ||
      !Array.isArray((parsedBody as { data?: unknown }).data)
    ) {
      throw new EndpointReachabilityError(
        `${label} returned invalid models payload (${safeUrl}): expected JSON object with a "data" array`,
        {
          reason: "invalid-response",
          label,
          url: safeUrl,
          status,
          latencyMs,
        },
      );
    }

    const availableSet = new Set<string>();
    for (const entry of (parsedBody as { data: unknown[] }).data) {
      if (
        entry === null ||
        typeof entry !== "object" ||
        Array.isArray(entry) ||
        typeof (entry as { id?: unknown }).id !== "string" ||
        (entry as { id: string }).id.trim() === ""
      ) {
        throw new EndpointReachabilityError(
          `${label} returned invalid models payload (${safeUrl}): every "data" entry must be an object with a non-empty string "id"`,
          {
            reason: "invalid-response",
            label,
            url: safeUrl,
            status,
            latencyMs,
          },
        );
      }
      availableSet.add((entry as { id: string }).id);
    }

    const availableModels = [...availableSet];
    const missingModels = requiredModels.filter((modelId) => !availableSet.has(modelId));
    if (missingModels.length > 0) {
      throw new EndpointReachabilityError(
        `${label} is missing required models (${safeUrl}): ${missingModels.join(", ")}`,
        {
          reason: "missing-models",
          label,
          url: safeUrl,
          status,
          latencyMs,
          missingModels,
        },
      );
    }

    return {
      url: safeUrl,
      label,
      status,
      ok: status >= 200 && status <= 299,
      latencyMs,
      availableModels,
    };
  }

  return {
    url: safeUrl,
    label,
    status,
    ok: status >= 200 && status <= 299,
    latencyMs,
  };
}
