import { rm } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createNiceEvalCredentials, resolveEnvCredential, resolveEnvMap } from "niceeval/adapter";
import { OpenAIProvider } from "niceeval/judge";
import { secretEnvFile } from "niceeval/sandbox";
import { resolveJudgeCredential, resolveJudgeProvider } from "../../packages/niceeval/src/judge/provider.ts";
import {
  createJudgeProject,
  HOST_SANDBOX_SOURCE,
  narrowInspectionSuccess,
  planAndRunExperiment,
  showJsonDocuments,
} from "./fixtures/judge-harness/harness.ts";

// @feature docs/feature/sandbox/library/prepare-commands.md#运行期凭据注入secretEnvFile与credentials
describe("NiceEvalCredentials and secretEnvFile", () => {
  const invocationSecret = "nv-inv-secret-99887766";
  const agentTokenSecret = "nv-agent-token-44556677";
  const appApiKey = "nv-app-key-11223344";
  const gatewayId = "nv-gw-id-aa11bb22";
  const gatewaySecret = "nv-gw-secret-cc33dd44";

  let projectDir = "";
  let passedRecordText = "";
  let directRecordText = "";
  let incompleteGroupErrorText = "";
  const savedEnv = new Map<string, string | undefined>();

  function setEnv(key: string, value: string | undefined) {
    if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }

  beforeAll(async () => {
    setEnv("TEST_PRIMARY_KEY", undefined);
    setEnv("TEST_FALLBACK_KEY", appApiKey);
    setEnv("TEST_API_BASE_URL", "https://gateway.example.invalid/v1");
    setEnv("TEST_GATEWAY_ID", gatewayId);
    setEnv("TEST_GATEWAY_SECRET", gatewaySecret);
    setEnv("TEST_PARTIAL_ID", "only-partial-id-secret");
    setEnv("TEST_PARTIAL_SECRET", undefined);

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
import { sandboxLayer, secretEnvFile } from "niceeval/sandbox";
export default defineEval({
  name: "credentials-ok",
  sandbox: sandboxLayer().before(
    secretEnvFile({
      id: "write-app-env",
      path: "./.secrets/app.env",
      vars: {
        API_BASE_URL: { fromEnv: "TEST_API_BASE_URL", validate: "https-url", sensitive: false },
        API_KEY: { fromEnv: ["TEST_PRIMARY_KEY", "TEST_FALLBACK_KEY"] },
        APP_MODEL: { value: "gpt-test-1" },
        EXTRA_HEADERS: {
          jsonFromEnv: {
            "X-Gateway-Id": "TEST_GATEWAY_ID",
            "X-Gateway-Secret": "TEST_GATEWAY_SECRET",
          },
          allOrNone: true,
        },
      },
    }),
  ),
  async test(t) {
    const mode = await t.sandbox.runShellOrThrow("stat -c %a ./.secrets/app.env 2>/dev/null || stat -f %Lp ./.secrets/app.env");
    t.check(mode.stdout.trim(), equals("600"));
    const parsedHeaders = await t.sandbox.runShellOrThrow(
      ". ./.secrets/app.env && export EXTRA_HEADERS && node -e 'console.log(JSON.stringify(Object.keys(JSON.parse(process.env.EXTRA_HEADERS)).sort()))'",
    );
    t.check(parsedHeaders.stdout.trim(), equals('["X-Gateway-Id","X-Gateway-Secret"]'));
    // Echo secrets into command stdout so we verify automatic redaction across Invocation + secretEnvFile.
    const leaked = await t.sandbox.runShellOrThrow(
      ". ./.secrets/app.env && printf '%s %s %s' \\"$API_KEY\\" \\"$EXTRA_HEADERS\\" " + ${JSON.stringify(invocationSecret)},
    );
    t.check(leaked.exitCode, equals(0));
    await t.send("hello");
  },
});
`,
        "incomplete-group.eval.ts": `
import { defineEval } from "niceeval";
import { sandboxLayer, secretEnvFile } from "niceeval/sandbox";
export default defineEval({
  name: "incomplete-group",
  sandbox: sandboxLayer().before(
    secretEnvFile({
      id: "write-incomplete-env",
      path: "./.secrets/incomplete.env",
      vars: {
        EXTRA_HEADERS: {
          jsonFromEnv: {
            "X-Partial-Id": "TEST_PARTIAL_ID",
            "X-Partial-Secret": "TEST_PARTIAL_SECRET",
          },
          allOrNone: true,
        },
      },
    }),
  ),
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
        "exp-incomplete.ts": `
import { defineExperiment } from "niceeval";
import { defineSandboxAgent } from "niceeval/adapter";
import { shell } from "niceeval/sandbox";
import sandbox from "../sandbox.ts";
export default defineExperiment({
  name: "exp-incomplete",
  evals: ["incomplete-group"],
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

    const incompleteAttempt = await readPublishedAttempt("exp-incomplete");
    expect(incompleteAttempt.verdict).toBe("errored");
    incompleteGroupErrorText = incompleteAttempt.serialized;
  }, 60_000);

  afterAll(async () => {
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (projectDir) await rm(projectDir, { recursive: true, force: true });
  });

  test("secretEnvFile writes jsonFromEnv and redacts all registered secrets across scopes", () => {
    // Invocation-level, Agent-level, and secretEnvFile secrets must all be redacted from persisted records.
    expect(passedRecordText).not.toContain(invocationSecret);
    expect(passedRecordText).not.toContain(agentTokenSecret);
    expect(passedRecordText).not.toContain(appApiKey);
    expect(passedRecordText).not.toContain(gatewayId);
    expect(passedRecordText).not.toContain(gatewaySecret);
    expect(passedRecordText).toContain("<redacted>");

    // DirectAgent create/send + Invocation.before registrations must also redact persisted transcripts.
    expect(directRecordText).not.toContain(invocationSecret);
    expect(directRecordText).not.toContain(agentTokenSecret);
    expect(directRecordText).toContain("<redacted>");
  });

  test("secretEnvFile fails fast on incomplete allOrNone jsonFromEnv without leaking values", () => {
    expect(incompleteGroupErrorText).toContain("TEST_PARTIAL_ID");
    expect(incompleteGroupErrorText).toContain("TEST_PARTIAL_SECRET");
    expect(incompleteGroupErrorText).not.toContain("only-partial-id-secret");
  });

  test("resolveEnvCredential, resolveEnvMap, and NiceEvalCredentialsHandle support fallback chains and allOrNone groups", () => {
    const resolved = resolveEnvCredential(["MISSING_A", "PRESENT_B", "PRESENT_C"], {
      env: { PRESENT_B: "  value-b  ", PRESENT_C: "value-c" },
    });
    expect(resolved).toBe("value-b");
    expect(() => resolveEnvCredential(["MISSING_A", "MISSING_B"], { required: true, env: {} })).toThrow(
      /MISSING_A or MISSING_B/,
    );

    expect(
      resolveEnvMap(
        { "X-Id": "PAIR_ID", "X-Secret": ["PAIR_SECRET_PRIMARY", "PAIR_SECRET_FALLBACK"] },
        { allOrNone: true, env: {} },
      ),
    ).toEqual({});

    expect(() =>
      resolveEnvMap(
        { "X-Id": "PAIR_ID", "X-Secret": "PAIR_SECRET" },
        { allOrNone: true, env: { PAIR_ID: "only-id" } },
      ),
    ).toThrow(/PAIR_ID.*PAIR_SECRET/u);

    const store = createNiceEvalCredentials();
    const prevId = process.env.TEST_PAIR_ID_STORE;
    const prevSecret = process.env.TEST_PAIR_SECRET_STORE;
    try {
      process.env.TEST_PAIR_ID_STORE = "pair-id-val";
      process.env.TEST_PAIR_SECRET_STORE = "pair-secret-val";
      const headers = store.envMap(
        { "X-Id": "TEST_PAIR_ID_STORE", "X-Secret": "TEST_PAIR_SECRET_STORE" },
        { allOrNone: true },
      );
      expect(headers).toEqual({ "X-Id": "pair-id-val", "X-Secret": "pair-secret-val" });
      expect(store.sensitiveValues.has("pair-id-val")).toBe(true);
      expect(store.sensitiveValues.has("pair-secret-val")).toBe(true);
    } finally {
      if (prevId === undefined) delete process.env.TEST_PAIR_ID_STORE;
      else process.env.TEST_PAIR_ID_STORE = prevId;
      if (prevSecret === undefined) delete process.env.TEST_PAIR_SECRET_STORE;
      else process.env.TEST_PAIR_SECRET_STORE = prevSecret;
    }
  });

  test("secretEnvFile validates arguments", () => {
    expect(() =>
      secretEnvFile({ id: "bad-mode", path: "/tmp/a.env", vars: { A: "B" }, mode: "invalid" }),
    ).toThrow(/octal/);
    expect(() =>
      secretEnvFile({ id: "bad-var", path: "/tmp/a.env", vars: { "1BAD": "B" } }),
    ).toThrow(/environment variable name/);
    expect(() =>
      secretEnvFile({
        id: "bad-json-env",
        path: "/tmp/a.env",
        vars: { EXTRA: { jsonFromEnv: { "X-Bad": "1INVALID" } } },
      }),
    ).toThrow(/environment variable name/);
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
