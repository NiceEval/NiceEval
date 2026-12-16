import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

import { validateInitGuide as validateGuide } from "../../packages/niceeval/scripts/package-runtime/check-ai-docs.mjs";

const root = process.cwd();
const guidePath = "apps/site/stable/INIT.md";
const manifestPath = "apps/site/stable/INIT.json";
const hash = (text) => createHash("sha256").update(text).digest("hex");
const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
const gitRaw = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" });

function versionParts(version) {
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) throw new Error(`Not a stable SemVer: ${version}`);
  return version.split(".").map(BigInt);
}
function compare(left, right) {
  const a = versionParts(left), b = versionParts(right);
  for (let index = 0; index < 3; index++) if (a[index] !== b[index]) return a[index] > b[index] ? 1 : -1;
  return 0;
}
function assertCommitSha(sha, label) {
  if (!/^[a-f0-9]{40}$/.test(sha ?? "")) throw new Error(`Invalid ${label}: ${sha ?? "(empty)"}`);
}
function parseTagManifest(tag) {
  const version = tag.slice(1);
  const commit = git("rev-parse", `${tag}^{commit}`);
  // Preserve bytes: trimming Git output would change the published content hash.
  const guide = gitRaw("show", `${commit}:INIT.md`);
  validateGuide(guide);
  return { guide, manifest: { version, tag, commit, sha256: hash(guide) } };
}
async function current() {
  const manifest = JSON.parse(await readFile(resolve(root, manifestPath), "utf8"));
  versionParts(manifest.version);
  if (manifest.tag !== `v${manifest.version}` || !/^[a-f0-9]{40}$/.test(manifest.commit)) throw new Error("Invalid stable INIT manifest");
  const guide = await readFile(resolve(root, guidePath), "utf8");
  validateGuide(guide);
  if (hash(guide) !== manifest.sha256) throw new Error("Stable INIT.md SHA-256 differs from INIT.json");
  return { manifest, guide };
}
function snapshotAt(commit) {
  const manifest = JSON.parse(gitRaw("show", `${commit}:${manifestPath}`));
  versionParts(manifest.version);
  if (manifest.tag !== `v${manifest.version}` || !/^[a-f0-9]{40}$/.test(manifest.commit)) throw new Error(`Invalid stable INIT manifest at ${commit}`);
  const guide = gitRaw("show", `${commit}:${guidePath}`);
  validateGuide(guide);
  if (hash(guide) !== manifest.sha256) throw new Error(`Stable INIT.md SHA-256 differs from INIT.json at ${commit}`);
  return { manifest, guide };
}
async function writeOutputs(values) {
  const outputPath = process.env.GITHUB_OUTPUT;
  if (!outputPath) return;
  const lines = Object.entries(values).map(([key, value]) => `${key}=${value}\n`).join("");
  await appendFile(outputPath, lines);
}
async function pushPromotion(tag) {
  if (!/^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(tag ?? "")) {
    console.log("Prerelease/canary does not promote INIT.md.");
    await writeOutputs({ promoted: "false", promoted_commit: "" });
    return { promoted: false };
  }
  const { guide, manifest } = parseTagManifest(tag);
  let previous;
  let promotedCommit;
  for (let attempt = 0; attempt < 8; attempt++) {
    git("fetch", "origin", "main");
    // Workflow owns this isolated checkout. Never discard unrelated working files.
    git("switch", "--detach", "origin/main");
    previous = await current();
    if (compare(manifest.version, previous.manifest.version) <= 0) {
      console.log(`INIT already at ${previous.manifest.version}; no promotion needed.`);
      await writeOutputs({ promoted: "false", promoted_commit: "" });
      return { promoted: false };
    }
    await writeFile(guidePath, guide);
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    git("add", "--", guidePath, manifestPath);
    git("commit", "-m", `docs: promote stable INIT from ${tag}`, "--", guidePath, manifestPath);
    const candidateCommit = git("rev-parse", "HEAD");
    try {
      git("push", "origin", "HEAD:main");
      promotedCommit = candidateCommit;
      break;
    } catch { /* Read the winning version again; a later stable release must win. */ }
  }
  if (!promotedCommit) throw new Error("Stable INIT promotion exhausted push attempts");
  console.log(`Promoted stable INIT from ${tag} at ${promotedCommit}`);
  await writeOutputs({ promoted: "true", promoted_commit: promotedCommit });
  return { promoted: true, promotedCommit, manifest, previous };
}
async function rollbackPromotion(tag, manifest, previous) {
  // Revert only our exact publication; never overwrite a newer promotion.
  for (let attempt = 0; attempt < 8; attempt++) {
    git("fetch", "origin", "main");
    git("switch", "--detach", "origin/main");
    const latest = (await current()).manifest;
    if (latest.sha256 !== manifest.sha256 || latest.version !== manifest.version || latest.commit !== manifest.commit) break;
    await writeFile(guidePath, previous.guide);
    await writeFile(manifestPath, `${JSON.stringify(previous.manifest, null, 2)}\n`);
    git("add", "--", guidePath, manifestPath);
    git("commit", "-m", `docs: retain previous stable INIT after failed ${tag} verification`, "--", guidePath, manifestPath);
    try { git("push", "origin", "HEAD:main"); break; }
    catch { /* Recheck the current publication before retrying the rollback. */ }
  }
}
async function verifyDeployment(tag, manifest, previous) {
  const verificationUrl = process.env.INIT_VERIFY_URL ?? "https://niceeval.com/INIT.md";
  const timeoutMs = Number(process.env.INIT_VERIFY_TIMEOUT_MS ?? 600000);
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > 600000) throw new Error("Invalid INIT verification timeout");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${verificationUrl}${verificationUrl.includes("?") ? "&" : "?"}sha256=${manifest.sha256}`, { cache: "no-store", signal: AbortSignal.timeout(15000) });
      if (response.ok && hash(Buffer.from(await response.arrayBuffer())) === manifest.sha256) {
        console.log(`Verified ${verificationUrl} sha256=${manifest.sha256}`);
        return;
      }
    } catch { /* Deployment and HTTP errors remain bounded by the deadline. */ }
    await new Promise((resolve) => setTimeout(resolve, Math.min(10000, Math.max(0, deadline - Date.now()))));
  }
  await rollbackPromotion(tag, manifest, previous);
  throw new Error("Stable INIT website hash did not match before deployment deadline");
}

const mode = process.argv[2];
if (mode === "--check") {
  await current();
  validateGuide(await readFile(resolve(root, "INIT.md"), "utf8"));
  console.log("Stable INIT manifest and candidate guide verified.");
} else if (mode === "--push") {
  await pushPromotion(process.argv[3]);
} else if (mode === "--verify") {
  const tag = process.argv[3];
  const promotedCommit = process.argv[4];
  assertCommitSha(promotedCommit, "promoted commit");
  const { manifest } = parseTagManifest(tag);
  git("fetch", "origin", "main");
  const previous = snapshotAt(`${promotedCommit}~1`);
  await verifyDeployment(tag, manifest, previous);
} else if (mode === "--rollback") {
  const tag = process.argv[3];
  const promotedCommit = process.argv[4];
  assertCommitSha(promotedCommit, "promoted commit");
  const { manifest } = parseTagManifest(tag);
  git("fetch", "origin", "main");
  const previous = snapshotAt(`${promotedCommit}~1`);
  await rollbackPromotion(tag, manifest, previous);
  throw new Error(`Site deployment failed for ${tag}; retained previous stable INIT ${previous.manifest.tag}`);
} else if (mode === "--promote") {
  const tag = process.argv[3];
  const result = await pushPromotion(tag);
  if (result.promoted) await verifyDeployment(tag, result.manifest, result.previous);
} else {
  throw new Error("Usage: node .github/scripts/promote-init.ts --check | --push vX.Y.Z | --verify vX.Y.Z <commit> | --rollback vX.Y.Z <commit> | --promote vX.Y.Z");
}
