import { readFile } from "node:fs/promises";
import { expect, test } from "vitest";
import {
  acceptsInspectionSelection,
  compareCommand,
  INSPECTION_FLAGS,
  INSPECTION_ID_ROUTES,
  INSPECTION_SELECTIONS,
  inspectionFlagProblem,
  inspectionSelection,
  parseComparisonSide,
  parseInspectionAddress,
  showCommand,
  viewCommand,
  type InspectionFlag,
  type InspectionFlagValues,
  type InspectionSelectionKind,
} from "../../packages/niceeval/src/inspection/addressing.ts";
import { inspectionLinks } from "../../packages/niceeval/src/inspection/links.ts";
import { SHOW_CLI_OPTIONS } from "../../packages/niceeval/src/show/contribution.ts";

const LOCATOR = "@1G46KR5CED8J8";
const kinds = Object.keys(INSPECTION_SELECTIONS) as InspectionSelectionKind[];

/** One written example per declared selection; the placeholders come from the declared syntax. */
function example(syntax: string): string[] {
  return syntax
    .replace("--record <file>", "")
    .replaceAll("@<locator>", LOCATOR)
    .replaceAll("<id>...", "one")
    .replaceAll("<execution ID>", "tool_1")
    .replaceAll("<image-id>", "image-1")
    .replaceAll("<id>", "1")
    .split(" ")
    .filter((word) => word !== "");
}

/** Splits a printed command the way a POSIX shell does for the quoting that commands use. */
function shellWords(command: string): string[] {
  return [...command.matchAll(/(?:'[^']*'|"[^"]*"|[^\s'"])+/gu)].map(([word]) =>
    word.replace(/'([^']*)'|"([^"]*)"/gu, (_, single?: string, double?: string) => single ?? double ?? ""),
  );
}

// @feature docs/feature/inspection/cli.md
test.each(kinds)("the declared %s address parses to itself and prints back unchanged", (kind) => {
  const tokens = example(INSPECTION_SELECTIONS[kind].syntax);
  const address = parseInspectionAddress(tokens);
  expect(inspectionSelection(address, { record: kind === "record" })).toBe(kind);
  const printed = shellWords(showCommand(address));
  expect(printed).toEqual(["niceeval", "show", ...tokens]);
  expect(parseInspectionAddress(printed.slice(2))).toEqual(address);
});

// @feature docs/feature/inspection/cli.md
test("every ID prefix selects its aspect with or without the aspect word", () => {
  for (const { prefix, aspect } of INSPECTION_ID_ROUTES) {
    const short = parseInspectionAddress([LOCATOR, `${prefix}1`]);
    expect(short.aspect).toBe(aspect);
    expect(parseInspectionAddress([LOCATOR, aspect, `${prefix}1`])).toEqual(short);
  }
  expect(inspectionSelection(parseInspectionAddress([LOCATOR, "a".repeat(64)]))).toBe("evidence");
});

// @feature docs/feature/inspection/cli.md
test("a printed command survives values that a shell would split or read as a flag", () => {
  const address = { locator: LOCATOR, aspect: "execution", keys: true } as const;
  const command = showCommand(address, { trace: "my trace's name", key: ["--first", "second"], continuation: "-token" });
  expect(shellWords(command)).toEqual([
    "niceeval", "show", LOCATOR, "execution", "keys",
    "--trace", "my trace's name", "--key=--first", "--key", "second", "--continuation=-token",
  ]);
});

// @feature docs/feature/insight/cli.md
test("every View address that show suggests is one that View accepts", () => {
  for (const kind of kinds) {
    const suggested = viewCommand(parseInspectionAddress(example(INSPECTION_SELECTIONS[kind].syntax)));
    if (suggested === undefined) {
      expect(["runs", "image"]).toContain(kind);
      continue;
    }
    const target = inspectionSelection(parseInspectionAddress(shellWords(suggested).slice(2)));
    expect(acceptsInspectionSelection("view", target), suggested).toBe(true);
  }
  // View has no page for keys; the execution page shows the events that they name.
  expect(viewCommand(parseInspectionAddress([LOCATOR, "execution", "keys"]))).toBe(`niceeval view ${LOCATOR} execution`);
});

// @feature docs/feature/inspection/cli.md
test("a next-page link keeps the filters of the page it continues", () => {
  const next = (operation: Parameters<typeof inspectionLinks>[0], document: unknown) =>
    inspectionLinks(operation, document).find(({ rel }) => rel === "next-page")?.command;
  const locator = LOCATOR as never;
  expect(
    next(
      { kind: "attempt.trace", locator, traceId: "main", actorId: "a b", outcome: "failed" },
      { trace: { execution: { continuation: "next" } } },
    ),
  ).toBe(`niceeval show ${LOCATOR} execution --trace main --actor 'a b' --outcome failed --continuation next`);
  expect(next({ kind: "run.list", includeHistory: true }, { continuation: "next" })).toBe(
    "niceeval show runs --include-history --continuation next",
  );
  expect(
    next(
      { kind: "experiments.assertions", experimentIds: ["b", "a"] as never, evalIdPrefix: "math" },
      { matrix: { continuation: "next" } },
    ),
  ).toBe("niceeval show exp:a exp:b assertions --eval math --continuation next");
});

// @feature docs/feature/inspection/cli.md
test("a flag is accepted exactly where the declaration lists it", () => {
  for (const kind of kinds) {
    const selection = INSPECTION_SELECTIONS[kind];
    const address = parseInspectionAddress(example(selection.syntax));
    const accepted: readonly InspectionFlag[] = selection.flags;
    const required: InspectionFlagValues = Object.fromEntries(
      ("requires" in selection ? selection.requires : []).map((flag) => [flag, "value"]),
    );
    for (const flag of INSPECTION_FLAGS) {
      const values = { ...required, ...(flag === "from" ? { trace: "t" } : {}), [flag]: "value" };
      const problem = inspectionFlagProblem(address, kind, values);
      if (accepted.includes(flag)) expect(problem, `${kind} --${flag}`).toBeUndefined();
      else expect(problem, `${kind} --${flag}`).toBeDefined();
    }
  }
});

// @feature docs/feature/inspection/cli.md
test("flags that depend on or exclude another flag name it", () => {
  const execution = parseInspectionAddress([LOCATOR, "execution"]);
  expect(inspectionFlagProblem(execution, "execution", { from: "evt_1" })).toBe("--from requires --trace.");
  const keys = parseInspectionAddress([LOCATOR, "execution", "keys"]);
  expect(inspectionFlagProblem(keys, "keys", {})).toContain("requires --trace");
  expect(inspectionFlagProblem(parseInspectionAddress([]), "current", { all: true, json: true })).toBe(
    "--all cannot be combined with --json.",
  );
  const two = parseInspectionAddress(["exp:a", "exp:b"]);
  expect(inspectionFlagProblem(two, "experiment", { continuation: "token" })).toContain("exactly one exp:<id>");
});

// @feature docs/feature/inspection/cli.md
test("a comparison side mixes Runs and Experiments and rejects other objects", () => {
  const left = parseComparisonSide(["run:one", "two", "exp:three"]);
  expect(left).toEqual({ runIds: ["one", "two"], experimentIds: ["three"] });
  expect(compareCommand(left, { runIds: ["four"] })).toBe(
    "niceeval compare run:one run:two exp:three -- run:four",
  );
  expect(() => parseComparisonSide([LOCATOR])).toThrow("compare accepts");
  expect(() => parseComparisonSide(["runs"])).toThrow("compare accepts");
});

// @feature docs/feature/inspection/cli.md
test("the reference documents exactly the declared selections and flags", async () => {
  const document = await readFile(new URL("../../docs/feature/inspection/cli.md", import.meta.url), "utf8");
  const usage = /^## `niceeval show`\n\n```sh\n([\s\S]*?)```/mu.exec(document)![1]!;
  const documented = new Set<string>();
  const documentedFlags = new Map<string, Set<string>>();
  for (const line of usage.trim().split("\n")) {
    const syntax = line
      .replace(/^niceeval show ?/u, "")
      .replace("<experiment-id>", "<id>")
      .replace("<run-id>", "<id>")
      .replace("<trace 稳定 ID>", "<execution ID>")
      .replace(/ <artifact-id>/u, " art_<id>");
    const address = syntax.replace(/ ?(?:\[|--(?!record)).*$/u, "");
    const kind = kinds.find((candidate) => INSPECTION_SELECTIONS[candidate].syntax === address);
    expect(kind, line).toBeDefined();
    documented.add(kind!);
    const flags = documentedFlags.get(kind!) ?? new Set();
    for (const [, flag] of syntax.matchAll(/--([a-z-]+)/gu)) flags.add(flag!);
    documentedFlags.set(kind!, flags);
  }
  expect([...documented].sort()).toEqual([...kinds].sort());
  for (const kind of kinds)
    for (const flag of INSPECTION_SELECTIONS[kind].flags)
      expect([...documentedFlags.get(kind)!], `${kind} --${flag}`).toContain(flag);
  const table = /^### 对象、方面与 flag 的组合\n([\s\S]*?)^#/mu.exec(document)![1]!;
  const rows = [...table.matchAll(/^\| ([^|]+) \|/gmu)].flatMap(([, cell]) =>
    [...cell!.matchAll(/`--([a-z-]+)/gu)].map(([, flag]) => flag),
  );
  expect(rows.sort()).toEqual([...INSPECTION_FLAGS].sort());
  for (const flag of INSPECTION_FLAGS) expect(Object.keys(SHOW_CLI_OPTIONS)).toContain(flag);
});
