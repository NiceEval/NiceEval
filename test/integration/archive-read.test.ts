import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { invokeCli } from "./fixtures/judge-harness/harness.ts";
import { createArchiveProject, type ArchiveProject } from "./fixtures/run-archive/project.ts";

const samples = fileURLToPath(new URL("./fixtures/run-archive/v1", import.meta.url));
const SOURCE_LINE = "Reading 2 archived runs. This project has no result store.";
const COMPLETE = "@17PQWZAK230T3";
const PARTIAL = "@1CSR8JX75XYKK";
const UNCOLLECTED = "@12B8WBQ8W1H9G";
const TOO_LARGE = "@1W4XF3356APXT";

describe("released archives", () => {
  let cwd: string;
  const show = async (...argv: readonly string[]) => {
    const { code, stdout, stderr } = await invokeCli(cwd, ["show", ...argv]);
    expect(code, stderr).toBe(0);
    return stdout;
  };
  const json = async (...argv: readonly string[]): Promise<any> =>
    Object.assign({}, ...(await show(...argv, "--json")).split("\n").filter(Boolean).map((line) => JSON.parse(line)));

  beforeAll(async () => {
    cwd = await mkdtemp(join(tmpdir(), "niceeval-archive-read-"));
    await mkdir(join(cwd, ".niceeval"));
    await cp(samples, join(cwd, ".niceeval", "archive"), { recursive: true });
  });
  afterAll(() => rm(cwd, { recursive: true, force: true }));

  // @feature docs/feature/result-retention/README.md#archive-roundtrip
  test("show the conversation, and open its Turns and tool calls by ID", async () => {
    const { trace } = await json(COMPLETE, "execution");
    expect(trace.conversation.state).toBe("complete");
    expect(
      trace.conversation.items.map(({ kind, role, text, tool, outcome, summary }: any) =>
        [kind, role ?? tool ?? outcome, text ?? summary],
      ),
    ).toEqual([
      ["message", "user", "把 a.txt 改名为 b.txt 🙂"],
      ["tool-call", "shell", undefined],
      ["tool-result", "completed", undefined],
      ["thinking-summary", undefined, "rename"],
      ["message", "assistant", "Done.\n"],
    ]);
    const [{ turnId }] = trace.conversation.turns;
    expect(await show(COMPLETE, turnId)).toContain("把 a.txt 改名为 b.txt 🙂");
    const { toolOccurrenceId } = trace.conversation.items[1];
    expect(await show(COMPLETE, toolOccurrenceId)).toContain("mv a.txt b.txt");
  });

  // @feature docs/feature/result-retention/README.md#archive-roundtrip
  test("tell apart partial, omitted and never collected conversations", async () => {
    const states = [];
    for (const locator of [COMPLETE, PARTIAL, UNCOLLECTED, TOO_LARGE])
      states.push((await json(locator)).attempt.sections.conversation.state);
    expect(states).toEqual(["available", "partial", "not-recorded", "not-archived"]);
  });

  // @feature docs/feature/result-retention/README.md#archive-roundtrip
  test("mark every part that an archive does not keep as not archived", async () => {
    const { attempt } = await json(COMPLETE);
    expect(attempt.source).toBe("archive");
    expect(attempt.sections).toMatchObject(
      Object.fromEntries(
        ["sources", "diff", "artifacts", "timing", "usage", "commands", "diagnostics"].map((name) => [
          name,
          { state: "not-archived" },
        ]),
      ),
    );
    for (const aspect of ["diff", "timing", "usage", "source", "artifacts"]) {
      const text = await show(COMPLETE, aspect);
      expect(text, aspect).toContain("not archived");
      expect(text, aspect).not.toContain("not recorded");
    }
  });

  // @feature docs/feature/result-retention/README.md#archive-roundtrip
  test("keep Assertion results, duration, tokens and costs", async () => {
    const assertions = await show(COMPLETE, "assertions");
    expect(assertions).toMatch(/passed +entry-1 · file exists/);
    expect(assertions).toMatch(/Measured +1\.5/);
    expect(await show(COMPLETE, "timing")).toMatch(/Total duration +1500\.5 ms/);
    const usage = await show(COMPLETE, "usage");
    for (const value of [/1200 \(available/, /340 \(available/, /USD +0\.0125 +reported/]) expect(usage).toMatch(value);
    const run = await show("run:run-first");
    expect(run).toMatch(/Usage\n\s*\n +State +not archived/);
    expect(run).toMatch(/Input including cache +3600/);
  });

  // @feature docs/feature/result-retention/README.md#archive-roundtrip
  test("name the archive on the first line of text output only", async () => {
    for (const argv of [["runs"], ["run:run-first"], [COMPLETE], [COMPLETE, "diff"]])
      expect((await show(...argv)).split("\n")[0], argv.join(" ")).toBe(SOURCE_LINE);
    const compared = await invokeCli(cwd, ["compare", "run:run-first", "--", "run:run-second"]);
    expect(compared.stdout.split("\n")[0], compared.stderr).toBe(SOURCE_LINE);
    const document = await show(COMPLETE, "--json");
    expect(document).not.toContain(SOURCE_LINE);
    expect(JSON.parse(document.split("\n")[0]!).source.kind).toBe("project-archive");
  });
});

describe("a project that is upgraded", () => {
  let project: ArchiveProject;
  const seen: Record<"archives" | "upgraded", { current: string; text: string; attempt: any; assertion: string }> = {} as never;

  beforeAll(async () => {
    project = await createArchiveProject("niceeval-archive-read");
    const { cli, json, store } = project;
    await cli("exp", "all/verdicts", "passes");
    const { runs } = await json("run", "list");
    const [locator] = (await json("show", `run:${runs[0].runId}`)).evidence.refs;
    await rm(store);
    const read = async () => {
      const { assertions } = await json("show", locator, "assertions");
      return {
        current: (await cli("show")).stdout,
        text: (await cli("show", locator)).stdout,
        attempt: (await json("show", locator)).attempt,
        assertion: (await cli("show", locator, assertions[0].entryId, "--full")).stdout,
      };
    };
    seen.archives = await read();
    await cli("run", "upgrade");
    seen.upgraded = await read();
  }, 60_000);
  afterAll(() => project?.dispose());

  // @feature docs/feature/result-retention/README.md#archive-roundtrip
  test("reads the same results from the archives and from the new store", () => {
    expect(seen.upgraded.attempt).toEqual(seen.archives.attempt);
    const line = /^Reading 1 archived run\. This project has no result store\.\n/;
    for (const text of [seen.archives.current, seen.archives.text]) expect(text).toMatch(line);
    for (const text of [seen.upgraded.current, seen.upgraded.text]) expect(text).not.toMatch(line);
    for (const { text } of Object.values(seen)) expect(text).toMatch(/Source +archive/);
  });

  // @feature docs/feature/result-retention/README.md#archive-roundtrip
  test("opens an Assertion and says that its evidence is not archived", () => {
    for (const { assertion } of Object.values(seen)) {
      expect(assertion).toContain("echoes");
      expect(assertion).toMatch(/not archived/i);
    }
  });
});
