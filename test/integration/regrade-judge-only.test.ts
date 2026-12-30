import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Effect } from "effect";
import fc from "fast-check";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import type { SealedAssertionEntry } from "../../packages/niceeval/src/assertions/api.ts";
import { defineMaterialMatch } from "../../packages/niceeval/src/assertions/context-match.ts";
import { projectConversation } from "../../packages/niceeval/src/assertions/conversation-material.ts";
import { fullAssertionContentOf } from "../../packages/niceeval/src/assertions/full-content.ts";
import { defineGrade, defineJudge } from "../../packages/niceeval/src/assertions/judge.ts";
import {
  factuality,
  faithfulness,
  instructionFollowing,
  pairwisePreference,
} from "../../packages/niceeval/src/assertions/judge-presets.ts";
import { defineScoreMatch, satisfies } from "../../packages/niceeval/src/assertions/match.ts";
import {
  createPriorJudgeResults,
  type PriorJudgeResults,
} from "../../packages/niceeval/src/assertions/prior-judge-results.ts";
import {
  bindAssertionContext,
  createAssertionsRuntime,
  registerMaterialQA,
} from "../../packages/niceeval/src/assertions/runtime.ts";
import { readScoreMatchAudit, type ScoreMatchAuditAny } from "../../packages/niceeval/src/assertions/score-match-audit.ts";
import { judgeImage, readJudgeImage } from "../../packages/niceeval/src/judge/image.ts";
import {
  OpenAIProvider,
  resolveJudgeProvider,
  type ChatJudgeProviderOptions,
} from "../../packages/niceeval/src/judge/provider.ts";
import { judgeConfigIdentity } from "../../packages/niceeval/src/runner/config-identity.ts";
import {
  evaluateJudgeOnly,
  planJudgeOnly,
  type JudgeSettings,
  type SealedJudgeEntry,
} from "../../packages/niceeval/src/runner/regrade/judge-only.ts";
import { createSensitiveTextRedactor } from "../../packages/niceeval/src/sandbox/redaction.ts";

type Runtime = ReturnType<typeof createAssertionsRuntime>;
// biome-ignore lint/suspicious/noExplicitAny: tests register every kind of entry through one receiver.
type Author = (t: any, runtime: Runtime) => unknown;

let server: Server;
let baseUrl = "";
let requests: string[] = [];
let down = false;

/** Answers depend on the whole question, so two evaluations agree only if they asked the same thing. */
function answer(question: { model: string; messages: { content: unknown }[]; tools: unknown }): unknown {
  const seed = createHash("sha256").update(JSON.stringify(question)).digest();
  const criteria = JSON.parse(question.messages[2]!.content as string);
  const user = question.messages[1]!.content;
  const input = JSON.parse(Array.isArray(user) ? user[0].text : (user as string));
  const pick = (index: number) => criteria.choices[seed[index % 32]! % criteria.choices.length];
  const rationale = seed.toString("hex");
  switch (criteria.operation) {
    case "score":
      return { measurement: seed[0]! / 255, rationale };
    case "classify": {
      const citations = criteria.evidenceIds === undefined ? {} : { citations: criteria.evidenceIds.slice(0, 1) };
      return { choice: pick(0), rationale, ...citations };
    }
    case "extract":
      return { items: ["claim one", "claim two"], rationale, complete: true };
    default:
      return { items: input.items.map((item: { id: string }, index: number) => ({ id: item.id, choice: pick(index), rationale })) };
  }
}

beforeAll(async () => {
  server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const { prompt_cache_key: _key, ...question } = JSON.parse(body);
    requests.push(JSON.stringify(question));
    response.setHeader("content-type", "application/json");
    if (down) {
      response.statusCode = 400;
      response.end(JSON.stringify({ error: { message: "bad key", type: "invalid_request_error" } }));
      return;
    }
    const call = { name: "record_score_match", arguments: JSON.stringify(answer(question)) };
    const message = { role: "assistant", content: null, tool_calls: [{ id: "c", type: "function", function: call }] };
    const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
    response.end(
      JSON.stringify({
        id: "x",
        object: "chat.completion",
        created: 0,
        model: question.model,
        choices: [{ index: 0, message, finish_reason: "tool_calls" }],
        usage,
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});
afterAll(() => new Promise((resolve) => server.close(resolve)));
beforeEach(() => {
  requests = [];
  down = false;
});

const judge = (options: Partial<ChatJudgeProviderOptions> = {}) =>
  resolveJudgeProvider(
    OpenAIProvider({ model: "m1", baseUrl, apiKey: "k", supportsImages: true, ...options } as ChatJudgeProviderOptions),
  );
type Judge = ReturnType<typeof judge>;
const settings = (value: Judge, pi?: JudgeSettings["pi"]): JudgeSettings => ({
  config: judgeConfigIdentity(value),
  pi,
});

interface GradeOptions {
  readonly judge?: Judge;
  readonly secret?: string;
  readonly prior?: PriorJudgeResults;
}
/** Grades the way an execution does. */
async function grade(author: Author, options: GradeOptions = {}): Promise<readonly SealedAssertionEntry[]> {
  const redact = options.secret === undefined ? undefined : createSensitiveTextRedactor(new Set([options.secret]));
  const runtime = createAssertionsRuntime({
    evaluationKind: "score",
    executeStop: (effect) => Effect.runPromise(effect),
    judge: options.judge ?? judge(),
    signal: undefined,
    judgeUsage: undefined,
    redactEvidenceText: redact,
    priorJudgeResults: options.prior,
  });
  await author(runtime.t, runtime as Runtime);
  return (await Effect.runPromise(runtime.seal())).entries;
}

/** The view of a grading that its Record gives back. */
function sealedEntry(entry: SealedAssertionEntry): SealedJudgeEntry | undefined {
  if (entry.criterion.kind !== "managed-score-measurement") return undefined;
  const imageBytes = entry.evidence.flatMap((item) =>
    item.kind === "judge-image" ? [new Uint8Array(readJudgeImage(item.image).body)] : [],
  );
  const images = imageBytes.map((bytes, evidenceIndex) => ({
    evidenceIndex,
    mediaType: "image/png" as const,
    bytes,
  }));
  const read = readScoreMatchAudit(JSON.parse(fullAssertionContentOf(entry.evidence.at(-1)!)!), undefined, images);
  return {
    condition: entry.policy.condition,
    contribution: entry.result.score,
    control: entry.control,
    coverage: entry.coverage,
    limitations: entry.limitations,
    receipt: entry.result.receipt,
    judge: {
      kind: "ordinary",
      name: entry.criterion.name,
      audit: read.state === "available" ? read.audit : undefined,
      imageBytes,
    },
  };
}

function plan(entries: readonly SealedAssertionEntry[], options: { before?: Judge; now?: Judge; mode?: "auto" | "fresh-judge" } = {}) {
  const now = options.now ?? judge();
  return planJudgeOnly({
    entries: entries.map(sealedEntry),
    mode: options.mode ?? "auto",
    previous: settings(options.before ?? judge()),
    current: settings(now),
    judge: now,
  });
}

async function regrade(entries: readonly SealedAssertionEntry[], options: Parameters<typeof plan>[1] = {}) {
  const ready = plan(entries, options);
  if (ready.state !== "ready") throw new Error(`not ready: ${JSON.stringify(ready)}`);
  requests = [];
  const results = await Effect.runPromise(
    evaluateJudgeOnly({
      plan: ready,
      evaluationKind: "score",
      judge: options.now ?? judge(),
      signal: undefined,
      judgeUsage: undefined,
    }),
  );
  return {
    entries: entries.map((entry, index) => {
      const { evaluatorFailure: _old, ...kept } = entry;
      return results.has(index) ? { ...kept, ...results.get(index) } : entry;
    }),
    evaluated: [...results.keys()],
    calls: requests.length,
    atMostCalls: ready.atMostCalls,
  };
}

/** Everything a reader of the grading can see, with evidence in full. */
const visible = (entries: readonly SealedAssertionEntry[]) =>
  entries.map(({ subject, evidence, ...entry }) => ({
    ...entry,
    subject: fullAssertionContentOf(subject) ?? subject,
    evidence: evidence.map((item) =>
      item.kind === "judge-image" ? readJudgeImage(item.image) : (fullAssertionContentOf(item) ?? item),
    ),
  }));

const png = (last: number) => {
  const body = Uint8Array.from([
    ...[137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0],
    ...[31, 21, 196, 137, last],
  ]);
  return judgeImage({ body, mediaType: "image/png", label: `image ${last}` });
};
const conversation = (size: number) => ({
  talk: projectConversation([
    [
      {
        partial: [],
        reply: "done",
        events: [
          { type: "message", role: "user", text: "go" },
          { type: "operation.finished", operationId: "o", status: "completed", output: "x".repeat(size) },
          { type: "message", role: "assistant", text: "done" },
        ] as never,
      },
    ],
  ]),
  "a/b~c": "author text",
});

const evidenceJudge: Author = (t) => {
  bindAssertionContext(t.check, () => ({ rows: ["a", "b"] }));
  const rows = defineMaterialMatch<{ rows: readonly string[] }, string>({
    name: "rows",
    read: (ctx) => ({ state: "complete", items: ctx.rows.map((value, index) => ({ id: `r${index}`, value })) }),
    match: satisfies("any row", () => true),
  });
  // biome-ignore lint/suspicious/noExplicitAny: the internal entry point returns an untyped handle.
  (registerMaterialQA(t.check, rows, "Is there a row?") as any).label("evidence").score(2);
};

const KINDS: Record<string, Author> = {
  "a rubric with anchors": (t) =>
    t
      .check({ q: "q" }, defineGrade("Check", { anchors: { 0: "bad", 0.4: "fair", 1: "good" } }))
      .gate(0.5)
      .score(3)
      .label("rubric"),
  "a long checklist": (t) =>
    t
      .check(
        "text",
        defineGrade([
          { point: "p0", weight: 1 },
          { point: "p1", weight: 2 },
          ...Array.from({ length: 38 }, (_, index) => ({ point: `p${index + 2}`, weight: index + 3 })),
        ]),
      )
      .score(1),
  "a yes or no question": (t) => t.check({ b: 1, a: [null, true] }, defineJudge("Is it fine?")).gate(1),
  "a diagnostic": (t) => t.check("x", defineJudge("Note this", { maxMaterialBytes: 200 })).recordOnly(),
  factuality: (t) => t.check({ input: "i", output: "o", expected: "e" }, factuality()).score(1),
  faithfulness: (t) => t.check({ input: "i", output: "o", context: ["c"] }, faithfulness({ maxCalls: 5 })).score(1),
  instructions: (t) =>
    t.check({ output: "o", instructions: Array.from({ length: 33 }, (_, i) => `do ${i}`) }, instructionFollowing()),
  preference: (t) => t.check({ instructions: "i", output: "o", reference: "r" }, pairwisePreference()).gate(0.5),
  images: (t) => {
    const same = png(1);
    // The marker text must stay text even though it looks like an image reference.
    t.check({ before: same, "x/y": [same, png(2)], text: "niceeval-image:image-0" }, defineJudge("Same?")).score(1);
  },
  "one bare image": (t) => t.check(png(3), defineJudge("Is it blue?")).score(1),
  "a conversation": (t) => t.check(conversation(50), defineJudge("Polite?")).score(1),
  "selected evidence": evidenceJudge,
};

// @feature docs/feature/replayable-grading/README.md#regrade-no-agent
describe("asking the Judge again gives the grading that a working Judge would have given", () => {
  for (const [name, author] of Object.entries(KINDS)) {
    test(name, async () => {
      down = true;
      const failed = await grade(author);
      expect(failed.map((entry) => entry.result.state)).not.toContain("matched");
      down = false;
      requests = [];
      const expected = await grade(author);
      const asked = requests;
      const result = await regrade(failed);
      expect(visible(result.entries)).toEqual(visible(expected));
      expect(requests).toEqual(asked);
      expect(result.calls).toBeLessThanOrEqual(result.atMostCalls!);

      const missingKey = await grade(author, { judge: judge({ apiKey: undefined, apiKeyEnv: "NICEEVAL_TEST_NO_KEY" }) });
      expect(visible((await regrade(missingKey)).entries)).toEqual(visible(expected));

      const now = judge({ model: "m2" });
      const other = await grade(author, { judge: now });
      expect(visible((await regrade(expected, { now })).entries)).toEqual(visible(other));
    });
  }

  test("a conversation is trimmed to fit a smaller model, and nothing else is", async () => {
    const author: Author = (t) => {
      t.check(conversation(60_000), defineJudge("Polite?")).score(1);
      t.check({ kind: "conversation-material", records: [{ kind: "tool-result", output: "y".repeat(60_000) }], omissions: [] }, defineJudge("Polite?"));
    };
    const now = judge({ model: "small", contextWindow: 12_000 });
    const expected = await grade(author, { judge: now });
    expect(expected.map((entry) => entry.observed)).toMatchObject([{ state: "available" }, { state: "unavailable" }]);
    expect(visible((await regrade(await grade(author), { now })).entries)).toEqual(visible(expected));
  });
});

const three: Author = (t) => {
  t.check("a", defineJudge("A?")).score(1);
  t.check("b", defineGrade("B?")).gate(0.1);
  t.check("c", defineJudge("C?"));
};

// @feature docs/feature/replayable-grading/README.md#regrade-no-agent
describe("only the results that are missing or out of date are asked for", () => {
  test("a failed Judge is asked again and the others are copied", async () => {
    const good = await grade(three);
    down = true;
    const bad = await grade(three);
    down = false;
    const result = await regrade([good[0]!, bad[1]!, good[2]!]);
    expect(result).toMatchObject({ evaluated: [1], calls: 1, atMostCalls: 1 });
    expect(visible(result.entries)).toEqual(visible(good));
  });

  test("credentials, timeouts and header values do not make a result out of date", async () => {
    const before = judge({ headers: { "x-team": "one" }, headersEnv: { "x-key": "KEY" } });
    const now = judge({
      apiKey: "other",
      timeoutMs: 1_000,
      headers: { "x-team": "two" },
      headersEnv: { "x-key": "KEY" },
    });
    expect(await regrade(await grade(three), { before, now })).toMatchObject({ evaluated: [], calls: 0, atMostCalls: 0 });
  });

  test("anything that can change the answer asks every Judge", async () => {
    const good = await grade(three);
    for (const now of [
      judge({ model: "m2" }),
      judge({ baseUrl: baseUrl.replace("127.0.0.1", "localhost") }),
      judge({ maxOutputTokens: 77 }),
      judge({ contextWindow: 90_000 }),
      judge({ headers: { "x-route": "a" } }),
      judge({ headersEnv: { "x-route": "ROUTE" } }),
    ])
      expect(plan(good, { now })).toMatchObject({ state: "ready", atMostCalls: 3 });
    expect(
      plan(good, { before: judge({ headersEnv: { h: "ONE" } }), now: judge({ headersEnv: { h: "TWO" } }) }),
    ).toMatchObject({ atMostCalls: 3 });
    expect(plan(good, { mode: "fresh-judge" })).toMatchObject({
      state: "ready",
      atMostCalls: 3,
      unboundedEntries: [],
    });
  });

  test("faithfulness without maxCalls has no bound, and the plan names that entry", async () => {
    const author: Author = (t) => {
      t.check("a", defineJudge("A?"));
      t.check({ input: "i", output: "o", context: "c" }, faithfulness());
    };
    down = true;
    const failed = await grade(author);
    expect(plan(failed)).toMatchObject({ state: "ready", atMostCalls: null, unboundedEntries: [1] });
  });
});

const custom: (rubric: string) => Author = (rubric) => (t) =>
  t
    .check(
      { a: 1 },
      defineScoreMatch({
        name: "mine",
        version: "1",
        config: {},
        llm: {},
        score: (material, ctx) =>
          Effect.gen(function* () {
            const anchors = [
              { measurement: 0, description: "no" },
              { measurement: 1, description: "yes" },
            ];
            const first = yield* ctx.llm.score({ rubric: "first", anchors, material: material as never });
            const second = yield* ctx.llm.score({ rubric, anchors, material: material as never });
            return { state: "measured" as const, measurement: (first.measurement + second.measurement) / 2 };
          }),
      }),
    )
    .score(1);

// @feature docs/feature/replayable-grading/README.md#regrade-no-agent
describe("entries whose new result needs the source go to replay", () => {
  test("the author waited for the result", async () => {
    const author: Author = async (t) => {
      await t.check("a", defineGrade("A?")).require(0);
    };
    const good = await grade(author);
    expect(plan(good)).toMatchObject({ state: "ready", atMostCalls: 0 });
    expect(plan(good, { mode: "fresh-judge" })).toEqual({ state: "replay", entries: [{ index: 0, reason: "awaited" }] });
  });

  test("the author wrote the scoring callback, even under the name of a built-in one", async () => {
    const good = await grade(custom("second"));
    expect(plan(good)).toMatchObject({ state: "ready", atMostCalls: 0 });
    expect(plan(good, { mode: "fresh-judge" })).toMatchObject({ entries: [{ reason: "author-callback" }] });
    const lookalike = await grade((t) =>
      t.check(
        "a",
        defineScoreMatch({
          name: "binary-judge",
          version: "1",
          config: { rubric: "A?" },
          llm: {},
          score: () => Effect.succeed(0.5),
        }),
      ),
    );
    expect(plan(lookalike, { mode: "fresh-judge" })).toMatchObject({ entries: [{ reason: "author-callback" }] });
  });

  test("the material or the rubric was redacted, but not when only the answer was", async () => {
    const secret = "hunter22";
    const fresh = { mode: "fresh-judge" as const };
    for (const author of [
      ((t) => t.check(`say ${secret}`, defineJudge("A?"))) as Author,
      ((t) => t.check("a", defineJudge(`Does it say ${secret}?`))) as Author,
    ]) {
      const good = await grade(author, { secret });
      expect(plan(good)).toEqual({ state: "replay", entries: [{ index: 0, reason: "redacted" }] });
      expect(plan(good, fresh)).toEqual({ state: "replay", entries: [{ index: 0, reason: "redacted" }] });
    }
    expect(plan(await grade((t) => t.check("a", defineJudge("A?")), { secret }), fresh)).toMatchObject({ state: "ready" });
  });

  test("an Agent Judge result can only be copied, because asking again needs its Sandbox", async () => {
    const pi = { piCodingAgent: "1", piAi: "1" };
    const { agentJudgeBehavior } = await import("../../packages/niceeval/src/assertions/agent-judge-gateway.ts");
    const step = (
      state: "measured" | "interrupted",
      options: { now?: Judge; pi?: typeof pi; mode?: "fresh-judge"; behavior?: object } = {},
    ) =>
      planJudgeOnly({
        entries: [
          {
            condition: { kind: "record-only" },
            contribution: { state: "not-scored" },
            control: { state: "available", value: "none" },
            coverage: { state: "complete" },
            limitations: [],
            receipt: undefined,
            judge: {
              kind: "agent",
              audit: { result: state === "measured" ? { state, value: 1 } : { state } } as never,
              definition: { config: JSON.stringify({ ...agentJudgeBehavior(judge()), ...options.behavior }) } as never,
            },
          },
        ],
        mode: options.mode ?? "auto",
        previous: settings(judge(), pi),
        current: settings(options.now ?? judge(), options.pi ?? pi),
        judge: options.now ?? judge(),
      });
    expect(step("measured")).toMatchObject({ state: "ready", steps: [{ kind: "copy" }] });
    const blocked = { state: "sandbox-required", entries: [0] };
    expect(step("interrupted")).toEqual(blocked);
    expect(step("measured", { now: judge({ model: "m2" }) })).toEqual(blocked);
    expect(step("measured", { pi: { ...pi, piAi: "2" } })).toEqual(blocked);
    expect(step("measured", { mode: "fresh-judge" })).toEqual(blocked);
    expect(step("measured", { behavior: { content: "older" } })).toEqual(blocked);
  });
});

const prior = (entries: readonly SealedAssertionEntry[]) =>
  createPriorJudgeResults(
    entries.flatMap((entry) => {
      const sealed = sealedEntry(entry);
      return sealed?.judge.kind === "ordinary" && sealed.judge.audit !== undefined
        ? [{ gradingId: "g1", name: sealed.judge.name, audit: sealed.judge.audit }]
        : [];
    }),
  );

// @feature docs/feature/replayable-grading/README.md#regrade-no-agent
describe("a grading that runs the Eval again repeats the Judge results that still answer its questions", () => {
  for (const [name, author] of Object.entries(KINDS))
    test(name, async () => {
      const good = await grade(author);
      requests = [];
      const again = await grade(author, { prior: prior(good) });
      expect(requests).toEqual([]);
      const measured = good.map((entry) => entry.observed.kind === "measurement" && entry.observed.state === "available");
      expect(again.map((entry) => entry.judgedIn)).toEqual(measured.map((complete) => (complete ? "g1" : undefined)));
      expect(visible(again).map(({ judgedIn: _from, ...entry }) => entry)).toEqual(visible(good));
    });

  test("a new threshold, weight, label or neighbour asks nothing; a new rubric or material asks once", async () => {
    const good = await grade(three);
    const ask = async (author: Author) => {
      requests = [];
      const entries = await grade(author, { prior: prior(good) });
      return { calls: requests.length, from: entries.map((entry) => entry.judgedIn) };
    };
    expect(
      await ask((t) => {
        t.check("c", defineJudge("C?")).gate(1).label("new");
        t.check(1, satisfies("one", () => true));
        t.check("a", defineJudge("A?")).score(9);
      }),
    ).toEqual({ calls: 0, from: ["g1", undefined, "g1"] });
    expect(await ask((t) => t.check("a", defineJudge("A!")))).toEqual({ calls: 1, from: [undefined] });
    expect(await ask((t) => t.check("A", defineJudge("A?")))).toEqual({ calls: 1, from: [undefined] });
    expect(await ask((t) => t.check("a", defineGrade("A?")))).toEqual({ calls: 1, from: [undefined] });
  });

  test("a scoring callback runs again, so an edit without a new version cannot keep an old score", async () => {
    const good = await grade(custom("second"));
    requests = [];
    const edited = await grade(custom("edited"), { prior: prior(good) });
    expect(requests).toHaveLength(1);
    expect(edited[0]!.judgedIn).toBeUndefined();
    expect(visible(edited)).toEqual(visible(await grade(custom("edited"))));
  });

  test("entries that ask the same question keep their own answers, and one more entry asks for its own", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(fc.double({ min: 0, max: 1, noNaN: true }), { maxLength: 4 }), async (values) => {
        const [one] = await grade((t) => t.check("a", defineGrade("A?")));
        const audit = (sealedEntry(one!)!.judge as { audit: Parameters<typeof createPriorJudgeResults>[0][0]["audit"] })
          .audit;
        if (audit.kind !== "chat") throw new Error("expected a chat audit");
        const call = audit.calls[0]!;
        const results = values.map((measurement) => ({
          gradingId: "g1",
          name: "rubric-judge",
          audit: {
            ...audit,
            calls: [
              { ...call, result: { state: "completed", output: JSON.stringify({ measurement, rationale: "r" }) } },
            ],
          } as ScoreMatchAuditAny,
        }));
        requests = [];
        const entries = await grade(
          (t) => {
            for (let index = 0; index <= values.length; index++) t.check("a", defineGrade("A?"));
          },
          { prior: createPriorJudgeResults(results) },
        );
        expect(entries.slice(0, -1).map((entry) => (entry.observed as { value: number }).value)).toEqual(values);
        expect(requests).toHaveLength(1);
      }),
      { numRuns: 20 },
    );
  });

  test("failed and redacted results are never repeated", async () => {
    down = true;
    const failed = await grade(three);
    down = false;
    const secret = "hunter22";
    const redacted = await grade((t) => t.check(`say ${secret}`, defineJudge("A?")), { secret });
    requests = [];
    await grade(three, { prior: prior(failed) });
    expect(requests).toHaveLength(3);
    await grade((t) => t.check("say <redacted>", defineJudge("A?")), { prior: prior(redacted) });
    expect(requests).toHaveLength(4);
  });
});
