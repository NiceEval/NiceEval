import { inspectionShellWord } from "../../../inspection/addressing.ts";
import type { EXP_NORMAL_CLI_OPTIONS } from "./contribution.ts";

/** First words after `niceeval exp` that never select an Experiment. */
export const EXP_SUBCOMMANDS = ["help", "list", "status", "accept", "recover"] as const;

/**
 * Whether the suggested rerun repeats an option of the original command. Everything that selects work
 * or limits what it may cost is repeated, so following the suggestion never runs or spends more.
 */
const REPEATED = {
  experiment: true,
  tag: true,
  attempts: true,
  "early-exit": true,
  "no-early-exit": true,
  budget: true,
  timeout: true,
  "max-concurrency": true,
  "max-build-concurrency": true,
  "max-before-cache-concurrency": true,
  "sandbox-before-cache": true,
  // Without it, a pause configured by the project would hold failed Sandboxes open again.
  "no-pause": true,
  // Both keep Sandboxes alive for one look at a failure; --keep-sandbox also forces every target to run.
  "pause-on-failure": false,
  "keep-sandbox": false,
  // The suggestion always reruns failures only.
  rerun: false,
  // It excludes --rerun: only and all never start an Agent.
  regrade: false,
  // Output and preview choices belong to one command.
  junit: false,
  json: false,
  dry: false,
  help: false,
  // Retired; the parser rejects it.
  "sandbox-setup-cache": false,
} satisfies Record<keyof typeof EXP_NORMAL_CLI_OPTIONS, boolean>;

/** The shell command that reruns only the failures of one `niceeval exp` command. */
export function rerunCommand(
  values: Readonly<Record<string, string | boolean | readonly string[] | undefined>>,
  positionals: readonly string[],
): string {
  const options = Object.entries(REPEATED).flatMap(([name, repeated]) => {
    const value = values[name];
    if (!repeated || value === undefined || value === false) return [];
    if (value === true) return [`--${name}`];
    return (typeof value === "string" ? [value] : value).flatMap((item) =>
      // A separate value that starts with a dash would be read as another option.
      item.startsWith("-") ? [`--${name}=${item}`] : [`--${name}`, item],
    );
  });
  const optionsFirst =
    positionals.some((positional) => positional.startsWith("-")) ||
    // Ahead of --experiment, an Eval prefix with one of these names would be read as the subcommand.
    (values.experiment !== undefined && (EXP_SUBCOMMANDS as readonly unknown[]).includes(positionals[0]));
  const words = optionsFirst ? [...options, "--rerun", "--", ...positionals] : [...positionals, ...options, "--rerun"];
  return ["niceeval", "exp", ...words].map(inspectionShellWord).join(" ");
}
