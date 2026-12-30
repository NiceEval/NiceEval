import { createServer, type Server } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Clock, Effect, Stream } from "effect";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { bindDirectAgentEvalContext } from "../../packages/niceeval/src/adapter.ts";
import type { SealedAttemptAssertions } from "../../packages/niceeval/src/assertions/api.ts";
import { defineGrade, defineJudge } from "../../packages/niceeval/src/assertions/judge.ts";
import { defineScoreMatch, equals } from "../../packages/niceeval/src/assertions/match.ts";
import { createPriorJudgeResults } from "../../packages/niceeval/src/assertions/prior-judge-results.ts";
import { encodeSealedAssertionEntry } from "../../packages/niceeval/src/assertions/record/attachment.ts";
import {
  readScoreMatchAudit,
  type ScoreMatchAuditAny,
} from "../../packages/niceeval/src/assertions/score-match-audit.ts";
import type { ResolvedJudgeConfig } from "../../packages/niceeval/src/assertions/types.ts";
import {
  createAssertFirstEvalContext,
  type AssertFirstTestContext,
} from "../../packages/niceeval/src/context/assert-first.ts";
import { defineAgent, defineScoreEval } from "../../packages/niceeval/src/define.ts";
import { OpenAIProvider } from "../../packages/niceeval/src/judge/provider.ts";
import { decodeInteractionBody } from "../../packages/niceeval/src/record/family/interaction-log/definition.ts";
import { sealAttemptAssertions } from "../../packages/niceeval/src/runner/assertions.ts";
import { AUTHOR_SURFACE } from "../../packages/niceeval/src/runner/interaction-log/author-surface.ts";
import type { RecordedInteraction } from "../../packages/niceeval/src/runner/interaction-log/read.ts";
import { InteractionRecorder } from "../../packages/niceeval/src/runner/interaction-log/recorder.ts";
import { resolveJudge } from "../../packages/niceeval/src/runner/judge-config.ts";
import { replayAttempt } from "../../packages/niceeval/src/runner/regrade/replay-attempt.ts";
import { discoverEval } from "../../packages/niceeval/src/runner/types.ts";
import { createSensitiveTextRedactor } from "../../packages/niceeval/src/sandbox/redaction.ts";
import type { CommandResult, Sandbox } from "../../packages/niceeval/src/sandbox/types.ts";
import type { Turn, TurnInput } from "../../packages/niceeval/src/types.ts";
import { startModelEmulator } from "../integration/fixtures/model-emulator.ts";

const assistant = (text: string): Turn["events"][number] => ({ type: "message", role: "assistant", text });

function makeMemorySandbox(): Sandbox {
  const exited: CommandResult = { stdout: "", stderr: "", exitCode: 0 };
  const background = async () => ({
    command: "noop",
    settled: false,
    wait: async () => exited,
    waitOrThrow: async () => exited as CommandResult & { exitCode: 0 },
    kill: async () => {},
  });
  return {
    workdir: "/work",
    sandboxId: "memory",
    otlpHost: null,
    runCommand: async () => exited,
    runShell: async () => exited,
    runCommandOrThrow: async () => exited as CommandResult & { exitCode: 0 },
    runShellOrThrow: async () => exited as CommandResult & { exitCode: 0 },
    startCommand: background,
    startShell: background,
    readText: async () => "",
    readBytes: async () => new Uint8Array(),
    writeText: async () => {},
    writeBytes: async () => {},
    pathExists: async () => false,
    upload: async () => {},
    uploadFile: async () => {},
    uploadDirectory: async () => {},
    downloadFile: async () => {},
    downloadDirectory: async () => {},
    stop: async () => {},
  };
}

function makeHarness(options: {
  readonly reply?: (input: TurnInput) => Turn | Promise<Turn>;
  readonly judge?: ResolvedJudgeConfig | undefined;
  readonly baseDir?: string;
} = {}) {
  const recorder = new InteractionRecorder();
  const abort = new AbortController();
  const sensitiveValues = new Set<string>();
  const redact = createSensitiveTextRedactor(sensitiveValues);
  const replyFn =
    options.reply ??
    ((input: TurnInput): Turn => ({
      status: "completed",
      events: [assistant(`reply to ${input.text}`)],
    }));
  const agent = defineAgent({
    name: "turns-test-agent",
    send: async (input) => replyFn(input),
  });
  const created = createAssertFirstEvalContext({
    interactions: { recorder, baseDir: options.baseDir ?? "/tmp" },
    onCleanup: () => {},
    agent,
    sandbox: makeMemorySandbox(),
    flags: {},
    signal: abort.signal,
    log: () => {},
    resources: {} as never,
    judge: options.judge,
    redactEvidenceText: redact,
    requestEffect: (effect) =>
      Effect.runPromise(
        Effect.flatMap(Clock.Clock, (clock) =>
          Effect.provideService(effect, Clock.Clock, Object.create(clock, { sleep: { value: () => Effect.void } })),
        ),
      ),
    executeStop: (effect) => Effect.runPromise(effect),
    elapsedMs: () => 10,
    evaluationKind: "score",
  });
  return {
    t: created.context as AssertFirstTestContext<"score">,
    state: created.state,
    recorder,
    agent,
  };
}

async function sealAuditsByLabel(
  sealed: SealedAttemptAssertions,
): Promise<ReadonlyMap<string, { readonly audit: ScoreMatchAuditAny; readonly judgedIn: string | undefined }>> {
  const map = new Map<string, { readonly audit: ScoreMatchAuditAny; readonly judgedIn: string | undefined }>();
  for (const item of sealed.entries) {
    const label = item.display.label;
    if (label === undefined) continue;
    const encoded = encodeSealedAssertionEntry(item);
    const lastEvidence = encoded.materials.evidence.at(-1);
    if (lastEvidence === undefined || lastEvidence.kind !== "content") continue;
    const bytes = Buffer.concat(await Effect.runPromise(Stream.runCollect(lastEvidence.source)));
    const read = readScoreMatchAudit(JSON.parse(bytes.toString("utf8")), undefined, []);
    if (read.state !== "available") throw new Error(`Audit for ${label} is invalid`);
    map.set(label, { audit: read.audit, judgedIn: item.judgedIn });
  }
  return map;
}

describe("TestContext / SessionHandle turns history", () => {
  let tempDir = "";

  beforeAll(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "niceeval-context-turns-"));
    await writeFile(join(tempDir, "sample.txt"), "hello world");
  });

  afterAll(async () => {
    if (tempDir) await rm(tempDir, { recursive: true, force: true });
  });

  test("records completed turns across send, respond, respondAll, sendFile, and allowFailed in frozen shallow copies", async () => {
    const ask = (...ids: string[]): Turn => ({
      status: "waiting",
      events: ids.map((id) => ({
        type: "input.requested" as const,
        request: { id, prompt: `Allow ${id}?`, options: [{ id: "yes" }, { id: "no" }] },
      })) as unknown as Turn["events"],
    });
    const { t } = makeHarness({
      baseDir: tempDir,
      reply: (input) => {
        if (input.text === "ask-one") return ask("req-1");
        if (input.text === "ask-many") return ask("req-a", "req-b");
        if (input.text === "fail-me") return { status: "failed", events: [assistant("failed reply")] };
        return { status: "completed", events: [assistant(`reply:${input.text}`)] };
      },
    });

    // Initially empty and frozen, returning a fresh copy on every access.
    const emptyA = t.turns;
    const emptyB = t.turns;
    expect(emptyA).toEqual([]);
    expect(Object.isFrozen(emptyA)).toBe(true);
    expect(emptyA).not.toBe(emptyB);
    expect(() => (emptyA as unknown as unknown[]).push("mutated")).toThrow(TypeError);

    const turn1 = await t.send("ask-one");
    const turn2 = await t.respond("yes");
    const turn3 = await t.send("ask-many");
    const turn4 = await t.respondAll("no");
    const turn5 = await t.sendFile(join(tempDir, "sample.txt"), "inspect file");
    const turn6 = await t.send("fail-me", { allowFailed: true });

    const snapshot = t.turns;
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(snapshot).not.toBe(t.turns);
    expect(snapshot).toHaveLength(6);
    expect(snapshot[0]).toBe(turn1);
    expect(snapshot[1]).toBe(turn2);
    expect(snapshot[2]).toBe(turn3);
    expect(snapshot[3]).toBe(turn4);
    expect(snapshot[4]).toBe(turn5);
    expect(snapshot[5]).toBe(turn6);
    expect(snapshot.map((turn) => [turn.input, turn.status, turn.reply])).toEqual([
      ["ask-one", "waiting", ""],
      ["yes", "completed", "reply:yes"],
      ["ask-many", "waiting", ""],
      ["no\nno", "completed", "reply:no\nno"],
      ["inspect file", "completed", "reply:inspect file"],
      ["fail-me", "failed", "failed reply"],
    ]);
  });

  test("isolates turns per session and forwards turns on direct-agent contexts", async () => {
    const { t } = makeHarness();
    const other = t.newSession();
    expect(t.turns).toEqual([]);
    expect(other.turns).toEqual([]);

    const main1 = await t.send("main-1");
    const other1 = await other.send("other-1");
    const main2 = await t.send("main-2");
    const other2 = await other.send("other-2");

    expect(t.turns).toEqual([main1, main2]);
    expect(other.turns).toEqual([other1, other2]);
    expect(Object.isFrozen(other.turns)).toBe(true);
    expect(other.turns).not.toBe(other.turns);

    // Direct agent context wrapper forwards t.turns cleanly.
    const wrapped = bindDirectAgentEvalContext(t, { custom: 1 }, () => {});
    expect(wrapped.turns).toEqual([main1, main2]);
  });

  test("registers turns as a derived fact on author surface and observes reads during in-flight sends", async () => {
    expect(AUTHOR_SURFACE.context.turns).toBe("derived");
    expect(AUTHOR_SURFACE.session.turns).toBe("derived");

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { t, recorder } = makeHarness({
      reply: async (input) => {
        await gate;
        return { status: "completed", events: [assistant(`done ${input.text}`)] };
      },
    });
    const pending = t.send("slow");
    expect(t.turns).toEqual([]);
    release();
    await pending;
    expect(t.turns).toHaveLength(1);
    recorder.finishTest();
    const sealed = recorder.seal();
    expect(sealed.replay).toEqual({
      state: "not-replayable",
      blocks: [expect.objectContaining({ code: "interaction-overlapped", detail: "facts-during-turn" })],
    });
  });

  test("records simulated-user turns on the owning session", async () => {
    const emulator = await startModelEmulator([
      {
        id: "sim-reply",
        match: { tool: "reply_to_agent", stream: true },
        reply: [
          { type: "tool_call", name: "reply_to_agent", arguments: { answers: [{ requestId: "q1", text: "blue" }] } },
        ],
      },
    ]);
    try {
      const judge = resolveJudge(
        undefined,
        undefined,
        OpenAIProvider({ model: "sim-model", baseUrl: emulator.baseUrl, apiKey: "fixture-key" }),
      );
      let step = 0;
      const { t, state } = makeHarness({
        judge,
        reply: (input) =>
          step++ === 0
            ? {
                status: "waiting",
                events: [{ type: "input.requested", request: { id: "q1", prompt: "Favorite color?" } }],
              }
            : { status: "completed", events: [assistant(`heard ${input.text}`)] },
      });
      const finalTurn = await t.send("start", { user: "You prefer blue.", maxReplies: 2 });
      await state.closeSimulatedUsers();
      expect(t.turns).toHaveLength(2);
      expect(t.turns[0]!.input).toBe("start");
      expect(t.turns[0]!.status).toBe("waiting");
      expect(t.turns[1]).toBe(finalTurn);
      expect(t.turns[1]!.input).toBe("blue");
      expect(t.turns[1]!.reply).toBe("heard blue");
    } finally {
      await emulator.close();
    }
  });
});

function startJudgeHttpServer(): Promise<{ readonly baseUrl: string; readonly close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const server: Server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const payload = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          model: string;
          tool_choice?: { function?: { name?: string } };
          messages: Array<{ role: string; content: string }>;
        };
        const toolName = payload.tool_choice?.function?.name ?? "record_score_match";
        const criteria = JSON.parse(payload.messages[2]!.content) as {
          operation: "score" | "classify" | "batchClassify";
        };
        let args: unknown;
        if (criteria.operation === "classify") {
          args = { choice: "satisfied", rationale: "ok" };
        } else if (criteria.operation === "batchClassify") {
          const user = JSON.parse(payload.messages[1]!.content) as { items: Array<{ id: string }> };
          args = {
            items: user.items.map((item) => ({ id: item.id, choice: "satisfied", rationale: "covered" })),
          };
        } else {
          args = { measurement: 0.75, rationale: "good" };
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: "chatcmpl-test",
            object: "chat.completion",
            created: 0,
            model: payload.model,
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: "call_1",
                      type: "function",
                      function: { name: toolName, arguments: JSON.stringify(args) },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          }),
        );
      });
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as AddressInfo;
      resolve({
        baseUrl: `http://127.0.0.1:${address.port}/v1`,
        close: () => new Promise<void>((done, fail) => server.close((err) => (err ? fail(err) : done()))),
      });
    });
  });
}

describe("judge() and grade() with includeTurns", () => {
  let judgeServer: Awaited<ReturnType<typeof startJudgeHttpServer>>;
  let judge: ResolvedJudgeConfig;

  beforeAll(async () => {
    judgeServer = await startJudgeHttpServer();
    judge = resolveJudge(
      undefined,
      undefined,
      OpenAIProvider({ model: "judge-model", baseUrl: judgeServer.baseUrl, apiKey: "fixture-key" }),
    )!;
  });

  afterAll(async () => {
    await judgeServer?.close();
  });

  test("attaches native conversation projection alongside explicit material across judge/grade overloads and scopes", async () => {
    const { t, state } = makeHarness({
      judge,
      reply: (input) => ({
        status: "completed",
        events: [
          {
            type: "operation.started",
            operationId: `op-${input.text}`,
            operation: { kind: "tool", name: "query", input: { q: input.text } },
          },
          {
            type: "operation.finished",
            operationId: `op-${input.text}`,
            kind: "tool",
            status: "completed",
            output: `rows:${input.text}`,
          },
          assistant(`reply:${input.text}`),
        ],
      }),
    });

    // 0-turn call with includeTurns: true cleanly produces an empty conversation projection.
    t.judge({ note: "before-turns" }, "Empty conversation ok", { includeTurns: true }).score(1).label("zero-turns");

    const turn1 = await t.send("turn-one");
    // Call-time capture after turn 1 must not include turn 2.
    t.grade({ step: 1 }, ["Has turn one", "Has step 1"], { includeTurns: true }).score(2).label("after-turn-1");

    await t.send("turn-two");
    const other = t.newSession();
    await other.send("other-session-turn");

    const dbMaterial = { rows: ["alpha", "beta"] };
    const anchors = { 0: "poor", 1: "great" };

    // All explicit material forms with includeTurns: true
    t.judge(dbMaterial, "Matches conversation", { includeTurns: true }).score(1).label("t-judge-with-turns");
    t.grade(dbMaterial, "Grade with rubric", { anchors, includeTurns: true }).score(2).label("t-grade-rubric-turns");
    t.grade(dbMaterial, { anchors, includeTurns: true }).score(2).label("t-grade-anchors-turns");
    t.grade("Explicit text", { anchors, includeTurns: true }).score(2).label("t-grade-string-anchors-turns");
    t.grade(dbMaterial, ["Point A", "Point B"], { includeTurns: true }).score(2).label("t-grade-checklist-turns");
    // Parity reference: scoped context form should produce identical material + conversation pointers.
    t.grade(["Point A", "Point B"], { context: dbMaterial }).score(2).label("t-grade-scoped-context");

    // includeTurns: false / undefined / omitted leave material unwrapped and unchanged.
    t.judge(dbMaterial, "Without turns false", { includeTurns: false }).score(1).label("t-judge-false");
    t.grade(dbMaterial, ["Point A", "Point B"], { includeTurns: undefined }).score(2).label("t-grade-undefined");
    t.grade(dbMaterial, ["Point A", "Point B"]).score(2).label("t-grade-omitted");

    // Explicit session and turn scopes attach ONLY their own conversation.
    other.judge(dbMaterial, "Other session judge", { includeTurns: true }).score(1).label("session-judge-turns");
    other.grade(dbMaterial, ["Point A", "Point B"], { includeTurns: true }).score(2).label("session-grade-turns");
    turn1.grade(dbMaterial, ["Point A", "Point B"], { includeTurns: true }).score(2).label("turn-grade-turns");

    // Scoped no-material forms with includeTurns: true and passing session itself do not duplicate conversation.
    t.judge("Scoped judge with includeTurns", { includeTurns: true }).score(1).label("scoped-judge-true");
    t.grade(["Point A", "Point B"], { context: { extra: 1 }, includeTurns: true })
      .score(2)
      .label("scoped-grade-context-true");
    other.grade(other, ["Point A", "Point B"], { includeTurns: true }).score(2).label("session-self-turns");

    const sealed = await Effect.runPromise(
      sealAttemptAssertions(state.assertions, {
        execution: "completed",
        explicitlySkipped: false,
        interrupted: false,
      }),
    );
    expect(sealed.verdict.state).toBe("scored");

    const audits = await sealAuditsByLabel(sealed);

    // 0-turn case
    const zero = audits.get("zero-turns")!.audit;
    expect(zero.conversations).toEqual(["/conversation"]);
    expect(JSON.parse(zero.input)).toEqual({
      context: { note: "before-turns" },
      conversation: { kind: "conversation-material", records: [], omissions: [] },
    });

    // Call-time capture after turn 1 has only turn-one, not turn-two.
    const afterOne = audits.get("after-turn-1")!.audit;
    expect(afterOne.conversations).toEqual(["/conversation"]);
    expect(afterOne.input).toContain("turn-one");
    expect(afterOne.input).not.toContain("turn-two");

    // All main-session explicit forms with includeTurns: true match the scoped context representation
    // and include both main-session turns (and NOT other-session-turn).
    const scopedRef = audits.get("t-grade-scoped-context")!.audit;
    for (const label of [
      "t-judge-with-turns",
      "t-grade-rubric-turns",
      "t-grade-anchors-turns",
      "t-grade-checklist-turns",
    ]) {
      const audit = audits.get(label)!.audit;
      expect(audit.conversations).toEqual(["/conversation"]);
      expect(audit.input).toBe(scopedRef.input);
      expect(audit.input).toContain("turn-one");
      expect(audit.input).toContain("turn-two");
      expect(audit.input).toContain("rows:turn-one");
      expect(audit.input).not.toContain("other-session-turn");
    }

    // String explicit material + anchor-only + includeTurns: true keeps string as context alongside conversation.
    const strAnchors = audits.get("t-grade-string-anchors-turns")!.audit;
    expect(strAnchors.conversations).toEqual(["/conversation"]);
    expect(JSON.parse(strAnchors.input)).toMatchObject({
      context: "Explicit text",
      conversation: { kind: "conversation-material" },
    });

    // includeTurns: false / undefined / omitted keep material unwrapped without conversation pointers.
    for (const label of ["t-judge-false", "t-grade-undefined", "t-grade-omitted"]) {
      const audit = audits.get(label)!.audit;
      expect(audit.conversations).toBeUndefined();
      expect(JSON.parse(audit.input)).toEqual(dbMaterial);
    }

    // Explicit session attaches ONLY its own turns.
    for (const label of ["session-judge-turns", "session-grade-turns"]) {
      const audit = audits.get(label)!.audit;
      expect(audit.conversations).toEqual(["/conversation"]);
      expect(audit.input).toContain("other-session-turn");
      expect(audit.input).not.toContain("turn-one");
      expect(audit.input).not.toContain("turn-two");
    }

    // Turn scope attaches ONLY that single turn.
    const turnAudit = audits.get("turn-grade-turns")!.audit;
    expect(turnAudit.conversations).toEqual(["/conversation"]);
    expect(turnAudit.input).toContain("turn-one");
    expect(turnAudit.input).not.toContain("turn-two");

    // Scoped forms with includeTurns: true and session-self do not duplicate conversation.
    const scopedTrue = audits.get("scoped-judge-true")!.audit;
    expect(scopedTrue.conversations).toEqual([""]);
    expect(JSON.parse(scopedTrue.input)).toMatchObject({ kind: "conversation-material" });

    const scopedContextTrue = audits.get("scoped-grade-context-true")!.audit;
    expect(scopedContextTrue.conversations).toEqual(["/conversation"]);
    expect(JSON.parse(scopedContextTrue.input)).toMatchObject({
      context: { extra: 1 },
      conversation: { kind: "conversation-material" },
    });

    const selfTurns = audits.get("session-self-turns")!.audit;
    expect(selfTurns.conversations).toEqual([""]);
    expect(selfTurns.input).toContain("other-session-turn");
  });

  test("trims only the attached conversation projection under maxMaterialBytes while preserving explicit material", async () => {
    const bigToolOutput = "O".repeat(2000);
    const { t, state } = makeHarness({
      judge,
      reply: () => ({
        status: "completed",
        events: [
          {
            type: "operation.started",
            operationId: "call-1",
            operation: { kind: "tool", name: "read", input: { path: "big.txt" } },
          },
          {
            type: "operation.finished",
            operationId: "call-1",
            kind: "tool",
            status: "completed",
            output: bigToolOutput,
          },
          assistant("final-reply-kept"),
        ],
      }),
    });

    await t.send("user-prompt-kept");
    const explicit = { marker: "EXPLICIT_MATERIAL_UNTOUCHED", count: 42 };
    t.grade(explicit, "Budget check", { includeTurns: true, maxMaterialBytes: 700 }).score(1).label("trimmed");

    const sealed = await Effect.runPromise(
      sealAttemptAssertions(state.assertions, {
        execution: "completed",
        explicitlySkipped: false,
        interrupted: false,
      }),
    );
    const audit = (await sealAuditsByLabel(sealed)).get("trimmed")!.audit;
    expect(audit.conversations).toEqual(["/conversation"]);
    expect(Buffer.byteLength(audit.input)).toBeLessThanOrEqual(700);
    const parsed = JSON.parse(audit.input) as {
      context: typeof explicit;
      conversation: { omissions: Array<{ path: string; omittedBytes: number }> };
    };
    expect(parsed.context).toEqual(explicit);
    expect(audit.input).toContain("user-prompt-kept");
    expect(audit.input).toContain("final-reply-kept");
    expect(parsed.conversation.omissions).toHaveLength(1);
    expect(parsed.conversation.omissions[0]!.path).toMatch(/^\/conversation\/records\/\d+\/output$/u);
  });

  test("validates invalid includeTurns inputs and preserves existing rejection behavior", async () => {
    const { t } = makeHarness({ judge });
    await t.send("hello");

    expect(() => t.judge("Check", { evidence: "history", includeTurns: true } as never)).toThrow(
      "judge() accepts either evidence or includeTurns, not both",
    );
    expect(() => t.judge("Check", { includeTurns: false } as never)).toThrow(
      "judge() without explicit material always evaluates the conversation; includeTurns cannot be false",
    );
    expect(() => t.grade(["Point 1", "Point 2"], { includeTurns: false } as never)).toThrow(
      "grade() without explicit material always evaluates the conversation; includeTurns cannot be false",
    );
    expect(() => t.judge({ a: 1 }, "Check", { includeTurns: "yes" as never })).toThrow(
      "judge() options.includeTurns must be a boolean",
    );
    const withGetter = Object.defineProperty({}, "includeTurns", {
      enumerable: true,
      get: () => true,
    });
    expect(() => t.grade({ a: 1 }, ["Point 1", "Point 2"], withGetter as never)).toThrow(
      "grade() options.includeTurns must be a data property",
    );
    const handle = t.check(1, equals(1)).score(1);
    expect(() => t.grade(handle, "Check", { includeTurns: true })).toThrow(
      "grade() cannot use an AssertionHandle as a subject",
    );
    expect(() => t.judge(undefined, "Check", { includeTurns: true })).toThrow("Judge material cannot contain undefined");
    expect(() => t.grade({ a: 1 }, ["Point 1", "Point 2"], { includeTurns: true, extra: 1 } as never)).toThrow(
      "unknown option extra",
    );
    expect(() =>
      t.grade({ a: 1 }, { anchors: { 0: "no", 1: "yes" } }, { includeTurns: true } as never),
    ).toThrow("grade(material, { anchors, ... }) accepts two arguments");
    expect(() => defineJudge("Check", { includeTurns: true } as never)).toThrow("unknown option includeTurns");
    expect(() => defineGrade("Check", { includeTurns: true } as never)).toThrow("unknown option includeTurns");
    expect(() => defineGrade(["only one"] as never)).toThrow(
      "Judge criteria must contain at least 2 entries; use defineJudge() or judge() for a single binary criterion",
    );
    expect(() => t.grade(["only one"] as never)).toThrow(
      "Judge criteria must contain at least 2 entries; use defineJudge() or judge() for a single binary criterion",
    );
    expect(() =>
      t.check(
        [true, false],
        defineScoreMatch<readonly boolean[]>({ name: "ratio", score: (v) => v.filter(Boolean).length / v.length }),
      ),
    ).toThrow("ScoreMatch subject cannot be a boolean array");
  });

  test("preserves t.turns, session.turns, and includeTurns judge inputs identically under replay", async () => {
    const { t, state, recorder, agent } = makeHarness({
      judge,
      reply: (input) => ({
        status: "completed",
        events: [assistant(`echo:${input.text}`)],
      }),
    });

    const runBody = async (ctx: AssertFirstTestContext<"score">) => {
      const first = await ctx.send("alpha");
      const second = await ctx.send("beta");
      const side = ctx.newSession();
      const sideTurn = await side.send("gamma");

      ctx.check(ctx.turns.length, equals(2)).score(1).label("main-turn-count");
      ctx
        .check(
          ctx.turns.map((turn) => [turn.input, turn.reply]),
          equals([
            ["alpha", "echo:alpha"],
            ["beta", "echo:beta"],
          ]),
        )
        .score(1)
        .label("main-turn-contents");
      ctx.check(ctx.turns[0] === first && ctx.turns[1] === second, equals(true)).score(1).label("main-turn-identity");
      ctx.check(side.turns.length, equals(1)).score(1).label("side-turn-count");
      ctx.check(side.turns[0] === sideTurn && side.turns[0]?.reply === "echo:gamma", equals(true)).score(1).label("side-turn-identity");
      ctx.grade({ verified: true }, ["Covers alpha and beta", "Verified flag present"], { includeTurns: true })
        .score(2)
        .label("replayed-grade");
    };

    await runBody(t);
    recorder.finishTest();
    const sealedLog = recorder.seal();
    expect(sealedLog.replay).toEqual({ state: "replayable" });

    const originalSealed = await Effect.runPromise(
      sealAttemptAssertions(state.assertions, {
        execution: "completed",
        explicitlySkipped: false,
        interrupted: false,
      }),
    );
    const originalAudits = await sealAuditsByLabel(originalSealed);
    const originalGradeAudit = originalAudits.get("replayed-grade")!.audit;
    expect(originalGradeAudit.conversations).toEqual(["/conversation"]);

    const interactions: RecordedInteraction[] = sealedLog.interactions.map((entry) => {
      const decoded = decodeInteractionBody(entry.kind, entry.body!);
      if (decoded.state === "invalid") throw new Error(decoded.message);
      return {
        index: entry.index,
        kind: entry.kind,
        source: entry.source,
        modelDigest: entry.modelDigest,
        body: decoded.body,
      };
    });

    const evalDef = discoverEval(
      defineScoreEval({
        test: (ctx) => runBody(ctx as AssertFirstTestContext<"score">),
      }),
      {
        id: "turns-replay",
        baseDir: "/tmp",
        sourcePath: "/tmp/turns-replay.eval.ts",
        loaderDataPaths: [],
        criteriaPaths: [],
        privatePaths: [],
        source: { path: "turns-replay.eval.ts", content: "" },
        definition: defineScoreEval({
          test: (ctx) => runBody(ctx as AssertFirstTestContext<"score">),
        }),
        evalGroup: undefined,
      },
    );

    const replayed = await Effect.runPromise(
      replayAttempt({
        evalDef,
        run: {
          experimentId: "exp",
          model: undefined,
          reasoningEffort: undefined,
          flags: {},
          sandboxReuse: undefined,
          sharedState: undefined,
        },
        agent,
        attempt: 0,
        projectRoot: "/tmp",
        interactions,
        workspaceDiff: undefined,
        judge,
        priorJudgeResults: createPriorJudgeResults([
          { gradingId: "ORIG01", name: "checklist-judge", audit: originalGradeAudit },
        ]),
        judgeUsage: undefined,
        pricing: undefined,
        signal: new AbortController().signal,
      }),
    );
    expect(replayed.state).toBe("graded");
    if (replayed.state !== "graded") throw new Error("Expected graded replay");
    expect(replayed.assertions.verdict.state).toBe("scored");
    const replayedAudits = await sealAuditsByLabel(replayed.assertions);
    const replayedGrade = replayedAudits.get("replayed-grade")!;
    expect(replayedGrade.audit.input).toBe(originalGradeAudit.input);
    expect(replayedGrade.audit.conversations).toEqual(["/conversation"]);
    expect(replayedGrade.judgedIn).toBe("ORIG01");
  });
});
