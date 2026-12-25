import { createHash } from "node:crypto";
import { readdir, readFile, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import fc from "fast-check";
import { beforeAll, describe, expect, test } from "vitest";
import {
  HOST_SANDBOX_SOURCE,
  OpenAIProvider,
  chatToolResponse,
  createJudgeProject,
  invokeCli,
  narrowInspectionSuccess,
  planAndRunExperiment,
  readFullAssertionEntry,
  readPaginatedTrace,
  showJsonDocuments,
  startHttpServer,
  validPngBytes,
} from "./fixtures/judge-harness/harness.ts";
import { createMatcherTextRedactor } from "../../packages/niceeval/src/sandbox/redaction.ts";
import { createArchiveProject } from "./fixtures/run-archive/project.ts";
import { respondStream } from "./fixtures/simulated-user-harness/harness.ts";

const examples: [string, string][] = [["fixture-key-1", "command-key-1"], ["eightkey", "command-key-1"], ['fixture"quote-key', "command-key-1"]];
const token = fc.stringMatching(/^[a-z][a-z0-9]{12,18}$/);
const placeholder = "<redacted>";

function containsText(value: unknown, secret: string, encodedLevels = 5): boolean {
  if (typeof value === "string") {
    if (value.includes(secret)) return true;
    if (encodedLevels === 0) return false;
    try {
      return containsText(JSON.parse(value), secret, encodedLevels - 1);
    } catch {
      return false;
    }
  }
  return value !== null && typeof value === "object" &&
    Object.values(value).some((part) => containsText(part, secret, encodedLevels));
}

function expectRedacted(text: string, secret: string) {
  expect(text).toContain(placeholder);
  expect(containsText(text, secret)).toBe(false);
}

function fixtureSource(secret: string, commandSecret: string) {
  return `
    import { strict as assert } from "node:assert";
    import { defineScoreEval, defineUser } from "niceeval";
    import { defineJudgeAgent, defineJudge } from "niceeval/expect";
    import { judgeImage } from "niceeval/judge";
    const secret = ${JSON.stringify(secret)};
    const commandSecret = ${JSON.stringify(commandSecret)};
    export default defineScoreEval({ async test(t) {
      assert.throws(() => t.sensitiveValues(secret, "short"), /at least 8 characters/);
      const previous = await t.send("before " + secret);
      assert.equal(previous.reply, "echo before " + secret);
      assert.throws(() => t.sensitiveValues(""), /at least 8 characters/);
      assert.throws(() => t.sensitiveValues("1234567"), /at least 8 characters/);
      t.sensitiveValues(secret);
      const original = await t.newSession().send("later " + secret);
      assert.equal(original.reply, "echo later " + secret);
      const user = t.user(defineUser({ instructions: "Send the connection " + secret }));
      const question = await t.send("question " + secret);
      const answer = await user.reply(question);
      assert.equal(answer.reply, "echo response " + secret + " provider-" + commandSecret + " header-" + commandSecret);
      const printed = await t.sandbox.runCommand("printf", ["%s %s", secret, commandSecret], { sensitiveValues: [commandSecret] });
      assert.equal(printed.stdout, secret + " " + commandSecret);
      await assert.rejects(t.sandbox.runShellOrThrow("printf '%s' '" + "x".repeat(150) + secret + "' >&2; exit 7"),
        (error) => error.message.includes("<redacted>") && !error.message.includes(secret));
      t.diagnostic({ code: "fixture-diagnostic", level: "warning", message: "Diagnostic " + secret + " " + commandSecret,
        data: { nested: { detail: secret } } });
      t.check({ reply: answer.reply }, defineJudge({ rubric: "Judge ordinary " + secret })).score(1).label("ordinary");
      answer.judge("Judge history " + secret, { evidence: "history" }).score(1).label("history");
      t.check({ reply: answer.reply, image: judgeImage({ mediaType: "image/png", body: new Uint8Array(${JSON.stringify([...validPngBytes()])}) }) },
        defineJudge({ rubric: "Judge image " + secret })).score(1).label("image");
      defineJudgeAgent({ instructions: "Inspect connection " + secret })(answer).judge("Review " + secret).score(1);
    } });
  `;
}

async function observe(secret: string, commandSecret: string) {
  const providerKey = "provider-" + commandSecret;
  const providerHeader = "header-" + commandSecret;
  const requests = new Map<string, string>();
  const server = await startHttpServer((_req, body, res) => {
    const payload = JSON.parse(body);
    if (payload.stream) {
      if (payload.tools.some((tool: { function: { name: string } }) => tool.function.name === "reply_to_agent")) {
        requests.set("simulated", body);
        respondStream(res, payload, { id: "simulated", toolArguments: { message: "response " + secret + " " + providerKey + " " + providerHeader } });
        return;
      }
      requests.set("agentJudge", body);
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(`data: ${JSON.stringify({
        id: "agent-judge-generation",
        object: "chat.completion.chunk",
        model: payload.model,
        choices: [{
          index: 0,
          delta: { role: "assistant", content: null, tool_calls: [{
            index: 0, id: "agent-judge-call", type: "function",
            function: { name: "submit_evaluation", arguments: JSON.stringify({
              satisfied: true, rationale: "Review found " + secret,
              evidence: [{ kind: "observation", ref: "local", note: secret }],
            }) },
          }] },
          finish_reason: "tool_calls",
        }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      })}\n\ndata: [DONE]\n\n`);
      return;
    }
    const criteria = JSON.parse(payload.messages[2].content);
    const variant = body.includes("data:image/png") ? "image" : body.includes("Judge history") ? "history" : "ordinary";
    requests.set(variant, body);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(chatToolResponse("record_score_match", {
      choice: "satisfied", rationale: "Model found " + secret,
      ...(criteria.evidenceIds === undefined ? {} : { citations: [criteria.evidenceIds[0]] }),
    }, payload.model));
  });
  let cwd: string | undefined;
  try {
    cwd = await createJudgeProject("niceeval-sensitive-values-", {
      agent: `
        import { completeEvidenceCoverage, defineSandboxAgent } from "niceeval/adapter";
        import { shell } from "niceeval/sandbox";
        export default defineSandboxAgent({ name: "redaction-agent", evidenceCoverage: completeEvidenceCoverage,
          install: { identity: { agent: "redaction-agent", version: "1", revision: "1" }, probe: shell("true") },
          send: async (input) => ({ status: "completed",
            events: [{ type: "message", role: "assistant", text: "echo " + input.text }] }) });
      `,
      sandbox: HOST_SANDBOX_SOURCE,
      evals: { "record.eval.ts": fixtureSource(secret, commandSecret) },
      experiments: { "record.ts": `
        import { defineExperiment } from "niceeval";
        import agent from "../agent.ts";
        import sandbox from "../sandbox.ts";
        export default defineExperiment({ adapter: agent, sandbox, evals: ["record"], attempts: 1 });
      ` },
    });
    const result = await planAndRunExperiment(cwd, "record", {
      config: { judgeProvider: OpenAIProvider({
        model: "redaction-fixture", baseUrl: server.baseUrl, apiKey: providerKey, headers: { "X-Fixture-Credential": providerHeader },
        maxOutputTokens: 128, contextWindow: 128_000,
        // Enable the image request path without calling a real model.
        supportsImages: true,
      }) },
      rerun: "all",
    });
    const slot = result.run?.slots[0];
    if (slot?.publication.state !== "published") throw new Error("Missing redaction Attempt");
    const locator = slot.publication.attemptLocator;
    const [attemptDoc] = await showJsonDocuments(cwd, [locator]);
    const attempt = narrowInspectionSuccess(attemptDoc!, "attempt.get");
    if (!attempt.success) throw new Error(attempt.reason);
    const [executionDoc] = await showJsonDocuments(cwd, [locator, "execution"]);
    const execution = narrowInspectionSuccess(executionDoc!, "attempt.trace");
    if (!execution.success) throw new Error(execution.reason);
    const { trace } = execution.value;
    const diagnostics = trace.diagnostics.items.filter((item) => item.code === "fixture-diagnostic");
    const commands = await Promise.all(trace.identityIndex.commandIds.map(async (id) =>
      (await showJsonDocuments(cwd!, [locator, id]))[0]));
    const turns = await Promise.all(trace.conversation.turns.map(async ({ turnId }) =>
      JSON.stringify((await showJsonDocuments(cwd!, [locator, turnId]))[0])));

    const simulated = trace.execution.events.filter((event) => event.source.id === "niceeval.simulated-user");
    if (simulated.length !== 1 || simulated[0]?.evidence.length !== 1) {
      throw new Error("Expected one simulated user evidence source");
    }
    const { bytes } = await readPaginatedTrace(cwd, locator, simulated[0].evidence[0]!.evidenceId);
    const activity = JSON.parse(bytes.toString("utf8"));

    const entries = await Promise.all(attempt.value.attempt.assertions.entries.map(async ({ entryId }) =>
      (await readFullAssertionEntry(cwd!, locator, entryId)).entry));
    const agentJudge = entries.find((entry) => entry.agentJudgeAudit?.state === "available");
    const audit = agentJudge?.agentJudgeAudit;
    const agentTrace = audit?.state === "available"
      ? (await readPaginatedTrace(cwd, locator, audit.audit.trace.id)).bytes.toString("utf8")
      : "";
    const image = entries.find((entry) =>
      entry.scoreMatchAudit?.state === "available" && entry.scoreMatchAudit.audit.kind === "images");
    const imageEntry = attempt.value.attempt.assertions.entries[entries.indexOf(image!)];
    const imageDetail = imageEntry === undefined ? "" : (await invokeCli(cwd, ["show", locator, imageEntry.entryId, "--full"])).stdout;
    return { secret, commandSecret, providerKey, providerHeader, requests, diagnostics, commands, turns, activity, entries, agentTrace, imageDetail,
      executionDiagnostics: trace.diagnostics.items };
  } finally {
    await server.close();
    if (cwd !== undefined) await rm(cwd, { recursive: true, force: true });
  }
}

const observations: Awaited<ReturnType<typeof observe>>[] = [];
beforeAll(async () => {
  const generated = fc.sample(fc.tuple(token, token).filter(([a, b]) => a !== b && !a.includes(b)), {
    numRuns: 3,
    seed: 20261121,
  });
  for (const [secret, commandSecret] of [...examples, ...generated]) {
    observations.push(await observe(secret, commandSecret));
  }
}, 60_000);

// @feature docs/feature/eval/README.md#progress-redaction
test("sealed Turn inputs and messages use the registration that applied when they sealed", () => {
  for (const { turns, secret } of observations) {
    expect(turns).toHaveLength(4);
    const earlier = turns.find((doc) => containsText(doc, "before " + secret));
    expect(containsText(earlier, "echo before " + secret)).toBe(true);
    for (const doc of turns.filter((doc) => doc !== earlier)) expectRedacted(doc, secret);
    expect(turns.some((doc) => doc.includes("response <redacted>"))).toBe(true);
  }
});

// @feature docs/feature/eval/library/context.md#登记敏感值
test("command evidence and diagnostics use the union of Attempt and command registrations", () => {
  for (const { diagnostics, commands, secret, commandSecret } of observations) {
    expect(diagnostics).toHaveLength(1);
    expectRedacted(JSON.stringify(diagnostics), secret);
    expectRedacted(JSON.stringify(diagnostics), commandSecret);
    const printed = commands.find((command) => JSON.stringify(command).includes("%s %s"));
    expectRedacted(JSON.stringify(printed), secret);
    expectRedacted(JSON.stringify(printed), commandSecret);
    expect(JSON.stringify(printed)).toContain("<redacted> <redacted>");
  }
});

// @feature docs/feature/eval/library/context.md#登记敏感值
test("the simulated user's raw model input and reply survive while its question, conversation and answer are redacted", () => {
  for (const { activity, requests, secret } of observations) {
    expectRedacted(activity.question, secret);
    expectRedacted(activity.conversation, secret);
    expectRedacted(activity.answer, secret);
    expect(containsText(requests.get("simulated"), secret)).toBe(true);
    expect(requests.get("simulated")).not.toContain(placeholder);
  }
});

// @feature docs/feature/eval/library/context.md#登记敏感值
test("complete Judge audits redact inputs and calls while all models receive the original material", () => {
  for (const { entries, agentTrace, secret, requests, executionDiagnostics, imageDetail } of observations) {
    expect(entries, JSON.stringify(executionDiagnostics)).toHaveLength(4);
    const chatAudits = entries.filter((entry) =>
      entry.scoreMatchAudit?.state === "available" && entry.scoreMatchAudit.audit.kind === "chat");
    expect(chatAudits).toHaveLength(2);
    for (const entry of chatAudits) expectRedacted(JSON.stringify(entry), secret);
    const image = entries.find((entry) =>
      entry.scoreMatchAudit?.state === "available" && entry.scoreMatchAudit.audit.kind === "images");
    const agentJudge = entries.find((entry) => entry.agentJudgeAudit?.state === "available");
    expectRedacted(JSON.stringify(image), secret);
    expectRedacted(JSON.stringify(agentJudge), secret);
    expectRedacted(agentTrace, secret);
    for (const action of ["ordinary", "history", "image", "agentJudge"]) {
      expect(containsText(requests.get(action), secret), action).toBe(true);
      expect(requests.get(action), action).not.toContain(placeholder);
    }
    const imageAudit = image?.scoreMatchAudit;
    if (imageAudit?.state !== "available" || imageAudit.audit.kind !== "images") throw new Error("Missing image audit");
    expect(imageDetail.replace(/\s+/g, " ")).toContain("The template was redacted. The digest identifies the original bytes sent");
    const wire = requests.get("image")!;
    expect(imageAudit.audit.calls[0]).toMatchObject({
      wireBodyVerification: "unavailable-redacted-template",
      wireBody: { byteLength: Buffer.byteLength(wire), sha256: createHash("sha256").update(wire).digest("hex") },
    });
  }
});


// @feature docs/feature/eval/library/context.md#登记敏感值
test("Judge Provider credentials echoed back by a simulated user are registered for subsequent Turns", () => {
  for (const { turns, providerKey, providerHeader, activity } of observations) {
    const answer = turns.find((turn) => turn.includes("echo response"));
    expect(answer).toContain("echo response <redacted> <redacted> <redacted>");
    expect(containsText(answer, providerKey)).toBe(false);
    expect(containsText(answer, providerHeader)).toBe(false);
    expect(containsText(activity.answer, providerKey)).toBe(false);
    expect(containsText(activity.answer, providerHeader)).toBe(false);
  }
});

describe("names of Assertions that contain a registered value", () => {
  const secret = "label-secret-key-1";
  let titles: readonly string[];
  let stored: Record<"record" | "archive", string>;
  beforeAll(async () => {
    const { results, store, archive, cli, dispose } = await createArchiveProject("niceeval-sensitive-labels", {
      "evals/named.eval.ts": `
        import { equals } from "niceeval/expect";
        import agent from "../agent.ts";
        // The source is recorded, so it must not contain the value.
        const secret = ["label", "secret", "key", "1"].join("-");
        export default agent.defineEval({ async test(t) {
          t.check(1, equals(1)).label("before " + secret);
          t.sensitiveValues(secret);
          await t.group("group " + secret, () => { t.check(1, equals(2)).label("after " + secret); });
        } });
      `,
      "experiments/named.ts": `
        import { defineExperiment } from "niceeval";
        import agent from "../agent.ts";
        export default defineExperiment({ adapter: agent, evals: ["named"] });
      `,
    });
    try {
      const run = await cli("exp", "named", "--json");
      expect(run.stdout, run.stderr).toContain("after <redacted>");
      expect(run.stdout + run.stderr).not.toContain(secret);
      const [runId] = await readdir(archive);
      const archived = await readFile(join(archive, runId!, "run.json"), "utf8");
      titles = JSON.parse(archived).gradings[0].assertions.map(({ label }: { label: string }) => label);
      const files = (await readdir(results)).filter((name) => name.startsWith(basename(store)));
      stored = {
        record: (await Promise.all(files.map((name) => readFile(join(results, name), "latin1")))).join(""),
        archive: archived,
      };
    } finally {
      await dispose();
    }
  }, 60_000);

  // @feature docs/feature/eval/library/context.md#登记敏感值
  test("are stored and archived redacted, also when the value was registered later", () => {
    expect(titles).toEqual(["before <redacted>", "after <redacted>"]);
    expect(stored.record).toContain("group <redacted>");
    expect([stored.record.includes(secret), stored.archive.includes(secret)]).toEqual([false, false]);
  });
});

describe("matchers that receive a registered value", () => {
  let outcomes: Record<string, string>;
  let raw: Record<string, boolean>;
  let output: string;
  beforeAll(async () => {
    // The value has characters that JSON and RegExp escape. The source is recorded, so it must not contain the host.
    const parts =
      'const secret = ["https:", "", ["matcher", "example"].join("."), JSON.stringify("key") + "-1"].join("/");';
    const { results, store, archive, cli, dispose } = await createArchiveProject("niceeval-sensitive-matchers", {
      "secret-agent.ts": `
        import { completeEvidenceCoverage, defineAgent } from "niceeval/adapter";
        ${parts}
        const operation = { kind: "tool", name: "login", input: { token: secret } };
        export default defineAgent({
          name: "secret", behaviorRevision: "1", evidenceCoverage: completeEvidenceCoverage,
          send: async () => ({ status: "completed", data: { key: secret }, events: [
            { type: "operation.started", operationId: "a", operation },
            { type: "operation.finished", operationId: "a", status: "completed", output: "ok" },
            { type: "message", role: "assistant", text: "key " + secret },
          ] }),
        });
      `,
      "evals/matchers.eval.ts": `
        import { defineEval } from "niceeval";
        import { and, equals, eventMatch, includes, not, or, pattern, satisfies, toolMatch } from "niceeval/expect";
        ${parts}
        export default defineEval({ async test(t) {
          t.sensitiveValues(secret);
          const turn = await t.send("go");
          const login = (token) => toolMatch("login", { input: equals({ token }) });
          const message = (text) => eventMatch("message", { text: includes(text) });
          for (const [name, value] of [["same", secret], ["other", secret + "x"]]) {
            t.check(turn.reply, includes(value)).label(name + " includes");
            t.check(turn.data, equals({ key: value })).label(name + " equals");
            turn.calledTool(login(value)).label(name + " toolMatch");
            turn.event(message(value)).label(name + " event");
            t.check({ [secret]: 1 }, satisfies("is " + secret, () => name === "same")).label(name + " satisfies");
            t.check(turn.reply, not(not(includes(value)))).label(name + " not");
            t.check(turn.reply, and(not(equals(value)), or(includes(value), equals(value)))).label(name + " and/or");
            const source = value.replace(/[.*+?^$(){}|[\\]\\\\]/g, "\\\\$&");
            t.check(turn.reply, pattern(new RegExp(source + "$"))).label(name + " pattern");
            t.check({ a: [{ [secret]: secret }] }, equals({ a: [{ [secret]: value }] })).label(name + " object");
          }
          turn.eventOrder([message(secret), message(secret)]).label("other order");
          // Without a label the matcher is the title; the previews of long operands cut the value.
          t.check(turn.reply, includes(secret));
          turn.calledTool(login("p".repeat(200) + secret.repeat(8)));
          t.check("q".repeat(225) + secret, includes("missing")).label("other long");
          t.require(turn.reply, not(includes(secret + "y")));
          await t.require(turn.reply, or(includes(secret + "z"), pattern(/missing/)));
        } });
      `,
      "experiments/matchers.ts": `
        import { defineExperiment } from "niceeval";
        import agent from "../secret-agent.ts";
        export default defineExperiment({ adapter: agent, evals: ["matchers"] });
      `,
    });
    try {
      const human = await cli("exp", "matchers");
      const json = await cli("exp", "matchers", "--rerun", "all", "--json");
      const locator = /@1[0-9A-Z]{12}/u.exec(human.stdout)?.[0];
      expect(locator, human.stdout + human.stderr).toBeDefined();
      const show = await cli("show", locator!, "--json");
      const [runId] = await readdir(archive);
      const archived = await readFile(join(archive, runId!, "run.json"), "utf8");
      const files = (await readdir(results)).filter((name) => name.startsWith(basename(store)));
      const record = (await Promise.all(files.map((name) => readFile(join(results, name), "latin1")))).join("");
      outcomes = Object.fromEntries(
        JSON.parse(archived).gradings[0].assertions.map((entry: { label: string; result: string }) => [
          entry.label,
          entry.result,
        ]),
      );
      const exp = human.stdout + human.stderr + json.stdout + json.stderr;
      output = exp + show.stdout;
      const texts = { exp, show: show.stdout + show.stderr, record, archive: archived };
      // The host survives every escaping and every cut that keeps more than a few characters.
      raw = Object.fromEntries(Object.entries(texts).map(([name, text]) => [name, text.includes("matcher.example")]));
    } finally {
      await dispose();
    }
  }, 60_000);

  // @feature docs/feature/eval/library/context.md#登记敏感值
  test("decide with the original value", () => {
    const labelled = Object.entries(outcomes).filter(([label]) => /^(?:same|other) /u.test(label));
    expect(labelled).toHaveLength(20);
    for (const [label, result] of labelled) expect(`${label}: ${result}`).toMatch(/^(?:same .*: passed|other .*: failed)$/u);
  });

  // @feature docs/feature/eval/library/context.md#登记敏感值
  test("leave no original text in terminal output, the Record or the archive", () => {
    expect(Object.keys(outcomes)).toContain('includes("<redacted>")');
    expect(output).toMatch(/Missing await.*<redacted>/u);
    expect(raw).toEqual({ exp: false, show: false, record: false, archive: false });
  });
});

describe("matcher text", () => {
  // @feature docs/feature/eval/library/context.md#登记敏感值
  test("hides quoted, RegExp-escaped and cut spellings of a value and keeps other text", () => {
    const value = "https://h.example/a\nb";
    const redact = createMatcherTextRedactor([value]);
    const spellings = [value, JSON.stringify(value).slice(1, -1), "https:\\/\\/h\\.example\\/a\\nb"];
    expect(spellings.map((text) => redact(`<${text}>`))).toEqual(spellings.map(() => "<<redacted>>"));
    expect(redact(`x ${value.slice(0, 12)}… y`)).toBe("x <redacted>… y");
    expect(redact("https://other.example/a\nb htt…")).toBe("https://other.example/a\nb htt…");
  });
});

describe("files written with a registered value", () => {
  const secrets = ["before", "after"].map((time) => `written-${time}-secret`);
  let record: string;
  beforeAll(async () => {
    const { results, store, cli, dispose } = await createArchiveProject("niceeval-sensitive-writes", {
      "evals/writes.eval.ts": `
        import { defineEval } from "niceeval";
        // The source is recorded, so it must not contain the values.
        const [before, after] = ["before", "after"].map((time) => ["written", time, "secret"].join("-"));
        export default defineEval({ async test(t) {
          t.sensitiveValues(before);
          await t.sandbox.writeText("before.txt", before);
          await t.sandbox.writeBytes("before.bin", Buffer.from(before));
          await t.sandbox.writeText("after.txt", after);
          await t.sandbox.writeBytes("after.bin", Buffer.from(after));
          t.sensitiveValues(after);
        } });
      `,
      "evals/plain.eval.ts": `
        import { defineEval } from "niceeval";
        export default defineEval({ async test(t) { await t.sandbox.writeText("plain.txt", "plain content"); } });
      `,
      "sandbox.ts": HOST_SANDBOX_SOURCE,
      "sandbox-agent.ts": `
        import { completeEvidenceCoverage, defineSandboxAgent } from "niceeval/adapter";
        import { shell } from "niceeval/sandbox";
        export default defineSandboxAgent({ name: "writes", evidenceCoverage: completeEvidenceCoverage,
          install: { identity: { agent: "writes", version: "1", revision: "1" }, probe: shell("true") },
          send: async () => ({ status: "completed", events: [] }) });
      `,
      "experiments/writes.ts": `
        import { defineExperiment } from "niceeval";
        import agent from "../sandbox-agent.ts";
        import sandbox from "../sandbox.ts";
        export default defineExperiment({ adapter: agent, sandbox, evals: ["writes", "plain"] });
      `,
    });
    try {
      const run = await cli("exp", "writes");
      expect(run.code, run.stdout + run.stderr).toBe(0);
      const files = (await readdir(results)).filter((name) => name.startsWith(basename(store)));
      record = (await Promise.all(files.map((name) => readFile(join(results, name), "latin1")))).join("");
    } finally {
      await dispose();
    }
  }, 60_000);

  const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

  // @feature docs/feature/eval/library/context.md#登记敏感值
  test("leave neither the value nor its digest in the Record, whenever it was registered", () => {
    // The digest of other content is there, so the search looks in the right place.
    expect(record).toContain(sha256("plain content"));
    expect(secrets.flatMap((secret) => [record.includes(secret), record.includes(sha256(secret))])).toEqual([false, false, false, false]);
  });
});
