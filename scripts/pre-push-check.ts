/**
 * Incremental pre-push check runner.
 *
 * Runs only checks affected by the commits being pushed, directly in the repo
 * when the working tree is clean on HEAD, or inside a lightweight detached
 * snapshot with top-level `node_modules` symlinks when parallel uncommitted
 * edits exist. Full verification still runs in CI (or with NICEEVAL_PRE_PUSH_FULL=1).
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ZERO_OID = /^0+$/u;
const BIOME_EXT = /\.(?:[cm]?[jt]s|[jt]sx)$/u;
const OXLINT_PATH = /^(?:packages\/[^/]+\/(?:src|scripts)\/|apps\/|test\/|e2e\/|\.github\/scripts\/).*\.(?:[cm]?[jt]s|[jt]sx)$/u;
const PROMOTE_INIT_PATH = /^(?:INIT\.md|docs\/|apps\/docs-site\/|packages\/niceeval\/(?:INDEX\.md|docs-site\/)|\.github\/scripts\/promote-init\.ts)/u;
const CONCORD_PATH = /^(?:docs\/|concord\.toml$|\.concord\/)/u;
const DOCS_UNIT_PATH = /^(?:apps\/docs-site\/|packages\/niceeval\/(?:INDEX\.md|docs-site\/)|docs\/|test\/unit\/docs-site\/)/u;
const REPO_TOOLS_PATH = /^packages\/repo-tools\//u;

function run(command: string, args: readonly string[], cwd: string, extraEnv: Record<string, string> = {}): number {
  const result = spawnSync(command, args, {
    cwd,
    stdio: "inherit",
    env: {
      ...process.env,
      pnpm_config_verify_deps_before_run: "false",
      ...extraEnv,
    },
  });
  return result.status ?? 1;
}

function gitStdout(cwd: string, args: readonly string[]): { ok: boolean; stdout: string } {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  return { ok: result.status === 0, stdout: result.stdout ?? "" };
}

function cleanGitEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  const localVars = gitStdout(process.cwd(), ["rev-parse", "--local-env-vars"]).stdout.split(/\s+/u).filter(Boolean);
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !localVars.includes(k)) env[k] = v;
  }
  return env;
}

function linkNodeModules(sourceRoot: string, snapshotRoot: string) {
  const roots = ["."];
  for (const parent of ["apps", "packages"]) {
    const dir = join(snapshotRoot, parent);
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) roots.push(join(parent, entry.name));
    }
  }
  for (const rel of roots) {
    const src = join(sourceRoot, rel, "node_modules");
    const dst = join(snapshotRoot, rel, "node_modules");
    if (existsSync(src) && !existsSync(dst)) {
      symlinkSync(src, dst, "dir");
    }
  }
}

function resolveChangedFiles(
  cwd: string,
  commit: string,
  remoteOid: string,
): { files: string[]; hasConcordMarkerDiff: boolean } | null {
  if (process.env.NICEEVAL_PRE_PUSH_FULL === "1") return null;

  let base: string | null = null;
  if (remoteOid && !ZERO_OID.test(remoteOid) && gitStdout(cwd, ["cat-file", "-e", `${remoteOid}^{commit}`]).ok) {
    base = remoteOid;
  } else {
    const mergeBase = gitStdout(cwd, ["merge-base", commit, "origin/main"]);
    if (mergeBase.ok && mergeBase.stdout.trim()) {
      base = mergeBase.stdout.trim();
    }
  }

  const diffRange = base ? [`${base}..${commit}`] : [];
  const namesResult = base
    ? gitStdout(cwd, ["diff", "--name-only", "--diff-filter=ACMR", ...diffRange])
    : gitStdout(cwd, ["show", "--pretty=", "--name-only", "--diff-filter=ACMR", commit]);
  if (!namesResult.ok) return null;

  const files = [...new Set(namesResult.stdout.split("\n").map((line) => line.trim()).filter(Boolean))];
  const markerDiff = base
    ? gitStdout(cwd, ["diff", "-U0", ...diffRange, "--", "*.ts", "*.tsx", "*.js", "*.mjs", "*.cjs", "*.md", "*.mdx"])
    : gitStdout(cwd, ["show", "--pretty=", "-U0", commit, "--", "*.ts", "*.tsx", "*.js", "*.mjs", "*.cjs", "*.md", "*.mdx"]);
  const hasConcordMarkerDiff = markerDiff.ok && /^[+-].*@concord-/mu.test(markerDiff.stdout);

  return { files, hasConcordMarkerDiff };
}

function runChecksInDir(workDir: string, commit: string, remoteOid: string, inSnapshot: boolean): number {
  const scope = resolveChangedFiles(workDir, commit, remoteOid);
  if (scope === null) {
    console.log("[pre-push] running full lint and unit tests");
    const lintCode = run("pnpm", ["lint"], workDir);
    if (lintCode !== 0) return lintCode;
    return run("pnpm", ["test"], workDir);
  }

  const existingFiles = scope.files.filter((file) => existsSync(join(workDir, file)));
  if (existingFiles.length === 0 && !scope.hasConcordMarkerDiff) {
    console.log("[pre-push] no changed files to verify");
    return 0;
  }

  const biomeTargets = existingFiles.filter((file) => BIOME_EXT.test(file));
  const oxlintTargets = existingFiles.filter((file) => OXLINT_PATH.test(file));
  const needsPromoteInit = scope.files.some((file) => PROMOTE_INIT_PATH.test(file));
  const needsConcord = scope.hasConcordMarkerDiff || scope.files.some((file) => CONCORD_PATH.test(file));
  const unitTargets: string[] = [];
  if (scope.files.some((file) => DOCS_UNIT_PATH.test(file))) {
    unitTargets.push("test/unit/docs-site/");
  }
  if (scope.files.some((file) => REPO_TOOLS_PATH.test(file))) {
    unitTargets.push("packages/repo-tools/src/");
  }
  for (const file of existingFiles) {
    if (/^packages\/niceeval\/src\/.*\.test\.tsx?$/u.test(file) || /^test\/unit\/.*\.test\.ts$/u.test(file)) {
      unitTargets.push(file);
    }
  }
  const uniqueUnitTargets = [...new Set(unitTargets)];

  const binDir = join(workDir, "node_modules", ".bin");
  const biomeBin = join(binDir, "biome");
  const oxlintBin = join(binDir, "oxlint");
  const vitestBin = join(binDir, "vitest");

  if (biomeTargets.length > 0) {
    console.log(`[pre-push] biome format (${biomeTargets.length} changed files)`);
    const code = run(biomeBin, ["format", "--no-errors-on-unmatched", ...biomeTargets], workDir);
    if (code !== 0) return code;
  }

  if (oxlintTargets.length > 0) {
    console.log(`[pre-push] oxlint (${oxlintTargets.length} changed files)`);
    const code = run(oxlintBin, ["--threads=4", ...oxlintTargets], workDir);
    if (code !== 0) return code;
  }

  if (needsPromoteInit) {
    console.log("[pre-push] promote-init --check");
    const code = run("node", [".github/scripts/promote-init.ts", "--check"], workDir);
    if (code !== 0) return code;
  }

  if (needsConcord) {
    console.log("[pre-push] concord check");
    const args = inSnapshot ? ["check", "--server", "command"] : ["check"];
    const code = run("concord", args, workDir);
    if (code !== 0) return code;
  }

  if (uniqueUnitTargets.length > 0) {
    console.log(`[pre-push] vitest unit (${uniqueUnitTargets.join(", ")})`);
    const code = run(vitestBin, ["run", "--project", "unit", ...uniqueUnitTargets], workDir);
    if (code !== 0) return code;
  }

  return 0;
}

function checkCommit(root: string, refName: string, commit: string, remoteOid: string): number {
  console.log(`Checking ${refName} at ${commit}`);
  const head = gitStdout(root, ["rev-parse", "HEAD"]).stdout.trim();
  const dirty = gitStdout(root, ["status", "--porcelain"]).stdout.trim().length > 0;

  if (!dirty && head === commit) {
    return runChecksInDir(root, commit, remoteOid, false);
  }

  // Working tree has parallel uncommitted edits (or pushing a non-HEAD commit):
  // verify inside a lightweight detached snapshot with top-level node_modules symlinks.
  const snapshot = mkdtempSync(join(tmpdir(), "niceeval-pre-push."));
  const env = cleanGitEnv();
  try {
    const clone = spawnSync("git", ["clone", "--quiet", "--shared", "--no-checkout", "--", root, snapshot], {
      env,
      stdio: "inherit",
    });
    if (clone.status !== 0) return clone.status ?? 1;
    const checkout = spawnSync("git", ["-c", "core.hooksPath=/dev/null", "checkout", "--quiet", "--detach", commit], {
      cwd: snapshot,
      env,
      stdio: "inherit",
    });
    if (checkout.status !== 0) return checkout.status ?? 1;

    linkNodeModules(root, snapshot);
    return runChecksInDir(snapshot, commit, remoteOid, true);
  } finally {
    rmSync(snapshot, { recursive: true, force: true });
  }
}

function main() {
  const root = resolve(gitStdout(process.cwd(), ["rev-parse", "--show-toplevel"]).stdout.trim() || process.cwd());
  const stdin = readFileSync(0, "utf8");
  const checked = new Set<string>();

  for (const rawLine of stdin.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const [localRef, localOid, _remoteRef, remoteOid = ""] = line.split(/\s+/u);
    if (!localRef || !localOid || localRef === "(delete)" || ZERO_OID.test(localOid)) continue;

    const resolved = gitStdout(root, ["rev-parse", "--verify", "--end-of-options", `${localOid}^{}`]);
    if (!resolved.ok) continue;
    const commit = resolved.stdout.trim();
    const type = gitStdout(root, ["cat-file", "-t", commit]).stdout.trim();
    if (type !== "commit" || checked.has(commit)) continue;
    checked.add(commit);

    const status = checkCommit(root, localRef, commit, remoteOid);
    if (status !== 0) process.exit(status);
  }
}

main();
