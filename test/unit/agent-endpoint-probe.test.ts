import { describe, expect, test } from "vitest";
import { antigravityAgent, claudeCodeAgent } from "../../packages/niceeval/src/agents/index.ts";
import { createNiceEvalCredentials } from "../../packages/niceeval/src/credentials/index.ts";
import {
  noSandboxBackendCapabilities,
  registerSandboxCapabilities,
  supportedBackendCapability,
} from "../../packages/niceeval/src/sandbox/backend.ts";
import type { Sandbox, SandboxBeforeContext } from "../../packages/niceeval/src/types.ts";

function makeProbeSandbox(
  onCurl: (args: readonly string[]) => Promise<{ stdout: string; stderr: string; exitCode: number }>,
): Sandbox {
  const unsupported = async (): Promise<never> => {
    throw new Error("unexpected sandbox call");
  };
  const sandbox: Sandbox = {
    sandboxId: "probe-sandbox",
    workdir: "/workspace",
    otlpHost: null,
    runCommand: async (bin, args = []) => {
      if (bin === "curl") return await onCurl(args);
      throw new Error(`Unexpected command: ${bin}`);
    },
    runCommandOrThrow: async (bin) => {
      if (bin === "mktemp") return { stdout: "/tmp/niceeval-probe-home", stderr: "", exitCode: 0 };
      throw new Error(`Unexpected command: ${bin}`);
    },
    writeText: async () => {},
    pathExists: async () => false,
    runShell: unsupported,
    runShellOrThrow: unsupported,
    startCommand: unsupported,
    startShell: unsupported,
    readText: unsupported,
    readBytes: unsupported,
    writeBytes: unsupported,
    upload: unsupported,
    uploadFile: unsupported,
    uploadDirectory: unsupported,
    downloadFile: unsupported,
    downloadDirectory: unsupported,
    stop: unsupported,
  };
  registerSandboxCapabilities(sandbox, {
    ...noSandboxBackendCapabilities,
    managedProcess: supportedBackendCapability("probe-fixture"),
  });
  return sandbox;
}

function makeBeforeContext(): SandboxBeforeContext {
  return {
    flags: {},
    signal: new AbortController().signal,
    credentials: createNiceEvalCredentials(),
    progress: () => {},
    diagnostic: () => {},
    reportInstallation: () => {},
  };
}

describe("built-in agent checkEndpoint", () => {
  test("claudeCodeAgent({ checkEndpoint: true }) probes /v1/models and fails fast on 403/503 or missing curl", async () => {
    const probedUrls: string[] = [];
    const agent = claudeCodeAgent({
      apiKey: "test-anthropic-key",
      baseUrl: "https://anthropic-proxy.example.invalid/",
      checkEndpoint: true,
    });

    const okSandbox = makeProbeSandbox(async (args) => {
      probedUrls.push(args.at(-1) ?? "");
      return { stdout: "401", stderr: "", exitCode: 0 };
    });
    await agent.before?.(okSandbox, makeBeforeContext());
    expect(probedUrls).toEqual(["https://anthropic-proxy.example.invalid/v1/models"]);

    const blockedSandbox = makeProbeSandbox(async () => ({ stdout: "403", stderr: "", exitCode: 0 }));
    await expect(agent.before?.(blockedSandbox, makeBeforeContext())).rejects.toThrow(
      /Claude Code endpoint is unreachable.*http=403/u,
    );

    const noCurlSandbox = makeProbeSandbox(async () => ({ stdout: "", stderr: "curl: not found", exitCode: 127 }));
    await expect(agent.before?.(noCurlSandbox, makeBeforeContext())).rejects.toThrow(
      /`curl` is not installed inside the Sandbox/u,
    );
  });

  test("antigravityAgent({ checkEndpoint: true }) probes Gemini baseUrl and fails fast on 503 or missing curl", async () => {
    const probedUrls: string[] = [];
    const agent = antigravityAgent({
      apiKey: "test-gemini-key",
      baseUrl: "https://gemini-proxy.example.invalid/",
      checkEndpoint: true,
    });

    const okSandbox = makeProbeSandbox(async (args) => {
      probedUrls.push(args.at(-1) ?? "");
      return { stdout: "200", stderr: "", exitCode: 0 };
    });
    await agent.before?.(okSandbox, makeBeforeContext());
    expect(probedUrls).toEqual(["https://gemini-proxy.example.invalid"]);

    const downSandbox = makeProbeSandbox(async () => ({ stdout: "503", stderr: "", exitCode: 0 }));
    await expect(agent.before?.(downSandbox, makeBeforeContext())).rejects.toThrow(
      /Antigravity Gemini endpoint is unreachable.*http=503/u,
    );

    const enoentSandbox = makeProbeSandbox(async () => {
      throw Object.assign(new Error("spawn curl ENOENT"), { code: "ENOENT" });
    });
    await expect(agent.before?.(enoentSandbox, makeBeforeContext())).rejects.toThrow(
      /`curl` is not installed inside the Sandbox/u,
    );
  });
});
