import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Effect, type Layer, Result, type Scope, Stream } from "effect";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { SealedAttemptAssertions } from "../../packages/niceeval/src/assertions/api.ts";
import { createPriorJudgeResults } from "../../packages/niceeval/src/assertions/prior-judge-results.ts";
import { readScoreMatchAudit, type ScoreMatchAuditAny } from "../../packages/niceeval/src/assertions/score-match-audit.ts";
import { encodeSealedAssertionEntry } from "../../packages/niceeval/src/assertions/record/attachment.ts";
import { prepareRuns } from "../../packages/niceeval/src/experiment/host/operations.ts";
import { foldRecordedAttemptVerdict } from "../../packages/niceeval/src/eval/record/verdict.ts";
import { makeRecordRoot, NodeRecordLive, recordHost } from "../../packages/niceeval/src/record/index.ts";
import { NiceEvalRecordAttachments } from "../../packages/niceeval/src/record/family/current.ts";
import type { RecordReadSession } from "../../packages/niceeval/src/record/host/index.ts";
import type { ReadableAttempt } from "../../packages/niceeval/src/record/host/types.ts";
import { resolveJudge } from "../../packages/niceeval/src/runner/judge-config.ts";
import { regradeByReplay } from "../../packages/niceeval/src/runner/regrade/replay-attempt.ts";
import {
  createJudgeProject,
  HOST_SANDBOX_SOURCE,
  OpenAIProvider,
  planAndRunExperiment,
  startModelEmulator,
} from "./fixtures/judge-harness/harness.ts";

const user = (instructions: string, timeoutMs = 60_000, maxReplies = 3) =>
  `const turn = await t.send("ask", { user: { instructions: "${instructions}", timeoutMs: ${timeoutMs} }, maxReplies: ${maxReplies} });
   t.check(turn.reply, equals("I heard blue"));`;
const GO = `const turn = await t.send("go"); t.check(turn.reply, equals("did go"));`;
const EVAL_LIMITS = `import { limits } from "../eval-limits.ts";`;
const AGENT_LIMITS = `import { limits } from "../agent-limits.ts";`;

/** Fields read the host while the module loads, `test(t)` uses only fixed values, and nothing calls `now`. */
const HOST_FIELDS = `
  import { createHash } from "node:crypto";
  import { hostname } from "node:os";
  import { sandboxLayer, shell } from "niceeval/sandbox";
  const place = process.env.HOME ?? hostname();
  const describePlace = () => ({ place, at: new Date(0).toISOString() });
  const now = () => Date.now();
  const LEVELS = { 0: "none", 1: "one", 2: "two", "did go": "went" };
  const START = Date.parse("2026-01-01T00:00:00+08:00");`;
const hostFields = (before = `shell({ id: "place", command: "true", env: { PLACE: place } })`) =>
  `metadata: describePlace(), tags: [typeof place], sandbox: sandboxLayer().before(${before}),`;

interface EvalSource {
  /** Statements of `test(t)`. */
  readonly body: string;
  readonly head?: string;
  readonly fields?: string;
  /** Runs with the Agent that has no Sandbox. */
  readonly direct?: true;
}

/** Replayed without a change. */
const UNCHANGED = {
  conversation: {
    body: `
      const first = await t.send("write a.txt");
      const other = await t.newSession().send("write b.txt");
      const printed = await t.sandbox.runShell("printf out; printf err >&2; exit 3", { env: { MODE: "one" }, allowNonZero: true });
      await t.sandbox.writeText("c.txt", "from the author");
      const bytes = await t.sandbox.readBytes("c.txt");
      t.check([first.reply, other.reply, printed.stdout, printed.stderr, printed.exitCode], equals(["did write a.txt", "did write b.txt", "out", "err", 3]));
      t.check([await t.sandbox.readText("c.txt"), await t.sandbox.pathExists("none"), bytes.length, bytes.slice(0, 2).join()], equals(["from the author", false, 15, "102,114"]));
      t.check(t.sandbox.workdir.length > 0, equals(true));
      t.check(t.events.length, equals(4));
      t.check(first.usage.inputTokens, equals(7));
      t.calledTool("lookup");
      t.sandbox.fileChanged("a.txt");
      t.sandbox.fileChanged("c.txt");
      t.log("shown once");`,
  },
  clock: {
    body: `const start = t.elapsedMs; await t.send("go"); const end = t.elapsedMs;
      t.check([start, end], equals([-1, -1])); t.check(end > start, equals(true));`,
  },
  failedTurn: { body: `const turn = await t.send("fail", { allowFailed: true }); t.check(turn.status, equals("failed"));` },
  commandError: {
    body: `await t.send("go");
      try { await t.sandbox.runCommand("sh", ["-c", "printf no; exit 4"]); }
      catch (error) { t.check([error.name, error.message], equals("shown in the result")); }`,
  },
  missingFiles: {
    body: `await t.send("go"); const seen = [];
      for (const read of [() => t.sandbox.readText("none.txt"), () => t.sandbox.readBytes("none.txt")])
        try { await read(); } catch (error) { seen.push(error.name, error.code ?? "no code"); }
      t.check(seen, equals("shown in the result"));`,
  },
  secretEnvironment: {
    body: `${GO} const { stdout } = await t.sandbox.runShell("printf done", { env: { API_KEY: "secret-value" }, sensitiveValues: ["secret-value"] });
      t.check(stdout, equals("done"));`,
  },
  stops: { body: `${GO} await t.require(turn.reply, equals("something else")); await t.send("never sent");` },
  notAwaited: { body: `${GO} void t.require(turn.reply, equals("something else"));` },
  sendNotAwaited: { body: `t.check(1, equals(1)); void t.send("write a.txt");` },
  failedSendNotAwaited: { body: `t.check(1, equals(1)); void t.send("fail");` },
  sendAwaitedLater: { body: `const sent = t.send("go"); await null; const turn = await sent; t.check(turn.reply, equals("did go"));` },
  parallel: {
    body: `await t.sandbox.writeText("slow.txt", "s"); await t.sandbox.writeText("fast.txt", "f");
      const order = [];
      await Promise.all(["slow.txt", "fast.txt"].map(async (path) => { await t.sandbox.readText(path); order.push(path); }));
      t.check(order, equals(["fast.txt", "slow.txt"]));`,
  },
  simulated: { body: user("You like blue") },
  retried: { body: `const turn = await t.send("flaky"); t.check(turn.reply, equals("did flaky")); t.calledTool("lookup");` },
  retryHistory: { body: `await t.send("flaky"); t.judge("Polite?", { evidence: "history" }).gate(1);` },
  direct: { direct: true, body: `${GO} t.calledTool("lookup"); t.check(turn.usage.inputTokens, equals(7));` },
  judged: { body: `${GO} turn.judge("Polite?").gate(1); t.check(await turn.judge("Short?").require(1), equals(1));` },
} satisfies Record<string, EvalSource>;

/** Executed, then changed in `REGRADED` and `BLOCKED`. */
const CHANGED = {
  go: { body: GO },
  twoMessages: { body: `${GO} await t.send("more");` },
  skips: { body: `t.note("size", 3); await t.send("write a.txt"); t.skip("not today");` },
  commands: {
    body: `${GO} await t.sandbox.pathExists("a"); await t.sandbox.pathExists("b");
      await t.sandbox.writeText("check.sh", "exit 0"); await t.sandbox.runShell("printf 42");`,
  },
  uploads: { body: `${GO} await t.sandbox.uploadFile("../upload.txt", "upload.txt");` },
  readsFirst: { body: `await t.sandbox.pathExists("a"); ${GO}` },
  readsClock: { body: `${GO} t.elapsedMs; t.elapsedMs;` },
  stopsEarly: { body: `${GO} await t.require(1, equals(2)); await t.send("more");` },
  fetches: { body: `await fetch("data:,seed"); ${GO}` },
  shares: { head: AGENT_LIMITS, body: `limits.maxCalls = 1; ${GO}` },
  collectsAccess: { fields: `workspaceAccess: { collection: "best-effort" },`, body: GO },
  agentJudge: {
    body: `${GO} defineJudgeAgent({ timeoutMs: 10_000 })(t, { context: { fact: "supplied" } }).judge("Inspect").gate(1);`,
  },
  checksDuringTurn: { body: `void t.send("go"); t.check(1, equals(1));` },
  hostFields: { head: HOST_FIELDS, fields: hostFields(), body: GO },
  hostHook: { head: HOST_FIELDS, fields: hostFields("async () => {}"), body: GO },
  lowersLimit: { head: EVAL_LIMITS, body: `limits.maxCalls = 1; await t.send("release");` },
  readsLimit: { head: EVAL_LIMITS, body: `await t.send("wait for release"); t.check(limits.maxCalls, equals(5));` },
} satisfies Record<string, EvalSource>;


interface Change {
  readonly of: keyof typeof UNCHANGED | keyof typeof CHANGED | `generated-${number}`;
  /** Absent when the source stays and something else changes. */
  readonly body?: string;
  /** Imports and constants of the changed source. */
  readonly head?: string;
}
const commands = (script: string, command: string, checks = "") =>
  `${GO} await t.sandbox.pathExists("a"); await t.sandbox.writeText("check.sh", "${script}");
   const { stdout } = await t.sandbox.runShell(${command}); ${checks}`;

/** The current source must grade like a new execution of it. */
const REGRADED: Readonly<Record<string, Change & { readonly body: string }>> = {
  criterion: { of: "go", body: GO.replace("did go", "did nothing") },
  hostFields: {
    of: "hostFields",
    head: HOST_FIELDS,
    body: `${GO} t.check([LEVELS[turn.reply], START, createHash("sha256").update(turn.reply).digest("hex").length], equals(["went", 1767196800000, 64]));`,
  },
  addedChecks: {
    of: "commands",
    body: commands("exit 0", `"printf 42"`, `t.check(stdout, equals("42")).label("answer"); t.calledTool("lookup"); t.sandbox.fileChanged("missing.txt");`),
  },
  fewerReads: {
    of: "commands",
    body: commands("exit 0", `"printf 42"`).replace(
      `await t.sandbox.pathExists("a");`,
      `t.check([await t.sandbox.pathExists("b"), await t.sandbox.pathExists("b")], equals([false, true]));`,
    ),
  },
  rubric: { of: "judged", body: `${GO} turn.judge("Kind?").gate(1);` },
  maxReplies: { of: "simulated", body: `${user("You like blue", 60_000, 2)} t.check(1, equals(2));` },
  noLongerSkipped: { of: "skips", body: `await t.send("write a.txt"); t.sandbox.fileChanged("a.txt"); t.sandbox.fileChanged("b.txt");` },
};

/** The recorded execution says nothing certain about the current source. */
const BLOCKED: Readonly<Record<string, Change & { readonly judge?: string; readonly code: string }>> = {
  message: { of: "go", body: GO.replace('send("go")', 'send("go on")'), code: "interaction-changed" },
  moreMessages: { of: "go", body: `${GO} await t.send("more");`, code: "interaction-unrecorded" },
  fewerMessages: { of: "twoMessages", body: GO, code: "interaction-missing" },
  commandEnvironment: {
    of: "commands",
    body: commands("exit 0", `"printf 42", { env: { MODE: "x" } }`),
    code: "interaction-changed",
  },
  hiddenScript: { of: "commands", body: commands("exit 1", `"printf 42"`), code: "interaction-changed" },
  commandOrder: {
    of: "commands",
    body: `${GO} await t.sandbox.runShell("printf 42"); await t.sandbox.writeText("check.sh", "exit 0");`,
    code: "interaction-changed",
  },
  uploadedFile: { of: "uploads", code: "interaction-changed" },
  newRead: { of: "go", body: `${GO} await t.sandbox.readText("a.txt");`, code: "interaction-unrecorded" },
  caughtNewRead: {
    of: "go",
    body: `${GO} try { await t.sandbox.readText("a.txt"); } catch {} t.check(1, equals(1));`,
    code: "interaction-unrecorded",
  },
  movedRead: { of: "readsFirst", body: `${GO} await t.sandbox.pathExists("a");`, code: "interaction-unrecorded" },
  moreClock: { of: "readsClock", body: `${GO} t.elapsedMs; t.elapsedMs; t.elapsedMs;`, code: "interaction-unrecorded" },
  lessClock: { of: "readsClock", body: `${GO} t.elapsedMs;`, code: "interaction-missing" },
  persona: { of: "simulated", body: user("You like red"), code: "interaction-changed" },
  userTimeBudget: { of: "simulated", body: user("You like blue", 50_000), code: "interaction-changed" },
  userModel: { of: "simulated", judge: "another-model", code: "interaction-changed" },
  stopLifted: {
    of: "stopsEarly",
    body: `${GO} await t.require(1, equals(1)); await t.send("more");`,
    code: "interaction-unrecorded",
  },
  stopAdded: {
    of: "twoMessages",
    body: `${GO} await t.require(1, equals(2)); await t.send("more");`,
    code: "interaction-missing",
  },
  checksDuringTurn: { of: "checksDuringTurn", code: "interaction-overlapped" },
  usedToFetch: { of: "fetches", body: GO, code: "source-not-closed" },
  usedToShareState: { of: "shares", body: GO, code: "state-shared-with-agent" },
  // The other Eval ran in the same process and lowered the limit, so the original grading is not this Eval's own.
  sharedWithAnotherEval: { of: "readsLimit", code: "source-not-closed" },
  readsTime: { of: "go", body: `${GO} t.check(Date.now() > 0, equals(true));`, code: "source-not-closed" },
  usesHostField: { of: "hostFields", head: HOST_FIELDS, body: `${GO} t.check(place, equals("/home"));`, code: "source-not-closed" },
  callsHostClock: { of: "hostFields", head: HOST_FIELDS, body: `${GO} t.check(now() > 0, equals(true));`, code: "source-not-closed" },
  // What the function reads when it runs is in no identity, so no field of this Eval may read the host.
  hostHook: { of: "hostHook", head: HOST_FIELDS, body: `${GO} t.check(1, equals(1));`, code: "source-not-closed" },
  throws: { of: "go", body: `${GO} null.missing;`, code: "replay-failed" },
  unusedCheck: { of: "go", body: `${GO} turn.grade("How polite?");`, code: "replay-failed" },
  background: { of: "go", body: `${GO} await t.sandbox.startShell("true");`, code: "interaction-not-replayable" },
  waitsWhileReading: {
    of: "readsFirst",
    body: `await Promise.all([t.sandbox.pathExists("a"), t.require(1, equals(1))]); ${GO}`,
    code: "interaction-overlapped",
  },
  readsWhileWaiting: {
    of: "readsFirst",
    body: `await Promise.all([t.require(1, equals(1)), t.sandbox.pathExists("a")]); ${GO}`,
    code: "interaction-overlapped",
  },
  access: { of: "collectsAccess", body: `${GO} t.sandbox.didNotAccessWorkspace({ path: { kind: "exact", path: "secret.txt" }, actions: ["read"] });`, code: "recording-incomplete" },
  agentJudge: { of: "agentJudge", code: "sandbox-required" },
};

const evalFile = (name: string, { body, head = "", fields = "" }: EvalSource) => `
  import { defineEval } from "niceeval";
  import { defineJudgeAgent, equals } from "niceeval/expect";
  ${head}
  export default defineEval({ ${fields} async test(t) { t.check(1, equals(1)).label("${name}"); ${body} } });
`;
const experiment = (evals: readonly string[], direct = false) => `
  import { defineExperiment } from "niceeval";
  import { agent, direct } from "../agent.ts";
  import sandbox from "../sandbox.ts";
  export default defineExperiment({
    ${direct ? "adapter: direct" : "adapter: agent, sandbox"}, attempts: 1, evals: ${JSON.stringify(evals)},
  });
`;

const act = (code: string) => ({ kind: "act" as const, code: `seen.push(${code});` });
const check = (code: string) => ({ kind: "check" as const, code });
/** Later steps depend on earlier ones through `seen`, `require` and an early return. */
const Step = fc.oneof(
  fc.constantFrom("go", "fail", "write f.txt").map((text) => act(`(await t.send("${text}", { allowFailed: true })).reply`)),
  fc.constantFrom(
    `(await t.newSession().send("go")).reply`,
    `(await t.sandbox.runShell("cat f.txt", { allowNonZero: true })).exitCode`,
    `await t.sandbox.writeText("f.txt", "by the author")`,
    `await t.sandbox.pathExists("f.txt")`,
    `...(await Promise.all([t.sandbox.pathExists("f.txt"), t.sandbox.pathExists("g.txt")]))`,
  ).map(act),
  fc.nat(3).map((size) => check(`t.check(seen.length, equals(${size}));`)),
  fc.constantFrom("did go", "0", "true").map((last) => check(`t.check(String(seen.at(-1)), equals("${last}"));`)),
  fc.constantFrom(`t.sandbox.fileChanged("f.txt");`, `t.calledTool("lookup");`).map(check),
  fc.nat(3).map((size) => ({ kind: "stop" as const, code: `await t.require(seen.length > ${size}, equals(true));` })),
  fc.nat(3).map((size) => ({ kind: "stop" as const, code: `if (seen.length > ${size}) return;` })),
);
/** Values that do not depend on the host, computed from what the steps before gave. */
const Computed = fc
  .constantFrom(
    `createHash("sha256").update(String(seen.at(-1))).digest("hex")`,
    `LEVELS[seen.at(-1)] ?? "unknown"`,
    `LEVELS[seen.length] ?? "many"`,
    `START + seen.length`,
    `Date.parse("2026-01-01") - START`,
  )
  .map((code) => ({ kind: "act" as const, code: `seen.push(${code}); t.check(seen.at(-1), equals("went"));` }));
const AnyStep = fc.oneof({ weight: 3, arbitrary: Step }, { weight: 1, arbitrary: Computed });
const Generated = fc.record({
  steps: fc.array(AnyStep, { minLength: 3, maxLength: 7 }),
  at: fc.nat(6),
  /** Undefined removes the step. */
  step: fc.option(AnyStep, { nil: undefined }),
  removed: fc.nat(1),
});
const generatedBody = (steps: readonly { readonly code: string }[]) =>
  `const seen = [];\n${steps.map(({ code }) => code).join("\n")}`;
const GENERATED = Object.fromEntries(
  fc
    .sample(Generated, { numRuns: Number(process.env.NICEEVAL_PROPERTY_RUNS ?? 6), seed: 20261224 })
    .map(({ steps, at, step, removed }, index) => {
      const position = at % steps.length;
      const after = steps.toSpliced(position, removed, ...(step === undefined ? [] : [step]));
      const edited = [...steps.slice(position, position + removed), ...(step === undefined ? [] : [step])];
      return [
        `generated-${index}`,
        {
          head: HOST_FIELDS,
          fields: hostFields(),
          body: generatedBody(steps),
          after: generatedBody(after),
          onlyChecks: edited.every(({ kind }) => kind === "check"),
        },
      ];
    }),
);

const EXECUTED: Readonly<Record<string, EvalSource>> = { ...UNCHANGED, ...CHANGED, ...GENERATED };
/** Executed again as new Evals, to know how the changed source grades. */
const RERUN: Readonly<Record<string, Change & { readonly body: string }>> = {
  ...REGRADED,
  ...Object.fromEntries(
    Object.entries(GENERATED).map(([name, { after }]) => [name, { of: name as `generated-${number}`, head: HOST_FIELDS, body: after }]),
  ),
};

interface GradedEntry {
  readonly criterion: { readonly value?: { readonly id: string; readonly data: { readonly name: string } } };
  readonly materials: { readonly evidence: readonly { readonly content?: string }[] };
}
interface Grading {
  readonly entries: readonly GradedEntry[];
  readonly verdict: string;
}

/** Drops what two executions never share: entity IDs, the Eval's name and the raw answers of the Judge. */
const comparable = ({ entries, verdict }: Grading) => ({
  verdict,
  entries: JSON.parse(
    JSON.stringify(entries.slice(1).map((entry) => (auditOf(entry) === undefined ? entry : withoutEvidence(entry))))
      .replaceAll(/\b([a-z]+)_[0-9a-z]{26}\b/gu, "$1")
      .replaceAll(/\[\\*"niceeval\.attempt-scope[^\]]*\]/gu, ""),
  ),
});
const withoutEvidence = (entry: GradedEntry) => ({ ...entry, materials: { ...entry.materials, evidence: [] } });
function auditOf({ criterion, materials }: GradedEntry): ScoreMatchAuditAny | undefined {
  if (criterion.value?.id !== "llm-measurement") return undefined;
  const read = readScoreMatchAudit(JSON.parse(materials.evidence.at(-1)!.content!), undefined, []);
  if (read.state !== "available") throw new Error(JSON.stringify(read));
  return read.audit;
}

describe("replaying recorded executions", () => {
  let server: Awaited<ReturnType<typeof startModelEmulator>>;
  let cwd: string;
  const runIds: Record<string, string> = {};
  const provider = (model: string) => OpenAIProvider({ model, baseUrl: server.baseUrl, apiKey: "fixture-key" });
  let executed: ReadonlyMap<string, Grading>;
  let rerun: ReadonlyMap<string, Grading>;
  const agentCalls = () => (globalThis as { regradeAgentCalls?: number }).regradeAgentCalls ?? 0;

  const read = <Value>(
    runId: string,
    use: (reader: RecordReadSession, attempt: ReadableAttempt) => Effect.Effect<Value | undefined, unknown, Scope.Scope | Layer.Success<typeof NodeRecordLive>>,
  ) =>
    Effect.gen(function* () {
      const root = makeRecordRoot(join(cwd, ".niceeval"));
      if (Result.isFailure(root)) throw new Error("Invalid fixture root");
      const reader = yield* recordHost.openRead({ root: root.success });
      const values = new Map<string, Value>();
      for (const ref of (yield* reader.selectRuns()).runRefs.filter((run) => run.runId === runId)) {
        const run = yield* reader.readRun(ref);
        if (run.state !== "available") throw new Error("Missing Run");
        for (const member of run.value.members) {
          if (member.attempt === undefined) continue;
          const attempt = yield* reader.readAttempt(member.attempt);
          if (attempt.state !== "available") throw new Error("Missing Attempt");
          const value = yield* use(reader, attempt.value);
          if (value !== undefined) values.set(attempt.value.document.evalId, value);
        }
      }
      return values;
    }).pipe(Effect.scoped, Effect.provide(NodeRecordLive), Effect.runPromise);

  /** What the store holds for every Eval of a Run. */
  const gradings = (runId: string) =>
    read(runId, (reader, attempt) =>
      Effect.gen(function* () {
        const stored = yield* reader.read(attempt.grading.owner, NiceEvalRecordAttachments.assertions);
        if (stored.state !== "available") throw new Error(`No assertions for ${attempt.document.evalId}`);
        const entries: GradedEntry[] = [];
        for (const { entryId: _, ...entry } of stored.value.entries) {
          const text = Effect.fnUntraced(function* (material: (typeof entry)["materials"]["source"]) {
            if (material.kind !== "content") return material;
            const bytes = yield* stored.content.bytes(material.content);
            return { ...material, content: Buffer.from(bytes).toString("utf8") };
          });
          const { source, evidence, ...rest } = entry.materials;
          entries.push({
            ...entry,
            materials: { ...rest, source: yield* text(source), evidence: yield* Effect.forEach(evidence, text) },
          } as GradedEntry);
        }
        const { outcome } = attempt.document;
        const { skip } = attempt.grading.document;
        return { entries, verdict: foldRecordedAttemptVerdict({ outcome, skip, assertions: stored.value }) };
      }),
    );

  /** What a replay would store. */
  async function grading({ entries, verdict }: SealedAttemptAssertions): Promise<Grading> {
    const text = async (material: ReturnType<typeof encodeSealedAssertionEntry>["materials"]["source"]) => {
      if (material.kind !== "content") return material;
      const { source, ...rest } = material;
      return { ...rest, content: Buffer.concat(await Effect.runPromise(Stream.runCollect(source))).toString("utf8") };
    };
    return {
      verdict: verdict.state,
      entries: await Promise.all(
        entries.map(async (sealed) => {
          const entry = encodeSealedAssertionEntry(sealed);
          const { source, evidence, ...rest } = entry.materials;
          const materials = { ...rest, source: await text(source), evidence: await Promise.all(evidence.map(text)) };
          return JSON.parse(JSON.stringify({ ...entry, materials }));
        }),
      ),
    };
  }

  /** Grades the published Attempt of an Eval with the source on disk, from modules loaded for this call. */
  async function replay({ of: evalId, body, head = "", judge: model = "judge-model" }: Change & { readonly judge?: string }, prior?: Grading) {
    const original = EXECUTED[evalId]!;
    const experimentId = original.direct === true ? "direct" : "all";
    const source = body === undefined ? original : { ...original, head, body };
    const evals = join(cwd, "evals");
    await mkdir(evals);
    await writeFile(join(evals, `${evalId}.eval.ts`), evalFile(evalId, source));
    const config = { maxConcurrency: 1, judgeProvider: provider(model) };
    const prepared = await Effect.runPromise(
      prepareRuns(
        { cwd, config, experimentSelector: experimentId, evalPatterns: [evalId] } as never,
        { allowEmptySelection: false, freshImport: true },
      ),
    );
    await rm(evals, { recursive: true });
    if (prepared.status !== "ready") throw new Error(JSON.stringify(prepared.problem));
    const run = prepared.runs[0]!;
    const evalDef = prepared.selected.evals.find(({ id }) => id === evalId)!;
    const calls = agentCalls();
    const results = await read(runIds[experimentId]!, (reader, attempt) =>
      attempt.document.evalId === evalId
        ? regradeByReplay(reader, attempt, {
            evalDef,
            run,
            agent: run.agent!,
            attempt: 0,
            projectRoot: cwd,
            judge: resolveJudge(run.judge, evalDef.judge, config.judgeProvider),
            priorJudgeResults:
              prior === undefined
                ? undefined
                : createPriorJudgeResults(
                    prior.entries.flatMap((entry) => {
                      const audit = auditOf(entry);
                      return audit === undefined ? [] : [{ gradingId: "ABC123", name: entry.criterion.value!.data.name, audit }];
                    }),
                  ),
            judgeUsage: undefined,
            pricing: undefined,
            signal: new AbortController().signal,
          })
        : Effect.succeed(undefined),
    );
    expect(agentCalls()).toBe(calls);
    return results.get(evalId)!;
  }
  const regraded = async (change: Change, prior?: Grading) => {
    const result = await replay(change, prior);
    if (result.state === "blocked") throw new Error(JSON.stringify(result.blocks));
    return grading(result.assertions);
  };

  beforeAll(async () => {
    server = await startModelEmulator([
      {
        id: "reply",
        match: { tool: "reply_to_agent", stream: true },
        reply: [{ type: "tool_call", name: "reply_to_agent", arguments: { answers: [{ requestId: "a", text: "blue" }] } }],
      },
      {
        id: "kind",
        match: { tool: "record_score_match", textContains: "Kind?" },
        reply: [{ type: "tool_call", name: "record_score_match", arguments: { choice: "unsatisfied", rationale: "rude" } }],
      },
      {
        id: "judge",
        match: { tool: "record_score_match" },
        reply: [{ type: "tool_call", name: "record_score_match", arguments: { choice: "satisfied", rationale: "ok" } }],
      },
      {
        id: "review",
        match: { tool: "submit_evaluation", stream: true },
        reply: [{ type: "tool_call", name: "submit_evaluation", arguments: { satisfied: true, rationale: "ok", evidence: [] } }],
      },
    ]);
    cwd = await createJudgeProject("niceeval-regrade-replay-", {
      config: `import { defineConfig } from "niceeval"; export default defineConfig({});`,
      agent: `
        import { completeEvidenceCoverage, defineAgent, defineSandboxAgent, makeSendFailure } from "niceeval/adapter";
        import { shell } from "niceeval/sandbox";
        import { limits } from "./agent-limits.ts";
        let release;
        const released = new Promise((resolve) => { release = resolve; });
        const rejected = new Set();
        export const agent = defineSandboxAgent({
          name: "scripted",
          evidenceCoverage: completeEvidenceCoverage,
          classifySendFailure: () => ({ retryable: true, reason: "busy" }),
          install: { identity: { agent: "scripted", version: "1", revision: "1" }, probe: shell("true") },
          send,
        });
        export const direct = defineAgent({
          name: "direct", behaviorRevision: "1", evidenceCoverage: completeEvidenceCoverage, send,
        });
        async function send({ text }, ctx) {
            if (text === "flaky" && !rejected.has(ctx.evalId)) {
              rejected.add(ctx.evalId);
              throw makeSendFailure({ acceptance: "rejected", message: "busy", events: [{ type: "error", message: "try later" }] });
            }
            globalThis.regradeAgentCalls = (globalThis.regradeAgentCalls ?? 0) + 1;
            if (text === "release") release();
            if (text === "wait for release") await released;
            if (text === "ask") return { status: "waiting", events: [{ type: "input.requested", request: { id: "a", prompt: "Which color?" } }] };
            const file = /^write (.+)$/.exec(text)?.[1];
            if (file !== undefined) await ctx.sandbox.writeText(file, "by the Agent");
            const said = text === "blue" ? "I heard blue" : "did " + text;
            return {
              status: text === "fail" ? "failed" : "completed",
              events: [
                { type: "operation.started", operationId: "op", operation: { kind: "tool", name: "lookup", input: { text } } },
                { type: "operation.finished", operationId: "op", status: "completed", output: limits.maxCalls },
                { type: "message", role: "assistant", text: said },
              ],
              data: { text },
              usage: { inputTokens: 7, outputTokens: 3 },
            };
        }
      `,
      sandbox: HOST_SANDBOX_SOURCE.replace(
        `readText: (path) => readFile(at(path), "utf8")`,
        `readText: async (path) => { if (path.includes("slow")) await new Promise((done) => setTimeout(done, 50)); return readFile(at(path), "utf8"); }`,
      ),
      evals: Object.fromEntries(
        Object.entries(EXECUTED).map(([name, source]) => [`${name}.eval.ts`, evalFile(name, source)]),
      ),
      experiments: { "all.ts": experiment(Object.keys(EXECUTED).filter((name) => EXECUTED[name]!.direct !== true)),
        "direct.ts": experiment(["direct"], true), "again.ts": experiment(Object.keys(RERUN).map((name) => `new-${name}`)) },
      extra: {
        "agent-limits.ts": "export const limits = { maxCalls: 5 };",
        "eval-limits.ts": "export const limits = { maxCalls: 5 };",
        "upload.txt": "first",
      },
    });
    const config = { maxConcurrency: 8, judgeProvider: provider("judge-model") };
    const run = async (experimentId: string) => {
      const { receipt, planned } = await planAndRunExperiment(cwd, experimentId, { config, rerun: "all" });
      if (receipt === undefined) throw new Error(JSON.stringify(planned));
      return receipt.createdRunIds[0]!;
    };
    runIds.all = await run("all");
    runIds.direct = await run("direct");
    executed = new Map([...(await gradings(runIds.all)), ...(await gradings(runIds.direct))]);
    await Promise.all([
      writeFile(join(cwd, "upload.txt"), "second"),
      ...Object.entries(RERUN).map(([name, { of, body }]) =>
        writeFile(join(cwd, "evals", `new-${name}.eval.ts`), evalFile(name, { ...EXECUTED[of], body })),
      ),
    ]);
    rerun = await gradings(await run("again"));
    // Each replay loads the project again, which only needs the Eval it grades.
    await rm(join(cwd, "evals"), { recursive: true });
  }, 120_000);

  afterAll(async () => {
    await server?.close();
    if (cwd) await rm(cwd, { recursive: true, force: true });
  });

  // @feature docs/feature/replayable-grading/README.md#replay-identity
  test.each(Object.keys(UNCHANGED) as (keyof typeof UNCHANGED)[])("%s: an unchanged Eval gets its checks and Verdict back", async (name) => {
    const original = executed.get(name)!;
    expect(await regraded({ of: name }, original)).toEqual(original);
  });

  // @feature docs/feature/replayable-grading/README.md#regrade-equivalence
  test.each(Object.entries(REGRADED))("%s: a changed Eval is graded like a new execution of it", async (name, change) => {
    const result = comparable(await regraded(change));
    expect(result).toEqual(comparable(rerun.get(`new-${name}`)!));
    expect(result).not.toEqual(comparable(executed.get(change.of)!));
  });

  // @feature docs/feature/replayable-grading/README.md#regrade-equivalence
  test.each(Object.entries(BLOCKED))("%s: must run again", async (_name, { code, ...change }) => {
    const result = await replay(change);
    expect(result).toMatchObject({ state: "blocked", blocks: expect.arrayContaining([expect.objectContaining({ code })]) });
  });

  // @feature docs/feature/replayable-grading/README.md#replay-identity
  test.each(Object.keys(GENERATED) as `generated-${number}`[])("%s gets its checks and Verdict back", async (name) => {
    // The log does not hold the ID of a Session without a Turn, so IDs are compared only above.
    expect(comparable(await regraded({ of: name })), GENERATED[name]!.body).toEqual(comparable(executed.get(name)!));
  });

  // @feature docs/feature/replayable-grading/README.md#regrade-equivalence
  test.each(Object.entries(GENERATED))("%s, changed, is graded like a new execution or runs again", async (name, generated) => {
    const { body, after, onlyChecks } = generated;
    const result = await replay({ of: name as `generated-${number}`, head: HOST_FIELDS, body: after });
    const change = `${body}\n--- becomes ---\n${after}`;
    if (result.state === "blocked") expect(onlyChecks, `${change}\n${JSON.stringify(result.blocks)}`).toBe(false);
    else expect(comparable(await grading(result.assertions)), change).toEqual(comparable(rerun.get(`new-${name}`)!));
  });

  // @feature docs/feature/replayable-grading/architecture.md#判分
  test("a replay also gives the note, the reason for skipping and the lines of the checks", async () => {
    const result = await replay({ of: "skips" });
    expect(result).toMatchObject({
      state: "graded",
      skipReason: "not today",
      notes: [{ label: "size", value: 3 }],
      sources: { captureFailed: false, sends: [expect.anything()], entries: [expect.anything()] },
    });
  });
});
