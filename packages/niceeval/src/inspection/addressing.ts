// @concord-file
// @concord-implements docs/feature/inspection/cli.md
/**
 * The one declaration of what `show`, `view` and `compare` can address. Parsing, printed commands, flag checks, help
 * and operations all read it. Browser code imports this file, so it stays free of Node and Record dependencies.
 */
import { parseGradedLocator } from "../attempt-locator.ts";

export const INSPECTION_ASPECTS = [
  "assertions",
  "source",
  "execution",
  "timing",
  "usage",
  "diff",
  "artifacts",
] as const;
export type InspectionAspect = (typeof INSPECTION_ASPECTS)[number];
export type InspectionCommand = "show" | "view" | "compare";

/** Flags whose meaning depends on the selection. `--json`, `--explain` and `--record` combine with every one. */
export type InspectionFlag =
  | "all"
  | "reference"
  | "include-history"
  | "continuation"
  | "compact"
  | "eval"
  | "unmet"
  | "full"
  | "output"
  | "trace"
  | "from"
  | "actor"
  | "type"
  | "outcome"
  | "key"
  | "reprice";

interface InspectionSelection {
  /** How a user writes it; empty when no object is given. */
  readonly syntax: string;
  readonly commands: readonly InspectionCommand[];
  readonly flags: readonly InspectionFlag[];
  readonly requires?: readonly InspectionFlag[];
}

const READ = ["show", "view"] as const;

/** Every selection. An address resolves to exactly one, see `inspectionSelection`. */
export const INSPECTION_SELECTIONS = {
  current: { syntax: "", commands: READ, flags: ["all", "reference"] },
  record: { syntax: "--record <file>", commands: ["show"], flags: ["all", "include-history"] },
  runs: { syntax: "runs", commands: ["show"], flags: ["include-history", "continuation"] },
  run: { syntax: "run:<id>...", commands: ["show", "view", "compare"], flags: ["compact"] },
  experiment: {
    syntax: "exp:<id>...",
    commands: ["show", "view", "compare"],
    flags: ["include-history", "continuation"],
  },
  matrix: { syntax: "exp:<id>... assertions", commands: READ, flags: ["eval", "include-history", "continuation"] },
  attempt: { syntax: "@<locator>", commands: READ, flags: [] },
  assertions: { syntax: "@<locator> assertions", commands: READ, flags: ["unmet"] },
  assertion: { syntax: "@<locator> ae_<id>", commands: READ, flags: ["full", "continuation"] },
  image: {
    syntax: "@<locator> ae_<id> image <image-id>",
    commands: ["show"],
    flags: ["output"],
    requires: ["output"],
  },
  source: { syntax: "@<locator> source", commands: READ, flags: [] },
  execution: {
    syntax: "@<locator> execution",
    commands: READ,
    flags: ["trace", "from", "actor", "type", "outcome", "continuation"],
  },
  keys: {
    syntax: "@<locator> execution keys",
    commands: ["show"],
    flags: ["trace", "key", "continuation"],
    requires: ["trace"],
  },
  item: { syntax: "@<locator> <execution ID>", commands: READ, flags: [] },
  evidence: { syntax: "@<locator> ev_<id>", commands: READ, flags: ["continuation"] },
  timing: { syntax: "@<locator> timing", commands: READ, flags: ["continuation"] },
  usage: { syntax: "@<locator> usage", commands: READ, flags: ["reprice", "continuation"] },
  diff: { syntax: "@<locator> diff", commands: READ, flags: ["continuation"] },
  change: { syntax: "@<locator> fc_<id>", commands: READ, flags: ["continuation"] },
  artifacts: { syntax: "@<locator> artifacts", commands: READ, flags: ["continuation"] },
  artifact: { syntax: "@<locator> art_<id>", commands: READ, flags: ["output", "continuation"] },
} as const satisfies Readonly<Record<string, InspectionSelection>>;
export type InspectionSelectionKind = keyof typeof INSPECTION_SELECTIONS;

/** Rules between two flags of the same command. */
const FLAG_REQUIRES: Partial<Record<InspectionFlag, InspectionFlag>> = { from: "trace" };
const FLAG_CONFLICTS: Partial<Record<InspectionFlag, readonly (InspectionFlag | "json" | "explain")[]>> = {
  all: ["json", "explain"],
  compact: ["json"],
  unmet: ["json"],
  output: ["json", "explain", "continuation"],
};

type ExecutionSelector = "tool-occurrence" | "command" | "item" | "execution-evidence" | "execution-event";
/** A stable ID names its own aspect, so the aspect word may be left out. */
export const INSPECTION_ID_ROUTES: readonly (
  | { readonly prefix: string; readonly aspect: "assertions" | "diff" | "artifacts" }
  | { readonly prefix: string; readonly aspect: "execution"; readonly selector: ExecutionSelector }
)[] = [
  { prefix: "ae_", aspect: "assertions" },
  { prefix: "fc_", aspect: "diff" },
  { prefix: "art_", aspect: "artifacts" },
  { prefix: "tool_", aspect: "execution", selector: "tool-occurrence" },
  { prefix: "command_", aspect: "execution", selector: "command" },
  { prefix: "item_", aspect: "execution", selector: "item" },
  { prefix: "ev_", aspect: "execution", selector: "execution-evidence" },
  ...["turn_", "evt_", "event_", "ee_", "diagnostic_"].map((prefix) => ({
    prefix,
    aspect: "execution" as const,
    selector: "execution-event" as const,
  })),
];
/** Evidence is also addressed by its bare SHA-256. */
const EVIDENCE_DIGEST = { prefix: "", aspect: "execution", selector: "execution-evidence" } as const;

function idRoute(id: string) {
  return /^[a-f0-9]{64}$/u.test(id)
    ? EVIDENCE_DIGEST
    : INSPECTION_ID_ROUTES.find((route) => id.startsWith(route.prefix));
}

export function inspectionIdAspect(id: string): InspectionAspect | undefined {
  return idRoute(id)?.aspect;
}

/** Stable identity prefixes determine the exact detail selector without probing facts. */
export function inspectionTraceSelector(id: string, offset?: number) {
  const route = idRoute(id);
  switch (route?.aspect === "execution" ? route.selector : "execution-event") {
    case "tool-occurrence":
      return { kind: "tool-occurrence" as const, toolOccurrenceId: id };
    case "command":
      return { kind: "command" as const, commandId: id };
    case "item":
      return { kind: "item" as const, itemId: id };
    case "execution-evidence":
      return { kind: "execution-evidence" as const, evidenceId: id, offset };
    case "execution-event":
      return { kind: "execution-event" as const, eventId: id };
  }
}

export interface InspectionAddress {
  readonly locator: string | undefined;
  readonly runIds: readonly string[];
  readonly experimentIds: readonly string[];
  readonly runs: boolean;
  readonly aspect: InspectionAspect | undefined;
  /** `execution keys` */
  readonly keys: boolean;
  readonly id: string | undefined;
  readonly imageId: string | undefined;
}

export function inspectionSelection(
  address: InspectionAddress,
  options: { readonly record?: boolean } = {},
): InspectionSelectionKind {
  if (address.runs) return "runs";
  if (address.runIds.length > 0) return "run";
  if (address.experimentIds.length > 0) return address.aspect === "assertions" ? "matrix" : "experiment";
  if (address.locator === undefined) return options.record === true ? "record" : "current";
  switch (address.aspect) {
    case undefined:
      return "attempt";
    case "assertions":
      if (address.imageId !== undefined) return "image";
      return address.id === undefined ? "assertions" : "assertion";
    case "execution":
      if (address.keys) return "keys";
      if (address.id === undefined) return "execution";
      return inspectionTraceSelector(address.id).kind === "execution-evidence" ? "evidence" : "item";
    case "diff":
      return address.id === undefined ? "diff" : "change";
    case "artifacts":
      return address.id === undefined ? "artifacts" : "artifact";
    case "source":
    case "timing":
    case "usage":
      return address.aspect;
  }
}

export function acceptsInspectionSelection(command: InspectionCommand, kind: InspectionSelectionKind): boolean {
  return (INSPECTION_SELECTIONS[kind].commands as readonly InspectionCommand[]).includes(command);
}

interface AddressObjects {
  readonly locators: string[];
  readonly runIds: string[];
  readonly experimentIds: string[];
  runs: boolean;
}

/** Reads one object token; false means the objects have ended. */
function readObject(token: string, objects: AddressObjects): boolean {
  if (token.startsWith("@")) objects.locators.push(token);
  else if (token.startsWith("run:")) objects.runIds.push(token.slice(4));
  else if (token.startsWith("exp:")) objects.experimentIds.push(token.slice(4));
  else if (token === "runs") objects.runs = true;
  else return false;
  return true;
}

/** Parses the positional arguments shared by `show` and `view`. */
export function parseInspectionAddress(tokens: readonly string[]): InspectionAddress {
  const objects: AddressObjects = { locators: [], runIds: [], experimentIds: [], runs: false };
  let index = 0;
  while (index < tokens.length && readObject(tokens[index]!, objects)) index++;
  const { locators, runIds, experimentIds, runs } = objects;
  if (locators.length > 1) throw new Error("Select exactly one Attempt.");
  const [locator] = locators;
  if ([locator !== undefined, runIds.length > 0, experimentIds.length > 0, runs].filter(Boolean).length > 1)
    throw new Error("Attempt, Experiment, Run, and runs objects cannot be combined.");
  if (locator !== undefined && parseGradedLocator(locator) === undefined)
    throw new Error(`Expected a canonical @<locator> or @<locator>/<grading>; received ${JSON.stringify(locator)}.`);
  function availableAspects(): readonly string[] {
    if (locator !== undefined) return INSPECTION_ASPECTS;
    if (experimentIds.length > 0) return ["assertions"];
    return [];
  }
  const available = availableAspects();
  const invalid = (message: string): never => {
    throw new Error(`${message} Available aspects: ${available.join(", ") || "none"}.`);
  };
  let aspect: InspectionAspect | undefined;
  if (INSPECTION_ASPECTS.includes(tokens[index] as InspectionAspect)) aspect = tokens[index++] as InspectionAspect;
  const keys = aspect === "execution" && tokens[index] === "keys";
  if (keys) index++;
  const id = keys ? undefined : tokens[index];
  if (id !== undefined) {
    index++;
    if (aspect === undefined && locator !== undefined && id === "diagnostics") {
      invalid(`Aspect "diagnostics" is part of "execution". Run \`${showCommand({ locator, aspect: "execution" })}\`.`);
    }
    const route = inspectionIdAspect(id);
    if (route === undefined) invalid(`Unknown ID prefix ${JSON.stringify(id)}.`);
    if (aspect !== undefined && aspect !== route!) invalid(`ID ${JSON.stringify(id)} conflicts with aspect ${aspect}.`);
    aspect = route!;
  }
  let imageId: string | undefined;
  if (tokens[index] === "image" && aspect === "assertions" && id !== undefined) {
    index++;
    imageId = tokens[index++];
    if (!imageId) invalid("Expected an image ID.");
  }
  if (index < tokens.length) invalid("Unexpected address arguments.");
  if (aspect !== undefined && !available.includes(aspect))
    invalid(`Aspect ${aspect} requires an Attempt${aspect === "assertions" ? " or Experiment" : ""}.`);
  if (id !== undefined && locator === undefined) invalid("An ID requires an Attempt.");
  if (runIds.some((id) => id.length === 0) || experimentIds.some((id) => id.length === 0))
    invalid("Object IDs must not be empty.");
  return {
    locator,
    runIds: [...new Set(runIds)],
    experimentIds: [...new Set(experimentIds)],
    runs,
    aspect,
    keys,
    id,
    imageId,
  };
}

/** One side of `compare`: Runs and Experiments may be mixed, and a Run ID may omit its prefix. */
export function parseComparisonSide(tokens: readonly string[]): Pick<InspectionAddress, "runIds" | "experimentIds"> {
  const objects: AddressObjects = { locators: [], runIds: [], experimentIds: [], runs: false };
  for (const token of tokens) if (!readObject(token, objects)) objects.runIds.push(token);
  if (objects.runs || objects.locators.length > 0)
    throw new Error("compare accepts run:<id>, a bare Run ID, or exp:<id>.");
  return { runIds: [...new Set(objects.runIds)], experimentIds: [...new Set(objects.experimentIds)] };
}

type FlagValue = string | number | boolean | readonly string[] | undefined;
export type InspectionFlagValues = Readonly<
  Partial<Record<InspectionFlag | "json" | "explain" | "record" | "max-drop", FlagValue>>
>;

/** Explains the first flag that does not fit the selection, or returns undefined. */
export function inspectionFlagProblem(
  address: InspectionAddress,
  kind: InspectionSelectionKind,
  values: InspectionFlagValues,
): string | undefined {
  const given = (flag: keyof InspectionFlagValues) => values[flag] !== undefined && values[flag] !== false;
  const selection: InspectionSelection = INSPECTION_SELECTIONS[kind];
  for (const flag of INSPECTION_FLAGS) {
    if (!given(flag)) continue;
    if (!selection.flags.includes(flag)) {
      const accepted = Object.values(INSPECTION_SELECTIONS as Readonly<Record<string, InspectionSelection>>)
        .filter(({ flags }) => flags.includes(flag))
        .map(({ syntax }) => `niceeval show${syntax === "" ? "" : ` ${syntax}`}`);
      return `--${flag} does not apply here. Use it with: ${accepted.join("; ")}.`;
    }
    const required = FLAG_REQUIRES[flag];
    if (required !== undefined && !given(required)) return `--${flag} requires --${required}.`;
    const conflict = FLAG_CONFLICTS[flag]?.find(given);
    if (conflict !== undefined) return `--${flag} cannot be combined with --${conflict}.`;
  }
  const missing = selection.requires?.find((flag) => !given(flag));
  if (missing !== undefined) return `niceeval show ${selection.syntax} requires --${missing}.`;
  if (kind === "experiment" && given("continuation") && address.experimentIds.length !== 1)
    return "--continuation requires exactly one exp:<id>.";
  return undefined;
}

export const INSPECTION_FLAGS: readonly InspectionFlag[] = [
  ...new Set(
    Object.values(INSPECTION_SELECTIONS as Readonly<Record<string, InspectionSelection>>).flatMap(({ flags }) => flags),
  ),
];

/** Quote one argv value for a pasteable POSIX shell command. */
export function inspectionShellWord(value: string): string {
  return /^[a-zA-Z0-9_@./:=-]+$/u.test(value) ? value : `'${value.replace(/'/g, `'"'"'`)}'`;
}

function flagArguments(values: InspectionFlagValues): readonly string[] {
  return Object.entries(values).flatMap(([flag, value]) => {
    if (value === undefined || value === false) return [];
    if (value === true) return [`--${flag}`];
    return (Array.isArray(value) ? value : [value]).flatMap((item: string | number) =>
      String(item).startsWith("-") ? [`--${flag}=${item}`] : [`--${flag}`, String(item)],
    );
  });
}

function addressArguments(address: Partial<InspectionAddress>): readonly string[] {
  return [
    ...(address.locator === undefined ? [] : [address.locator]),
    ...(address.runIds ?? []).map((id) => `run:${id}`),
    ...(address.experimentIds ?? []).map((id) => `exp:${id}`),
    ...(address.runs === true ? ["runs"] : []),
    ...(address.id === undefined && address.aspect !== undefined ? [address.aspect] : []),
    ...(address.keys === true ? ["keys"] : []),
    ...(address.id === undefined ? [] : [address.id]),
    ...(address.imageId === undefined ? [] : ["image", address.imageId]),
  ];
}

const commandLine = (command: InspectionCommand, args: readonly string[]) =>
  ["niceeval", command, ...args.map(inspectionShellWord)].join(" ");

/** Prints a pasteable `show` command. Every suggested command comes from here, so the parser accepts it. */
export function showCommand(
  address: Partial<InspectionAddress>,
  flags: InspectionFlagValues = {},
): `niceeval show ${string}` {
  return commandLine("show", [...addressArguments(address), ...flagArguments(flags)]) as `niceeval show ${string}`;
}

/** Keeps a printed read on the same external Record. */
export function withRecordFlag(command: string, record: string): string {
  return [command, ...flagArguments({ record }).map(inspectionShellWord)].join(" ");
}

/** The View address of the same selection; undefined when View has no page for it. */
export function viewCommand(address: InspectionAddress): string | undefined {
  // The execution page is where a reader finds the events that the keys name.
  const target = address.keys ? { ...address, keys: false } : address;
  return acceptsInspectionSelection("view", inspectionSelection(target))
    ? commandLine("view", addressArguments(target))
    : undefined;
}

export function compareCommand(
  left: Partial<InspectionAddress>,
  right: Partial<InspectionAddress>,
  flags: InspectionFlagValues = {},
): string {
  return commandLine("compare", [...addressArguments(left), "--", ...addressArguments(right), ...flagArguments(flags)]);
}
