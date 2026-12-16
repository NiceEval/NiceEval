// CI transport around the existing Concord selectors and E2E takeover command.
// No packing, native test discovery, or product assertions happen here.
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, mkdirSync } from "node:fs";
import { resolve, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import ts from "typescript";

const ZERO_SHA = "0".repeat(40);
const git = (root, args) => execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });

export function resolveTakeoverBase({
  root,
  lane,
  eventName = "",
  refType = "",
  head,
  explicitBase = "",
  prBase = "",
  pushBase = "",
}) {
  if (lane === "release") {
    return { base: null, reason: "release lane already runs the complete deterministic E2E matrix" };
  }
  const trimmedExplicit = explicitBase.trim();
  if (trimmedExplicit) {
    if (trimmedExplicit === ZERO_SHA) {
      return { base: null, reason: "zero base skipped to avoid full-repo takeover expansion" };
    }
    return { base: trimmedExplicit, reason: "explicit takeover base" };
  }
  if (eventName === "pull_request" && prBase.trim()) {
    return {
      base: git(root, ["merge-base", prBase.trim(), head]).trim(),
      reason: "pull_request merge-base",
    };
  }
  if (eventName === "push" && refType === "branch" && pushBase.trim()) {
    if (pushBase.trim() === ZERO_SHA) {
      return { base: null, reason: "initial branch push has no incremental takeover diff base" };
    }
    return { base: pushBase.trim(), reason: "branch push diff" };
  }
  return { base: null, reason: `event ${eventName || "unknown"} has no incremental takeover diff base` };
}
const readRevision = (root, revision, file) => {
  // Missing/deleted files are different from empty files. Other Git failures fail closed.
  const exists = spawnSync("git", ["cat-file", "-e", `${revision}:${file}`], { cwd: root, encoding: "utf8" });
  if (exists.status !== 0) return undefined;
  return git(root, ["show", `${revision}:${file}`]);
};
// The npm repair case alone builds this Docker context. All unassigned inputs
// remain shared, including when the declared Concord case no longer exists.
const privateFixtureOwners = new Map([[
  "e2e/runner/fixtures/codex-npm/Dockerfile",
  "e2e/runner/test/codex-login-patch.test.ts#neref_50a12241c29342f0aa71197821ad3b3c",
]]);

export function substantiveSource(file, source, isProjectManifest = false) {
  if (source === undefined) return undefined;
  if (/\.[cm]?[jt]sx?$/.test(file)) {
    const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
    return ts.createPrinter({ removeComments: true, newLine: ts.NewLineKind.LineFeed }).printFile(parsed);
  }
  if (file.endsWith(".json")) {
    try {
      const json = JSON.parse(source);
      if (isProjectManifest) delete json.targets?.e2e?.metadata?.niceeval?.timeoutMinutes;
      return JSON.stringify(json);
    } catch { return source; }
  }
  return source;
}

export function selectTakeoverOwners({ root, base, head, plan, cases }) {
  const actualHead = git(root, ["rev-parse", "HEAD"]).trim();
  const resolvedHead = git(root, ["rev-parse", "--verify", `${head}^{commit}`]).trim();
  if (actualHead !== resolvedHead) throw Error("takeover selection head must match checkout HEAD");
  const resolvedBase = /^0{40}$/.test(base)
    ? git(root, ["hash-object", "-t", "tree", "--stdin"]).trim()
    : git(root, ["rev-parse", "--verify", `${base}^{commit}`]).trim();
  // PR uses its merge-base; push compares the exact before/after trees (also handles force pushes).
  const manifests = new Set(plan.cells.flatMap(cell => cell.dirs.map(dir => `e2e/${dir}/project.json`)));
  const sourceAt = (revision, file) => substantiveSource(file, readRevision(root, revision, file), manifests.has(file));
  const changed = git(root, ["diff", "--no-renames", "--name-only", "-z", resolvedBase, resolvedHead]).split("\0").filter(Boolean)
    .filter(file => sourceAt(resolvedBase, file) !== sourceAt(resolvedHead, file));
  const active = cases.filter(owner => owner.status === "active" && owner.file.startsWith("e2e/"));
  const ownerFiles = new Set(active.map(owner => owner.file));
  const cells = [];
  for (const cell of plan.cells) {
    const owners = [];
    for (let index = 0; index < cell.repoIds.length; index++) {
      const repo = cell.repoIds[index];
      const prefix = `e2e/${cell.dirs[index]}/`;
      const metadata = JSON.parse(readFileSync(join(root, prefix, "project.json"), "utf8")).targets.e2e.metadata.niceeval;
      if (metadata.requires?.externalNetwork === true) continue;
      const repoCases = active.filter(owner => owner.file.startsWith(prefix));
      const changedInputs = changed.filter(file => file.startsWith(prefix) && !ownerFiles.has(file) && !/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file));
      const repoSelectors = new Set(repoCases.map(owner => `${owner.file}#${owner.id}`));
      const fixtureOwners = new Set<string>();
      let sharedChanged = false;
      for (const file of changedInputs) {
        const selector = privateFixtureOwners.get(file);
        if (selector === undefined || !repoSelectors.has(selector)) {
          sharedChanged = true;
          break;
        }
        fixtureOwners.add(selector);
      }
      for (const owner of repoCases) {
        const selector = `${owner.file}#${owner.id}`;
        if (!sharedChanged && !changed.includes(owner.file) && !fixtureOwners.has(selector)) continue;
        if (!/^neref_[a-f0-9]{32}$/.test(owner.id)) throw Error("invalid Concord case id");
        owners.push({ repo, selector });
      }
    }
    if (owners.length) cells.push({ ...cell, owners: owners.sort((a, b) => a.selector.localeCompare(b.selector)) });
  }
  return { base: resolvedBase, head: resolvedHead, changedPaths: changed, cells: shardTakeoverCells(cells) };
}

export function shardTakeoverCells(cells) {
  // Keep one reliability matrix per runner whenever it fits GitHub's 256-job limit.
  const matrixLimit = 256;
  if (cells.length > matrixLimit) throw Error("takeover source cells exceed the GitHub matrix limit");
  let ownersPerJob = 1;
  while (cells.reduce((jobs, cell) => jobs + Math.ceil(cell.owners.length / ownersPerJob), 0) > matrixLimit) {
    ownersPerJob++;
  }
  return cells.flatMap(cell => {
    const shards = [];
    for (let start = 0; start < cell.owners.length; start += ownersPerJob) {
      shards.push({
        id: `${cell.id}.${shards.length + 1}`,
        sourceCellId: cell.id,
        owners: cell.owners.slice(start, start + ownersPerJob),
      });
    }
    return shards;
  });
}

export function runOwners({ plan, cellId, candidate, artifactRoot }) {
  const cell = plan.cells.find(cell => cell.id === cellId);
  if (!cell) throw Error(`unknown takeover cell: ${cellId}`);
  let failed = false;
  // One owner at a time per cell: each invocation owns its complete reliability matrix.
  for (const [index, owner] of cell.owners.entries()) {
    const destination = join(artifactRoot, String(index));
    mkdirSync(destination, { recursive: true });
    const result = spawnSync("pnpm", ["e2e", "takeover", "--candidate", candidate, "--repo", owner.repo, "--selector", owner.selector, "--artifact-root", destination], { stdio: "inherit" });
    if (result.signal || result.error) throw Error(`takeover process interrupted: ${result.signal ?? result.error.message}`);
    if (result.status !== 0) failed = true;
  }
  return failed ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: {
    base: { type: "string" }, head: { type: "string" }, plan: { type: "string" },
    lane: { type: "string" }, event: { type: "string" }, "ref-type": { type: "string" },
    "pr-base": { type: "string" }, "push-base": { type: "string" },
    run: { type: "boolean", default: false }, cell: { type: "string" },
    candidate: { type: "string" }, "artifact-root": { type: "string" },
  } });
  if (!values.plan) throw Error("--plan is required");
  const plan = JSON.parse(readFileSync(values.plan, "utf8"));
  if (values.run) {
    if (!values.cell || !values.candidate || !values["artifact-root"]) throw Error("--run requires --cell, --candidate and --artifact-root");
    process.exitCode = runOwners({ plan, cellId: values.cell, candidate: values.candidate, artifactRoot: values["artifact-root"] });
  } else {
    if (!values.head) throw Error("selection requires --head");
    const root = git(process.cwd(), ["rev-parse", "--show-toplevel"]).trim();
    const actualHead = git(root, ["rev-parse", "HEAD"]).trim();
    const resolvedHead = git(root, ["rev-parse", "--verify", `${values.head}^{commit}`]).trim();
    if (actualHead !== resolvedHead) throw Error("takeover selection head must match checkout HEAD");
    let base = values.base;
    if (values.lane) {
      const decision = resolveTakeoverBase({
        root,
        lane: values.lane,
        eventName: values.event,
        refType: values["ref-type"],
        head: resolvedHead,
        explicitBase: values.base,
        prBase: values["pr-base"],
        pushBase: values["push-base"],
      });
      if (decision.base === null) {
        console.log(JSON.stringify({
          base: null,
          head: resolvedHead,
          changedPaths: [],
          cells: [],
          skippedReason: decision.reason,
        }));
        process.exit(0);
      }
      base = decision.base;
    }
    if (!base) throw Error("selection requires --base and --head");
    const listed = JSON.parse(execFileSync("concord", ["--root", root, "--json", "test", "list"], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 }));
    if (listed.operation !== "test-list" || !Array.isArray(listed.cases)) throw Error("invalid Concord test list response");
    console.log(JSON.stringify(selectTakeoverOwners({ root, base, head: resolvedHead, plan, cases: listed.cases })));
  }
}
