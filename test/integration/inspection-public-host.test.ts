import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { Effect } from "effect";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { experimentHost } from "niceeval/experiment/host";
import {
  PUBLIC_BUNDLE_SCHEMA_VERSION,
  PublicRedactionError,
  assertPublicTextSafe,
  createBundleInspectionReader,
  decodeInspectionBundle,
  encodeInspectionBundle,
  publicAttemptKey,
  type InspectionBundleV1,
} from "niceeval/inspection";
import {
  discoverProjectEvals,
  exportInspectionBundle,
  exportPublicBundle,
  withInspectionReader,
} from "niceeval/inspection/host";
import { runCliInProcess } from "../../packages/niceeval/src/cli/in-process.ts";

async function runProjectExperiment(cwd: string, experimentSelector: string): Promise<string> {
  const planned = await Effect.runPromise(
    experimentHost.invocation.plan({
      cwd,
      experimentSelector,
      config: { maxConcurrency: 1 },
      overrides: { rerun: "all" },
    }),
  );
  if (planned.status !== "ready") {
    throw new Error(`Could not plan ${experimentSelector}: ${JSON.stringify(planned)}`);
  }
  const result = await Effect.runPromise(experimentHost.invocation.run({ plan: planned.plan }));
  return result.receipt.createdRunIds[0]!;
}

describe("Inspection public host upgrades: firstUserPrompt, query redaction, and discoverProjectEvals", () => {
  let cwd = "";
  let archiveCwd = "";
  let emptyCwd = "";
  let runId = "";
  let archiveRunId = "";
  let sentinelPath = "";

  const secretValue = "host-reader-secret-999111";
  const longPromptBody = "p".repeat(2_350);

  beforeAll(async () => {
    cwd = await mkdtemp(join(tmpdir(), "niceeval-inspection-public-host-"));
    emptyCwd = await mkdtemp(join(tmpdir(), "niceeval-discover-empty-"));
    archiveCwd = await mkdtemp(join(tmpdir(), "niceeval-archive-prompt-"));
    sentinelPath = join(cwd, "must-not-execute.txt");
    await mkdir(join(cwd, "evals", "pilot"), { recursive: true });
    await mkdir(join(cwd, "evals", "pilot-extra"), { recursive: true });
    await mkdir(join(cwd, "evals", "folder-case"), { recursive: true });
    await mkdir(join(cwd, "experiments"), { recursive: true });

    await writeFile(
      join(cwd, "niceeval.config.ts"),
      `import { defineConfig } from "niceeval";
export default defineConfig({ maxConcurrency: 1 });
`,
    );

    await writeFile(
      join(cwd, ".env"),
      `CUSTOM_API_KEY=${secretValue}
`,
    );

    await writeFile(
      join(cwd, "agent.ts"),
      `import { completeEvidenceCoverage, defineAgent } from "niceeval/adapter";

export const echoAgent = defineAgent({
  name: "public-host-echo",
  evidenceCoverage: completeEvidenceCoverage,
  async send(input) {
    const reply = "Reply: " + input.text + " MARKER key=${secretValue} path=/home/alice/work/app";
    return {
      status: "completed",
      data: reply,
      events: [
        {
          type: "message",
          role: "assistant",
          text: reply,
        },
      ],
    };
  },
});
`,
    );

    await writeFile(
      join(cwd, "evals", "pilot", "multi-turn.eval.ts"),
      `import { defineScoreEval } from "niceeval";
import { includes } from "niceeval/expect";

export default defineScoreEval({
  title: "Multi-turn Prompt Capture",
  domain: "inspection",
  description: "Captures first user prompt and redacts secrets",
  tags: ["pilot", "fast"],
  async test(t) {
    const first = await t.send("First prompt with ${secretValue} at /home/alice/notes.md MARKER");
    await t.send("Second follow-up prompt");
    t.check(first.reply, includes("Reply:")).score(5).label("got reply");
  },
});
`,
    );

    await writeFile(
      join(cwd, "evals", "pilot", "whitespace-first.eval.ts"),
      `import { defineScoreEval } from "niceeval";
import { includes } from "niceeval/expect";

export default defineScoreEval({
  title: "Whitespace Skip Prompt",
  domain: "inspection",
  description: "Skips whitespace-only first user message",
  tags: ["pilot"],
  async test(t) {
    await t.send("   \\n\\t  ");
    const second = await t.send("Second non-empty user prompt");
    t.check(second.reply, includes("Second non-empty")).score(5).label("got second reply");
  },
});
`,
    );

    await writeFile(
      join(cwd, "evals", "pilot", "long-prompt.eval.ts"),
      `import { defineScoreEval } from "niceeval";
import { includes } from "niceeval/expect";

const LONG_PROMPT = "LONG_START:" + "p".repeat(2350) + ":LONG_END";

export default defineScoreEval({
  description: "Bounds long user prompts sensibly",
  tags: ["pilot", "slow"],
  async test(t) {
    const turn = await t.send(LONG_PROMPT);
    t.check(turn.reply, includes("LONG_START:")).score(5).label("bounded prompt");
  },
});
`,
    );

    await writeFile(
      join(cwd, "evals", "pilot", "no-send.eval.ts"),
      `import { defineScoreEval } from "niceeval";
import { equals } from "niceeval/expect";

export default defineScoreEval({
  description: "Eval with zero agent turns",
  tags: ["pilot", "fast"],
  async test(t) {
    t.check(1 + 1, equals(2)).score(2).label("pure math");
  },
});
`,
    );

    await writeFile(
      join(cwd, "evals", "pilot-extra", "guarded-pass.eval.ts"),
      `import { writeFileSync } from "node:fs";
import { defineEval } from "niceeval";
import { equals } from "niceeval/expect";

export default defineEval({
  title: "Guarded Pass Eval",
  domain: "safety",
  description: "Must never execute during discovery",
  tags: ["fast", "pass-only"],
  async test(t) {
    writeFileSync(${JSON.stringify(sentinelPath)}, "EXECUTED");
    t.check(true, equals(true));
  },
});
`,
    );

    await writeFile(
      join(cwd, "evals", "folder-case", "eval.ts"),
      `import { defineEval } from "niceeval";
import { equals } from "niceeval/expect";

export const id = "custom/declared-folder";

export default defineEval({
  title: "Declared Folder Eval",
  tags: ["declared"],
  async test(t) {
    t.check(1, equals(1));
  },
});
`,
    );

    await writeFile(
      join(cwd, "evals", "pilot", "dataset.eval.ts"),
      `import { defineScoreEval } from "niceeval";
import { equals } from "niceeval/expect";

export default {
  beta: defineScoreEval({
    title: "Dataset Beta",
    domain: "fanout",
    description: "Keyed dataset beta",
    tags: ["dataset"],
    async test(t) {
      t.check(1, equals(1)).score(1);
    },
  }),
  alpha: defineScoreEval({
    title: "Dataset Alpha",
    domain: "fanout",
    description: "Keyed dataset alpha",
    tags: ["dataset", "fast"],
    async test(t) {
      t.check(1, equals(1)).score(1);
    },
  }),
};
`,
    );

    await writeFile(
      join(cwd, "experiments", "pilot-exp.ts"),
      `import { defineExperiment } from "niceeval";
import { echoAgent } from "../agent.ts";

export default defineExperiment({
  displayName: "Pilot Experiment",
  adapter: echoAgent,
  model: "mock-model-public-host",
  evals: ["pilot/multi-turn", "pilot/whitespace-first", "pilot/long-prompt", "pilot/no-send"],
});
`,
    );

    runId = await runProjectExperiment(cwd, "pilot-exp");

    // Prepare an archived Record store by upgrading a v3 record to archive format (mirroring run-archive.test.ts)
    await mkdir(join(archiveCwd, "evals"), { recursive: true });
    await mkdir(join(archiveCwd, "experiments"), { recursive: true });
    await writeFile(
      join(archiveCwd, "niceeval.config.ts"),
      `import { defineConfig } from "niceeval";
export default defineConfig({ maxConcurrency: 1 });
`,
    );
    await writeFile(
      join(archiveCwd, "agent.ts"),
      `import { completeEvidenceCoverage, defineAgent } from "niceeval/adapter";
export const agent = defineAgent({
  name: "archive-echo",
  evidenceCoverage: completeEvidenceCoverage,
  async send(input) {
    return { status: "completed", data: "ok:" + input.text, events: [{ type: "message", role: "assistant", text: "ok:" + input.text }] };
  },
});
`,
    );
    await writeFile(
      join(archiveCwd, "evals", "archived-prompt.eval.ts"),
      `import { defineScoreEval } from "niceeval";
import { includes } from "niceeval/expect";
export default defineScoreEval({
  description: "Archived conversation prompt test",
  async test(t) {
    await t.send("   ");
    const turn = await t.send("Archived user prompt text");
    t.check(turn.reply, includes("ok:")).score(1);
  },
});
`,
    );
    await writeFile(
      join(archiveCwd, "experiments", "arch-exp.ts"),
      `import { defineExperiment } from "niceeval";
import { agent } from "../agent.ts";
export default defineExperiment({ adapter: agent, model: "mock-arch" });
`,
    );

    archiveRunId = await runProjectExperiment(archiveCwd, "arch-exp");
    await rename(join(archiveCwd, ".niceeval", "record-4.sqlite"), join(archiveCwd, ".niceeval", "record-3.sqlite"));

    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const exitCode = await runCliInProcess({
      argv: ["run", "upgrade"],
      cwd: archiveCwd,
      env: { NO_COLOR: "1" },
      stdin: Readable.from([]),
      stdout,
      stderr,
    });
    if (exitCode !== 0) {
      throw new Error(`run upgrade failed (${exitCode}): ${stdout.read()?.toString() ?? ""}${stderr.read()?.toString() ?? ""}`);
    }
  }, 60_000);

  afterAll(async () => {
    await Promise.all(
      [cwd, archiveCwd, emptyCwd].filter(Boolean).map((dir) => rm(dir, { recursive: true, force: true })),
    );
  });

  test("populates bounded firstUserPrompt on InspectionCellSnapshot, redacts automatically, and round-trips through bundle", async () => {
    // Raw read (no redaction)
    const rawSnap = await withInspectionReader({ cwd }, (reader) => reader.readRunSnapshot(runId));
    const cellByEval = new Map(rawSnap.cells.map((cell) => [cell.evalId, cell]));

    expect(cellByEval.get("pilot/multi-turn")?.firstUserPrompt).toBe(
      `First prompt with ${secretValue} at /home/alice/notes.md MARKER`,
    );
    expect(cellByEval.get("pilot/whitespace-first")?.firstUserPrompt).toBe("Second non-empty user prompt");

    const longPrompt = cellByEval.get("pilot/long-prompt")?.firstUserPrompt;
    expect(typeof longPrompt).toBe("string");
    expect(longPrompt!.length).toBeLessThanOrEqual(2_000);
    expect(longPrompt!.startsWith(`LONG_START:${longPromptBody.slice(0, 100)}`)).toBe(true);
    expect(longPrompt!.endsWith("…")).toBe(true);
    expect(longPrompt).not.toContain(":LONG_END");

    expect(cellByEval.get("pilot/no-send")?.firstUserPrompt).toBeNull();

    // Redacted read (both readRunSnapshot and readExperimentSnapshot redact firstUserPrompt)
    const redacted = await withInspectionReader(
      { cwd, redaction: { envFile: ".env", includeProcessEnv: false } },
      async (reader) => {
        const runSnap = await reader.readRunSnapshot(runId);
        const expSnap = await reader.readExperimentSnapshot("pilot-exp");
        return { runSnap, expSnap };
      },
    );

    const expectedRedactedPrompt = "First prompt with [redacted-custom_api_key] at /home/[user]/notes.md MARKER";
    const redactedRunCell = redacted.runSnap.cells.find((cell) => cell.evalId === "pilot/multi-turn");
    const redactedExpCell = redacted.expSnap.cells.find((cell) => cell.evalId === "pilot/multi-turn");
    expect(redactedRunCell?.firstUserPrompt).toBe(expectedRedactedPrompt);
    expect(redactedExpCell?.firstUserPrompt).toBe(expectedRedactedPrompt);
    expect(JSON.stringify(redacted.runSnap)).not.toContain(secretValue);
    expect(JSON.stringify(redacted.runSnap)).not.toContain("/home/alice/");

    // Bundle export, encode/decode, and in-memory reader preserve firstUserPrompt
    const bundle = await exportInspectionBundle({
      cwd,
      redaction: { envFile: ".env", includeProcessEnv: false },
    });
    const encoded = encodeInspectionBundle(bundle);
    expect(encoded).not.toContain(secretValue);
    const decoded = decodeInspectionBundle(encoded);
    const bundleReader = createBundleInspectionReader(decoded);
    const bundleRun = await bundleReader.readRunSnapshot(runId);
    expect(bundleRun.cells.find((cell) => cell.evalId === "pilot/multi-turn")?.firstUserPrompt).toBe(
      expectedRedactedPrompt,
    );
    expect(bundleRun.cells.find((cell) => cell.evalId === "pilot/no-send")?.firstUserPrompt).toBeNull();

    // Backward compatibility: older bundle missing firstUserPrompt on cells still decodes cleanly
    const legacyBundle: InspectionBundleV1 = {
      ...decoded,
      runs: decoded.runs.map((run) => ({
        ...run,
        cells: run.cells.map(({ firstUserPrompt: _omitted, ...rest }) => rest),
      })),
    };
    const decodedLegacy = decodeInspectionBundle(JSON.stringify(legacyBundle));
    expect(decodedLegacy.runs[0]?.cells[0]?.firstUserPrompt).toBeUndefined();
  });

  test("redacts reader.query.inspect(...) outputs when redaction is configured without double-redacting internal calls", async () => {
    const rawRun = await withInspectionReader({ cwd }, (reader) => reader.readRunSnapshot(runId));
    const multiTurnLocator = rawRun.cells.find((cell) => cell.evalId === "pilot/multi-turn")!.locator!;

    // Without redaction: query.inspect returns raw unredacted content
    const rawTrace = await withInspectionReader({ cwd }, (reader) =>
      reader.query.inspect({ kind: "attempt.trace", locator: multiTurnLocator }),
    );
    expect(JSON.stringify(rawTrace)).toContain(secretValue);
    expect(JSON.stringify(rawTrace)).toContain("/home/alice/");

    const firstMessageItemId = rawTrace.trace.conversation.items.find((item) => item.kind === "message")!.itemId;

    // With redaction + non-idempotent extraPattern to detect accidental double-redaction
    const customPattern = { pattern: /MARKER/g, replacement: "[MARKER_ONCE]" };
    const redactedResult = await withInspectionReader(
      {
        cwd,
        redaction: {
          envFile: ".env",
          includeProcessEnv: false,
          extraPatterns: [customPattern],
        },
      },
      async (reader) => {
        const traceDoc = await reader.query.inspect({ kind: "attempt.trace", locator: multiTurnLocator });
        const detailDoc = await reader.query.inspect({
          kind: "attempt.trace.detail",
          locator: multiTurnLocator,
          selector: { kind: "item", itemId: firstMessageItemId },
        });
        const attemptDetail = await reader.readAttemptDetail(multiTurnLocator);
        const runSnap = await reader.readRunSnapshot(runId);
        return { traceDoc, detailDoc, attemptDetail, runSnap };
      },
    );

    const traceJson = JSON.stringify(redactedResult.traceDoc);
    expect(traceJson).not.toContain(secretValue);
    expect(traceJson).not.toContain("/home/alice/");
    expect(traceJson).toContain("[redacted-custom_api_key]");
    expect(traceJson).toContain("/home/[user]/");
    expect(traceJson).toContain("[MARKER_ONCE]");
    expect(traceJson).not.toContain("[[MARKER_ONCE]_ONCE]");

    const detailJson = JSON.stringify(redactedResult.detailDoc);
    expect(detailJson).not.toContain(secretValue);
    expect(detailJson).not.toContain("/home/alice/");
    expect(detailJson).toContain("[redacted-custom_api_key]");
    expect(detailJson).toContain("[MARKER_ONCE]");
    expect(detailJson).not.toContain("[[MARKER_ONCE]_ONCE]");

    // Internal runOperation calls used by readAttemptDetail and readRunSnapshot are only redacted once
    const attemptDetailJson = JSON.stringify(redactedResult.attemptDetail);
    expect(attemptDetailJson).toContain("[MARKER_ONCE]");
    expect(attemptDetailJson).not.toContain("[[MARKER_ONCE]_ONCE]");
    const runSnapJson = JSON.stringify(redactedResult.runSnap);
    expect(runSnapJson).toContain("[MARKER_ONCE]");
    expect(runSnapJson).not.toContain("[[MARKER_ONCE]_ONCE]");

    // Fail-closed secret check triggers PublicRedactionError with query:<kind> label when a secret survives redaction
    await expect(
      withInspectionReader(
        {
          cwd,
          redaction: {
            secrets: [{ key: "SELF_REF", value: "[redacted-self_ref]" }],
            extraPatterns: [{ pattern: /MARKER/g, replacement: "[redacted-self_ref]" }],
          },
        },
        (reader) => reader.query.inspect({ kind: "attempt.trace", locator: multiTurnLocator }),
      ),
    ).rejects.toMatchObject({
      name: PublicRedactionError.name,
      code: "unredacted-secret-detected",
      targetLabel: "query:attempt.trace",
    });
  });

  test("discoverProjectEvals discovers metadata deterministically with prefix/tag filters without executing test()", async () => {
    const all = await discoverProjectEvals({ cwd });

    expect(existsSync(sentinelPath)).toBe(false);
    expect(all.map((entry) => entry.evalId)).toEqual([
      "custom/declared-folder",
      "pilot-extra/guarded-pass",
      "pilot/dataset/alpha",
      "pilot/dataset/beta",
      "pilot/long-prompt",
      "pilot/multi-turn",
      "pilot/no-send",
      "pilot/whitespace-first",
    ]);

    expect(all).toEqual([
      {
        evalId: "custom/declared-folder",
        kind: "pass",
        title: "Declared Folder Eval",
        domain: null,
        description: null,
        tags: ["declared"],
      },
      {
        evalId: "pilot-extra/guarded-pass",
        kind: "pass",
        title: "Guarded Pass Eval",
        domain: "safety",
        description: "Must never execute during discovery",
        tags: ["fast", "pass-only"],
      },
      {
        evalId: "pilot/dataset/alpha",
        kind: "score",
        title: "Dataset Alpha",
        domain: "fanout",
        description: "Keyed dataset alpha",
        tags: ["dataset", "fast"],
      },
      {
        evalId: "pilot/dataset/beta",
        kind: "score",
        title: "Dataset Beta",
        domain: "fanout",
        description: "Keyed dataset beta",
        tags: ["dataset"],
      },
      {
        evalId: "pilot/long-prompt",
        kind: "score",
        title: null,
        domain: null,
        description: "Bounds long user prompts sensibly",
        tags: ["pilot", "slow"],
      },
      {
        evalId: "pilot/multi-turn",
        kind: "score",
        title: "Multi-turn Prompt Capture",
        domain: "inspection",
        description: "Captures first user prompt and redacts secrets",
        tags: ["pilot", "fast"],
      },
      {
        evalId: "pilot/no-send",
        kind: "score",
        title: null,
        domain: null,
        description: "Eval with zero agent turns",
        tags: ["pilot", "fast"],
      },
      {
        evalId: "pilot/whitespace-first",
        kind: "score",
        title: "Whitespace Skip Prompt",
        domain: "inspection",
        description: "Skips whitespace-only first user message",
        tags: ["pilot"],
      },
    ]);

    // Prefix filter matches exact evalId or `${prefix}/...` (excluding `pilot-extra/*`)
    const pilotOnly = await discoverProjectEvals({ cwd, prefix: "pilot" });
    const pilotTrailingSlash = await discoverProjectEvals({ cwd, prefix: "pilot/" });
    expect(pilotOnly.map((entry) => entry.evalId)).toEqual([
      "pilot/dataset/alpha",
      "pilot/dataset/beta",
      "pilot/long-prompt",
      "pilot/multi-turn",
      "pilot/no-send",
      "pilot/whitespace-first",
    ]);
    expect(pilotTrailingSlash).toEqual(pilotOnly);

    // Exact evalId match via prefix
    const exactOnly = await discoverProjectEvals({ cwd, prefix: "pilot/multi-turn" });
    expect(exactOnly.map((entry) => entry.evalId)).toEqual(["pilot/multi-turn"]);

    // Tag filter alone and combined with prefix
    const fastOnly = await discoverProjectEvals({ cwd, tag: "fast" });
    expect(fastOnly.map((entry) => entry.evalId)).toEqual([
      "pilot-extra/guarded-pass",
      "pilot/dataset/alpha",
      "pilot/multi-turn",
      "pilot/no-send",
    ]);

    const pilotFast = await discoverProjectEvals({ cwd, prefix: "pilot", tag: "fast" });
    expect(pilotFast.map((entry) => entry.evalId)).toEqual([
      "pilot/dataset/alpha",
      "pilot/multi-turn",
      "pilot/no-send",
    ]);

    // Empty project without evals/ returns empty array
    expect(await discoverProjectEvals({ cwd: emptyCwd })).toEqual([]);

    expect(existsSync(sentinelPath)).toBe(false);
  });

  test("reads firstUserPrompt from archived conversation fallback after record upgrade", async () => {
    const upgradedRun = await withInspectionReader({ cwd: archiveCwd }, (reader) =>
      reader.readRunSnapshot(archiveRunId),
    );
    expect(upgradedRun.cells).toHaveLength(1);
    expect(upgradedRun.cells[0]?.firstUserPrompt).toBe("Archived user prompt text");
  });

  test("exportPublicBundle produces a locator-free, fail-closed public snapshot", async () => {
    const bundle = await exportPublicBundle({
      cwd,
      filter: { runIds: [runId] },
      redaction: { envFile: ".env", placeholder: "[REDACTED]" },
    });
    expect(bundle.schemaVersion).toBe(PUBLIC_BUNDLE_SCHEMA_VERSION);
    expect(bundle.runs).toHaveLength(1);
    const run = bundle.runs[0]!;
    const cell = run.cells.find((entry) => entry.evalId === "pilot/multi-turn");
    expect(cell).toBeDefined();
    expect("locator" in cell!).toBe(false);
    expect("originRunId" in cell!).toBe(false);
    expect(cell?.attemptKey).toBe(publicAttemptKey(runId, "pilot/multi-turn", 0));
    expect(cell?.firstUserPrompt).toContain("[REDACTED]");
    expect(cell?.firstUserPrompt).not.toContain(secretValue);

    const projected = bundle.attempts[cell!.attemptKey!];
    expect(projected).toBeDefined();
    expect("locator" in projected!).toBe(false);
    expect("diagnostics" in projected!).toBe(false);
    expect("agentInstall" in projected!).toBe(false);
    expect(projected?.messages.filter((m) => m.role === "user").map((m) => m.text)).toHaveLength(2);
    expect(projected?.assertions.some((a) => a.label === "got reply")).toBe(true);

    const serialized = JSON.stringify(bundle);
    expect(serialized).not.toContain(secretValue);
    expect(serialized).not.toContain("/home/alice/");
    expect(() =>
      assertPublicTextSafe(serialized, {
        secrets: [{ key: "CUSTOM_API_KEY", value: secretValue }],
        placeholder: "[REDACTED]",
      }),
    ).not.toThrow();
  });
});
