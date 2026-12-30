import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Clock, Effect } from "effect";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, test as base } from "vitest";
import {
  createAssertFirstEvalContext,
  type AssertFirstTestContext,
} from "../../packages/niceeval/src/context/assert-first.ts";
import { bindDirectAgentEvalContext } from "../../packages/niceeval/src/adapter.ts";
import { OpenAIProvider } from "../../packages/niceeval/src/judge/provider.ts";
import type { ResolvedJudgeConfig } from "../../packages/niceeval/src/assertions/types.ts";
import { resolveJudge } from "../../packages/niceeval/src/runner/judge-config.ts";
import { startModelEmulator } from "./fixtures/model-emulator.ts";
import { createCheckpoint, shell } from "../../packages/niceeval/src/sandbox/index.ts";
import { defineAgent, defineSandboxAgent } from "../../packages/niceeval/src/define.ts";
import {
  decodeInteractionBody,
  encodeExactJson,
  INTERACTION_CLASSES,
  validateInteractionLogAttachment,
  type InteractionBody,
  type InteractionKind,
} from "../../packages/niceeval/src/record/family/interaction-log/definition.ts";
import { AUTHOR_SURFACE } from "../../packages/niceeval/src/runner/interaction-log/author-surface.ts";
import {
  blockIncompleteWorkspaceAccess,
  recordAgentJudge,
  simulatedUserModelDigest,
} from "../../packages/niceeval/src/runner/interaction-log/capture.ts";
import {
  InteractionRecorder,
  type SealedInteractionLog,
} from "../../packages/niceeval/src/runner/interaction-log/recorder.ts";
import { interactionDigest } from "../../packages/niceeval/src/runner/interaction-log/sandbox.ts";
import { makeSendFailure } from "../../packages/niceeval/src/context/send-failures.ts";
import { SandboxCommandExitError } from "../../packages/niceeval/src/sandbox/operations.ts";
import { createSensitiveTextRedactor } from "../../packages/niceeval/src/sandbox/redaction.ts";
import type { CommandResult, Sandbox } from "../../packages/niceeval/src/sandbox/types.ts";
import type { Turn, TurnInput } from "../../packages/niceeval/src/types.ts";

type Context = AssertFirstTestContext<"score">;
interface Harness {
  readonly t: Context;
  readonly recorder: InteractionRecorder;
  readonly files: Map<string, Uint8Array>;
  readonly baseDir: string;
  readonly signal: AbortSignal;
  /** Values that `t.sensitiveValues()` and commands have registered. */
  readonly registered: Set<string>;
  /** Calls the Sandbox below the author's view, as the Agent and other Sandbox operations do. */
  readonly sandbox: Sandbox;
  commandResult: (script: string) => CommandResult;
  reply: (input: TurnInput) => Turn | Promise<Turn>;
  readonly seal: (secrets?: readonly string[]) => SealedInteractionLog;
}

const assistant = (text: string): Turn["events"][number] => ({ type: "message", role: "assistant", text });
const exited = (stdout: string, exitCode = 0, stderr = ""): CommandResult => ({ stdout, stderr, exitCode });

function memorySandbox(files: Map<string, Uint8Array>, run: (script: string) => CommandResult): Sandbox {
  const orThrow = (result: CommandResult) => {
    if (result.exitCode !== 0) throw new SandboxCommandExitError(result);
    return result as CommandResult & { exitCode: 0 };
  };
  const read = (path: string) => {
    const bytes = files.get(path);
    if (bytes === undefined) throw new Error(`missing ${path}`);
    return bytes;
  };
  const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 1));
  const background = async () => ({
    command: "server",
    settled: false,
    wait: (async (options?: { readonly allowNonZero?: boolean }) =>
      options?.allowNonZero === true ? exited("") : orThrow(exited(""))) as import("../../packages/niceeval/src/sandbox/types.ts").BackgroundCommand["wait"],
    kill: async () => {},
  });
  const sandbox: Sandbox = {
    workdir: "/work",
    sandboxId: "memory",
    otlpHost: null,
    runCommand: (async (command: string, args: readonly string[] = [], options?: import("../../packages/niceeval/src/sandbox/types.ts").CommandOptions) => {
      await tick();
      const result = run([command, ...args].join(" "));
      return options?.allowNonZero === true ? result : orThrow(result);
    }) as Sandbox["runCommand"],
    runShell: (async (script: string, options?: import("../../packages/niceeval/src/sandbox/types.ts").CommandOptions) => {
      await tick();
      const result = run(script);
      return options?.allowNonZero === true ? result : orThrow(result);
    }) as Sandbox["runShell"],
    startCommand: background,
    startShell: background,
    readText: async (path) => (await tick(), new TextDecoder().decode(read(path))),
    readBytes: async (path) => (await tick(), read(path)),
    writeText: async (path, content) => sandbox.writeBytes(path, new TextEncoder().encode(content)),
    writeBytes: async (path, content) => {
      await tick();
      files.set(path, content);
    },
    pathExists: async (path) => (await tick(), files.has(path)),
    upload: async () => tick(),
    uploadFile: async (_source, target) => sandbox.writeText(target, "uploaded"),
    uploadDirectory: async () => tick(),
    downloadFile: async () => tick(),
    downloadDirectory: async () => tick(),
    stop: async () => {},
  };
  return sandbox;
}

const test = base.extend<{ harness: Harness; judge: ResolvedJudgeConfig | undefined }>({
  judge: undefined,
  harness: async ({ judge }, use) => {
    const baseDir = await mkdtemp(join(tmpdir(), "niceeval-interactions-"));
    const files = new Map<string, Uint8Array>();
    const recorder = new InteractionRecorder();
    const abort = new AbortController();
    const registered = new Set<string>();
    const harness = {
      recorder,
      files,
      baseDir,
      signal: abort.signal,
      registered,
      commandResult: () => exited("ok"),
      reply: (input: TurnInput) => ({ status: "completed", events: [assistant(`reply to ${input.text}`)] }),
      seal: (secrets: readonly string[] = []) => {
        recorder.finishTest();
        return recorder.seal(createSensitiveTextRedactor(new Set([...registered, ...secrets])));
      },
    } as unknown as { -readonly [Key in keyof Harness]: Harness[Key] };
    harness.sandbox = memorySandbox(files, (script) => harness.commandResult(script));
    const agent = defineSandboxAgent({
      name: "memory",
      classifySendFailure: () => ({ retryable: true, reason: "busy" }),
      install: { identity: { agent: "memory", version: "1", revision: "1" }, probe: shell("true") },
      send: async (input, ctx) => {
        // The Agent works in the same Sandbox. None of this is the author's doing.
        await ctx.sandbox.runShell("agent work");
        await ctx.sandbox.writeText("/work/agent.txt", input.text);
        return harness.reply(input);
      },
    });
    const { context } = createAssertFirstEvalContext({
      interactions: { recorder, baseDir },
      onCleanup: () => {},
      agent,
      sandbox: harness.sandbox,
      flags: {},
      signal: abort.signal,
      log: () => {},
      resources: {} as never,
      judge,
      redactEvidenceText: createSensitiveTextRedactor(registered),
      requestEffect: (effect) =>
        Effect.runPromise(
          Effect.flatMap(Clock.Clock, (clock) =>
            // The wait before a retry ends at once.
            Effect.provideService(effect, Clock.Clock, Object.create(clock, { sleep: { value: () => Effect.void } })),
          ),
        ),
      executeStop: (effect) => Effect.runPromise(effect),
      elapsedMs: () => 12.5,
      evaluationKind: "score",
    });
    harness.t = context as Context;
    await use(harness as Harness);
    await rm(baseDir, { recursive: true, force: true });
  },
});

const bodies = (log: SealedInteractionLog): InteractionBody[] => {
  expect(log.replay).toEqual({ state: "replayable" });
  return log.interactions.map((entry) => {
    const decoded = decodeInteractionBody(entry.kind, entry.body!);
    if (decoded.state === "invalid") throw new Error(decoded.message);
    return decoded.body;
  });
};
const only = <Kind extends InteractionKind>(log: SealedInteractionLog, kind: Kind) =>
  bodies(log).filter((body): body is Extract<InteractionBody, { kind: Kind }> => body.kind === kind);
const blocks = (log: SealedInteractionLog) => {
  if (log.replay.state === "replayable") return [];
  expect(log.interactions.every((entry) => entry.body === null)).toBe(true);
  return log.replay.blocks;
};

// @feature docs/feature/replayable-grading/README.md#replay-identity
test("command output reads back exactly, whatever it contains", async ({ harness }) => {
  const outputs = [
    "\u0000\u0007\u001b[31mred\u001b[0m\r\n\u007f",
    "x".repeat(3 * 1024 * 1024),
    Buffer.from([0xff, 0xfe, 0x41, 0xc3]).toString("utf8"),
    Buffer.from([0xff, 0x00, 0xc3]).toString("latin1"),
    "\ud800 lone surrogate",
  ];
  for (const output of outputs) {
    harness.commandResult = () => exited(output, 3, output);
    await harness.t.sandbox.runShell("print", { allowNonZero: true });
  }
  harness.files.set("/work/raw", Uint8Array.from([0, 255, 254, 10, 13]));
  await harness.t.sandbox.readBytes("/work/raw");
  const log = harness.seal();
  expect(only(log, "runShell").map(({ result }) => result)).toEqual(
    outputs.map((output) => ({ outcome: "returned", stdout: output, stderr: output, exitCode: 3 })),
  );
  expect(only(log, "readBytes")[0]!.result).toEqual({
    outcome: "returned",
    base64: Buffer.from([0, 255, 254, 10, 13]).toString("base64"),
  });
});

// @feature docs/feature/replayable-grading/README.md#replay-identity
test("every way to drive the Agent is recorded once, in call order, without the Agent's own work", async ({
  harness,
}) => {
  const { t } = harness;
  const ask = (...ids: string[]): Turn => ({
    status: "waiting",
    events: ids.map((id) => ({
      type: "input.requested" as const,
      request: { id, prompt: `Allow ${id}?`, options: [{ id: "yes" }, { id: "no" }] },
    })) as unknown as Turn["events"],
  });
  await writeFile(join(harness.baseDir, "note.png"), Buffer.from([1, 2, 3]));
  harness.reply = (input) =>
    input.text === "ask one"
      ? ask("a")
      : input.text === "ask two"
        ? ask("b", "c")
        : input.text === "break"
          ? { status: "failed", events: [assistant("stopped half way")], usage: { inputTokens: 3, outputTokens: 1 } }
          : { status: "completed", events: [assistant(`reply to ${input.text}`)], data: { nested: [null, "\u0000"] } };
  await t.send("ask one");
  await t.respond("yes");
  const other = t.newSession();
  await other.send("ask two");
  await other.respondAll("no");
  await t.sendFile(join(harness.baseDir, "note.png"), "look");
  await t.send("break", { allowFailed: true });

  const log = harness.seal();
  expect(log.interactions.map((entry) => entry.kind)).toEqual([
    "turn",
    "turn",
    "newSession",
    "turn",
    "turn",
    "turn",
    "turn",
  ]);
  const turns = only(log, "turn");
  expect(turns.map(({ params, result }) => [params.session, params.text, result.status])).toEqual([
    [1, "ask one", "waiting"],
    [1, "yes", "completed"],
    [2, "ask two", "waiting"],
    [2, "no\nno", "completed"],
    [1, "look", "completed"],
    [1, "break", "failed"],
  ]);
  expect(turns[3]!.params.responses).toEqual([
    { requestId: "b", optionId: "no" },
    { requestId: "c", optionId: "no" },
  ]);
  expect(turns[4]!.params.files).toEqual([
    { filename: "note.png", mimeType: "image/png", digest: expect.stringMatching(/^sha256:/) },
  ]);
  expect(turns[4]!.result.data).toEqual({ nested: [null, "\u0000"] });
  expect(turns[5]!.result).toMatchObject({
    events: [assistant("stopped half way")],
    usage: { inputTokens: 3, outputTokens: 1 },
    usageContributions: [{ state: "terminal", outcome: "failed" }],
  });
});

// @feature docs/feature/replayable-grading/README.md#replay-identity
test("Sandbox calls keep their own form, their parameters and the error an author can catch", async ({ harness }) => {
  const { sandbox } = harness.t;
  await mkdir(join(harness.baseDir, "hidden"));
  await writeFile(join(harness.baseDir, "hidden", "check.sh"), "exit 0");
  harness.registered.add("registered-before");
  harness.commandResult = (script) => (script.startsWith("bad") ? exited("", 7, "broken") : exited("fine"));
  await sandbox.runCommand("good", ["a b"], {
    cwd: "/tmp",
    user: "root",
    timeoutMs: 5,
    env: { TOKEN: "Bearer s3cret-value", MODE: "fast", ACCOUNT: "registered-before" },
    sensitiveValues: ["s3cret-value"],
  });
  await sandbox.runShell("bad").catch((error: unknown) => expect(error).toBeInstanceOf(SandboxCommandExitError));
  await sandbox.writeText(`${sandbox.workdir}/a.txt`, "text");
  await sandbox.readText("/work/a.txt");
  await sandbox.pathExists("/work/none");
  await sandbox.uploadFile("hidden/check.sh", "/work/check.sh");
  await sandbox.uploadDirectory("hidden", "/work/hidden", { ignore: ["node_modules"] });
  void harness.t.elapsedMs;

  const log = harness.seal(["s3cret-value"]);
  const recorded = bodies(log);
  expect(recorded.map((body) => body.kind)).toEqual([
    "runCommand",
    "runShell",
    "workdir",
    "writeText",
    "readText",
    "pathExists",
    "uploadFile",
    "uploadDirectory",
    "elapsedMs",
  ]);
  expect(recorded[0]).toMatchObject({
    params: { command: "good", args: ["a b"], options: { cwd: "/tmp", user: "root", timeoutMs: 5 } },
  });
  // The digest of a short secret can be guessed, so a registered value leaves its name only.
  expect(recorded[0]!.params).toHaveProperty("options.env", [
    { name: "ACCOUNT", redacted: true },
    { name: "MODE", value: interactionDigest("fast") },
    { name: "TOKEN", redacted: true },
  ]);
  expect(JSON.stringify(recorded)).not.toContain("s3cret-value");
  expect(recorded[1]!.result).toMatchObject({ outcome: "exit-error", exitCode: 7, stderr: "broken" });
  expect(recorded[4]!.result).toEqual({ outcome: "returned", text: "text" });
  expect(recorded[8]!.result).toEqual({ ms: 12.5 });
});

const refusals: Record<string, { run(harness: Harness): Promise<unknown>; secrets?: string[]; expected: object }> = {
  "two sends at once": {
    run: ({ t }) => Promise.all([t.send("one"), t.newSession().send("two")]),
    expected: { code: "interaction-overlapped", detail: "overlapping" },
  },
  "a read during a send": {
    run: ({ t }) => Promise.all([t.send("one"), t.sandbox.pathExists("/work/agent.txt")]),
    expected: { code: "interaction-overlapped", detail: "overlapping", interactions: [1, 2] },
  },
  "a command that starts during a read": {
    run: ({ t }) => Promise.all([t.sandbox.pathExists("/a"), t.sandbox.runShell("touch /a")]),
    expected: { code: "interaction-overlapped", detail: "overlapping", interactions: [1, 2] },
  },
  "a file that changes by itself": {
    run: async ({ t, files }) => {
      await t.sandbox.pathExists("/work/late");
      files.set("/work/late", new Uint8Array());
      await t.sandbox.pathExists("/work/late");
    },
    expected: { code: "interaction-overlapped", detail: "unstable-read", interactions: [1, 2] },
  },
  "a background command": {
    run: ({ t }) => t.sandbox.startShell("serve"),
    expected: { code: "interaction-not-replayable", detail: "background-command", interactions: [1] },
  },
  "a download": {
    run: ({ t, baseDir }) => t.sandbox.downloadFile("/work/a", join(baseDir, "a")),
    expected: { code: "interaction-not-replayable", detail: "download", interactions: [1] },
  },
  "a command that streams to author code": {
    run: ({ t }) => t.sandbox.runShell("print", { onStdout: () => {} }),
    expected: { code: "interaction-not-replayable", detail: "output-callback" },
  },
  "a command with its own abort signal": {
    run: ({ t }) => t.sandbox.runShell("print", { signal: new AbortController().signal }),
    expected: { code: "interaction-not-replayable", detail: "foreign-signal" },
  },
  "a secret in command output": {
    run: (harness) => {
      harness.commandResult = () => exited('{"key":"line\\nsecret"}');
      return harness.t.sandbox.runShell("env");
    },
    secrets: ["line\nsecret"],
    expected: { code: "recording-incomplete", detail: "redacted", interactions: [1] },
  },
  "a secret in file bytes": {
    run: (harness) => {
      harness.files.set("/work/key", Buffer.from("key=hunter2-hunter2"));
      return harness.t.sandbox.readBytes("/work/key");
    },
    secrets: ["hunter2-hunter2"],
    expected: { code: "recording-incomplete", detail: "redacted", interactions: [1] },
  },
  "a failed read the author catches": {
    run: ({ t, files }) => {
      files.set("/work/locked", new Uint8Array());
      files.get = () => {
        throw new Error("permission denied");
      };
      return t.sandbox.readText("/work/locked").catch(() => "");
    },
    expected: { code: "recording-incomplete", detail: "operation-threw", interactions: [1] },
  },
  "a Turn value without a JSON form": {
    run: (harness) => {
      harness.reply = () => ({ status: "completed", events: [], data: { at: Number.NaN } });
      return harness.t.send("one");
    },
    expected: { code: "recording-incomplete", detail: "unsupported-value", interactions: [1] },
  },
  "a command result with a missing exit code": {
    run: (harness) => {
      harness.commandResult = () => ({ stdout: "", stderr: "" }) as unknown as CommandResult;
      return harness.t.sandbox.runShell("lost", { allowNonZero: true });
    },
    expected: { code: "recording-incomplete", detail: "unsupported-value", interactions: [1] },
  },
  "a send that nobody waits for": {
    run: async (harness) => {
      harness.reply = () => new Promise<Turn>(() => {});
      void harness.t.send("one");
    },
    expected: { code: "recording-incomplete", detail: "still-open", interactions: [1] },
  },
  "a session fact read during a send": {
    run: async ({ t }) => {
      const pending = t.send("one");
      void t.reply;
      await pending;
    },
    expected: { code: "interaction-overlapped", detail: "facts-during-turn", interactions: [1] },
  },
  "a check taken from the Session before a send and called during it": {
    run: async ({ t }) => {
      const { succeeded } = t;
      const pending = t.send("one");
      succeeded();
      await pending;
    },
    expected: { code: "interaction-overlapped", detail: "facts-during-turn", interactions: [1] },
  },
  "an environment value registered as sensitive after the command": {
    run: ({ t }) => t.sandbox.runShell("login", { env: { TOKEN: "Bearer late-secret" } }),
    secrets: ["late-secret"],
    expected: { code: "recording-incomplete", detail: "redacted", interactions: [1] },
  },
  "a tool check registered during a send": {
    run: async ({ t }) => {
      const pending = t.newSession().send("one");
      t.usedNoTools();
      await pending;
    },
    expected: { code: "interaction-overlapped", detail: "facts-during-turn", interactions: [2] },
  },
  "an access outside the workspace that skip would hide": {
    run: async ({ recorder }) =>
      blockIncompleteWorkspaceAccess(recorder, "best-effort", {
        collection: { state: "complete" },
        pathEscape: {},
      } as never),
    expected: { code: "recording-incomplete", detail: "workspace-access", interactions: [] },
  },
  "required access evidence that skip would hide": {
    run: async ({ recorder }) =>
      blockIncompleteWorkspaceAccess(recorder, "required", {
        collection: { state: "unavailable", reason: "provider-unsupported" },
      } as never),
    expected: { code: "recording-incomplete", detail: "workspace-access", interactions: [] },
  },
};

for (const [name, { run, secrets, expected }] of Object.entries(refusals)) {
  // @feature docs/feature/replayable-grading/README.md#regrade-equivalence
  test(`${name} makes the log not replayable, with that reason and no content`, async ({ harness }) => {
    await run(harness);
    expect(blocks(harness.seal(secrets))).toEqual([expect.objectContaining(expected)]);
  });
}

// @feature docs/feature/replayable-grading/README.md#regrade-equivalence
test("an Adapter that keeps changing the state it returns changes neither the author's Turn nor the log", async ({
  harness,
}) => {
  const state = {
    data: { calls: 0, seen: [] as string[] },
    usage: { inputTokens: 0, outputTokens: 0 },
    said: { type: "message" as const, role: "assistant" as const, text: "" },
  };
  harness.reply = ({ text }) => {
    state.data.calls += 1;
    state.data.seen.push(text);
    state.usage.inputTokens += 10;
    state.said.text = `reply ${state.data.calls}`;
    return { status: "completed", events: [state.said], data: state.data, usage: state.usage };
  };
  const first = await harness.t.send("one");
  const held = first.data;
  await harness.t.send("two");
  const expected = { calls: 1, seen: ["one"] };
  expect(first.data).toEqual(expected);
  expect(first.data).toBe(held);
  // The author owns the value; the log was written before.
  (held as unknown as typeof state.data).seen.unshift("author");
  expect(first.data).toEqual({ calls: 1, seen: ["author", "one"] });
  expect(first.events).toEqual([assistant("reply 1")]);
  const [recorded] = only(harness.seal(), "turn");
  expect(recorded!.result).toMatchObject({
    data: expected,
    events: [assistant("reply 1")],
    usage: { inputTokens: 10 },
    usageContributions: [{ usage: { inputTokens: 10 } }],
  });
});

// @feature docs/feature/replayable-grading/README.md#regrade-equivalence
test("the events of a call that a retry replaced stay with their Turn", async ({ harness }) => {
  const refusal = { type: "error" as const, message: "overloaded" };
  await harness.t.send("zero");
  let calls = 0;
  harness.reply = () => {
    calls += 1;
    if (calls <= 2)
      throw makeSendFailure({ acceptance: "rejected", message: "busy", events: calls === 1 ? [refusal] : [] });
    return { status: "completed", events: [assistant("done")] };
  };
  await harness.t.send("one");
  expect(only(harness.seal(), "turn").map(({ result }) => result.rejectedSends)).toEqual([
    [],
    [
      { sendAttempt: 0, events: [refusal] },
      { sendAttempt: 1, events: [] },
    ],
  ]);
});

// @feature docs/feature/replayable-grading/README.md#regrade-equivalence
test("an author who sorts turn.data in place leaves the log in the original order", async ({ harness }) => {
  harness.reply = () => ({ status: "completed", events: [], data: [3, 1, 2] });
  const { data } = await harness.t.send("one");
  expect((data as number[]).sort()).toEqual([1, 2, 3]);
  const replayed = only(harness.seal(), "turn")[0]!.result.data as number[];
  expect(replayed).toEqual([3, 1, 2]);
  // A replay gives the author the logged value, and the same code gets the same result from it.
  expect(replayed.sort()).toEqual(data);
});

// @feature docs/feature/replayable-grading/README.md#regrade-equivalence
test("an Adapter that empties its event list before a retry does not empty the log", async ({ harness }) => {
  const events: Turn["events"][number][] = [];
  const usage = { inputTokens: 0, outputTokens: 0 };
  harness.reply = () => {
    const first = usage.inputTokens === 0;
    events.length = 0;
    usage.inputTokens += 5;
    if (!first) return { status: "completed", events: [assistant("done")] };
    events.push({ type: "error", message: "overloaded" });
    throw makeSendFailure({ acceptance: "rejected", message: "busy", events, usage });
  };
  await harness.t.send("one");
  const [turn] = only(harness.seal(), "turn");
  expect(turn!.result.rejectedSends).toEqual([{ sendAttempt: 0, events: [{ type: "error", message: "overloaded" }] }]);
  expect(turn!.result.usageContributions[0]).toMatchObject({ usage: { inputTokens: 5 } });
});

// @feature docs/feature/replayable-grading/README.md#regrade-equivalence
test("events of a replaced call that have no JSON form make the log not replayable", async ({ harness }) => {
  const events: Turn["events"][number][] = [];
  let calls = 0;
  harness.reply = () => {
    events.length = 0;
    if (++calls > 1) return { status: "completed", events: [assistant("done")] };
    events.push({ type: "error", message: "overloaded", at: new Date(0) } as never);
    throw makeSendFailure({ acceptance: "rejected", message: "busy", events });
  };
  expect((await harness.t.send("one")).status).toBe("completed");
  expect(blocks(harness.seal())).toEqual([expect.objectContaining({ code: "recording-incomplete" })]);
});

/** Everything the log keeps only a digest of. */
const DIGESTED: Record<string, (harness: Harness, secret: string) => Promise<unknown>> = {
  writeText: ({ t }, secret) => t.sandbox.writeText("/work/key", secret),
  writeBytes: async ({ t }, secret) => {
    const bytes = Buffer.from(secret);
    await t.sandbox.writeBytes("/work/key", bytes);
    // The author may reuse the buffer.
    bytes.fill(0);
  },
  "writeBytes in UTF-16": ({ t }, secret) => t.sandbox.writeBytes("/work/key", Buffer.from(secret, "utf16le")),
  uploadFile: async ({ t, baseDir }, secret) => {
    await writeFile(join(baseDir, "key"), secret);
    await t.sandbox.uploadFile("key", "/work/key");
  },
  uploadDirectory: async ({ t, baseDir }, secret) => {
    await mkdir(join(baseDir, "keys"));
    await writeFile(join(baseDir, "keys/key"), secret);
    await t.sandbox.uploadDirectory("keys", "/work/keys");
  },
  "an attachment": ({ t, baseDir }, secret) =>
    writeFile(join(baseDir, "key.txt"), secret).then(() => t.sendFile(join(baseDir, "key.txt"), "read it")),
};
describe.each(Object.keys(DIGESTED))("a sensitive value given to %s", (name) => {
  const secret = "hunter2-hunter2";
  const redacted = [expect.objectContaining({ code: "recording-incomplete", detail: "redacted" })];

  // @feature docs/feature/replayable-grading/README.md#replay-identity
  test("leaves no digest when it was registered before", async ({ harness }) => {
    harness.registered.add(secret);
    await DIGESTED[name]!(harness, secret);
    expect(blocks(harness.seal())).toEqual(redacted);
  });

  // @feature docs/feature/replayable-grading/README.md#replay-identity
  test("leaves no digest when it is registered afterwards", async ({ harness }) => {
    harness.registered.add("another-secret");
    await DIGESTED[name]!(harness, secret);
    harness.registered.add(secret);
    expect(blocks(harness.seal())).toEqual(redacted);
  });

  // @feature docs/feature/replayable-grading/README.md#replay-identity
  test("does not matter to other content", async ({ harness }) => {
    harness.registered.add("another-secret");
    await DIGESTED[name]!(harness, secret);
    harness.registered.add("a-third-secret");
    expect(harness.seal().replay).toEqual({ state: "replayable" });
  });
});

// @feature docs/feature/replayable-grading/README.md#replay-identity
test("an uploaded file that is gone cannot be checked for a value registered later", async ({ harness }) => {
  const upload = async () => {
    await DIGESTED.uploadFile!(harness, "plain content");
    await rm(join(harness.baseDir, "key"));
  };
  await upload();
  harness.registered.add("hunter2-hunter2");
  expect(blocks(harness.seal())).toEqual([expect.objectContaining({ detail: "redacted" })]);
});

// @feature docs/feature/replayable-grading/README.md#regrade-equivalence
test("a Turn value without a JSON form reaches the author unchanged", async ({ harness }) => {
  const data = { at: new Date(0) } as unknown as Turn["data"];
  harness.reply = () => ({ status: "completed", events: [], data });
  expect((await harness.t.send("one")).data).toBe(data);
});

// @feature docs/feature/replayable-grading/README.md#replay-identity
test("reading a file that does not exist is recorded with the error the author got", async ({ harness }) => {
  const { sandbox } = harness.t;
  const errors = [await sandbox.readText("/work/none").catch((e: unknown) => e), await sandbox.readBytes("/work/none").catch((e: unknown) => e)];
  expect(errors).toEqual([new Error("missing /work/none"), new Error("missing /work/none")]);
  const result = { outcome: "not-found", error: { name: "Error", message: "missing /work/none" } };
  expect(bodies(harness.seal()).map((body) => [body.kind, body.result])).toEqual([
    ["readText", result],
    ["readBytes", result],
  ]);
});

// @feature docs/feature/replayable-grading/README.md#replay-identity
test("the working directory may be read while something else is open", async ({ harness }) => {
  const pending = harness.t.send("one");
  expect(harness.t.sandbox.workdir).toBe("/work");
  await pending;
  expect(bodies(harness.seal()).map(({ kind }) => kind)).toEqual(["turn", "workdir"]);
});

// @feature docs/feature/replayable-grading/README.md#regrade-equivalence
test("nothing more is read for a log that already cannot be replayed", () => {
  const recorder = new InteractionRecorder();
  const reads: string[] = [];
  const earlier = recorder.begin("pathExists", () => ({ path: "/a" }));
  recorder.begin("startShell", () => ({}));
  earlier.complete(() => (reads.push("result"), { exists: true }));
  recorder.begin("pathExists", () => (reads.push("params"), { path: "/b" })).complete(() => ({ exists: true }));
  recorder.finishTest();
  const log = recorder.seal();
  expect(reads).toEqual([]);
  expect(log.interactions.map(({ kind }) => kind)).toEqual(["pathExists", "startShell", "pathExists"]);
  expect(blocks(log)).toContainEqual({
    code: "interaction-not-replayable",
    detail: "background-command",
    interactions: [2],
  });
});

// @feature docs/feature/replayable-grading/README.md#replay-identity
test("a checkpoint goes through recorded calls and names a new temporary file each time", async ({ harness }) => {
  const commands = async () => {
    harness.commandResult = (script) => {
      const archive = /^tar czf (\S+)/u.exec(script)?.[1];
      if (archive !== undefined) harness.files.set(archive, Buffer.from("tar"));
      return exited("");
    };
    await createCheckpoint(harness.t.sandbox, ["/work"]);
  };
  await commands();
  await commands();
  const scripts = only(harness.seal(), "runShell").map(({ params }) => params.script);
  // A replay therefore never matches the recorded script, and the Attempt runs again.
  expect(new Set(scripts).size).toBe(scripts.length);
});

describe("simulated user", () => {
  const model = "simulated-user";
  let server: Awaited<ReturnType<typeof startModelEmulator>>;
  beforeAll(async () => {
    server = await startModelEmulator([
      {
        id: "reply",
        match: { tool: "reply_to_agent", stream: true },
        reply: [{ type: "tool_call", name: "reply_to_agent", arguments: { answers: [{ requestId: "a", text: "blue" }] } }],
      },
    ]);
  });
  afterAll(() => server.close());
  const settings = (options: Partial<Omit<Parameters<typeof OpenAIProvider>[0], "apiKeyEnv">>) =>
    resolveJudge(
      undefined,
      undefined,
      OpenAIProvider({ model, baseUrl: server.baseUrl, ...options, apiKey: options.apiKey ?? "fixture-key" }),
    );
  const waiting = (): Turn => ({
    status: "waiting",
    events: [{ type: "input.requested", request: { id: "a", prompt: "Which color?" } }],
  });
  /** One recorded log of a send whose Agent asks `questions` times. */
  const record = async (
    options: {
      instructions?: string;
      timeoutMs?: number;
      judge?: Partial<Parameters<typeof settings>[0]>;
      maxReplies?: number;
      questions?: number;
      download?: boolean;
      secret?: string;
    } = {},
  ) => {
    const recorder = new InteractionRecorder();
    const signal = new AbortController().signal;
    let turns = 0;
    const { context } = createAssertFirstEvalContext({
      interactions: { recorder, baseDir: "/" },
      onCleanup: () => {},
      agent: defineAgent({
        name: "asks",
        send: async () => (turns++ < (options.questions ?? 2) ? waiting() : { status: "completed", events: [] }),
      }),
      sandbox: memorySandbox(new Map(), () => exited("")),
      flags: {},
      signal,
      log: () => {},
      resources: {} as never,
      judge: settings(options.judge ?? {}),
      requestEffect: (effect) => Effect.runPromise(effect),
      executeStop: (effect) => Effect.runPromise(effect),
      evaluationKind: "pass",
    });
    await context.send("start", {
      user: { instructions: options.instructions ?? "You like blue", timeoutMs: options.timeoutMs },
      maxReplies: options.maxReplies ?? 5,
    });
    if (options.download === true) recorder.begin("downloadFile", () => ({})).complete(() => ({}));
    recorder.finishTest();
    return recorder.seal(createSensitiveTextRedactor(new Set(options.secret === undefined ? [] : [options.secret])));
  };
  let recorded: Awaited<ReturnType<typeof record>>;
  // The first reply loads the model runtime, which no single test should pay for.
  beforeAll(async () => {
    recorded = await record();
  });
  /** Turn IDs are new in every execution; a replay returns the recorded ones. */
  const compared = (log: Awaited<ReturnType<typeof record>>) =>
    only(log, "simulatedUserReply").map(({ params: { sourceTurnId: _, ...params } }, index) => ({
      ...params,
      modelDigest: log.interactions.filter(({ kind }) => kind === "simulatedUserReply")[index]!.modelDigest,
    }));

  // @feature docs/feature/replayable-grading/README.md#replay-identity
  test("each reply is one interaction with its cause and the message the model wrote", async () => {
    const log = recorded;
    const replies = only(log, "simulatedUserReply");
    expect(replies.map(({ params }) => [params.session, params.user, params.reply])).toEqual([
      [1, 1, 1],
      [1, 1, 2],
    ]);
    expect(replies[1]!.params.sourceTurnId).toBe(replies[0]!.result.turn.turnId);
    expect(replies[0]!.params.model).toBe(model);
    expect(replies[0]!.result.message).toMatchObject({ responses: [{ requestId: "a", text: "blue" }] });
    expect(compared(await record())).toEqual(compared(log));
  });

  // @feature docs/feature/replayable-grading/README.md#replay-identity
  test("a sensitive value in the instructions leaves no digest", async () => {
    const instructions = "Your password is hunter2-hunter2";
    expect(blocks(await record({ instructions, secret: "hunter2-hunter2" }))).toEqual([
      expect.objectContaining({ code: "recording-incomplete", detail: "redacted" }),
    ]);
    expect((await record({ instructions, secret: "another-secret" })).replay).toEqual({ state: "replayable" });
  });

  for (const [name, change] of Object.entries({
    persona: { instructions: "You like red" },
    model: { judge: { model: "another-model" } },
    "context window": { judge: { contextWindow: 50_000 } },
    "output limit": { judge: { maxOutputTokens: 2_048 } },
    "time budget": { timeoutMs: 60_000 },
  })) {
    // @feature docs/feature/replayable-grading/README.md#regrade-equivalence
    test(`changing the ${name} changes the recorded interaction`, async () => {
      const [before] = compared(recorded);
      const [after] = compared(await record(change));
      expect(after).not.toEqual(before);
    });
  }

  // @feature docs/feature/replayable-grading/README.md#replay-identity
  test("settings that cannot reach the replies leave the log as it was", async () => {
    const before = compared(recorded);
    expect(compared(await record({ maxReplies: 4 }))).toEqual(before);
    expect(compared(await record({ judge: { timeoutMs: 7_000, apiKey: "another-key" } }))).toEqual(before);
  });

  // @feature docs/feature/replayable-grading/README.md#regrade-equivalence
  test("the names of Judge headers count, their values do not", () => {
    const digest = (options: Parameters<typeof settings>[0]) => simulatedUserModelDigest(settings(options)!);
    const named = digest({ headers: { "X-Route": "a" } });
    const fromEnv = digest({ headersEnv: { "X-Route": "ROUTE_A" } });
    expect(digest({ headers: {} })).toBe(digest({}));
    expect(digest({ headers: { "X-Route": "b" } })).toBe(named);
    const all = [
      digest({}),
      named,
      digest({ headers: { "X-Other": "a" } }),
      fromEnv,
      digest({ headersEnv: { "X-Route": "ROUTE_B" } }),
      digest({ headersEnv: { "X-Other": "ROUTE_A" } }),
    ];
    expect(new Set(all).size).toBe(all.length);
    const two = { "X-A": "A", "X-B": "B" };
    expect(digest({ headersEnv: { "X-B": "B", "X-A": "A" } })).toBe(digest({ headersEnv: two }));
  });

  // @feature docs/feature/replayable-grading/README.md#regrade-equivalence
  test("a reply limit that cuts the conversation leaves fewer replies", async () => {
    const [limited, enough] = [compared(await record({ maxReplies: 1 })), compared(recorded)];
    // Raising the limit needs a reply that was not recorded; lowering it leaves one unused.
    expect([limited.length, enough.length]).toEqual([1, 2]);
    expect(limited[0]).toEqual(enough[0]);
  });

  // @feature docs/feature/replayable-grading/README.md#regrade-equivalence
  test("a log that cannot be replayed still tells which model answered", async () => {
    const digests = async (options: Parameters<typeof record>[0]) => {
      const log = await record({ ...options, download: true });
      expect(log.replay.state).toBe("not-replayable");
      expect(log.interactions.every(({ body }) => body === null)).toBe(true);
      return log.interactions.map(({ kind, modelDigest }) => [kind, modelDigest]);
    };
    const digest = expect.stringMatching(/^sha256:/u);
    const before = await digests({});
    expect(before).toEqual([
      ["turn", null],
      ["simulatedUserReply", digest],
      ["simulatedUserReply", digest],
      ["downloadFile", null],
    ]);
    expect(await digests({ judge: { model: "another-model" } })).not.toEqual(before);
  });
});

// @feature docs/feature/replayable-grading/README.md#regrade-equivalence
test("a simulated user that cannot answer leaves a trace even when the author catches it", async ({ harness }) => {
  harness.reply = () => ({ status: "completed", events: [assistant("hello")] });
  const turn = await harness.t.send("start");
  await harness.t.user("You like blue").reply(turn).catch(() => {});
  const log = harness.seal();
  expect(log.interactions.map(({ kind }) => kind)).toEqual(["turn", "simulatedUserReply"]);
  expect(blocks(log)).toEqual([{ code: "recording-incomplete", detail: "operation-threw", interactions: [2] }]);
});

// @feature docs/feature/replayable-grading/README.md#replay-identity
test("work after the test, such as an onCleanup callback, is not part of the log", async ({ harness }) => {
  await harness.t.send("one");
  void harness.t.reply;
  harness.recorder.finishTest();
  await harness.t.sandbox.startShell("cleanup");
  expect(only(harness.seal(), "turn")).toHaveLength(1);
});

// @feature docs/feature/replayable-grading/README.md#replay-identity
test("a sensitive value in the material of an Agent Judge leaves no digest", () => {
  const sealed = (secret: string) => {
    const recorder = new InteractionRecorder();
    const material = JSON.stringify({ reply: "hunter2-hunter2" });
    recordAgentJudge(recorder)({ definitionDigest: "a".repeat(64), model: "m", material, steps: [] })();
    recorder.finishTest();
    return recorder.seal(createSensitiveTextRedactor(new Set([secret])));
  };
  expect(blocks(sealed("hunter2-hunter2"))).toEqual([
    expect.objectContaining({ code: "recording-incomplete", detail: "redacted" }),
  ]);
  expect(sealed("another-secret").replay).toEqual({ state: "replayable" });
});

// @feature docs/feature/replayable-grading/README.md#regrade-equivalence
test("an Agent Judge review counts as a write only when something follows it", () => {
  const review = (recorder: InteractionRecorder) =>
    recordAgentJudge(recorder)({ definitionDigest: "a".repeat(64), model: "m", material: "{}", steps: [] });
  const read = (recorder: InteractionRecorder) => recorder.begin("pathExists", () => ({ path: "/a" }));
  const last = new InteractionRecorder();
  const reading = read(last);
  const finished = review(last);
  reading.complete(() => ({ exists: true }));
  last.finishTest();
  finished();
  expect(last.seal().replay).toEqual({ state: "replayable" });

  const followed = new InteractionRecorder();
  const done = review(followed);
  read(followed).complete(() => ({ exists: true }));
  done();
  followed.finishTest();
  expect(blocks(followed.seal())).toEqual([
    { code: "interaction-overlapped", detail: "overlapping", interactions: [1, 2] },
  ]);

  const together = new InteractionRecorder();
  together.finishTest();
  const ends = [review(together), review(together)];
  for (const end of ends) end();
  expect(blocks(together.seal())).toEqual([
    { code: "agent-judges-overlapped", detail: "overlapping", interactions: [1, 2] },
  ]);
});

// @feature docs/feature/replayable-grading/README.md#regrade-equivalence
test("the source check made during execution is sealed whether or not it found something", () => {
  const finished = () => {
    const recorder = new InteractionRecorder();
    recorder.finishTest();
    return recorder;
  };
  expect(finished().seal()).toMatchObject({ sourceCheck: null, replay: { state: "replayable" } });

  const passed = finished();
  passed.checkSource({ behavior: 3, issues: [] });
  expect(passed.seal()).toMatchObject({ sourceCheck: { behavior: 3 }, replay: { state: "replayable" } });

  const open = finished();
  const clock = { code: "source-not-closed" as const, summary: "reads the current time" };
  const shared = { code: "state-shared-with-agent" as const, summary: "is loaded by the Agent" };
  open.checkSource({
    behavior: 3,
    issues: [
      { ...clock, source: { path: "evals/clock.eval.ts", line: 14 } },
      { ...clock, source: { path: "evals/clock.eval.ts", line: 20 } },
      { ...shared, source: { path: "lib/state.ts", line: 1 } },
    ],
  });
  const log = open.seal();
  expect(log.sourceCheck).toEqual({ behavior: 3 });
  expect(blocks(log)).toEqual([
    { ...clock, detail: "source", interactions: [], source: { path: "evals/clock.eval.ts", line: 14 } },
    { ...clock, detail: "source", interactions: [], source: { path: "evals/clock.eval.ts", line: 20 } },
    { ...shared, detail: "shared-module", interactions: [], source: { path: "lib/state.ts", line: 1 } },
  ]);
  const stored = { ...log, interactions: [] };
  expect(validateInteractionLogAttachment(stored)).toEqual([]);
  expect(validateInteractionLogAttachment({ ...stored, sourceCheck: null })).not.toEqual([]);
});

// @feature docs/feature/replayable-grading/README.md#regrade-equivalence
test("a test that never finished is not replayable, even when no interaction was open", () => {
  const recorder = new InteractionRecorder();
  recorder.begin("pathExists", () => ({ path: "/a" })).complete(() => ({ exists: true }));
  expect(blocks(recorder.seal())).toEqual([{ code: "recording-incomplete", detail: "still-open", interactions: [] }]);
});

// @feature docs/feature/replayable-grading/README.md#regrade-equivalence
test("a log over its size limit keeps the order and drops all content", async ({ harness }) => {
  const recorder = new InteractionRecorder({ maximumBytes: 100 });
  for (const size of [10, 200, 10])
    recorder.begin("readText", () => ({ path: "/a" })).complete(() => ({ outcome: "returned", text: "x".repeat(size) }));
  recorder.finishTest();
  const log = recorder.seal();
  expect(log.interactions).toHaveLength(3);
  expect(blocks(log)).toContainEqual({ code: "recording-incomplete", detail: "size-limit", interactions: [2] });
  void harness;
});

// @feature docs/feature/replayable-grading/README.md#regrade-equivalence
test("a broken recorder does not change what the author gets", async ({ harness }) => {
  const recorder = new InteractionRecorder({
    captureSource: () => {
      throw new Error("no stack");
    },
  });
  const open = recorder.begin("readText", () => {
    throw new Error("cannot read parameters");
  });
  open.complete(() => ({ outcome: "returned", text: "" }));
  open.complete(() => ({ outcome: "returned", text: "twice" }));
  recorder.finishTest();
  expect(blocks(recorder.seal())).toEqual([
    { code: "recording-incomplete", detail: "capture-failed", interactions: [1] },
  ]);
  await harness.t.sandbox.uploadFile("missing-on-host", "/work/x");
  expect(blocks(harness.seal())).toEqual([
    { code: "recording-incomplete", detail: "capture-failed", interactions: [1] },
  ]);
});

// @feature docs/feature/replayable-grading/README.md#regrade-equivalence
test("exact JSON either returns an equal value or refuses", () => {
  fc.assert(
    fc.property(fc.anything({ withNullPrototype: false, withDate: true, withMap: true, withBigInt: true }), (value) => {
      let text: string;
      try {
        text = encodeExactJson(value);
      } catch {
        return;
      }
      expect(JSON.parse(text)).toEqual(value);
    }),
    { numRuns: 500 },
  );
  for (const value of [Number.NaN, -0, new Date(0), new Map(), 1n, [undefined], { toJSON: () => 1 }, () => 1])
    expect(() => encodeExactJson(value)).toThrow("no exact JSON form");
});

// @feature docs/feature/replayable-grading/README.md#regrade-equivalence
test("touching the business object of a Direct Agent blocks the log, ignoring it does not", async ({ harness }) => {
  let blocked = 0;
  const block = () => {
    blocked += 1;
    harness.recorder.block({ code: "state-shared-with-agent", detail: "business-object" });
  };
  const context = bindDirectAgentEvalContext(harness.t, { balance: 1, async refund() {} }, block);
  await context.send("one");
  expect(blocked).toBe(0);
  await context.refund();
  expect(blocked).toBe(1);
  expect(blocks(harness.seal())).toEqual([
    { code: "state-shared-with-agent", detail: "business-object", interactions: [] },
  ]);
});

// @feature docs/feature/replayable-grading/README.md#regrade-equivalence
test("every member of the real author objects has a registered role", async ({ harness }) => {
  const { t } = harness;
  const members = (value: object) => Reflect.ownKeys(value).filter((key) => typeof key === "string").sort();
  const roles = (table: object) => Object.keys(table).sort();
  const turn = await t.send("one");
  expect(members(t)).toEqual(roles(AUTHOR_SURFACE.context));
  expect(members(t.newSession())).toEqual(roles(AUTHOR_SURFACE.session));
  expect(members(turn)).toEqual(roles(AUTHOR_SURFACE.turn));
  expect(members(turn.sandbox)).toEqual(roles(AUTHOR_SURFACE.turnSandbox));
  expect(members(t.sandbox)).toEqual(roles(AUTHOR_SURFACE.sandbox));
  expect(members(t.user("Answer briefly"))).toEqual(roles(AUTHOR_SURFACE.user));
  const recorded = Object.entries(AUTHOR_SURFACE.sandbox).filter(([, role]) => role === "sandbox");
  expect(recorded.map(([name]) => name).filter((name) => !(name in INTERACTION_CLASSES))).toEqual([]);
});
