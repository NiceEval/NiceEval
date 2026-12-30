import { Effect } from "effect";
import { describe, expect, test } from "vitest";
import {
  customSandboxBackend,
  noSandboxBackendCapabilities,
  type SandboxProviderBackend,
} from "../../packages/niceeval/src/sandbox/backend.ts";
import { SandboxCommandExitError } from "../../packages/niceeval/src/sandbox/operations.ts";
import { makeSandboxAuthorFacade, normalizeSandboxPaths } from "../../packages/niceeval/src/sandbox/paths.ts";
import { makeSandboxRequestExecutor } from "../../packages/niceeval/src/sandbox/request-executor.ts";
import type { CommandResult, CustomProviderSandbox } from "../../packages/niceeval/src/sandbox/types.ts";

function fakeBackend(run: (command: string) => CommandResult): SandboxProviderBackend {
  return {
    workdir: "/work",
    sandboxId: "fake-sb",
    otlpHost: null,
    capabilities: noSandboxBackendCapabilities,
    runCommand: async (command, args = []) => run([command, ...args].join(" ")),
    runShell: async (script) => run(script),
    readText: async () => "",
    writeText: async () => {},
    readBytes: async () => new Uint8Array(),
    writeBytes: async () => {},
    pathExists: async () => false,
    uploadFile: async () => {},
    uploadDirectory: async () => {},
    downloadFile: async () => {},
    downloadDirectory: async () => {},
    stop: async () => {},
  };
}

describe("Sandbox default non-zero exit enforcement", () => {
  test("normalizeSandboxPaths throws SandboxCommandExitError by default and returns raw result with allowNonZero: true", async () => {
    const sandbox = normalizeSandboxPaths(
      fakeBackend((cmd) =>
        cmd.includes("fail")
          ? { stdout: "", stderr: "boom secret-token-value", exitCode: 7, command: cmd }
          : { stdout: "ok", stderr: "", exitCode: 0, command: cmd },
      ),
      "fake",
    );

    const okCmd = await sandbox.runCommand("echo", ["ok"]);
    expect(okCmd.exitCode).toBe(0);
    expect(okCmd.stdout).toBe("ok");

    const okShell = await sandbox.runShell("echo ok");
    expect(okShell.exitCode).toBe(0);

    await expect(
      sandbox.runCommand("sh", ["-c", "fail"], { sensitiveValues: ["secret-token-value"] }),
    ).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(SandboxCommandExitError);
      const exitError = error as SandboxCommandExitError;
      expect(exitError.result.exitCode).toBe(7);
      expect(exitError.message).toContain("<redacted>");
      expect(exitError.message).not.toContain("secret-token-value");
      return true;
    });

    await expect(sandbox.runShell("fail")).rejects.toBeInstanceOf(SandboxCommandExitError);

    const allowedCmd = await sandbox.runCommand("sh", ["-c", "fail"], { allowNonZero: true });
    expect(allowedCmd.exitCode).toBe(7);

    const allowedShell = await sandbox.runShell("fail", { allowNonZero: true });
    expect(allowedShell.exitCode).toBe(7);
  });

  test("makeSandboxAuthorFacade and BackgroundCommand.wait enforce allowNonZero symmetrically", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const executor = yield* makeSandboxRequestExecutor();
          const sandbox = makeSandboxAuthorFacade(
            fakeBackend((cmd) =>
              cmd.includes("fail")
                ? { stdout: "partial", stderr: "err", exitCode: 3, command: cmd }
                : { stdout: "done", stderr: "", exitCode: 0, command: cmd },
            ),
            executor,
            "fake",
          );
          yield* Effect.promise(async () => {
            await expect(sandbox.runCommand("fail")).rejects.toBeInstanceOf(SandboxCommandExitError);
            expect((await sandbox.runCommand("fail", [], { allowNonZero: true })).exitCode).toBe(3);

            const bgFail = await sandbox.startShell("fail");
            const allowedBg = await bgFail.wait({ allowNonZero: true });
            expect(allowedBg.exitCode).toBe(3);
            expect(allowedBg.stdout).toBe("partial");
            await expect(bgFail.wait()).rejects.toBeInstanceOf(SandboxCommandExitError);

            const bgOk = await sandbox.startCommand("ok");
            const okResult = await bgOk.wait();
            expect(okResult.exitCode).toBe(0);
            expect(okResult.stdout).toBe("done");
          });
        }),
      ),
    );
  });

  test("CustomProviderSandbox returns raw CommandResult while facade enforces default throw", async () => {
    const custom: CustomProviderSandbox = {
      workdir: "/work",
      sandboxId: "custom-sb",
      otlpHost: null,
      runCommand: async (cmd) => ({ stdout: "", stderr: "nope", exitCode: cmd === "bad" ? 2 : 0 }),
      runShell: async (script) => ({ stdout: "", stderr: "nope", exitCode: script === "bad" ? 2 : 0 }),
      readText: async () => "",
      writeText: async () => {},
      readBytes: async () => new Uint8Array(),
      writeBytes: async () => {},
      pathExists: async () => false,
      uploadFile: async () => {},
      uploadDirectory: async () => {},
      downloadFile: async () => {},
      downloadDirectory: async () => {},
      stop: async () => {},
    };
    const wrapped = normalizeSandboxPaths(customSandboxBackend(custom), "custom");
    await expect(wrapped.runCommand("bad")).rejects.toBeInstanceOf(SandboxCommandExitError);
    expect((await wrapped.runCommand("bad", [], { allowNonZero: true })).exitCode).toBe(2);
    expect((await wrapped.runCommand("good")).exitCode).toBe(0);
  });
});
