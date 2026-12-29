import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, readlink, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, test } from "vitest";
import {
  AGENT_BASELINE_VERSION as SOURCE_AGENT_BASELINE_VERSION,
  DEFAULT_AMP_CLI_VERSION as SOURCE_DEFAULT_AMP_CLI_VERSION,
  DEFAULT_CLAUDE_CODE_CLI_VERSION as SOURCE_DEFAULT_CLAUDE_CODE_CLI_VERSION,
  DEFAULT_CODEX_CLI_VERSION as SOURCE_DEFAULT_CODEX_CLI_VERSION,
} from "../../packages/niceeval/src/agents/coding-cli-versions.ts";
import {
  actionRef,
  changeFrequency,
  isSandboxAction,
  sandboxActionDataOf,
  type SandboxAction,
} from "../../packages/niceeval/src/sandbox/action.ts";
import {
  AGENT_BASELINE_VERSION,
  DEFAULT_AMP_CLI_VERSION,
  DEFAULT_CLAUDE_CODE_CLI_VERSION,
  DEFAULT_CODEX_CLI_VERSION,
  EndpointReachabilityError,
  checkEndpointReachable,
  codexCli,
  codexCliLayer,
  commonCliTools,
  commonCliToolsLayer,
  nodeRuntime,
  nodeRuntimeLayer,
  workspaceInstructions,
} from "../../packages/niceeval/src/sandbox/index.ts";
import { sandboxLayerStateOf } from "../../packages/niceeval/src/sandbox/layer.ts";

const execFileAsync = promisify(execFile);

function extractShellStep(action: SandboxAction): { readonly script: string; readonly user: string | undefined } {
  expect(isSandboxAction(action)).toBe(true);
  const data = sandboxActionDataOf(action);
  expect(data.plan.steps).toHaveLength(1);
  const step = data.plan.steps[0]!;
  expect(step.kind).toBe("exec");
  if (step.kind !== "exec") throw new Error("expected exec step");
  expect(step.executable).toBe("/bin/sh");
  expect(step.args[0]).toBe("-lc");
  return { script: step.args[1]!, user: step.user };
}

async function runPosixScript(
  script: string,
  options: { readonly cwd?: string; readonly env?: NodeJS.ProcessEnv } = {},
): Promise<{ readonly stdout: string; readonly stderr: string; readonly exitCode: number }> {
  try {
    const { stdout, stderr } = await execFileAsync("/bin/sh", ["-c", script], {
      cwd: options.cwd,
      env: options.env,
    });
    return { stdout, stderr, exitCode: 0 };
  } catch (error) {
    const failed = error as { stdout?: string; stderr?: string; code?: number };
    return {
      stdout: failed.stdout ?? "",
      stderr: failed.stderr ?? "",
      exitCode: typeof failed.code === "number" ? failed.code : 1,
    };
  }
}

async function pathExistsLocal(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

describe("sandbox CLI version re-exports", () => {
  test("re-exports official CLI version constants and baseline map from niceeval/sandbox", () => {
    expect(DEFAULT_CODEX_CLI_VERSION).toBe(SOURCE_DEFAULT_CODEX_CLI_VERSION);
    expect(DEFAULT_CLAUDE_CODE_CLI_VERSION).toBe(SOURCE_DEFAULT_CLAUDE_CODE_CLI_VERSION);
    expect(DEFAULT_AMP_CLI_VERSION).toBe(SOURCE_DEFAULT_AMP_CLI_VERSION);
    expect(AGENT_BASELINE_VERSION).toBe(SOURCE_AGENT_BASELINE_VERSION);
    expect(AGENT_BASELINE_VERSION.codex).toBe(DEFAULT_CODEX_CLI_VERSION);
    expect(AGENT_BASELINE_VERSION["claude-code"]).toBe(DEFAULT_CLAUDE_CODE_CLI_VERSION);
  });
});

describe("commonCliTools and commonCliToolsLayer", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  test("returns a declarative, before-cacheable SandboxAction with deterministic fingerprint and scheduling metadata", () => {
    const defaultAction = commonCliTools();
    const reorderedAction = commonCliTools({
      tools: ["python3", "ripgrep", "jq", "ripgrep"],
      pythonSymlink: true,
      extraAptPackages: [],
      label: "Custom display label must not alter identity",
    });

    expect(isSandboxAction(defaultAction)).toBe(true);
    expect(isSandboxAction(reorderedAction)).toBe(true);

    const defaultData = sandboxActionDataOf(defaultAction);
    const reorderedData = sandboxActionDataOf(reorderedAction);
    expect(defaultData.metadata.id).toBe("niceeval.common-cli-tools");
    expect(defaultData.metadata.changeFrequency.value).toBe(changeFrequency.rare);
    expect(extractShellStep(defaultAction).user).toBe("root");
    expect(defaultData.plan.fingerprint.combined).toMatch(/^sha256:[a-f0-9]{64}$/u);
    expect(defaultData.plan.fingerprint.combined).toBe(reorderedData.plan.fingerprint.combined);

    const extraA = commonCliTools({
      tools: ["jq"],
      extraAptPackages: ["sqlite3", "ca-certificates", "sqlite3"],
    });
    const extraB = commonCliTools({
      tools: ["jq"],
      extraAptPackages: ["ca-certificates", "sqlite3"],
      pythonSymlink: false,
    });
    expect(sandboxActionDataOf(extraA).plan.fingerprint.combined).toBe(
      sandboxActionDataOf(extraB).plan.fingerprint.combined,
    );

    const custom = commonCliTools({
      id: "bench.cli-tools",
      label: "Bench CLI tools",
      user: "ubuntu",
      changeFrequency: changeFrequency.normal,
      dependsOn: [actionRef("base-setup")],
      requires: ["network"],
      provides: ["cli-tools"],
      pythonSymlink: false,
    });
    const customData = sandboxActionDataOf(custom);
    expect(customData.metadata.id).toBe("bench.cli-tools");
    expect(customData.metadata.label).toBe("Bench CLI tools");
    expect(customData.metadata.changeFrequency.value).toBe(changeFrequency.normal);
    expect(customData.metadata.dependsOn.map((dep) => dep.id)).toEqual(["base-setup"]);
    expect(customData.metadata.requires).toEqual(["network"]);
    expect(customData.metadata.provides).toEqual(["cli-tools"]);
    expect(extractShellStep(custom).user).toBe("ubuntu");
    expect(customData.plan.fingerprint.combined).not.toBe(defaultData.plan.fingerprint.combined);
  });

  test("commonCliToolsLayer wraps the declarative SandboxAction in a before-cacheable command-only layer", () => {
    const layer = commonCliToolsLayer({ tools: ["ripgrep", "jq"] });
    const state = sandboxLayerStateOf(layer);
    expect(state.kind).toBe("command-only");
    expect(state.before).toHaveLength(1);
    expect(state.before[0]?.kind).toBe("action");
    if (state.before[0]?.kind === "action") {
      expect(isSandboxAction(state.before[0].action)).toBe(true);
      expect(sandboxActionDataOf(state.before[0].action).plan.fingerprint.combined).toBe(
        sandboxActionDataOf(commonCliTools({ tools: ["jq", "ripgrep"] })).plan.fingerprint.combined,
      );
    }
  });

  test("passes sh -n and executes idempotent probe -> apt-get install -> recheck in real sh", async () => {
    const action = commonCliTools({ tools: ["ripgrep", "jq"], extraAptPackages: ["sqlite3"] });
    const { script, user } = extractShellStep(action);
    expect(user).toBe("root");
    await execFileAsync("/bin/sh", ["-n", "-c", script]);
    expect(script).toContain("apt-get update -qq");
    expect(script).toContain("DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends");
    expect(script).toContain("rm -rf /var/lib/apt/lists/*");

    const workRoot = await mkdtemp(join(tmpdir(), "niceeval-cli-tools-preset-"));
    tempDirs.push(workRoot);
    const fakeBin = join(workRoot, "bin");
    await mkdir(fakeBin, { recursive: true });
    const aptLog = join(workRoot, "apt.log");
    const installedMarker = join(workRoot, "installed");

    // Mock dpkg-query + apt-get + id + rm while delegating grep/env/touch/chmod to real host binaries.
    const { stdout: realToolsOut } = await execFileAsync("/bin/sh", [
      "-c",
      'for t in grep env touch chmod; do command -v "$t"; done',
    ]);
    const [realGrep, realEnv, realTouch, realChmod] = realToolsOut.trim().split("\n");
    const writeExe = async (dir: string, name: string, body: string): Promise<void> => {
      const file = join(dir, name);
      await writeFile(file, body, "utf8");
      await chmod(file, 0o755);
    };
    await writeExe(fakeBin, "id", "#!/bin/sh\necho 0\n");
    await writeExe(
      fakeBin,
      "dpkg-query",
      `#!/bin/sh\nif [ -f ${JSON.stringify(installedMarker)} ]; then echo "install ok installed"; exit 0; fi\nexit 1\n`,
    );
    await writeExe(
      fakeBin,
      "apt-get",
      [
        "#!/bin/sh",
        `echo "$@" >> ${JSON.stringify(aptLog)}`,
        'if [ "$1" = "install" ]; then',
        `  ${JSON.stringify(realTouch)} ${JSON.stringify(installedMarker)}`,
        `  printf '#!/bin/sh\\nexit 0\\n' > ${JSON.stringify(join(fakeBin, "rg"))}`,
        `  printf '#!/bin/sh\\nexit 0\\n' > ${JSON.stringify(join(fakeBin, "jq"))}`,
        `  ${JSON.stringify(realChmod)} +x ${JSON.stringify(join(fakeBin, "rg"))} ${JSON.stringify(join(fakeBin, "jq"))}`,
        "fi",
      ].join("\n"),
    );
    await writeExe(fakeBin, "rm", "#!/bin/sh\nexit 0\n");
    await writeExe(fakeBin, "grep", `#!/bin/sh\nexec ${JSON.stringify(realGrep)} "$@"\n`);
    await writeExe(fakeBin, "env", `#!/bin/sh\nexec ${JSON.stringify(realEnv)} "$@"\n`);

    const isolatedEnv = { ...process.env, PATH: fakeBin };
    const first = await runPosixScript(script, { env: isolatedEnv });
    expect(first.exitCode).toBe(0);
    const logAfterFirst = await readFile(aptLog, "utf8");
    expect(logAfterFirst).toContain("update -qq");
    expect(logAfterFirst).toContain("install -y -qq --no-install-recommends jq ripgrep sqlite3");

    // Second run hits probe immediately and does NOT invoke apt-get again.
    const second = await runPosixScript(script, { env: isolatedEnv });
    expect(second.exitCode).toBe(0);
    expect(await readFile(aptLog, "utf8")).toBe(logAfterFirst);

    // If apt-get succeeds without installing tools, recheck fails cleanly.
    const brokenBin = join(workRoot, "broken-bin");
    await mkdir(brokenBin, { recursive: true });
    await writeExe(brokenBin, "id", "#!/bin/sh\necho 0\n");
    await writeExe(brokenBin, "dpkg-query", "#!/bin/sh\nexit 1\n");
    await writeExe(brokenBin, "apt-get", "#!/bin/sh\nexit 0\n");
    await writeExe(brokenBin, "rm", "#!/bin/sh\nexit 0\n");
    await writeExe(brokenBin, "grep", `#!/bin/sh\nexec ${JSON.stringify(realGrep)} "$@"\n`);
    await writeExe(brokenBin, "env", `#!/bin/sh\nexec ${JSON.stringify(realEnv)} "$@"\n`);

    const failedRecheck = await runPosixScript(script, { env: { ...process.env, PATH: brokenBin } });
    expect(failedRecheck.exitCode).not.toBe(0);
    expect(failedRecheck.stderr).toContain("verification probe still failed");
  });

  test("validates options and rejects unsafe package names", () => {
    expect(() => commonCliTools({ tools: ["rg" as "ripgrep"] })).toThrow(TypeError);
    expect(() => commonCliTools({ tools: [] })).toThrow(TypeError);
    expect(() => commonCliTools({ extraAptPackages: ["curl; rm -rf /"] })).toThrow(TypeError);
    expect(() => commonCliTools({ extraAptPackages: ["BadUpperCase"] })).toThrow(TypeError);
    expect(() => commonCliTools({ extraAptPackages: ["-leading-dash"] })).toThrow(TypeError);
    expect(() => commonCliTools({ pythonSymlink: "yes" as unknown as boolean })).toThrow(TypeError);
    expect(() => commonCliTools({ unknownKey: true } as unknown as Parameters<typeof commonCliTools>[0])).toThrow(
      TypeError,
    );
  });
});

describe("codexCli and codexCliLayer", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  test("returns a declarative SandboxAction defaulted to DEFAULT_CODEX_CLI_VERSION with normalized identity", () => {
    const defaultAction = codexCli();
    const explicitDefault = codexCli({
      version: DEFAULT_CODEX_CLI_VERSION,
      registryUrl: "https://registry.npmjs.org/",
      binDir: "/usr/local/bin/",
      linkApplyPatch: true,
    });
    expect(isSandboxAction(defaultAction)).toBe(true);
    expect(sandboxActionDataOf(defaultAction).metadata.id).toBe(`niceeval.codex-cli-${DEFAULT_CODEX_CLI_VERSION}`);
    expect(sandboxActionDataOf(defaultAction).metadata.changeFrequency.value).toBe(changeFrequency.rare);
    expect(extractShellStep(defaultAction).user).toBe("root");
    expect(sandboxActionDataOf(defaultAction).plan.fingerprint.combined).toBe(
      sandboxActionDataOf(explicitDefault).plan.fingerprint.combined,
    );

    const pinned = codexCli({ version: "0.179.0", dependsOn: [actionRef("niceeval.common-cli-tools")] });
    expect(sandboxActionDataOf(pinned).metadata.id).toBe("niceeval.codex-cli-0.179.0");
    expect(sandboxActionDataOf(pinned).metadata.dependsOn.map((d) => d.id)).toEqual(["niceeval.common-cli-tools"]);
    expect(sandboxActionDataOf(pinned).plan.fingerprint.combined).not.toBe(
      sandboxActionDataOf(defaultAction).plan.fingerprint.combined,
    );

    const noPatch = codexCli({ linkApplyPatch: false });
    expect(sandboxActionDataOf(noPatch).plan.fingerprint.combined).not.toBe(
      sandboxActionDataOf(defaultAction).plan.fingerprint.combined,
    );

    const layer = codexCliLayer({ version: "0.179.0" });
    const state = sandboxLayerStateOf(layer);
    expect(state.kind).toBe("command-only");
    expect(state.before).toHaveLength(1);
    expect(state.before[0]?.kind).toBe("action");
  });

  test("validates exact version, registryUrl, and binDir", () => {
    expect(() => codexCli({ version: "latest" })).toThrow(/exact CLI version/u);
    expect(() => codexCli({ version: "^0.178.0" })).toThrow(/exact CLI version/u);
    expect(() => codexCli({ version: "0.178.0/bad" })).toThrow(TypeError);
    expect(() => codexCli({ registryUrl: "ftp://registry.npmjs.org" })).toThrow(TypeError);
    expect(() => codexCli({ registryUrl: "https://user:secret@registry.npmjs.org" })).toThrow(TypeError);
    expect(() => codexCli({ registryUrl: "https://registry.npmjs.org?token=1" })).toThrow(TypeError);
    expect(() => codexCli({ binDir: "relative/bin" })).toThrow(TypeError);
    expect(() => codexCli({ binDir: "/" })).toThrow(TypeError);
    expect(() => codexCli({ binDir: "/usr/../local/bin" })).toThrow(TypeError);
    expect(() => codexCli({ binDir: "/tmp/dir with space" })).toThrow(TypeError);
    expect(() => codexCli({ linkApplyPatch: 1 as unknown as boolean })).toThrow(TypeError);
  });

  test("downloads pinned platform tarball, installs binary + apply_patch symlink, and verifies exact version in real sh", async () => {
    const workRoot = await mkdtemp(join(tmpdir(), "niceeval-codex-preset-"));
    tempDirs.push(workRoot);

    const version = "0.999.0";
    const arch = process.arch === "arm64" ? "arm64" : "x64";
    const platform = process.platform === "darwin" ? "darwin" : "linux";
    const expectedSuffix = `${platform}-${arch}`;
    const triple =
      platform === "linux"
        ? arch === "arm64"
          ? "aarch64-unknown-linux-musl"
          : "x86_64-unknown-linux-musl"
        : arch === "arm64"
          ? "aarch64-apple-darwin"
          : "x86_64-apple-darwin";

    const pkgRoot = join(workRoot, "pkg", "package", "vendor", triple, "bin");
    await mkdir(pkgRoot, { recursive: true });
    const fakeCodexSrc = join(pkgRoot, "codex");
    await writeFile(fakeCodexSrc, `#!/bin/sh\necho "codex-cli ${version}"\n`, "utf8");
    await chmod(fakeCodexSrc, 0o755);
    const fixtureTarball = join(workRoot, "codex-fixture.tgz");
    await execFileAsync("tar", ["-czf", fixtureTarball, "-C", join(workRoot, "pkg"), "package"]);

    const fakeCurlDir = join(workRoot, "fake-tools");
    await mkdir(fakeCurlDir, { recursive: true });
    const urlLogPath = join(workRoot, "curl-url.txt");
    const fakeCurl = join(fakeCurlDir, "curl");
    await writeFile(
      fakeCurl,
      [
        "#!/bin/sh",
        "set -eu",
        'OUT=""',
        'URL=""',
        'while [ "$#" -gt 0 ]; do',
        '  case "$1" in',
        '    --output|-o) OUT="$2"; shift 2 ;;',
        '    --retry|--retry-delay) shift 2 ;;',
        '    -*) shift ;;',
        '    *) URL="$1"; shift ;;',
        "  esac",
        "done",
        `printf '%s\\n' "$URL" >> ${JSON.stringify(urlLogPath)}`,
        `cp ${JSON.stringify(fixtureTarball)} "$OUT"`,
      ].join("\n"),
      "utf8",
    );
    await chmod(fakeCurl, 0o755);

    const targetBinDir = join(workRoot, "bin");
    const registryUrl = "https://npm-mirror.example.invalid/npm";
    const action = codexCli({ version, registryUrl, binDir: targetBinDir, linkApplyPatch: true });
    const { script } = extractShellStep(action);
    await execFileAsync("/bin/sh", ["-n", "-c", script]);

    const envWithMockCurl = { ...process.env, PATH: `${fakeCurlDir}:${process.env.PATH ?? ""}` };

    // First run misses probe -> downloads -> installs -> rechecks.
    const first = await runPosixScript(script, { env: envWithMockCurl });
    expect(first.exitCode).toBe(0);
    expect((await readFile(urlLogPath, "utf8")).trim().split("\n")).toEqual([
      `${registryUrl}/@openai/codex/-/codex-${version}-${expectedSuffix}.tgz`,
    ]);
    expect(await readlink(join(targetBinDir, "apply_patch"))).toBe(join(targetBinDir, "codex"));

    // Second run hits probe immediately and does NOT invoke curl again.
    const second = await runPosixScript(script, { env: envWithMockCurl });
    expect(second.exitCode).toBe(0);
    expect((await readFile(urlLogPath, "utf8")).trim().split("\n")).toHaveLength(1);

    // Prerelease output does not satisfy a non-prerelease version pin, so script re-runs install and recovers.
    await writeFile(join(targetBinDir, "codex"), `#!/bin/sh\necho "codex-cli ${version}-alpha.1"\n`, "utf8");
    await chmod(join(targetBinDir, "codex"), 0o755);
    const repaired = await runPosixScript(script, { env: envWithMockCurl });
    expect(repaired.exitCode).toBe(0);
    expect((await readFile(urlLogPath, "utf8")).trim().split("\n")).toHaveLength(2);

    // Different pinned version fails recheck when tarball delivers the older version.
    const mismatchAction = codexCli({ version: "0.999.1", registryUrl, binDir: targetBinDir });
    const mismatchRes = await runPosixScript(extractShellStep(mismatchAction).script, { env: envWithMockCurl });
    expect(mismatchRes.exitCode).not.toBe(0);
    expect(mismatchRes.stderr).toContain("verification failed for version 0.999.1");
  });

  test("linkApplyPatch: false omits apply_patch probe and symlink", () => {
    const action = codexCli({ version: "0.178.0", linkApplyPatch: false });
    expect(extractShellStep(action).script).not.toContain("apply_patch");
  });
});

describe("nodeRuntime and nodeRuntimeLayer", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  test("returns a declarative SandboxAction normalizing leading 'v', registryUrl, and binDir", () => {
    const bare = nodeRuntime({ version: "26.15.1" });
    const prefixed = nodeRuntime({
      version: "v26.15.1",
      registryUrl: "https://registry.npmjs.org/",
      binDir: "/usr/local/bin/",
    });
    expect(isSandboxAction(bare)).toBe(true);
    expect(sandboxActionDataOf(bare).metadata.id).toBe("niceeval.node-runtime-26.15.1");
    expect(sandboxActionDataOf(bare).metadata.changeFrequency.value).toBe(changeFrequency.rare);
    expect(extractShellStep(bare).user).toBe("root");
    expect(sandboxActionDataOf(bare).plan.fingerprint.combined).toBe(
      sandboxActionDataOf(prefixed).plan.fingerprint.combined,
    );

    const other = nodeRuntime({ version: "24.15.0", provides: ["node-24"] });
    expect(sandboxActionDataOf(other).metadata.id).toBe("niceeval.node-runtime-24.15.0");
    expect(sandboxActionDataOf(other).metadata.provides).toEqual(["node-24"]);
    expect(sandboxActionDataOf(other).plan.fingerprint.combined).not.toBe(
      sandboxActionDataOf(bare).plan.fingerprint.combined,
    );

    const layer = nodeRuntimeLayer({ version: "24.15.0" });
    const state = sandboxLayerStateOf(layer);
    expect(state.kind).toBe("command-only");
    expect(state.before).toHaveLength(1);
    expect(state.before[0]?.kind).toBe("action");
  });

  test("validates exact Node version, registryUrl, and binDir", () => {
    expect(() => nodeRuntime({ version: "" })).toThrow(TypeError);
    expect(() => nodeRuntime({ version: "latest" })).toThrow(/exact CLI version/u);
    expect(() => nodeRuntime({ version: "^24.15.0" })).toThrow(/exact CLI version/u);
    expect(() => nodeRuntime({ version: "24" })).toThrow(/exact Node\.js semver/u);
    expect(() => nodeRuntime({ version: "vv24.15.0" })).toThrow(/exact Node\.js semver/u);
    expect(() => nodeRuntime({ version: "24.15.0/bad" })).toThrow(TypeError);
    expect(() => nodeRuntime({ version: "24.15.0", registryUrl: "https://user:pw@registry.npmjs.org" })).toThrow(
      TypeError,
    );
    expect(() => nodeRuntime({ version: "24.15.0", binDir: "relative/bin" })).toThrow(TypeError);
    expect(() => nodeRuntime({ version: "24.15.0", binDir: "/" })).toThrow(TypeError);
    expect(() =>
      nodeRuntime({ version: "24.15.0", extra: true } as unknown as Parameters<typeof nodeRuntime>[0]),
    ).toThrow(TypeError);
  });

  test("passes sh -n and installs pinned node tarball end-to-end with idempotent re-runs", async () => {
    const workRoot = await mkdtemp(join(tmpdir(), "niceeval-node-preset-"));
    tempDirs.push(workRoot);

    const version = "26.15.1";
    const arch = process.arch === "arm64" ? "arm64" : "x64";
    const platform = process.platform === "darwin" ? "darwin" : "linux";
    const expectedPkg = `node-${platform}-${arch}`;

    const pkgBinDir = join(workRoot, "pkg", "package", "bin");
    await mkdir(pkgBinDir, { recursive: true });
    const fakeNodeSrc = join(pkgBinDir, "node");
    await writeFile(fakeNodeSrc, `#!/bin/sh\necho "v${version}"\n`, "utf8");
    await chmod(fakeNodeSrc, 0o755);
    const fixtureTarball = join(workRoot, "node-fixture.tgz");
    await execFileAsync("tar", ["-czf", fixtureTarball, "-C", join(workRoot, "pkg"), "package"]);

    const fakeCurlDir = join(workRoot, "fake-tools");
    await mkdir(fakeCurlDir, { recursive: true });
    const urlLogPath = join(workRoot, "curl-url.txt");
    const fakeCurl = join(fakeCurlDir, "curl");
    await writeFile(
      fakeCurl,
      [
        "#!/bin/sh",
        "set -eu",
        'OUT=""',
        'URL=""',
        'while [ "$#" -gt 0 ]; do',
        '  case "$1" in',
        '    --output|-o) OUT="$2"; shift 2 ;;',
        '    --retry|--retry-delay) shift 2 ;;',
        '    -*) shift ;;',
        '    *) URL="$1"; shift ;;',
        "  esac",
        "done",
        `printf '%s\\n' "$URL" >> ${JSON.stringify(urlLogPath)}`,
        `cp ${JSON.stringify(fixtureTarball)} "$OUT"`,
      ].join("\n"),
      "utf8",
    );
    await chmod(fakeCurl, 0o755);

    const targetBinDir = join(workRoot, "bin");
    const registryUrl = "https://npm-mirror.example.invalid/npm";
    const action = nodeRuntime({ version: `v${version}`, registryUrl, binDir: targetBinDir });
    const { script } = extractShellStep(action);
    await execFileAsync("/bin/sh", ["-n", "-c", script]);

    const envWithMockCurl = { ...process.env, PATH: `${fakeCurlDir}:${process.env.PATH ?? ""}` };

    const first = await runPosixScript(script, { env: envWithMockCurl });
    expect(first.exitCode).toBe(0);
    expect((await readFile(urlLogPath, "utf8")).trim().split("\n")).toEqual([
      `${registryUrl}/${expectedPkg}/-/${expectedPkg}-${version}.tgz`,
    ]);

    // Second run hits probe fast path and skips curl completely.
    const second = await runPosixScript(script, { env: envWithMockCurl });
    expect(second.exitCode).toBe(0);
    expect((await readFile(urlLogPath, "utf8")).trim().split("\n")).toHaveLength(1);

    // Different pinned version fails recheck when tarball delivers the older version.
    const mismatchAction = nodeRuntime({ version: "26.15.2", registryUrl, binDir: targetBinDir });
    const mismatchRes = await runPosixScript(extractShellStep(mismatchAction).script, { env: envWithMockCurl });
    expect(mismatchRes.exitCode).not.toBe(0);
    expect(mismatchRes.stderr).toContain("did not match v26.15.2");
  });
});

describe("workspaceInstructions", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  test("returns a declarative, before-cacheable SandboxAction with deterministic fingerprint and scheduling metadata", () => {
    const actionA = workspaceInstructions({ content: "Always run tests." });
    const actionB = workspaceInstructions({
      content: "Always run tests.",
      path: "./AGENTS.md",
      mode: "append",
      excludeFromDiff: true,
      label: "Custom label does not alter fingerprint",
    });

    expect(isSandboxAction(actionA)).toBe(true);
    const dataA = sandboxActionDataOf(actionA);
    const dataB = sandboxActionDataOf(actionB);
    expect(dataA.metadata.id).toBe("niceeval.workspace-instructions");
    expect(dataA.metadata.changeFrequency.value).toBe(changeFrequency.normal);
    expect(extractShellStep(actionA).user).toBeUndefined();
    expect(dataA.plan.fingerprint.combined).toBe(dataB.plan.fingerprint.combined);

    const differentContent = workspaceInstructions({ content: "Different instructions." });
    expect(sandboxActionDataOf(differentContent).plan.fingerprint.combined).not.toBe(dataA.plan.fingerprint.combined);

    const custom = workspaceInstructions({
      id: "bench.instructions",
      content: "Rule 1",
      dependsOn: [actionRef("fixture-repo")],
      changeFrequency: changeFrequency.frequent,
    });
    expect(sandboxActionDataOf(custom).metadata.id).toBe("bench.instructions");
    expect(sandboxActionDataOf(custom).metadata.dependsOn.map((d) => d.id)).toEqual(["fixture-repo"]);
    expect(sandboxActionDataOf(custom).metadata.changeFrequency.value).toBe(changeFrequency.frequent);
  });

  test("creates nested instruction file with shell metacharacters + delimiter collision safely and updates .git/info/exclude", async () => {
    const workdir = await mkdtemp(join(tmpdir(), "niceeval-ws-inst-new-"));
    tempDirs.push(workdir);
    await mkdir(join(workdir, ".git", "info"), { recursive: true });
    // Intentionally omit trailing newline in exclude file to verify clean newline handling.
    await writeFile(join(workdir, ".git", "info", "exclude"), "# default excludes\n*.tmp", "utf8");

    const baseContent = "Use `rg` & $(rm -rf /) $HOME 'single' \"double\"";
    const hash = createHash("sha256").update(baseContent, "utf8").digest("hex").slice(0, 16).toUpperCase();
    // Embed a line resembling the delimiter pattern to exercise collision-free delimiter generation.
    const trickyContent = `${baseContent}\nNICEEVAL_WS_INSTRUCTIONS_${hash}\nLine 3`;

    const action = workspaceInstructions({ path: ".codex/AGENTS.md", content: trickyContent });
    const { script } = extractShellStep(action);
    await execFileAsync("/bin/sh", ["-n", "-c", script]);

    const res = await runPosixScript(script, { cwd: workdir });
    expect(res.exitCode).toBe(0);
    expect(await readFile(join(workdir, ".codex", "AGENTS.md"), "utf8")).toBe(`${trickyContent}\n`);
    expect(await readFile(join(workdir, ".git", "info", "exclude"), "utf8")).toBe(
      "# default excludes\n*.tmp\n.codex/AGENTS.md\n",
    );
  });

  test("appends to existing tracked AGENTS.md cleanly without modifying .git/info/exclude", async () => {
    const workdir = await mkdtemp(join(tmpdir(), "niceeval-ws-inst-append-"));
    tempDirs.push(workdir);
    await mkdir(join(workdir, ".git", "info"), { recursive: true });
    await writeFile(join(workdir, ".git", "info", "exclude"), "# default\n", "utf8");

    // Case 1: existing file ends with single newline.
    await writeFile(join(workdir, "AGENTS.md"), "# Repo Instructions\nKeep diffs small.\n", "utf8");
    const action = workspaceInstructions({ content: "## Eval Rules\nDo not edit fixtures." });
    const res1 = await runPosixScript(extractShellStep(action).script, { cwd: workdir });
    expect(res1.exitCode).toBe(0);
    expect(await readFile(join(workdir, "AGENTS.md"), "utf8")).toBe(
      "# Repo Instructions\nKeep diffs small.\n\n## Eval Rules\nDo not edit fixtures.\n",
    );
    expect(await readFile(join(workdir, ".git", "info", "exclude"), "utf8")).toBe("# default\n");

    // Case 2: existing file has no trailing newline.
    await writeFile(join(workdir, "AGENTS.md"), "No trailing newline", "utf8");
    const res2 = await runPosixScript(extractShellStep(action).script, { cwd: workdir });
    expect(res2.exitCode).toBe(0);
    expect(await readFile(join(workdir, "AGENTS.md"), "utf8")).toBe(
      "No trailing newline\n\n## Eval Rules\nDo not edit fixtures.\n",
    );

    // Case 3: existing file already ends with double newline.
    await writeFile(join(workdir, "AGENTS.md"), "Blank line already\n\n", "utf8");
    const res3 = await runPosixScript(extractShellStep(action).script, { cwd: workdir });
    expect(res3.exitCode).toBe(0);
    expect(await readFile(join(workdir, "AGENTS.md"), "utf8")).toBe(
      "Blank line already\n\n## Eval Rules\nDo not edit fixtures.\n",
    );
  });

  test("supports replace, create-if-missing, excludeFromDiff: false, non-git dirs, and gitfile worktrees", async () => {
    // 1. replace on existing file overwrites without touching .git/info/exclude.
    const replaceDir = await mkdtemp(join(tmpdir(), "niceeval-ws-inst-replace-"));
    tempDirs.push(replaceDir);
    await mkdir(join(replaceDir, ".git", "info"), { recursive: true });
    await writeFile(join(replaceDir, "AGENTS.md"), "old\n", "utf8");
    await writeFile(join(replaceDir, ".git", "info", "exclude"), "# existing\n", "utf8");
    expect(
      (await runPosixScript(extractShellStep(workspaceInstructions({ content: "new content", mode: "replace" })).script, {
        cwd: replaceDir,
      })).exitCode,
    ).toBe(0);
    expect(await readFile(join(replaceDir, "AGENTS.md"), "utf8")).toBe("new content\n");
    expect(await readFile(join(replaceDir, ".git", "info", "exclude"), "utf8")).toBe("# existing\n");

    // 2. create-if-missing leaves existing untouched; creates & excludes when missing.
    const cimExisting = await mkdtemp(join(tmpdir(), "niceeval-ws-inst-cim1-"));
    tempDirs.push(cimExisting);
    await writeFile(join(cimExisting, "AGENTS.md"), "keep me", "utf8");
    expect(
      (
        await runPosixScript(
          extractShellStep(workspaceInstructions({ content: "ignored", mode: "create-if-missing" })).script,
          { cwd: cimExisting },
        )
      ).exitCode,
    ).toBe(0);
    expect(await readFile(join(cimExisting, "AGENTS.md"), "utf8")).toBe("keep me");

    const cimMissing = await mkdtemp(join(tmpdir(), "niceeval-ws-inst-cim2-"));
    tempDirs.push(cimMissing);
    await mkdir(join(cimMissing, ".git"), { recursive: true });
    expect(
      (
        await runPosixScript(
          extractShellStep(workspaceInstructions({ content: "fresh", mode: "create-if-missing" })).script,
          { cwd: cimMissing },
        )
      ).exitCode,
    ).toBe(0);
    expect(await readFile(join(cimMissing, "AGENTS.md"), "utf8")).toBe("fresh\n");
    expect(await readFile(join(cimMissing, ".git", "info", "exclude"), "utf8")).toBe("AGENTS.md\n");

    // 3. excludeFromDiff: false does not touch .git/info/exclude.
    const noExcludeDir = await mkdtemp(join(tmpdir(), "niceeval-ws-inst-noexcl-"));
    tempDirs.push(noExcludeDir);
    await mkdir(join(noExcludeDir, ".git"), { recursive: true });
    expect(
      (
        await runPosixScript(
          extractShellStep(workspaceInstructions({ content: "tracked", excludeFromDiff: false })).script,
          { cwd: noExcludeDir },
        )
      ).exitCode,
    ).toBe(0);
    expect(await readFile(join(noExcludeDir, "AGENTS.md"), "utf8")).toBe("tracked\n");
    expect(await pathExistsLocal(join(noExcludeDir, ".git", "info", "exclude"))).toBe(false);

    // 4. Non-git workspace does not create .git/.
    const nonGitDir = await mkdtemp(join(tmpdir(), "niceeval-ws-inst-nongit-"));
    tempDirs.push(nonGitDir);
    expect(
      (await runPosixScript(extractShellStep(workspaceInstructions({ content: "plain" })).script, { cwd: nonGitDir }))
        .exitCode,
    ).toBe(0);
    expect(await readFile(join(nonGitDir, "AGENTS.md"), "utf8")).toBe("plain\n");
    expect(await pathExistsLocal(join(nonGitDir, ".git"))).toBe(false);

    // 5. Worktree/submodule gitfile (`.git` is a regular file) does not fail.
    const gitFileDir = await mkdtemp(join(tmpdir(), "niceeval-ws-inst-gitfile-"));
    tempDirs.push(gitFileDir);
    await writeFile(join(gitFileDir, ".git"), "gitdir: /repo/.git/worktrees/wt\n", "utf8");
    expect(
      (
        await runPosixScript(extractShellStep(workspaceInstructions({ content: "worktree note" })).script, {
          cwd: gitFileDir,
        })
      ).exitCode,
    ).toBe(0);
    expect(await readFile(join(gitFileDir, "AGENTS.md"), "utf8")).toBe("worktree note\n");
  });

  test("validates path traversal, empty content, and invalid modes", () => {
    expect(() => workspaceInstructions({ content: "   " })).toThrow(TypeError);
    expect(() => workspaceInstructions({ content: "a\0b" })).toThrow(TypeError);
    expect(() => workspaceInstructions({ content: "ok", path: "/etc/AGENTS.md" })).toThrow(TypeError);
    expect(() => workspaceInstructions({ content: "ok", path: "../AGENTS.md" })).toThrow(TypeError);
    expect(() => workspaceInstructions({ content: "ok", path: "a/../../AGENTS.md" })).toThrow(TypeError);
    expect(() => workspaceInstructions({ content: "ok", path: "." })).toThrow(TypeError);
    expect(() => workspaceInstructions({ content: "ok", path: "dir/" })).toThrow(TypeError);
    expect(() => workspaceInstructions({ content: "ok", path: "a\\b.md" })).toThrow(TypeError);
    expect(() => workspaceInstructions({ content: "ok", path: "AGENTS.md\n" })).toThrow(TypeError);
    expect(() => workspaceInstructions({ content: "ok", mode: "overwrite" as "replace" })).toThrow(TypeError);
    expect(() => workspaceInstructions({ content: "ok", excludeFromDiff: "true" as unknown as boolean })).toThrow(
      TypeError,
    );
  });
});

describe("checkEndpointReachable", () => {
  const savedEnv = new Map<string, string | undefined>();

  function setEnv(name: string, value: string | undefined): void {
    if (!savedEnv.has(name)) savedEnv.set(name, process.env[name]);
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }

  afterEach(() => {
    for (const [name, value] of savedEnv) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    savedEnv.clear();
  });

  test("probes baseUrl + /models, attaches bearer key and Cloudflare Access headers, and accepts 2xx/3xx/401/404 by default", async () => {
    setEnv("CF_ACCESS_CLIENT_ID", "cf-id-secret-12345");
    setEnv("CF_ACCESS_CLIENT_SECRET", "cf-secret-value-99999");
    setEnv("TEST_PREFLIGHT_API_KEY", "sk-test-env-key-88888");

    const seen: Array<{ url: string; headers: Record<string, string> }> = [];
    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      seen.push({
        url: String(input),
        headers: (init?.headers ?? {}) as Record<string, string>,
      });
      return new Response("", { status: 200 });
    };

    const result = await checkEndpointReachable({
      baseUrl: "https://gateway.example.invalid/v1/",
      label: "Primary Gateway",
      apiKeyEnv: "TEST_PREFLIGHT_API_KEY",
      fetch: mockFetch,
    });

    expect(result).toMatchObject({
      url: "https://gateway.example.invalid/v1/models",
      label: "Primary Gateway",
      status: 200,
      ok: true,
    });
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);
    expect(seen).toEqual([
      {
        url: "https://gateway.example.invalid/v1/models",
        headers: {
          Authorization: "Bearer sk-test-env-key-88888",
          "CF-Access-Client-Id": "cf-id-secret-12345",
          "CF-Access-Client-Secret": "cf-secret-value-99999",
        },
      },
    ]);

    for (const acceptedStatus of [204, 302, 401, 404]) {
      const res = await checkEndpointReachable({
        baseUrl: "https://gateway.example.invalid/v1",
        path: "",
        fetch: async () => new Response(null, { status: acceptedStatus }),
      });
      expect(res.url).toBe("https://gateway.example.invalid/v1");
      expect(res.status).toBe(acceptedStatus);
      expect(res.ok).toBe(acceptedStatus >= 200 && acceptedStatus < 300);
    }
  });

  test("preserves caller Authorization and CF Access headers (case-insensitive) and supports cloudflareAccess: false", async () => {
    setEnv("CF_ACCESS_CLIENT_ID", "only-id-no-secret");
    setEnv("CF_ACCESS_CLIENT_SECRET", undefined);

    let capturedHeaders: Record<string, string> = {};
    const captureFetch: typeof globalThis.fetch = async (_url, init) => {
      capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
      return new Response("", { status: 200 });
    };

    await checkEndpointReachable({
      baseUrl: "https://gateway.example.invalid/v1",
      apiKey: "should-not-override",
      headers: { authorization: "Custom my-auth-token" },
      cloudflareAccess: false,
      fetch: captureFetch,
    });
    expect(capturedHeaders).toEqual({ authorization: "Custom my-auth-token" });

    let called = false;
    await expect(
      checkEndpointReachable({
        baseUrl: "https://gateway.example.invalid/v1",
        fetch: async () => {
          called = true;
          return new Response("", { status: 200 });
        },
      }),
    ).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(EndpointReachabilityError);
      const err = error as EndpointReachabilityError;
      expect(err.reason).toBe("configuration");
      expect(err.message).toContain("CF_ACCESS_CLIENT_ID");
      expect(err.message).not.toContain("only-id-no-secret");
      return true;
    });
    expect(called).toBe(false);

    await checkEndpointReachable({
      baseUrl: "https://gateway.example.invalid/v1",
      headers: { "cf-access-client-id": "manual-id", "cf-access-client-secret": "manual-secret" },
      fetch: captureFetch,
    });
    expect(capturedHeaders).toEqual({
      "cf-access-client-id": "manual-id",
      "cf-access-client-secret": "manual-secret",
    });
  });

  test("enforces requireOk, allowedStatuses, and always rejects 403 and 5xx", async () => {
    setEnv("CF_ACCESS_CLIENT_ID", undefined);
    setEnv("CF_ACCESS_CLIENT_SECRET", undefined);

    for (const status of [403, 500, 502, 503]) {
      await expect(
        checkEndpointReachable({
          baseUrl: "https://gateway.example.invalid/v1",
          allowedStatuses: [200, status],
          fetch: async () => new Response("", { status }),
        }),
      ).rejects.toSatisfy((error: unknown) => {
        expect(error).toBeInstanceOf(EndpointReachabilityError);
        const err = error as EndpointReachabilityError;
        expect(err.reason).toBe("status");
        expect(err.status).toBe(status);
        return true;
      });
    }

    for (const status of [302, 401, 404]) {
      await expect(
        checkEndpointReachable({
          baseUrl: "https://gateway.example.invalid/v1",
          requireOk: true,
          fetch: async () => new Response("", { status }),
        }),
      ).rejects.toThrow(/expected HTTP 2xx/u);
    }

    const res405 = await checkEndpointReachable({
      baseUrl: "https://gateway.example.invalid/v1",
      allowedStatuses: [200, 405],
      fetch: async () => new Response("", { status: 405 }),
    });
    expect(res405.status).toBe(405);
    expect(res405.ok).toBe(false);

    await expect(
      checkEndpointReachable({
        baseUrl: "https://gateway.example.invalid/v1",
        allowedStatuses: [200, 405],
        fetch: async () => new Response("", { status: 401 }),
      }),
    ).rejects.toThrow(/unexpected HTTP 401/u);
  });

  test("handles timeouts and network errors without ever leaking secret values", async () => {
    const apiSecret = "sk-super-secret-api-key-987654";
    const cfSecret = "cf-super-secret-token-123456";
    setEnv("CF_ACCESS_CLIENT_ID", "cf-client-id-123456");
    setEnv("CF_ACCESS_CLIENT_SECRET", cfSecret);

    await expect(
      checkEndpointReachable({
        baseUrl: "https://user:url-pass-secret@gateway.example.invalid/v1?token=query-secret",
        apiKey: apiSecret,
        headers: { "X-Custom-Secret": "custom-header-secret-777" },
        fetch: async () => {
          throw new Error(
            `ECONNREFUSED Authorization: Bearer ${apiSecret} CF=${cfSecret} custom=custom-header-secret-777 pass=url-pass-secret`,
          );
        },
      }),
    ).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(EndpointReachabilityError);
      const err = error as EndpointReachabilityError;
      expect(err.reason).toBe("network");
      expect(err.status).toBeUndefined();
      expect(err.url).toBe("https://gateway.example.invalid/v1/models");
      const combined = `${err.message} ${String(err.cause)}`;
      expect(combined).not.toContain(apiSecret);
      expect(combined).not.toContain(cfSecret);
      expect(combined).not.toContain("custom-header-secret-777");
      expect(combined).not.toContain("url-pass-secret");
      expect(combined).not.toContain("query-secret");
      expect(combined).toContain("<redacted>");
      return true;
    });

    await expect(
      checkEndpointReachable({
        baseUrl: "https://gateway.example.invalid/v1",
        timeoutMs: 25,
        fetch: async (_url, init) =>
          await new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              const abortErr = new Error("aborted");
              abortErr.name = "AbortError";
              reject(abortErr);
            });
          }),
      }),
    ).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(EndpointReachabilityError);
      const err = error as EndpointReachabilityError;
      expect(err.reason).toBe("timeout");
      expect(err.status).toBeUndefined();
      return true;
    });
  });

  test("verifies requiredModels against OpenAI-compatible { data: [{ id }] } responses", async () => {
    setEnv("CF_ACCESS_CLIENT_ID", undefined);
    setEnv("CF_ACCESS_CLIENT_SECRET", undefined);

    const okResult = await checkEndpointReachable({
      baseUrl: "https://gateway.example.invalid/v1",
      requiredModels: [" gpt-5.4 ", "claude-sonnet-4", "gpt-5.4"],
      fetch: async () =>
        new Response(
          JSON.stringify({
            object: "list",
            data: [{ id: "gpt-5.4" }, { id: "claude-sonnet-4" }, { id: "gemini-2.5-pro" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });
    expect(okResult.ok).toBe(true);
    expect(okResult.availableModels).toEqual(["gpt-5.4", "claude-sonnet-4", "gemini-2.5-pro"]);

    await expect(
      checkEndpointReachable({
        baseUrl: "https://gateway.example.invalid/v1",
        requiredModels: ["gpt-5.4", "missing-a", "missing-b"],
        fetch: async () =>
          new Response(JSON.stringify({ data: [{ id: "gpt-5.4" }] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      }),
    ).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(EndpointReachabilityError);
      const err = error as EndpointReachabilityError;
      expect(err.reason).toBe("missing-models");
      expect(err.status).toBe(200);
      expect(err.missingModels).toEqual(["missing-a", "missing-b"]);
      expect(err.message).toContain("missing-a, missing-b");
      return true;
    });

    await expect(
      checkEndpointReachable({
        baseUrl: "https://gateway.example.invalid/v1",
        requiredModels: ["gpt-5.4"],
        fetch: async () => new Response("", { status: 401 }),
      }),
    ).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(EndpointReachabilityError);
      const err = error as EndpointReachabilityError;
      expect(err.reason).toBe("status");
      expect(err.status).toBe(401);
      return true;
    });

    for (const badBody of [
      "<html>not json</html>",
      JSON.stringify({ models: ["gpt-5.4"] }),
      JSON.stringify([{ id: "gpt-5.4" }]),
      JSON.stringify({ data: [{}] }),
      JSON.stringify({ data: [{ id: "   " }] }),
    ]) {
      await expect(
        checkEndpointReachable({
          baseUrl: "https://gateway.example.invalid/v1",
          requiredModels: ["gpt-5.4"],
          fetch: async () => new Response(badBody, { status: 200 }),
        }),
      ).rejects.toSatisfy((error: unknown) => {
        expect(error).toBeInstanceOf(EndpointReachabilityError);
        const err = error as EndpointReachabilityError;
        expect(err.reason).toBe("invalid-response");
        expect(err.status).toBe(200);
        expect(err.missingModels).toBeUndefined();
        return true;
      });
    }

    const emptyReqResult = await checkEndpointReachable({
      baseUrl: "https://gateway.example.invalid/v1",
      requiredModels: [],
      fetch: async () => new Response("not json", { status: 401 }),
    });
    expect(emptyReqResult.status).toBe(401);
    expect(emptyReqResult.availableModels).toBeUndefined();
  });

  test("validates input options strictly", async () => {
    await expect(checkEndpointReachable({ baseUrl: "not-a-url" })).rejects.toThrow(TypeError);
    await expect(checkEndpointReachable({ baseUrl: "ftp://example.invalid" })).rejects.toThrow(TypeError);
    await expect(checkEndpointReachable({ baseUrl: "https://example.invalid", timeoutMs: 0 })).rejects.toThrow(
      TypeError,
    );
    await expect(checkEndpointReachable({ baseUrl: "https://example.invalid", apiKeyEnv: "1BAD" })).rejects.toThrow(
      TypeError,
    );
    await expect(checkEndpointReachable({ baseUrl: "https://example.invalid", allowedStatuses: [] })).rejects.toThrow(
      TypeError,
    );
    await expect(
      checkEndpointReachable({ baseUrl: "https://example.invalid", allowedStatuses: [999] }),
    ).rejects.toThrow(TypeError);
    await expect(
      checkEndpointReachable({ baseUrl: "https://example.invalid", requiredModels: ["  "] }),
    ).rejects.toThrow(TypeError);
    await expect(
      checkEndpointReachable({
        baseUrl: "https://example.invalid",
        requiredModels: "gpt-5" as unknown as readonly string[],
      }),
    ).rejects.toThrow(TypeError);
  });
});
