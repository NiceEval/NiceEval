// @concord-file
// @concord-implements docs/feature/inspection/cli.md
import type { CliOptionDefinition } from "../../cli/application.ts";
import {
  acceptsInspectionSelection,
  INSPECTION_ID_ROUTES,
  INSPECTION_SELECTIONS,
  type InspectionCommand,
  type InspectionFlag,
  type InspectionSelectionKind,
} from "../addressing.ts";

/** Placeholders for flags that take a value. */
const VALUES: Readonly<Record<string, string>> = {
  record: "<file>",
  continuation: "<token>",
  trace: "<trace-id>",
  from: "<eventId>",
  key: "<key>",
  actor: "<id>",
  type: "<event-type>",
  outcome: "<outcome>",
  eval: "<prefix>",
  reprice: "<file>",
  output: "<file>",
  port: "<port>",
  "max-drop": "<n>",
};

/** Selections of one command, in the order the declaration lists them. */
export function inspectionSelectionsOf(command: InspectionCommand): readonly InspectionSelectionKind[] {
  return (Object.keys(INSPECTION_SELECTIONS) as InspectionSelectionKind[]).filter((kind) =>
    acceptsInspectionSelection(command, kind),
  );
}

const flagUsage = (flag: string) => `--${flag}${VALUES[flag] === undefined ? "" : ` ${VALUES[flag]}`}`;

/** One usage line per selection, with the flags that fit it when the command has them. */
export function inspectionUsageLines(
  command: InspectionCommand,
  options: Readonly<Record<string, CliOptionDefinition>>,
): string {
  return inspectionSelectionsOf(command)
    .map((kind) => {
      const { syntax, flags, ...selection } = INSPECTION_SELECTIONS[kind];
      const required: readonly InspectionFlag[] = "requires" in selection ? selection.requires : [];
      const accepted = flags
        .filter((flag) => Object.hasOwn(options, flag))
        .map((flag) => {
          if (required.includes(flag)) return flagUsage(flag);
          return `[${flagUsage(flag)}]${options[flag]?.multiple === true ? "..." : ""}`;
        });
      return `  ${["niceeval", command, syntax, ...accepted].filter((part) => part !== "").join(" ")}`;
    })
    .join("\n");
}

export const INSPECTION_EXECUTION_IDS = INSPECTION_ID_ROUTES.filter(({ aspect }) => aspect === "execution")
  .map(({ prefix }) => prefix)
  .join(", ");

/** Every option with the same text that the reference documentation uses. */
export function optionHelpLines(options: Readonly<Record<string, CliOptionDefinition>>): string {
  const rows = Object.entries(options).map(([flag, { short, help }]) => [
    `${short === undefined ? "" : `-${short}, `}${flagUsage(flag)}`,
    help?.summary ?? "",
  ]);
  const width = Math.max(...rows.map(([usage]) => usage!.length));
  return rows.map(([usage, summary]) => `  ${usage!.padEnd(width)}  ${summary}`).join("\n");
}
