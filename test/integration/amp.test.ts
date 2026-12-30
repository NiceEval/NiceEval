import { readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { Effect } from "effect";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import {
  ampAgent,
  type AgentContext,
  type AgentInstallationManifest,
  type AgentSession,
  type AmpConfig,
} from "../../packages/niceeval/src/agents/index.ts";
import { ampPlatformPackage, parseAmpVersion } from "../../packages/niceeval/src/agents/amp.ts";
import { DEFAULT_AMP_CLI_VERSION } from "../../packages/niceeval/src/agents/coding-cli-versions.ts";
import { agentHostServicesOf } from "../../packages/niceeval/src/agents/host-services.ts";
import { createNiceEvalCredentials } from "../../packages/niceeval/src/credentials/index.ts";
import { shellQuote, type CommandOptions, type CommandResult, type Sandbox } from "../../packages/niceeval/src/sandbox/index.ts";
import { HOST_SANDBOX_SOURCE, createJudgeProject, experimentHost } from "./fixtures/judge-harness/harness.ts";

type SendContext = Parameters<ReturnType<typeof ampAgent>["send"]>[1];

function fixture(name: string): string {
  return readFileSync(new URL(`./fixtures/amp/${name}.ndjson`, import.meta.url), "utf8");
}

const EXECUTE_FIXTURE = fixture("execute");
const RESUME_FIXTURE = fixture("resume");
const ERROR_FIXTURE = fixture("error");
const nonAbortSignal = new AbortController().signal;
const noop = () => {};

function session(): AgentSession {
  let captured: string | undefined;
  return {
    get id() {
      return captured;
    },
    capture(id) {
      captured ??= id;
    },
    get: () => undefined,
    set: noop,
    take: () => undefined,
  };
}

async function withAmpAgent(
  run: (args: readonly string[], options?: CommandOptions) => CommandResult | Promise<CommandResult>,
  use: (driver: {
    send: (
      text?: string,
      override?: {
        session?: AgentSession;
        model?: string | undefined;
        reasoningEffort?: string | undefined;
        progress?: SendContext["progress"];
      },
    ) => ReturnType<ReturnType<typeof ampAgent>["send"]>;
    diagnostics: readonly Parameters<AgentContext["diagnostic"]>[0][];
    files: ReadonlyMap<string, string>;
    manifests: readonly AgentInstallationManifest[];
    removedDirs: readonly string[];
  }) => Promise<void>,
  config: AmpConfig = { apiKey: "fake-amp-key-for-tests" },
): Promise<void> {
  const agent = ampAgent(config);
  const diagnostics: Parameters<AgentContext["diagnostic"]>[0][] = [];
  const manifests: AgentInstallationManifest[] = [];
  const files = new Map<string, string>();
  const removedDirs: string[] = [];
  const unsupported = () => {
    throw new Error("Unexpected Sandbox operation");
  };
  const sandbox: Sandbox = {
    sandboxId: "amp-protocol-fixture",
    workdir: "/workspace",
    otlpHost: null,
    runShell: (async (script: string) => {
      if (script.includes("command -v") && script.includes("amp")) {
        return { stdout: "/usr/local/bin/amp\n", stderr: "", exitCode: 0 as const };
      }
      if (script.includes("cat > ")) {
        const match = script.match(/cat > (\S+) <<'([^']+)'\n([\s\S]*?)\n\2\n/);
        if (match?.[1] && match[3] !== undefined) {
          files.set(match[1], match[3]);
        }
        return { stdout: "", stderr: "", exitCode: 0 as const };
      }
      return { stdout: "", stderr: "", exitCode: 0 as const };
    }) as Sandbox["runShell"],
    runCommand: (async (bin: string, args: readonly string[] = [], options?: import("../../packages/niceeval/src/sandbox/types.ts").CommandOptions) => {
      if (bin === "mktemp") return { stdout: "/tmp/amp-protocol-state\n", stderr: "", exitCode: 0 as const };
      if (bin === "rm") {
        const target = args[2];
        if (target) {
          removedDirs.push(target);
          for (const path of files.keys()) if (path.startsWith(`${target}/`)) files.delete(path);
        }
        return { stdout: "", stderr: "", exitCode: 0 as const };
      }
      if (bin === "curl") return await run([bin, ...args], options);
      if (bin !== "/usr/local/bin/amp") throw new Error(`Unexpected Sandbox command ${bin}`);
      return await run(args, options);
    }) as Sandbox["runCommand"],
    pathExists: async (path) => files.has(path),
    writeText: async (path, value) => {
      files.set(path, value);
    },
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
  const baseSession = session();
  const baseCtx: SendContext = {
    sandbox,
    flags: {},
    signal: nonAbortSignal,
    model: "anthropic/claude-opus-5-5",
    reasoningEffort: "high",
    session: baseSession,
    credentials: createNiceEvalCredentials(),
    turnId: "amp-protocol-turn" as SendContext["turnId"],
    progress: noop,
    diagnostic: (input) => diagnostics.push(input),
    log: noop,
  };
  try {
    await agent.before?.(sandbox, { ...baseCtx, reportInstallation: (manifest) => manifests.push(manifest) });
    await use({
      diagnostics,
      files,
      manifests,
      removedDirs,
      send: (text = "- inspect repo", override = {}) =>
        agent.send(
          { text },
          {
            ...baseCtx,
            session: override.session ?? baseSession,
            model: "model" in override ? override.model : baseCtx.model,
            reasoningEffort: "reasoningEffort" in override ? override.reasoningEffort : baseCtx.reasoningEffort,
            progress: override.progress ?? baseCtx.progress,
          },
        ),
    });
  } finally {
    await agent.after?.(sandbox, baseCtx);
  }
}

// @feature docs/feature/adapters/library/sdk/amp/README.md
test("parses Amp --version output and resolves native platform packages", () => {
  expect(parseAmpVersion("0.0.1797379264-g36b874 (released 2026-12-16T00:01:04.000Z, 4h ago)\n")).toBe(
    "0.0.1797379264-g36b874",
  );
  expect(parseAmpVersion("amp 0.1.0")).toBeUndefined();

  expect(ampPlatformPackage({ _tag: "Linux", os: "linux", arch: "x64", libc: "gnu" }, DEFAULT_AMP_CLI_VERSION)).toEqual({
    spec: `@ampcode/cli-linux-x64@${DEFAULT_AMP_CLI_VERSION}`,
    binPath: "amp",
  });
  expect(
    ampPlatformPackage({ _tag: "Linux", os: "linux", arch: "arm64", libc: "gnu" }, "0.0.1790000000-gabcdef"),
  ).toEqual({
    spec: "@ampcode/cli-linux-arm64@0.0.1790000000-gabcdef",
    binPath: "amp",
  });
  expect(
    ampPlatformPackage({ _tag: "Linux", os: "linux", arch: "x64", libc: "musl" }, DEFAULT_AMP_CLI_VERSION),
  ).toBeUndefined();
  expect(ampPlatformPackage({ _tag: "Darwin", os: "darwin", arch: "arm64" }, DEFAULT_AMP_CLI_VERSION)).toEqual({
    spec: `@ampcode/cli-darwin-arm64@${DEFAULT_AMP_CLI_VERSION}`,
    binPath: "amp",
  });
});

// @feature docs/feature/adapters/library/sdk/amp/README.md
// @feature docs/feature/adapters/library/sdk/amp/cost.md
test("parses stream-json thinking, tools, skills, mutually exclusive usage, and continues threads by ID", async () => {
  const calls: { args: readonly string[]; env: Readonly<Record<string, string>> | undefined }[] = [];
  let removed: readonly string[] = [];

  await withAmpAgent(
    (args, options) => {
      calls.push({ args, env: options?.env });
      const stdout = calls.length === 1 ? EXECUTE_FIXTURE : RESUME_FIXTURE;
      return { stdout, stderr: "", exitCode: 0 };
    },
    async ({ send, removedDirs }) => {
      const first = await send("- inspect repo");
      expect(first.status).toBe("completed");
      expect(first.usage).toEqual({
        inputTokens: 150,
        outputTokens: 60,
        cacheReadTokens: 600,
        cacheCreationTokens: 500,
        requests: 2,
      });
      expect(first.usage?.costUSD).toBeUndefined();
      expect(first.events).toEqual([
        { type: "thinking", text: "Check the skill and inspect files." },
        { type: "skill.loaded", skill: "review", operationId: "call_skill" },
        {
          type: "operation.started",
          operationId: "call_shell",
          operation: {
            kind: "tool",
            name: "shell_command",
            input: { cmd: "ls -la" },
            tool: "shell",
            command: {
              kind: "command",
              original: { state: "opaque", reason: "unsupported-protocol" },
              logical: {
                state: "opaque",
                normalizer: "logical-command/v1",
                reason: "original-opaque",
                originalReason: "unsupported-protocol",
              },
            },
          },
        },
        {
          type: "operation.started",
          operationId: "call_web",
          operation: {
            kind: "tool",
            name: "read_web_page",
            input: { url: "https://example.com" },
            tool: "web_fetch",
            command: { kind: "not-command" },
          },
        },
        {
          type: "operation.finished",
          operationId: "call_web",
          kind: "tool",
          output: "Example Domain",
          status: "completed",
        },
        {
          type: "operation.finished",
          operationId: "call_shell",
          kind: "tool",
          output: "README.md",
          status: "completed",
        },
        { type: "message", role: "assistant", text: "Inspected the workspace successfully." },
      ]);

      expect(calls[0]?.args).toEqual([
        "--execute=- inspect repo",
        "--stream-json-thinking",
        "--dangerously-allow-all",
        "--no-ide",
        "--no-color",
        "--no-notifications",
        "--no-archive-after-execute",
        "--settings-file",
        "/tmp/amp-protocol-state/config/amp/settings.json",
        "--model",
        "anthropic/claude-opus-5-5",
        "--effort",
        "high",
      ]);
      expect(calls[0]?.env?.AMP_API_KEY).toBe("fake-amp-key-for-tests");
      expect(calls[0]?.env?.XDG_DATA_HOME).toBe("/tmp/amp-protocol-state/data");

      const second = await send("follow up");
      expect(second.status).toBe("completed");
      expect(second.events).toEqual([{ type: "message", role: "assistant", text: "Continued on the same thread." }]);
      expect(calls[1]?.args).toEqual([
        "threads",
        "continue",
        "T-01a27d0c-107e-74d4-8b14-d4acc237280a",
        "--execute=follow up",
        "--stream-json-thinking",
        "--dangerously-allow-all",
        "--no-ide",
        "--no-color",
        "--no-notifications",
        "--no-archive-after-execute",
        "--settings-file",
        "/tmp/amp-protocol-state/config/amp/settings.json",
      ]);

      const fresh = session();
      await send("new session", { session: fresh });
      expect(calls[2]?.args.slice(0, 2)).toEqual(["--execute=new session", "--stream-json-thinking"]);
      removed = removedDirs;
    },
  );
  expect(removed).toEqual(["/tmp/amp-protocol-state"]);
});

// @feature docs/feature/adapters/library/sdk/amp/README.md
test("writes isolated MCP config, supports mode when model is omitted, and rejects model+mode conflict", async () => {
  const seenArgs: (readonly string[])[] = [];
  await withAmpAgent(
    (args) => {
      seenArgs.push(args);
      return { stdout: RESUME_FIXTURE, stderr: "", exitCode: 0 };
    },
    async ({ send, files, manifests }) => {
      const mcpJson = files.get("/tmp/amp-protocol-state/config/amp/mcp.json");
      expect(mcpJson).toBeDefined();
      expect(JSON.parse(mcpJson!)).toEqual({
        local: { command: "npx", args: ["-y", "server"], env: { TOKEN: "secret-mcp-token" } },
        remote: { url: "https://mcp.example.com/", headers: { Authorization: "Bearer secret-http" } },
      });
      expect(manifests[0]?.mcpServers).toHaveLength(2);

      await expect(send("conflict")).rejects.toMatchObject({
        type: "agent-send-failed",
        acceptance: "rejected",
      });

      const turn = await send("use mode", { model: undefined, reasoningEffort: undefined });
      expect(turn.status).toBe("completed");
      expect(seenArgs[0]).toContain("--mcp-config");
      expect(seenArgs[0]).toContain("/tmp/amp-protocol-state/config/amp/mcp.json");
      expect(seenArgs[0]).toContain("--mode");
      expect(seenArgs[0]).toContain("high");
    },
    {
      apiKey: "fake-amp-key-for-tests",
      mode: "high",
      mcpServers: [
        { name: "local", command: "npx", args: ["-y", "server"], env: { TOKEN: "secret-mcp-token" } },
        { name: "remote", url: "https://mcp.example.com/", headers: { Authorization: "Bearer secret-http" } },
      ],
    },
  );
});

// @feature docs/feature/adapters/library/sdk/amp/README.md
test("surfaces error results with upstream failure diagnostics and reports unrecognized frames as partial", async () => {
  await withAmpAgent(
    () => ({ stdout: ERROR_FIXTURE, stderr: "", exitCode: 0 }),
    async ({ send, diagnostics }) => {
      await expect(send("trigger error")).rejects.toMatchObject({
        type: "agent-send-failed",
        acceptance: "started",
        message: "API Error: 529 overloaded",
      });
      expect(diagnostics).toContainEqual(
        expect.objectContaining({
          code: "agent-upstream-failure",
          data: expect.objectContaining({ reason: "error_during_execution", httpStatus: 529 }),
        }),
      );
    },
  );

  let afterDiagnostics: readonly Parameters<AgentContext["diagnostic"]>[0][] = [];
  await withAmpAgent(
    () => ({
      stdout: [
        '{"type":"future_event","session_id":"T-1"}',
        '{"type":"result","subtype":"success","is_error":false,"num_turns":1,"result":"Fallback answer.","usage":{"input_tokens":5,"output_tokens":3},"session_id":"T-1"}',
      ].join("\n"),
      stderr: "",
      exitCode: 0,
    }),
    async ({ send, diagnostics }) => {
      const turn = await send("hello");
      expect(turn.events).toEqual([{ type: "message", role: "assistant", text: "Fallback answer." }]);
      expect(turn.usage).toEqual({ inputTokens: 5, outputTokens: 3, requests: 1 });
      expect(turn.evidenceCoverage?.events?.status).toBe("partial");
      expect(turn.evidenceCoverage?.actions?.status).toBe("partial");
      afterDiagnostics = diagnostics;
    },
  );
  expect(afterDiagnostics).toContainEqual(
    expect.objectContaining({
      code: "agent-event-unrecognized",
    }),
  );
});

// @feature docs/feature/adapters/library/sdk/amp/README.md
test("rejects reserved env keys, empty mode, and invalid localRelay at construction", () => {
  expect(() => ampAgent({ env: { AMP_API_KEY: "x" } })).toThrow(TypeError);
  expect(() => ampAgent({ env: { PATH: "/tmp/bin" } })).toThrow(TypeError);
  expect(() => ampAgent({ mode: "   " })).toThrow(TypeError);
  expect(() => ampAgent({ localRelay: { runnerId: "   " } })).toThrow(TypeError);
  expect(() => ampAgent({ localRelay: { timeoutMs: 0 } })).toThrow(TypeError);
  expect(() => ampAgent({ localRelay: "yes" as never })).toThrow(TypeError);
  expect(shellQuote("a'b")).toBe("'a'\\''b'");
});

// @feature docs/feature/adapters/library/sdk/amp/README.md
test("falls back to local amp login secrets.json and supports checkEndpoint", async () => {
  const xdgDir = await mkdtemp(join(tmpdir(), "niceeval-amp-xdg-"));
  try {
    await mkdir(join(xdgDir, "amp"), { recursive: true });
    await writeFile(
      join(xdgDir, "amp", "secrets.json"),
      JSON.stringify({ "apiKey@https://ampcode.com/": "amp-secrets-json-token-123" }),
      "utf8",
    );
    vi.stubEnv("AMP_API_KEY", "");
    vi.stubEnv("AMP_URL", "");
    vi.stubEnv("XDG_DATA_HOME", xdgDir);

    const observedEnv: (string | undefined)[] = [];
    const curlUrls: string[] = [];
    await withAmpAgent(
      (args, options) => {
        if (args[0] === "curl") {
          curlUrls.push(args.at(-1) ?? "");
          return { stdout: "200", stderr: "", exitCode: 0 };
        }
        observedEnv.push(options?.env?.AMP_API_KEY);
        return { stdout: EXECUTE_FIXTURE, stderr: "", exitCode: 0 };
      },
      async ({ send }) => {
        await send("hello");
      },
      { checkEndpoint: true },
    );

    expect(observedEnv).toEqual(["amp-secrets-json-token-123"]);
    expect(curlUrls).toEqual(["https://ampcode.com/"]);

    await expect(
      withAmpAgent(
        (args) => {
          if (args[0] === "curl") return { stdout: "503", stderr: "", exitCode: 0 };
          return { stdout: EXECUTE_FIXTURE, stderr: "", exitCode: 0 };
        },
        async () => {},
        { checkEndpoint: true },
      ),
    ).rejects.toThrow("Amp endpoint is unreachable");
  } finally {
    vi.unstubAllEnvs();
    await rm(xdgDir, { recursive: true, force: true });
  }
});

// @feature docs/feature/adapters/library/sdk/amp/README.md
describe("ampAgent localRelay Invocation lifecycle", () => {
  let binDir: string;
  let cwd: string | undefined;
  let completion: string | undefined;
  let startedPids: string[] = [];
  let stoppedPids: string[] = [];

  beforeAll(async () => {
    binDir = await mkdtemp(join(tmpdir(), "niceeval-amp-relay-bin-"));
    const startsFile = join(binDir, "starts.log");
    const stopsFile = join(binDir, "stops.log");
    const stubAmp = join(binDir, "amp");
    await writeFile(
      stubAmp,
      [
        "#!/usr/bin/env node",
        'const fs = require("node:fs");',
        `const starts = ${JSON.stringify(startsFile)};`,
        `const stops = ${JSON.stringify(stopsFile)};`,
        'if (process.argv.includes("--version")) {',
        `  process.stdout.write(${JSON.stringify(`${DEFAULT_AMP_CLI_VERSION} (released 2026-12-18)\\n`)});`,
        "  process.exit(0);",
        "}",
        'if (process.argv.includes("--no-tui")) {',
        '  fs.appendFileSync(starts, `${process.pid}\\n`);',
        '  process.stdout.write("Registered as fixture-relay\\n");',
        '  process.on("SIGTERM", () => { fs.appendFileSync(stops, `${process.pid}\\n`); process.exit(0); });',
        "  setInterval(() => {}, 1000);",
        "} else {",
        '  process.stdout.write(\'{"type":"result","subtype":"success","is_error":false,"num_turns":1,"result":"ok","usage":{"input_tokens":1,"output_tokens":1},"session_id":"T-relay"}\\n\');',
        "  process.exit(0);",
        "}",
      ].join("\n"),
      "utf8",
    );
    await chmod(stubAmp, 0o755);

    vi.stubEnv("PATH", `${binDir}${delimiter}${process.env.PATH ?? ""}`);
    vi.stubEnv("AMP_API_KEY", "relay-fixture-key-123");

    cwd = await createJudgeProject("niceeval-amp-relay-inv-", {
      agent: `
        import { ampAgent } from "niceeval/adapter";
        export default ampAgent({ localRelay: { runnerId: "fixture-relay", timeoutMs: 10_000 } });
      `,
      sandbox: HOST_SANDBOX_SOURCE,
      evals: {
        "ping.eval.ts": `
          import { defineEval } from "niceeval";
          import { equals } from "niceeval/expect";
          export default defineEval({
            async test(t) {
              const turn = await t.send("ping");
              t.check(turn.reply, equals("ok"));
            },
          });
        `,
      },
      experiments: {
        "exp-a.ts": `
          import { defineExperiment } from "niceeval";
          import agent from "../agent.ts";
          import sandbox from "../sandbox.ts";
          export default defineExperiment({ adapter: agent, sandbox, evals: ["ping"], attempts: 1 });
        `,
        "exp-b.ts": `
          import { defineExperiment } from "niceeval";
          import agent from "../agent.ts";
          import sandbox from "../sandbox.ts";
          export default defineExperiment({ adapter: agent, sandbox, evals: ["ping"], attempts: 1 });
        `,
      },
    });

    const planned = await Effect.runPromise(
      experimentHost.invocation.plan({
        cwd,
        experimentIds: ["exp-a", "exp-b"],
        config: { maxConcurrency: 2 },
        overrides: { rerun: "all", earlyExit: false },
      }),
    );
    if (planned.status !== "ready") throw new Error("Expected ready plan for localRelay experiments");
    const { receipt } = await Effect.runPromise(experimentHost.invocation.run({ plan: planned.plan }));
    completion = receipt.completion;
    startedPids = (await readFile(startsFile, "utf8")).trim().split("\n").filter(Boolean);
    stoppedPids = (await readFile(stopsFile, "utf8")).trim().split("\n").filter(Boolean);
  }, 30_000);

  afterAll(async () => {
    vi.unstubAllEnvs();
    if (cwd) await rm(cwd, { recursive: true, force: true });
    if (binDir) await rm(binDir, { recursive: true, force: true });
  });

  test("starts localRelay once per Invocation across concurrent Experiments and stops it on exit", () => {
    expect(agentHostServicesOf(ampAgent({ localRelay: true }))?.[0]?.key).toBe("amp:local-relay:niceeval-amp-relay");
    expect(completion).toBe("completed");
    expect(startedPids).toHaveLength(1);
    expect(stoppedPids).toEqual(startedPids);
  });
});

// @feature docs/feature/adapters/library/sdk/amp/README.md
test("streams live tool, skill, thinking, and redacted progress updates while Amp stdout arrives", async () => {
  const streamed = [
    '{"type":"assistant","session_id":"T-live","message":{"id":"m1","role":"assistant","model":"m","content":[{"type":"thinking","thinking":"inspecting"}]}}',
    '{"type":"assistant","session_id":"T-live","message":{"id":"m2","role":"assistant","model":"m","content":[{"type":"tool_use","id":"c1","name":"shell_command","input":{"cmd":"echo fake-amp-key-for-tests"}}]}}',
    '{"type":"user","session_id":"T-live","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"c1","content":"ok","is_error":false}]}}',
    '{"type":"result","subtype":"success","is_error":false,"num_turns":1,"result":"done","usage":{"input_tokens":10,"output_tokens":5},"session_id":"T-live"}',
    "",
  ].join("\n");

  const progressMessages: string[] = [];
  await withAmpAgent(
    (_args, options) => {
      // Split mid-line to verify incremental line buffering across chunks.
      const cut = Math.floor(streamed.length / 2);
      options?.onStdout?.(streamed.slice(0, cut));
      options?.onStdout?.(streamed.slice(cut));
      return { stdout: streamed, stderr: "", exitCode: 0 };
    },
    async ({ send }) => {
      await send("inspect", { progress: ({ message }) => progressMessages.push(message) });
    },
  );

  expect(progressMessages).toEqual([
    "thinking",
    "tool: echo <redacted>",
    "tool: echo <redacted> · completed",
  ]);
});
