import { rm } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createNiceEvalCredentials, resolveEnvCredential } from "niceeval";
import { OpenAIProvider } from "niceeval/judge";
import { probeOpenAIEndpoint, secretEnvFile } from "niceeval/sandbox";
import { resolveJudgeCredential, resolveJudgeProvider } from "../../packages/niceeval/src/judge/provider.ts";
import {
  createJudgeProject,
  HOST_SANDBOX_SOURCE,
  narrowInspectionSuccess,
  planAndRunExperiment,
  showJsonDocuments,
  startHttpServer,
} from "./fixtures/judge-harness/harness.ts";

// @feature docs/feature/sandbox/library/prepare-commands.md#运行期凭据注入secretEnvFileprobeOpenAIEndpoint与credentials
describe("NiceEvalCredentials, secretEnvFile, and probeOpenAIEndpoint", () => {
  const invocationSecret = "nv-inv-secret-99887766";
  const agentTokenSecret = "nv-agent-token-44556677";
  const appApiKey = "nv-app-key-11223344";
  const cfId = "nv-cf-id-aa11bb22";
  const cfSecret = "nv-cf-secret-cc33dd44";

  let okServer: Awaited<ReturnType<typeof startHttpServer>>;
  let failServer: Awaited<ReturnType<typeof startHttpServer>>;
  let okRequests: Array<{
    readonly url: string | undefined;
    readonly auth: string | undefined;
    readonly cfId: string | undefined;
    readonly body: unknown;
  }> = [];
  let projectDir = "";
  let passedRecordText = "";
  let directRecordText = "";
  let probeFailMessage = "";
  const savedEnv = new Map<string, string | undefined>();

  function setEnv(key: string, value: string | undefined) {
    if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }

  beforeAll(async () => {
    okRequests = [];
    okServer = await startHttpServer((req, body, res) => {
      okRequests.push({
        url: req.url,
        auth: req.headers.authorization,
        cfId: req.headers["cf-access-client-id"] as string | undefined,
        body: JSON.parse(body),
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "cmpl-1", choices: [{ message: { role: "assistant", content: "ok" } }] }));
    });
    failServer = await startHttpServer((_req, _body, res) => {
      res.writeHead(503, "Service Unavailable", { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "overloaded" }));
    });

    setEnv("TEST_PRIMARY_KEY", undefined);
    setEnv("TEST_FALLBACK_KEY", appApiKey);
    setEnv("TEST_OPENAI_BASE_OK", okServer.baseUrl);
    setEnv("TEST_OPENAI_BASE_FAIL", failServer.baseUrl);
    setEnv("CF_ACCESS_CLIENT_ID", cfId);
    setEnv("CF_ACCESS_CLIENT_SECRET", cfSecret);

    const complete = { status: "complete" };
    const evidenceCoverage = {
      events: complete,
      actions: complete,
      messages: complete,
      usage: complete,
      status: complete,
      data: complete,
    };

    projectDir = await createJudgeProject("niceeval-credentials-", {
      sandbox: HOST_SANDBOX_SOURCE,
      agent: `
import { defineAgent } from "niceeval/adapter";
const evidenceCoverage = ${JSON.stringify(evidenceCoverage)};
export const secretDirectAgent = defineAgent({
  name: "secret-direct",
  evidenceCoverage,
  async create(ctx) {
    ctx.credentials.register(${JSON.stringify(agentTokenSecret)});
    return { token: ${JSON.stringify(agentTokenSecret)} };
  },
  async send(_input, ctx) {
    const text = "reply with " + ctx.app.token + " and " + ${JSON.stringify(invocationSecret)};
    return {
      text,
      events: [{ type: "message", role: "assistant", text }],
      status: "completed",
    };
  },
});
`,
      evals: {
        "credentials-ok.eval.ts": `
import { defineEval } from "niceeval";
import { equals } from "niceeval/expect";
import { probeOpenAIEndpoint, sandboxLayer, secretEnvFile } from "niceeval/sandbox";
export default defineEval({
  name: "credentials-ok",
  sandbox: sandboxLayer()
    .before(secretEnvFile({
      id: "write-app-env",
      path: "./.secrets/app.env",
      vars: {
        OPENAI_BASE_URL: { fromEnv: "TEST_OPENAI_BASE_OK", validate: "http-url", sensitive: false },
        OPENAI_API_KEY: { fromEnv: ["TEST_PRIMARY_KEY", "TEST_FALLBACK_KEY"] },
        TARGET_APP_MODEL: { value: "gpt-test-1" },
      },
      cloudflareAccessJsonVar: "OPENAI_EXTRA_HEADERS",
    }))
    .before(probeOpenAIEndpoint({
      id: "probe-app-ok",
      envFile: "./.secrets/app.env",
    })),
  async test(t) {
    const mode = await t.sandbox.runShellOrThrow("stat -c %a ./.secrets/app.env 2>/dev/null || stat -f %Lp ./.secrets/app.env");
    t.check(mode.stdout.trim(), equals("600"));
    // Echo secrets into command stdout so we verify automatic redaction across Invocation + secretEnvFile.
    const leaked = await t.sandbox.runShellOrThrow(". ./.secrets/app.env && printf '%s %s %s' \\"$OPENAI_API_KEY\\" \\"$OPENAI_EXTRA_HEADERS\\" " + ${JSON.stringify(invocationSecret)});
    t.check(leaked.exitCode, equals(0));
    await t.send("hello");
  },
});
`,
        "probe-fail.eval.ts": `
import { defineEval } from "niceeval";
import { probeOpenAIEndpoint, sandboxLayer, secretEnvFile } from "niceeval/sandbox";
export default defineEval({
  name: "probe-fail",
  sandbox: sandboxLayer()
    .before(secretEnvFile({
      id: "write-fail-env",
      path: "./.secrets/fail.env",
      vars: {
        OPENAI_BASE_URL: { fromEnv: "TEST_OPENAI_BASE_FAIL", validate: "http-url", sensitive: false },
        OPENAI_API_KEY: { fromEnv: "TEST_FALLBACK_KEY" },
        TARGET_APP_MODEL: { value: "gpt-fail-503" },
      },
      cloudflareAccessJsonVar: "OPENAI_EXTRA_HEADERS",
    }))
    .before(probeOpenAIEndpoint({
      id: "probe-app-fail",
      envFile: "./.secrets/fail.env",
    })),
  async test(t) {
    await t.send("unreachable");
  },
});
`,
        "direct-ok.eval.ts": `
import { defineEval } from "niceeval";
export default defineEval({
  name: "direct-ok",
  async test(t) {
    await t.send("hello direct");
  },
});
`,
      },
      experiments: {
        "exp-ok.ts": `
import { defineExperiment } from "niceeval";
import { defineSandboxAgent } from "niceeval/adapter";
import { shell } from "niceeval/sandbox";
import sandbox from "../sandbox.ts";
export default defineExperiment({
  name: "exp-ok",
  evals: ["credentials-ok"],
  sandbox,
  adapter: defineSandboxAgent({
    name: "echo-sandbox",
    install: { identity: { agent: "echo-sandbox", version: "1", revision: "1" }, probe: shell("true") },
    evidenceCoverage: ${JSON.stringify(evidenceCoverage)},
    async send(_input, ctx) {
      ctx.credentials.register(${JSON.stringify(agentTokenSecret)});
      const text = "sandbox-reply " + ${JSON.stringify(agentTokenSecret)} + " " + ${JSON.stringify(invocationSecret)};
      return { text, events: [{ type: "message", role: "assistant", text }], status: "completed" };
    },
  }),
  async before(ctx) {
    ctx.credentials.register(${JSON.stringify(invocationSecret)});
  },
});
`,
        "exp-fail.ts": `
import { defineExperiment } from "niceeval";
import { defineSandboxAgent } from "niceeval/adapter";
import { shell } from "niceeval/sandbox";
import sandbox from "../sandbox.ts";
export default defineExperiment({
  name: "exp-fail",
  evals: ["probe-fail"],
  sandbox,
  adapter: defineSandboxAgent({
    name: "echo-sandbox",
    install: { identity: { agent: "echo-sandbox", version: "1", revision: "1" }, probe: shell("true") },
    evidenceCoverage: ${JSON.stringify(evidenceCoverage)},
    async send() {
      return { text: "ok", events: [], status: "completed" };
    },
  }),
});
`,
        "exp-direct.ts": `
import { defineExperiment } from "niceeval";
import { secretDirectAgent } from "../agent.ts";
export default defineExperiment({
  name: "exp-direct",
  evals: ["direct-ok"],
  adapter: secretDirectAgent,
  async before(ctx) {
    ctx.credentials.register(${JSON.stringify(invocationSecret)});
  },
});
`,
      },
    });

    async function readPublishedAttempt(experimentSelector: string) {
      const result = await planAndRunExperiment(projectDir, experimentSelector, { rerun: "all" });
      expect(result.status).toBe("ready");
      const slot = result.run?.slots[0];
      if (slot?.publication.state !== "published") {
        throw new Error(`Expected published Attempt for ${experimentSelector}, got ${JSON.stringify(slot)}`);
      }
      const locator = slot.publication.attemptLocator;
      const [summaryDoc] = await showJsonDocuments(projectDir, [locator]);
      const attempt = narrowInspectionSuccess(summaryDoc!, "attempt.get");
      if (!attempt.success) throw new Error(attempt.reason);
      const [executionDoc] = await showJsonDocuments(projectDir, [locator, "execution"]);
      const execution = narrowInspectionSuccess(executionDoc!, "attempt.trace");
      if (!execution.success) throw new Error(execution.reason);
      const { trace } = execution.value;
      const turnIds = trace.conversation.turns.map((turn) => turn.turnId);
      const turnDocs = await Promise.all(turnIds.map(async (id) => (await showJsonDocuments(projectDir, [locator, id]))[0]));
      const commandDocs = await Promise.all(
        trace.identityIndex.commandIds.map(async (id) => (await showJsonDocuments(projectDir, [locator, id]))[0]),
      );
      return {
        verdict: attempt.value.attempt.verdict,
        serialized: JSON.stringify({ summaryDoc, trace, turnDocs, commandDocs }),
      };
    }

    const okAttempt = await readPublishedAttempt("exp-ok");
    if (okAttempt.verdict !== "passed") {
      throw new Error(`exp-ok unexpected verdict ${okAttempt.verdict}: ${okAttempt.serialized.slice(0, 1500)}`);
    }
    passedRecordText = okAttempt.serialized;

    const directAttempt = await readPublishedAttempt("exp-direct");
    if (directAttempt.verdict !== "passed") {
      throw new Error(`exp-direct unexpected verdict ${directAttempt.verdict}: ${directAttempt.serialized.slice(0, 1500)}`);
    }
    directRecordText = directAttempt.serialized;

    const failAttempt = await readPublishedAttempt("exp-fail");
    expect(failAttempt.verdict).toBe("errored");
    probeFailMessage = failAttempt.serialized;
  }, 60_000);

  afterAll(async () => {
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await okServer?.close();
    await failServer?.close();
    if (projectDir) await rm(projectDir, { recursive: true, force: true });
  });

  test("secretEnvFile and probeOpenAIEndpoint send expected headers and redact all registered secrets", () => {
    expect(okRequests).toHaveLength(1);
    expect(okRequests[0]?.url).toBe("/v1/chat/completions");
    expect(okRequests[0]?.auth).toBe(`Bearer ${appApiKey}`);
    expect(okRequests[0]?.cfId).toBe(cfId);
    expect(okRequests[0]?.body).toEqual({
      model: "gpt-test-1",
      messages: [{ role: "user", content: "ping" }],
      max_tokens: 1,
    });

    // Invocation-level, Agent-level, and secretEnvFile secrets must all be redacted from persisted records.
    expect(passedRecordText).not.toContain(invocationSecret);
    expect(passedRecordText).not.toContain(agentTokenSecret);
    expect(passedRecordText).not.toContain(appApiKey);
    expect(passedRecordText).not.toContain(cfId);
    expect(passedRecordText).not.toContain(cfSecret);
    expect(passedRecordText).toContain("<redacted>");

    // DirectAgent create/send + Invocation.before registrations must also redact persisted transcripts.
    expect(directRecordText).not.toContain(invocationSecret);
    expect(directRecordText).not.toContain(agentTokenSecret);
    expect(directRecordText).toContain("<redacted>");
  });

  test("probeOpenAIEndpoint fails fast on HTTP 503 without leaking secrets", () => {
    expect(probeFailMessage).toContain("503");
    expect(probeFailMessage).toContain("gpt-fail-503");
    expect(probeFailMessage).not.toContain(appApiKey);
    expect(probeFailMessage).not.toContain(cfSecret);
  });

  test("resolveEnvCredential and NiceEvalCredentialsHandle support fallback chains and paired CF validation", () => {
    const resolved = resolveEnvCredential(["MISSING_A", "PRESENT_B", "PRESENT_C"], {
      env: { PRESENT_B: "  value-b  ", PRESENT_C: "value-c" },
    });
    expect(resolved).toBe("value-b");
    expect(() => resolveEnvCredential(["MISSING_A", "MISSING_B"], { required: true, env: {} })).toThrow(
      /MISSING_A or MISSING_B/,
    );

    const store = createNiceEvalCredentials();
    const prevId = process.env.CF_ACCESS_CLIENT_ID;
    const prevSecret = process.env.CF_ACCESS_CLIENT_SECRET;
    try {
      process.env.CF_ACCESS_CLIENT_ID = "only-id-set";
      delete process.env.CF_ACCESS_CLIENT_SECRET;
      expect(() => store.cloudflareAccess()).toThrow(/CF_ACCESS_CLIENT_ID.*CF_ACCESS_CLIENT_SECRET/u);
    } finally {
      if (prevId === undefined) delete process.env.CF_ACCESS_CLIENT_ID;
      else process.env.CF_ACCESS_CLIENT_ID = prevId;
      if (prevSecret === undefined) delete process.env.CF_ACCESS_CLIENT_SECRET;
      else process.env.CF_ACCESS_CLIENT_SECRET = prevSecret;
    }
  });

  test("secretEnvFile and probeOpenAIEndpoint validate arguments", () => {
    expect(() =>
      secretEnvFile({ id: "bad-mode", path: "/tmp/a.env", vars: { A: "B" }, mode: "invalid" }),
    ).toThrow(/octal/);
    expect(() =>
      secretEnvFile({ id: "bad-var", path: "/tmp/a.env", vars: { "1BAD": "B" } }),
    ).toThrow(/environment variable name/);
    expect(() =>
      probeOpenAIEndpoint({ id: "bad-timeout", envFile: "/tmp/a.env", timeoutMs: 0 }),
    ).toThrow(/positive safe integer/);
  });
});

// @feature docs/feature/judge/library.md#裁判模型配置
describe("Judge provider apiKeyEnv fallback chain", () => {
  test("OpenAIProvider accepts ordered apiKeyEnv fallback chain and resolves first present env var", () => {
    const provider = OpenAIProvider({
      model: "gpt-5.4",
      baseUrl: "https://example.invalid/v1",
      apiKeyEnv: ["JUDGE_PRIMARY_KEY_TEST", "JUDGE_FALLBACK_KEY_TEST"],
    });
    const identity = resolveJudgeProvider(provider);
    expect(identity.credential).toEqual({
      kind: "environment",
      name: "JUDGE_PRIMARY_KEY_TEST|JUDGE_FALLBACK_KEY_TEST",
    });

    const prevPrimary = process.env.JUDGE_PRIMARY_KEY_TEST;
    const prevFallback = process.env.JUDGE_FALLBACK_KEY_TEST;
    try {
      delete process.env.JUDGE_PRIMARY_KEY_TEST;
      process.env.JUDGE_FALLBACK_KEY_TEST = "fallback-judge-secret";
      expect(resolveJudgeCredential(identity)).toBe("fallback-judge-secret");
      process.env.JUDGE_PRIMARY_KEY_TEST = "primary-judge-secret";
      expect(resolveJudgeCredential(identity)).toBe("primary-judge-secret");
    } finally {
      if (prevPrimary === undefined) delete process.env.JUDGE_PRIMARY_KEY_TEST;
      else process.env.JUDGE_PRIMARY_KEY_TEST = prevPrimary;
      if (prevFallback === undefined) delete process.env.JUDGE_FALLBACK_KEY_TEST;
      else process.env.JUDGE_FALLBACK_KEY_TEST = prevFallback;
    }

    expect(() =>
      OpenAIProvider({
        model: "gpt-5.4",
        apiKeyEnv: [],
      }),
    ).toThrow(/non-empty/);
    expect(() =>
      OpenAIProvider({
        model: "gpt-5.4",
        apiKeyEnv: ["DUP_KEY", "DUP_KEY"],
      }),
    ).toThrow(/duplicate/);
  });
});
