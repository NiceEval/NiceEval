import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { OpenAIProvider, OpenRouterProvider } from "../../packages/niceeval/src/judge/provider.ts";
import {
  collectExpPlanWarnings,
  isSelfJudgeModelMatch,
} from "../../packages/niceeval/src/experiment/host/operations.ts";
import { decodeExpPlanDocument } from "../../packages/niceeval/src/experiment/host/cli/plan-protocol.ts";
import {
  decodeExpStartEvent,
  decodeExpTerminalEvent,
} from "../../packages/niceeval/src/experiment/host/cli/output-protocol.ts";

const REPO_ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const CLI_BIN = join(REPO_ROOT, "packages/niceeval/bin/niceeval.js");

describe("isSelfJudgeModelMatch", () => {
  test("matches identical model names case-insensitively with whitespace trimmed", () => {
    expect(isSelfJudgeModelMatch("gpt-5", "gpt-5")).toBe(true);
    expect(isSelfJudgeModelMatch(" GPT-5 ", "gpt-5")).toBe(true);
    expect(isSelfJudgeModelMatch("openai/gpt-5", "OPENAI/GPT-5")).toBe(true);
  });

  test("matches when one side has a provider/ prefix and bare names match", () => {
    expect(isSelfJudgeModelMatch("openai/gpt-5", "gpt-5")).toBe(true);
    expect(isSelfJudgeModelMatch("gpt-5", "openai/gpt-5")).toBe(true);
    expect(isSelfJudgeModelMatch("openrouter/openai/gpt-5", "openai/gpt-5")).toBe(true);
    expect(isSelfJudgeModelMatch("openai/gpt-5", "openrouter/openai/gpt-5")).toBe(true);
  });

  test("does not falsely match distinct models, distinct providers, or malformed prefixes", () => {
    expect(isSelfJudgeModelMatch("gpt-5", "gpt-5-mini")).toBe(false);
    expect(isSelfJudgeModelMatch("openai/gpt-5", "anthropic/gpt-5")).toBe(false);
    expect(isSelfJudgeModelMatch("openai/", "")).toBe(false);
    expect(isSelfJudgeModelMatch("/gpt-5", "gpt-5")).toBe(false);
    expect(isSelfJudgeModelMatch("", "gpt-5")).toBe(false);
  });
});

describe("collectExpPlanWarnings", () => {
  const gpt5Judge = OpenAIProvider({ model: "gpt-5", apiKey: "test-key" });
  const openRouterGpt5Judge = OpenRouterProvider({ model: "openai/gpt-5", apiKey: "test-key" });
  const claudeJudge = OpenAIProvider({ model: "claude-sonnet-4", apiKey: "test-key" });

  test("emits one deduplicated self-judge warning across multiple evals for exact and provider-prefixed matches", () => {
    const warnings = collectExpPlanWarnings({
      runs: [
        {
          experimentId: "exp-exact",
          model: "gpt-5",
          models: undefined,
          judge: undefined,
          timeoutMs: undefined,
          timeoutSource: undefined,
          selectedEvalIds: ["eval-a", "eval-b", "eval-c"],
        },
        {
          experimentId: "exp-prefixed",
          model: "gpt-5",
          models: undefined,
          judge: openRouterGpt5Judge,
          timeoutMs: undefined,
          timeoutSource: undefined,
          selectedEvalIds: ["eval-a", "eval-b"],
        },
      ],
      evals: [
        { id: "eval-a", judge: undefined, timeoutMs: undefined },
        { id: "eval-b", judge: undefined, timeoutMs: undefined },
        { id: "eval-c", judge: undefined, timeoutMs: undefined },
      ],
      configJudge: gpt5Judge,
      timeoutOverrideMs: undefined,
    });

    expect(warnings).toEqual([
      {
        code: "self-judge",
        experimentId: "exp-exact",
        message:
          'Experiment "exp-exact" uses model "gpt-5" while its effective Judge model is "gpt-5"; Judge assertions will suffer self-preference bias.',
      },
      {
        code: "self-judge",
        experimentId: "exp-prefixed",
        message:
          'Experiment "exp-prefixed" uses model "gpt-5" while its effective Judge model is "openai/gpt-5"; Judge assertions will suffer self-preference bias.',
      },
    ]);
  });

  test("checks all roles in multi-role models and skips non-matching roles", () => {
    const warnings = collectExpPlanWarnings({
      runs: [
        {
          experimentId: "multi-role",
          model: "claude-sonnet-4",
          models: {
            default: { model: "claude-sonnet-4", reasoningEffort: undefined },
            planner: { model: "openai/gpt-5", reasoningEffort: undefined },
            duplicate: { model: "openai/gpt-5", reasoningEffort: undefined },
          },
          judge: undefined,
          timeoutMs: undefined,
          timeoutSource: undefined,
          selectedEvalIds: ["eval-a", "eval-b"],
        },
      ],
      evals: [
        { id: "eval-a", judge: undefined, timeoutMs: undefined },
        { id: "eval-b", judge: undefined, timeoutMs: undefined },
      ],
      configJudge: gpt5Judge,
      timeoutOverrideMs: undefined,
    });

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({
      code: "self-judge",
      experimentId: "multi-role",
    });
    expect(warnings[0]?.message).toContain("openai/gpt-5");
    expect(warnings[0]?.evalId).toBeUndefined();
  });

  test("emits no self-judge warning when models differ or no judge provider is configured", () => {
    const distinct = collectExpPlanWarnings({
      runs: [
        {
          experimentId: "exp-ok",
          model: "gpt-5",
          models: undefined,
          judge: undefined,
          timeoutMs: undefined,
          timeoutSource: undefined,
          selectedEvalIds: ["eval-a"],
        },
      ],
      evals: [{ id: "eval-a", judge: undefined, timeoutMs: undefined }],
      configJudge: claudeJudge,
      timeoutOverrideMs: undefined,
    });
    expect(distinct).toEqual([]);

    const unconfigured = collectExpPlanWarnings({
      runs: [
        {
          experimentId: "exp-no-judge",
          model: "gpt-5",
          models: undefined,
          judge: "gpt-5",
          timeoutMs: undefined,
          timeoutSource: undefined,
          selectedEvalIds: ["eval-a"],
        },
      ],
      evals: [{ id: "eval-a", judge: "gpt-5", timeoutMs: undefined }],
      configJudge: undefined,
      timeoutOverrideMs: undefined,
    });
    expect(unconfigured).toEqual([]);
  });

  test("emits experiment-timeout-shorter-than-eval only when experiment timeout is strictly shorter without CLI --timeout", () => {
    const warnings = collectExpPlanWarnings({
      runs: [
        {
          experimentId: "fast-exp",
          model: undefined,
          models: undefined,
          judge: undefined,
          timeoutMs: 10_000,
          timeoutSource: "experiment",
          selectedEvalIds: ["slow-eval", "equal-eval", "shorter-eval", "unlimited-eval"],
        },
      ],
      evals: [
        { id: "slow-eval", judge: undefined, timeoutMs: 30_000 },
        { id: "equal-eval", judge: undefined, timeoutMs: 10_000 },
        { id: "shorter-eval", judge: undefined, timeoutMs: 5_000 },
        { id: "unlimited-eval", judge: undefined, timeoutMs: undefined },
      ],
      configJudge: undefined,
      timeoutOverrideMs: undefined,
    });

    expect(warnings).toEqual([
      {
        code: "experiment-timeout-shorter-than-eval",
        experimentId: "fast-exp",
        evalId: "slow-eval",
        message:
          'Experiment "fast-exp" timeoutMs (10000ms) is shorter than Eval "slow-eval" timeoutMs (30000ms) and will truncate it.',
      },
    ]);

    const overridden = collectExpPlanWarnings({
      runs: [
        {
          experimentId: "fast-exp",
          model: undefined,
          models: undefined,
          judge: undefined,
          timeoutMs: 5_000,
          timeoutSource: "flag",
          selectedEvalIds: ["slow-eval"],
        },
      ],
      evals: [{ id: "slow-eval", judge: undefined, timeoutMs: 30_000 }],
      configJudge: undefined,
      timeoutOverrideMs: 5_000,
    });
    expect(overridden).toEqual([]);
  });
});

describe("decodeExpPlanDocument with optional warnings", () => {
  const basePlan = {
    format: "niceeval.exp-plan",
    schemaVersion: 6,
    total: 1,
    evals: 1,
    configs: 1,
    attempts: 1,
    reused: 0,
    regradeJudgeCalls: { atMost: 0, unbounded: [] },
    matrix: [],
    plugins: [],
    groups: [],
  };

  test("decodes plan documents both without and with warnings", () => {
    const withoutWarnings = decodeExpPlanDocument(basePlan);
    expect(withoutWarnings.warnings).toBeUndefined();

    const withWarnings = decodeExpPlanDocument({
      ...basePlan,
      warnings: [
        {
          code: "self-judge",
          experimentId: "biased",
          message: 'Experiment "biased" uses model "gpt-5" while its effective Judge model is "gpt-5".',
        },
        {
          code: "experiment-timeout-shorter-than-eval",
          experimentId: "biased",
          evalId: "long-task",
          message:
            'Experiment "biased" timeoutMs (5000ms) is shorter than Eval "long-task" timeoutMs (20000ms) and will truncate it.',
        },
      ],
    });
    expect(withWarnings.warnings).toHaveLength(2);
    expect(withWarnings.warnings?.[0]?.code).toBe("self-judge");
    expect(withWarnings.warnings?.[1]?.evalId).toBe("long-task");
  });

  test("rejects unknown warning codes and excess warning properties", () => {
    expect(() =>
      decodeExpPlanDocument({
        ...basePlan,
        warnings: [
          {
            code: "unknown-warning",
            experimentId: "biased",
            message: "bad code",
          },
        ],
      }),
    ).toThrow();

    expect(() =>
      decodeExpPlanDocument({
        ...basePlan,
        warnings: [
          {
            code: "self-judge",
            experimentId: "biased",
            message: "extra field",
            extra: true,
          },
        ],
      }),
    ).toThrow();
  });
});

describe("niceeval exp CLI warning presentation", () => {
  let cwd: string;

  function cli(argv: string[]): Promise<{ readonly code: number; readonly out: string; readonly err: string }> {
    return new Promise((done) => {
      execFile(
        process.execPath,
        ["--conditions=niceeval-source", CLI_BIN, ...argv],
        {
          cwd,
          env: { ...process.env, NO_COLOR: "1", HOME: join(cwd, "home") },
          maxBuffer: 16 * 1024 * 1024,
        },
        (error, stdout, stderr) => {
          const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
          done({ code, out: stdout, err: stderr });
        },
      );
    });
  }

  beforeAll(async () => {
    cwd = await mkdtemp(join(await realpath(tmpdir()), "niceeval-exp-plan-warnings-"));
    await Promise.all([
      mkdir(join(cwd, "evals"), { recursive: true }),
      mkdir(join(cwd, "experiments"), { recursive: true }),
      mkdir(join(cwd, "home"), { recursive: true }),
    ]);

    await writeFile(
      join(cwd, "package.json"),
      JSON.stringify({ name: "exp-plan-warnings-fixture", private: true, type: "module" }),
    );

    await writeFile(
      join(cwd, "niceeval.config.ts"),
      [
        `import { defineConfig } from "niceeval";`,
        `import { OpenAIProvider } from "niceeval/judge";`,
        `export default defineConfig({`,
        `  judgeProvider: OpenAIProvider({ model: "openai/gpt-5", apiKey: "test-key" }),`,
        `});`,
        ``,
      ].join("\n"),
    );

    await writeFile(
      join(cwd, "evals", "slow.eval.ts"),
      [
        `import { defineEval } from "niceeval";`,
        `export default defineEval({`,
        `  timeoutMs: 30_000,`,
        `  async test(t) {`,
        `    await t.send("hello");`,
        `  },`,
        `});`,
        ``,
      ].join("\n"),
    );

    await writeFile(
      join(cwd, "evals", "quick.eval.ts"),
      [
        `import { defineEval } from "niceeval";`,
        `export default defineEval({`,
        `  timeoutMs: 5_000,`,
        `  async test(t) {`,
        `    await t.send("hello");`,
        `  },`,
        `});`,
        ``,
      ].join("\n"),
    );

    await writeFile(
      join(cwd, "experiments", "warned.ts"),
      [
        `import { defineExperiment } from "niceeval";`,
        `import { noopAgent } from "niceeval/adapter";`,
        `export default defineExperiment({`,
        `  adapter: noopAgent({ kind: "direct" }),`,
        `  model: "gpt-5",`,
        `  timeoutMs: 10_000,`,
        `  evals: ["slow", "quick"],`,
        `  attempts: 1,`,
        `});`,
        ``,
      ].join("\n"),
    );

    await writeFile(
      join(cwd, "experiments", "clean.ts"),
      [
        `import { defineExperiment } from "niceeval";`,
        `import { noopAgent } from "niceeval/adapter";`,
        `export default defineExperiment({`,
        `  adapter: noopAgent({ kind: "direct" }),`,
        `  model: "claude-sonnet-4",`,
        `  timeoutMs: 60_000,`,
        `  evals: ["slow", "quick"],`,
        `  attempts: 1,`,
        `});`,
        ``,
      ].join("\n"),
    );
  });

  afterAll(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  test("exp --dry prints human warnings and exp --dry --json includes validated warnings while omitting empty warnings", async () => {
    const dryText = await cli(["exp", "warned", "--dry"]);
    expect(dryText.code, dryText.err).toBe(0);
    expect(dryText.out).toContain("  warning (self-judge):");
    expect(dryText.out).toContain("  warning (experiment-timeout-shorter-than-eval):");
    expect(dryText.out).toContain("10000ms");
    expect(dryText.out).toContain("30000ms");

    const dryJson = await cli(["exp", "warned", "--dry", "--json"]);
    expect(dryJson.code, dryJson.err).toBe(0);
    const decoded = decodeExpPlanDocument(JSON.parse(dryJson.out));
    expect(decoded.warnings?.map((warning) => warning.code)).toEqual([
      "self-judge",
      "experiment-timeout-shorter-than-eval",
    ]);
    expect(decoded.warnings?.[0]?.evalId).toBeUndefined();
    expect(decoded.warnings?.[1]?.evalId).toBe("slow");

    const overriddenDryJson = await cli(["exp", "warned", "--dry", "--json", "--timeout", "4000"]);
    expect(overriddenDryJson.code, overriddenDryJson.err).toBe(0);
    const decodedOverridden = decodeExpPlanDocument(JSON.parse(overriddenDryJson.out));
    expect(decodedOverridden.warnings?.map((warning) => warning.code)).toEqual(["self-judge"]);

    const cleanDryJson = await cli(["exp", "clean", "--dry", "--json"]);
    expect(cleanDryJson.code, cleanDryJson.err).toBe(0);
    const rawClean = JSON.parse(cleanDryJson.out) as Record<string, unknown>;
    expect("warnings" in rawClean).toBe(false);
    expect(decodeExpPlanDocument(rawClean).warnings).toBeUndefined();
  }, 30_000);

  test("non-dry exp emits warnings in human stderr and as NDJSON warning events after start in --json mode", async () => {
    const humanRun = await cli(["exp", "warned"]);
    expect(humanRun.code, humanRun.err).toBe(0);
    expect(humanRun.err).toContain("warning (self-judge):");
    expect(humanRun.err).toContain("warning (experiment-timeout-shorter-than-eval):");

    const jsonRun = await cli(["exp", "warned", "--rerun=all", "--json"]);
    expect(jsonRun.code, jsonRun.err).toBe(0);
    const lines = jsonRun.out
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(decodeExpStartEvent(lines[0]).event).toBe("start");
    expect(decodeExpTerminalEvent(lines.at(-1)).type).toBe("receipt");

    const warningEvents = lines.filter((line) => line.event === "warning");
    expect(warningEvents.map((event) => event.code)).toEqual([
      "self-judge",
      "experiment-timeout-shorter-than-eval",
    ]);
    expect(warningEvents[0]?.experimentId).toBe("warned");
    expect(warningEvents[1]?.evalId).toBe("slow");
  }, 30_000);
});
