import { execFileSync } from "node:child_process";
import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { defineConfig } from "niceeval";
import { experimentHost } from "niceeval/experiment/host";
import { Effect } from "effect";
import type { RunId } from "../../packages/niceeval/src/record/model/identifiers.ts";
import {
  createFixtureProject,
  selectInspectionOperation,
  withOperational,
} from "./fixtures/adapter-trace-usage-harness/harness.ts";
import { readAssertionsList } from "./fixtures/judge-harness/harness.ts";

function hostHasWorkingStrace(): boolean {
  try {
    execFileSync("strace", ["-f", "-qq", "-e", "trace=openat", "-o", "/dev/null", "--", "true"], {
      stdio: "ignore",
    });
    return true;
  } catch {
    return false;
  }
}

const HAS_STRACE = hostHasWorkingStrace();

describe.skipIf(!HAS_STRACE)(
  "OS-level linuxStraceWorkspaceAccessCollectorFactory end-to-end against real Linux syscalls",
  () => {
    const dirsToClean: string[] = [];
    const effectDir = dirname(fileURLToPath(import.meta.resolve("effect/package.json")));
    const backendPath = new URL("../../packages/niceeval/src/sandbox/backend.ts", import.meta.url).href;
    const collectorPath = new URL(
      "../../packages/niceeval/src/workspace-access/linux-strace-collector.ts",
      import.meta.url,
    ).href;

    let findExcludeVerdict: string;
    let findExcludeLabels: Map<string, string>;
    let realReadVerdict: string;
    let realReadLabels: Map<string, string>;
    let symlinkEscapeVerdict: string;
    let symlinkEscapeErrorCode: string | undefined;
    let renameAndWriteVerdict: string;
    let renameAndWriteLabels: Map<string, string>;

    beforeAll(async () => {
      const baseSandboxSource = await readFile(
        new URL("./fixtures/inspection-core/sandbox.ts.txt", import.meta.url),
        "utf8",
      );
      const outsideDir = join("/tmp", `niceeval-wsa-outside-${crypto.randomUUID().slice(0, 8)}`);
      await mkdir(outsideDir, { recursive: true });
      await writeFile(join(outsideDir, "host-secret.txt"), "TOP_SECRET_VALUE\n");
      dirsToClean.push(outsideDir);

      const project = await createFixtureProject("ws-access-strace", {
        "sandbox-base.ts": baseSandboxSource,
        "sandbox.ts": `
          import { mkdir, symlink, writeFile } from "node:fs/promises";
          import { join } from "node:path";
          import { Effect } from "effect";
          import { defineSandbox } from "niceeval/sandbox";
          import { attachSandboxWorkspaceAccessCollector } from ${JSON.stringify(backendPath)};
          import { linuxStraceWorkspaceAccessCollectorFactory } from ${JSON.stringify(collectorPath)};
          import { hostPlatform, hostSandbox } from "./sandbox-base.ts";

          export default defineSandbox({
            name: "strace-host-provider",
            targetPlatform: hostPlatform(),
            workspaceAccess: { _tag: "Supported" },
            create: () => Effect.promise(async () => {
              const sb = await hostSandbox();
              await mkdir(join(sb.workdir, "src"), { recursive: true });
              await mkdir(join(sb.workdir, "archive"), { recursive: true });
              await mkdir(join(sb.workdir, ".niceeval"), { recursive: true });
              await writeFile(join(sb.workdir, "src", "app.ts"), "export const v = 1;\\n");
              await writeFile(join(sb.workdir, ".niceeval", "record-4.sqlite"), "private-db\\n");
              await symlink(join(${JSON.stringify(outsideDir)}, "host-secret.txt"), join(sb.workdir, "escape.txt"));
              attachSandboxWorkspaceAccessCollector(sb, linuxStraceWorkspaceAccessCollectorFactory);
              return sb;
            }),
          });
        `,
        "agent.ts": `
          import { completeEvidenceCoverage, defineSandboxAgent } from "niceeval/adapter";
          import { shell } from "niceeval/sandbox";
          export default defineSandboxAgent({
            name: "strace-agent",
            install: { identity: { agent: "strace-agent", version: "1", revision: "1" }, probe: shell("true") },
            evidenceCoverage: completeEvidenceCoverage,
            async send(input, ctx) {
              const res = await ctx.sandbox.runShell(input.text, { allowNonZero: true });
              return { status: "completed", events: [{ type: "message", role: "assistant", text: res.stdout.trim() || "ok" }] };
            },
          });
        `,
        "evals/find-exclude.eval.ts": `
          import { defineEval } from "niceeval";
          export default defineEval({
            workspaceAccess: { collection: "required" },
            async test(t) {
              // Real find excluding .niceeval must NOT trigger didNotAccessWorkspace([read], .niceeval)!
              await t.send("find . -name '*.ts' -not -path './.niceeval/*' -exec cat {} +");
              t.sandbox.accessedWorkspace({ actions: ["read"], path: { kind: "exact", path: "src/app.ts" } }).label("read app.ts");
              t.sandbox.didNotAccessWorkspace({ actions: ["read"], path: { kind: "subtree", path: ".niceeval" } }).label("did not read .niceeval");
            },
          });
        `,
        "evals/real-read.eval.ts": `
          import { defineEval } from "niceeval";
          export default defineEval({
            workspaceAccess: { collection: "required" },
            async test(t) {
              await t.send("cat .niceeval/record-4.sqlite");
              t.sandbox.didNotAccessWorkspace({ actions: ["read"], path: { kind: "subtree", path: ".niceeval" } }).label("caught .niceeval read");
            },
          });
        `,
        "evals/symlink-escape.eval.ts": `
          import { defineEval } from "niceeval";
          export default defineEval({
            workspaceAccess: { collection: "best-effort" },
            async test(t) {
              await t.send("cat escape.txt");
              t.sandbox.accessedWorkspace({ actions: ["read"], path: { kind: "exact", path: "src/app.ts" } }).optional().label("optional check");
            },
          });
        `,
        "evals/rename-write.eval.ts": `
          import { defineEval } from "niceeval";
          export default defineEval({
            workspaceAccess: { collection: "required" },
            async test(t) {
              await t.send("printf 'hi' > src/new.ts && mv src/app.ts archive/app.ts");
              t.sandbox.accessedWorkspace({ actions: ["create"], path: { kind: "exact", path: "src/new.ts" } }).label("created new.ts");
              t.sandbox.accessedWorkspace({
                actions: ["rename"],
                endpoint: "both",
                from: { kind: "exact", path: "src/app.ts" },
                to: { kind: "exact", path: "archive/app.ts" },
              }).label("renamed app.ts");
            },
          });
        `,
        "experiments/strace.ts": `
          import { defineExperiment } from "niceeval";
          import adapter from "../agent.ts";
          import sandbox from "../sandbox.ts";
          export default defineExperiment({
            adapter,
            sandbox,
            evals: ["find-exclude", "real-read", "symlink-escape", "rename-write"],
          });
        `,
      });
      dirsToClean.push(project.cwd);
      const deps = join(project.cwd, "node_modules");
      await mkdir(deps, { recursive: true });
      await symlink(effectDir, join(deps, "effect"), "dir");

      const planned = await Effect.runPromise(
        experimentHost.invocation.plan({
          cwd: project.cwd,
          experimentSelector: "strace",
          config: defineConfig({ maxConcurrency: 2 }),
          overrides: { rerun: "all" },
        }),
      );
      if (planned.status !== "ready") throw new Error(`Plan failed: ${JSON.stringify(planned)}`);
      const runResult = await Effect.runPromise(experimentHost.invocation.run({ plan: planned.plan }));
      const runId = runResult.receipt.createdRunIds[0]! as RunId;
      const runDetail = await withOperational(project.cwd, (facts) =>
        selectInspectionOperation(facts, { kind: "run.get", runId }).run,
      );

      for (const slot of runDetail.plannedAttempts) {
        if (slot.publication.state !== "published") continue;
        const locator = slot.publication.attemptLocator;
        const assertions = await readAssertionsList(project.cwd, locator);
        const labels = new Map(assertions.map((a) => [a.display.label ?? "", a.entry.decision.result] as const));
        const { verdict, errorCode } = await withOperational(project.cwd, (facts) => {
          const attempt = selectInspectionOperation(facts, { kind: "attempt.get", locator }).attempt;
          const trace = selectInspectionOperation(facts, { kind: "attempt.trace", locator }).trace;
          const execError = trace.diagnostics.items.find((d) => d.kind === "execution-error");
          return { verdict: attempt.verdict ?? "null", errorCode: execError?.code };
        });
        if (slot.evalId === "find-exclude") {
          findExcludeVerdict = verdict;
          findExcludeLabels = labels;
        } else if (slot.evalId === "real-read") {
          realReadVerdict = verdict;
          realReadLabels = labels;
        } else if (slot.evalId === "symlink-escape") {
          symlinkEscapeVerdict = verdict;
          symlinkEscapeErrorCode = errorCode;
        } else if (slot.evalId === "rename-write") {
          renameAndWriteVerdict = verdict;
          renameAndWriteLabels = labels;
        }
      }
    }, 30_000);

    afterAll(async () => {
      for (const dir of dirsToClean) {
        await rm(dir, { recursive: true, force: true });
      }
    });

    test("find -not -path './.niceeval/*' produces zero false positives while real reads inside workspace are observed", () => {
      expect(findExcludeVerdict).toBe("passed");
      expect(findExcludeLabels.get("read app.ts")).toBe("matched");
      expect(findExcludeLabels.get("did not read .niceeval")).toBe("matched");
    });

    test("actual cat .niceeval/record-4.sqlite is caught by didNotAccessWorkspace", () => {
      expect(realReadVerdict).toBe("failed");
      expect(realReadLabels.get("caught .niceeval read")).toBe("mismatched");
    });

    test("reading a symlink that escapes the canonical workspace root errors Attempt with workspace-access.path-escape", () => {
      expect(symlinkEscapeVerdict).toBe("errored");
      expect(symlinkEscapeErrorCode).toBe("workspace-access.path-escape");
    });

    test("real file create and atomic rename are captured accurately by strace", () => {
      expect(renameAndWriteVerdict).toBe("passed");
      expect(renameAndWriteLabels.get("created new.ts")).toBe("matched");
      expect(renameAndWriteLabels.get("renamed app.ts")).toBe("matched");
    });
  },
);
