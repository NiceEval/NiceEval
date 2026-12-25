import { rm } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createJudgeProject, readAssertionsList } from "./fixtures/judge-harness/harness.ts";
import {
  narrowInspectionSuccess,
  openAIProvider,
  planAndRunExperiment,
  respondStream,
  showJsonDocuments,
  startHttpServer,
} from "./fixtures/simulated-user-harness/harness.ts";

// Every public way to drive a Session. `ask` cases first bring the Session to a
// pending request; the Agent fails the Turn that carries the answer.
const DRIVES: Readonly<Record<string, { readonly ask: boolean; readonly call: (options: string) => string }>> = {
  send: { ask: false, call: (o) => `s.send("FAIL"${o && `, ${o}`})` },
  "send-user": {
    ask: false,
    call: (o) => `s.send("ASK", { user: "Approve."${o && ", allowFailed: true"} })`,
  },
  "send-file": { ask: false, call: (o) => `s.sendFile(FILE, "FAIL"${o && `, ${o}`})` },
  respond: { ask: true, call: (o) => `s.respond("approve"${o && `, ${o}`})` },
  "respond-list": {
    ask: true,
    call: (o) =>
      `s.respond(asked.inputRequests.map((request) => ({ request, optionId: "approve" }))${o && `, ${o}`})`,
  },
  "respond-all": { ask: true, call: (o) => `s.respondAll("approve"${o && `, ${o}`})` },
  "user-reply": { ask: true, call: (o) => `s.user("Approve.").reply(asked${o && `, ${o}`})` },
  "user-continue": { ask: true, call: (o) => `s.user("Approve.").continue(asked${o && `, ${o}`})` },
};

const CASES = Object.entries(DRIVES).flatMap(([name, drive]) =>
  (["root", "session"] as const).flatMap((surface) =>
    [false, true].map((allowFailed) => ({ id: `${name}-${surface}-${allowFailed ? "allowed" : "default"}`, drive, surface, allowFailed })),
  ),
);

function evalSource({ drive, surface, allowFailed }: (typeof CASES)[number], file: string): string {
  return `import { defineEval } from "niceeval";
import { equals } from "niceeval/expect";
const FILE = ${JSON.stringify(file)};
export default defineEval({ async test(t) {
  const s = ${surface === "root" ? "t" : "t.newSession()"};
  ${drive.ask ? `const asked = await s.send("ASK");` : ""}
  const turn = await ${drive.call(allowFailed ? "{ allowFailed: true }" : "")}; // DRIVE
  t.check(turn.status, equals("failed")).label("continued");
} });
`;
}

const lineOf = (source: string, marker: string) => source.split("\n").findIndex((line) => line.includes(marker)) + 1;

describe("failed Turns across drive methods", () => {
  let server: Awaited<ReturnType<typeof startHttpServer>> | undefined;
  let cwd: string;
  const locators = new Map<string, string>();
  const sources = new Map<string, string>();

  beforeAll(async () => {
    let calls = 0;
    server = await startHttpServer((_request, body, response) => {
      respondStream(response, JSON.parse(body), {
        id: String(++calls),
        toolArguments: { answers: [{ requestId: "q", optionId: "approve" }] },
      });
    });
    const file = join(import.meta.dirname, "drive-failed-turn.test.ts");
    for (const item of CASES) sources.set(item.id, evalSource(item, file));
    sources.set(
      "respond-variadic",
      `import { defineEval } from "niceeval";
import { equals } from "niceeval/expect";
export default defineEval({ async test(t) {
  const asked = await t.send("ASK");
  const answer = { request: asked.inputRequests[0], optionId: "approve" };
  let rejected = false;
  try { await t.respond(answer, answer); } catch (error) { rejected = error instanceof TypeError; }
  t.check(rejected, equals(true)).label("rejected");
  t.check(t.requireInputRequest().id, equals("q")).label("still pending");
} });
`,
    );
    cwd = await createJudgeProject("niceeval-drive-failed-", {
      agent: `
        import { completeEvidenceCoverage, defineAgent } from "niceeval/adapter";
        export default defineAgent({
          name: "drive-agent",
          evidenceCoverage: completeEvidenceCoverage,
          async send(input) {
            if (input.text === "ASK")
              return { status: "waiting", events: [{ type: "input.requested", request: { id: "q", prompt: "Go?", options: [{ id: "approve" }] } }] };
            return { status: "failed", events: [{ type: "message", role: "assistant", text: "broken" }] };
          },
        });
      `,
      evals: Object.fromEntries([...sources].map(([id, source]) => [`${id}.eval.ts`, source])),
      experiments: {
        "drive.ts": `import { defineExperiment } from "niceeval"; import adapter from "../agent.ts"; export default defineExperiment({ adapter, evals: "*" });`,
      },
    });
    const { status, run } = await planAndRunExperiment(cwd, "drive", {
      config: { maxConcurrency: 8, judgeProvider: openAIProvider(server.baseUrl) },
    });
    if (status !== "ready" || !run) throw new Error(`Expected ready run, got ${status}`);
    for (const slot of run.slots)
      if (slot.publication.state === "published") locators.set(String(slot.evalId), slot.publication.attemptLocator);
  }, 50_000);

  afterAll(async () => {
    await server?.close();
    if (cwd) await rm(cwd, { recursive: true, force: true });
  });

  const read = async (id: string) => {
    const locator = locators.get(id);
    if (locator === undefined) throw new Error(`No published Attempt for ${id}`);
    const [doc] = await showJsonDocuments(cwd, [locator]);
    const attempt = narrowInspectionSuccess(doc!, "attempt.get");
    if (!attempt.success) throw new Error(attempt.reason);
    return { locator, verdict: attempt.value.attempt.verdict, entries: await readAssertionsList(cwd, locator) };
  };

  // @feature docs/feature/eval/README.md#failed-turn
  test.each(CASES)("$id", async ({ id, allowFailed }) => {
    const { locator, verdict, entries } = await read(id);
    if (allowFailed) {
      expect(verdict).toBe("passed");
      expect(entries.map((entry) => entry.display.label)).toEqual(["continued"]);
      return;
    }
    expect(verdict).toBe("failed");
    // One gate for the whole drive, and the author code after it never runs.
    expect(entries).toHaveLength(1);
    const [sourceDoc] = await showJsonDocuments(cwd, [locator, "source"]);
    const source = narrowInspectionSuccess(sourceDoc!, "attempt.sources");
    if (!source.success) throw new Error(source.reason);
    const sites = source.value.sources.assertions;
    if (sites.state !== "available") throw new Error("Expected available assertion source sites");
    const line = lineOf(sources.get(id)!, "// DRIVE");
    expect(sites.sourceSites.map((site) => [site.role, site.start.line])).toEqual([
      ["declaration", line],
      ["gate", line],
      ["stop", line],
    ]);
  });

  // @feature docs/feature/eval/README.md#failed-turn
  test("respond rejects a second answer passed in the options position without answering anything", async () => {
    const { verdict, entries } = await read("respond-variadic");
    expect(verdict).toBe("passed");
    expect(entries.map((entry) => entry.entry.decision.result)).toEqual(["matched", "matched"]);
  });
});
