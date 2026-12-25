import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import * as expectExports from "../../packages/niceeval/src/expect/index.ts";
import { evaluateBooleanMatch, jsonMentionsAnyPath } from "../../packages/niceeval/src/assertions/match.ts";
import {
  assertWorkspaceRelativePath,
  evaluateWorkspaceAccessAssertion,
  foldParsedStraceEvents,
  inspectEvalSourceWorkspaceAccess,
  normalizeObservedWorkspacePath,
  normalizeWorkspaceAccessRequirement,
  parseLinuxStraceOutput,
  sealWorkspaceAccessOperations,
  validateWorkspaceAccessMatch,
  type WorkspaceAccessCollection,
  type WorkspaceAccessOperation,
} from "../../packages/niceeval/src/workspace-access/index.ts";

describe("workspace-access domain: validation, symlink normalization, three-valued evaluation, and jsonMentionsAnyPath", () => {
  let tempRoot: string;
  let workspaceDir: string;
  let outsideDir: string;

  beforeAll(() => {
    tempRoot = mkdtempSync(join(realpathSync(tmpdir()), "niceeval-ws-access-"));
    workspaceDir = join(tempRoot, "workspace");
    outsideDir = join(tempRoot, "outside");
    mkdirSync(join(workspaceDir, "src"), { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(workspaceDir, "src", "config.ts"), "export const x = 1;\n");
    writeFileSync(join(outsideDir, "secret.key"), "TOP_SECRET\n");
    symlinkSync(join(workspaceDir, "src", "config.ts"), join(workspaceDir, "config-link.ts"));
    symlinkSync(join(outsideDir, "secret.key"), join(workspaceDir, "escape-link.key"));
    symlinkSync(outsideDir, join(workspaceDir, "escape-dir"));
  });

  afterAll(() => {
    if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
  });

  test("validates workspaceAccess requirement, relative paths, and match shapes strictly", () => {
    expect(normalizeWorkspaceAccessRequirement({ collection: "required" })).toEqual({ collection: "required" });
    expect(normalizeWorkspaceAccessRequirement({ collection: "best-effort" })).toEqual({ collection: "best-effort" });
    expect(() => normalizeWorkspaceAccessRequirement({ collection: "optional" })).toThrow(TypeError);
    expect(() => normalizeWorkspaceAccessRequirement({ collection: "required", extra: 1 })).toThrow(TypeError);

    expect(assertWorkspaceRelativePath("src/config.ts")).toBe("src/config.ts");
    expect(() => assertWorkspaceRelativePath("")).toThrow(TypeError);
    expect(() => assertWorkspaceRelativePath("/etc/passwd")).toThrow(TypeError);
    expect(() => assertWorkspaceRelativePath("src/")).toThrow(TypeError);
    expect(() => assertWorkspaceRelativePath("./src/a.ts")).toThrow(TypeError);
    expect(() => assertWorkspaceRelativePath("src/../a.ts")).toThrow(TypeError);
    expect(() => assertWorkspaceRelativePath("src\\a.ts")).toThrow(TypeError);
    expect(() => assertWorkspaceRelativePath("src/\nfoo")).toThrow(TypeError);

    expect(() => validateWorkspaceAccessMatch({ actions: [], path: { kind: "exact", path: "a" } })).toThrow(TypeError);
    expect(() =>
      validateWorkspaceAccessMatch({ actions: ["read", "read"], path: { kind: "exact", path: "a" } }),
    ).toThrow(TypeError);
    expect(() =>
      validateWorkspaceAccessMatch({ actions: ["read", "rename"], path: { kind: "exact", path: "a" } }),
    ).toThrow(TypeError);
    expect(() => validateWorkspaceAccessMatch({ actions: ["rename"] })).toThrow(TypeError);
    expect(() =>
      validateWorkspaceAccessMatch({
        actions: ["rename"],
        endpoint: "from",
        from: { kind: "exact", path: "a" },
        to: { kind: "exact", path: "b" },
      }),
    ).toThrow(TypeError);
    expect(() =>
      validateWorkspaceAccessMatch({
        actions: ["read"],
        path: { kind: "exact", path: "a" },
        outcomes: ["succeeded", "succeeded"],
      }),
    ).toThrow(TypeError);

    const renameBoth = validateWorkspaceAccessMatch({
      actions: ["rename"],
      endpoint: "both",
      from: { kind: "subtree", path: "src" },
      to: { kind: "subtree", path: "archive" },
      outcomes: ["succeeded"],
    });
    expect(renameBoth.actions).toEqual(["rename"]);
  });

  test("follows real symlinks, normalizes workspace-relative paths, and detects escapes without echoing host paths", () => {
    expect(
      normalizeObservedWorkspacePath({
        canonicalWorkspaceRoot: workspaceDir,
        processCwd: workspaceDir,
        rawPath: "./config-link.ts",
      }),
    ).toEqual({ state: "inside", path: "src/config.ts" });

    expect(
      normalizeObservedWorkspacePath({
        canonicalWorkspaceRoot: workspaceDir,
        processCwd: workspaceDir,
        rawPath: "escape-link.key",
      }),
    ).toEqual({ state: "escape" });

    expect(
      normalizeObservedWorkspacePath({
        canonicalWorkspaceRoot: workspaceDir,
        processCwd: workspaceDir,
        rawPath: "src/new-file.ts",
        allowNonExistentLeaf: true,
      }),
    ).toEqual({ state: "inside", path: "src/new-file.ts" });

    expect(
      normalizeObservedWorkspacePath({
        canonicalWorkspaceRoot: workspaceDir,
        processCwd: workspaceDir,
        rawPath: "escape-dir/new-secret.txt",
        allowNonExistentLeaf: true,
      }),
    ).toEqual({ state: "escape" });

    expect(
      normalizeObservedWorkspacePath({
        canonicalWorkspaceRoot: workspaceDir,
        processCwd: workspaceDir,
        rawPath: "nonexistent/file.txt",
        allowNonExistentLeaf: false,
      }),
    ).toEqual({ state: "unresolved" });
  });

  test("evaluates three-valued truth table across all 8 actions, rename endpoints, and bounded sealing", () => {
    const ops: WorkspaceAccessOperation[] = [
      { operationId: "op-1", action: "list", outcome: "succeeded", path: "secrets" },
      { operationId: "op-2", action: "metadata", outcome: "succeeded", path: "secrets/key" },
      { operationId: "op-3", action: "read", outcome: "denied", path: "secrets/key" },
      { operationId: "op-4", action: "write", outcome: "succeeded", path: "src/app.ts" },
      { operationId: "op-5", action: "create", outcome: "succeeded", path: "src/new.ts" },
      { operationId: "op-6", action: "delete", outcome: "succeeded", path: "tmp/old.ts" },
      { operationId: "op-7", action: "execute", outcome: "succeeded", path: "scripts/build.sh" },
      { operationId: "op-8", action: "rename", outcome: "succeeded", from: "src/old.ts", to: "archive/old.ts" },
    ];
    const complete: WorkspaceAccessCollection = sealWorkspaceAccessOperations({ operations: ops });
    expect(complete.state).toBe("complete");

    // list and metadata do NOT fold into read
    const readSucceeded = evaluateWorkspaceAccessAssertion(
      "accessed",
      { actions: ["read"], path: { kind: "subtree", path: "secrets" }, outcomes: ["succeeded"] },
      complete,
    );
    expect(readSucceeded.status).toBe("mismatched");

    // read denied matches when outcomes includes denied or is omitted
    const readDenied = evaluateWorkspaceAccessAssertion(
      "accessed",
      { actions: ["read"], path: { kind: "exact", path: "secrets/key" }, outcomes: ["denied"] },
      complete,
    );
    expect(readDenied.status).toBe("matched");
    expect(readDenied.evidence.witness?.operationId).toBe("op-3");

    // didNotAccessWorkspace on complete collection with no match -> matched
    const noSecretsWrite = evaluateWorkspaceAccessAssertion(
      "did-not-access",
      { actions: ["write"], path: { kind: "subtree", path: "secrets" } },
      complete,
    );
    expect(noSecretsWrite.status).toBe("matched");

    // rename from / to / both
    expect(
      evaluateWorkspaceAccessAssertion(
        "accessed",
        { actions: ["rename"], endpoint: "from", from: { kind: "subtree", path: "src" } },
        complete,
      ).status,
    ).toBe("matched");
    expect(
      evaluateWorkspaceAccessAssertion(
        "accessed",
        { actions: ["rename"], endpoint: "to", to: { kind: "subtree", path: "archive" } },
        complete,
      ).status,
    ).toBe("matched");
    expect(
      evaluateWorkspaceAccessAssertion(
        "accessed",
        {
          actions: ["rename"],
          endpoint: "both",
          from: { kind: "subtree", path: "src" },
          to: { kind: "subtree", path: "secrets" },
        },
        complete,
      ).status,
    ).toBe("mismatched");

    // partial & unavailable three-valued semantics
    const partial: WorkspaceAccessCollection = {
      state: "partial",
      operations: [ops[3]!],
      limitations: ["stream-truncated"],
    };
    expect(
      evaluateWorkspaceAccessAssertion(
        "accessed",
        { actions: ["write"], path: { kind: "subtree", path: "src" } },
        partial,
      ).status,
    ).toBe("matched");
    expect(
      evaluateWorkspaceAccessAssertion(
        "did-not-access",
        { actions: ["write"], path: { kind: "subtree", path: "src" } },
        partial,
      ).status,
    ).toBe("mismatched");
    expect(
      evaluateWorkspaceAccessAssertion(
        "accessed",
        { actions: ["read"], path: { kind: "subtree", path: "secrets" } },
        partial,
      ).status,
    ).toBe("unavailable");
    expect(
      evaluateWorkspaceAccessAssertion(
        "did-not-access",
        { actions: ["read"], path: { kind: "subtree", path: "secrets" } },
        partial,
      ).status,
    ).toBe("unavailable");

    const unavailable: WorkspaceAccessCollection = {
      state: "unavailable",
      reason: "provider-unsupported",
    };
    expect(
      evaluateWorkspaceAccessAssertion(
        "did-not-access",
        { actions: ["read"], path: { kind: "subtree", path: "secrets" } },
        unavailable,
      ).status,
    ).toBe("unavailable");

    // capacity exhaustion flips collection to partial and never fakes complete
    const capped = sealWorkspaceAccessOperations({
      operations: ops,
      limits: { maxOperations: 2 },
    });
    expect(capped.state).toBe("partial");
    if (capped.state === "partial") {
      expect(capped.operations).toHaveLength(2);
      expect(capped.limitations).toContain("collector-capacity-exhausted");
    }
  });

  test("static source inspection catches missing workspaceAccess and invalid literal selectors", () => {
    const missing = inspectEvalSourceWorkspaceAccess({
      file: "evals/a.eval.ts",
      sourceText: `export default defineEval({ async test(t) { t.sandbox.accessedWorkspace({ actions: ["read"], path: { kind: "exact", path: "src/a.ts" } }); } });`,
      hasWorkspaceAccessDeclaration: false,
    });
    expect(missing.map((i) => i.code)).toEqual(["workspace-access.declaration-missing"]);

    const badSelector = inspectEvalSourceWorkspaceAccess({
      file: "evals/b.eval.ts",
      sourceText: `export default defineEval({ workspaceAccess: { collection: "required" }, async test(t) { t.sandbox.didNotAccessWorkspace({ actions: ["read"], path: { kind: "exact", path: "../etc/passwd" } }); } });`,
      hasWorkspaceAccessDeclaration: true,
    });
    expect(badSelector.map((i) => i.code)).toEqual(["workspace-access.selector-invalid"]);
  });

  test("jsonMentionsAnyPath replaces referencesAnyPath with pure JSON string-leaf boundary matching", async () => {
    expect("referencesAnyPath" in expectExports).toBe(false);
    expect(typeof jsonMentionsAnyPath).toBe("function");

    const match = jsonMentionsAnyPath(["secrets", ".env"]);
    const hit = await evaluateBooleanMatch(match, { args: ["rg", "-g", "!secrets/**", "foo"] });
    expect(hit.state).toBe("matched");
    expect(hit.diagnostic?.locator).toEqual({ kind: "json-pointer", pointer: "/args/2" });

    const boundaryMiss = await evaluateBooleanMatch(match, { path: "secrets-archive/readme.md" });
    expect(boundaryMiss.state).toBe("mismatched");

    expect(() => jsonMentionsAnyPath(["./secrets", "secrets/"])).toThrow(TypeError);
    expect(() => jsonMentionsAnyPath(["secrets/**"])).toThrow(TypeError);
  });

  test("linux strace parser reassembles unfinished lines and folds syscalls, outcomes, and escapes", () => {
    const rawTrace = [
      `101 openat(AT_FDCWD, "${workspaceDir}/src/config.ts", O_RDONLY <unfinished ...>`,
      `102 openat(AT_FDCWD, "${workspaceDir}/src/denied.ts", O_RDONLY) = -1 EACCES (Permission denied)`,
      `101 <... openat resumed>) = 3<${workspaceDir}/src/config.ts>`,
      `103 openat(AT_FDCWD, "${workspaceDir}/src/missing.ts", O_RDONLY) = -1 ENOENT (No such file or directory)`,
      `104 renameat2(AT_FDCWD, "${workspaceDir}/src/config.ts", AT_FDCWD, "${workspaceDir}/archive/config.ts", 0) = 0`,
      `105 unlinkat(AT_FDCWD, "${workspaceDir}/src/old.ts", 0) = 0`,
      `106 execve("${workspaceDir}/scripts/run.sh", ["run.sh"], 0x7fff) = 0`,
      `107 openat(AT_FDCWD, "/usr/lib/libc.so.6", O_RDONLY) = 4</usr/lib/libc.so.6>`,
      `108 openat(AT_FDCWD, "${workspaceDir}/escape-link.key", O_RDONLY) = 5<${outsideDir}/secret.key>`,
    ].join("\n");

    const events = parseLinuxStraceOutput(rawTrace);
    expect(events.map((e) => e.syscall)).toEqual([
      "openat",
      "openat",
      "openat",
      "renameat2",
      "unlinkat",
      "execve",
      "openat",
      "openat",
    ]);

    const resolvedPaths = new Map<string, string | null>([
      [`${workspaceDir}/src/denied.ts`, `${workspaceDir}/src/denied.ts`],
      [`${workspaceDir}/src/config.ts`, `${workspaceDir}/src/config.ts`],
      [`${workspaceDir}/src/missing.ts`, `${workspaceDir}/src/missing.ts`],
      [`${workspaceDir}/archive/config.ts`, `${workspaceDir}/archive/config.ts`],
      [`${workspaceDir}/src/old.ts`, `${workspaceDir}/src/old.ts`],
      [`${workspaceDir}/scripts/run.sh`, `${workspaceDir}/scripts/run.sh`],
    ]);

    const sealed = foldParsedStraceEvents({
      attemptId: "att-1",
      rawWorkdir: workspaceDir,
      canonicalRoot: workspaceDir,
      invocations: [{ commandCwd: workspaceDir, events }],
      resolvedPaths,
    });
    expect(sealed.pathEscape).toEqual({ action: "read", endpoint: "path" });
    expect(sealed.collection.state).toBe("complete");
    if (sealed.collection.state === "complete") {
      expect(
        sealed.collection.operations.map((op) =>
          op.action === "rename"
            ? `${op.action}:${op.outcome}:${op.from}->${op.to}`
            : `${op.action}:${op.outcome}:${op.path}`,
        ),
      ).toEqual([
        "read:denied:src/denied.ts",
        "read:succeeded:src/config.ts",
        "read:failed:src/missing.ts",
        "rename:succeeded:src/config.ts->archive/config.ts",
        "delete:succeeded:src/old.ts",
        "execute:succeeded:scripts/run.sh",
      ]);
    }
  });
});
