// Commands that moved under `exp`. They are refused, never executed: the message carries the
// equivalent command with the user's own arguments so it can be pasted back.
import { inspectionShellWord } from "../inspection/addressing.ts";

function message(former: string, current: string, argv: readonly string[]): string {
  return `${former} is now ${current}. Run: ${["niceeval", "exp", ...argv].map(inspectionShellWord).join(" ")}\n`;
}

/** Everything after `--` is positional, so an option joins before it. */
function withOption(args: readonly string[], ...option: readonly string[]): readonly string[] {
  const end = args.indexOf("--");
  return end === -1 ? [...args, ...option] : [...args.slice(0, end), ...option, ...args.slice(end)];
}

function replacedRename(args: readonly string[]): readonly string[] {
  const at = args.findIndex((arg, index) => !arg.startsWith("-") && args[index - 1] !== "--run");
  const target = at === -1 ? undefined : args[at];
  return target === undefined
    ? ["accept", "--help"]
    : [
        "accept",
        ...withOption(
          args.filter((_, index) => index !== at),
          "--to",
          target,
        ),
      ];
}

function replacedInvocation(former: string, args: readonly string[]): string {
  const [verb = "list", ...rest] = args;
  if (verb === "show") return message(`${former} show`, "exp status", ["status", ...rest]);
  if (verb !== "list") return message(former, "exp status", ["status", "--help"]);
  // The former positional narrowed the list; `exp status` reads a positional as an Invocation ID.
  const argv = rest.flatMap((arg) => (arg.startsWith("-") ? [arg] : ["--experiment", arg]));
  return message(`${former} list`, "exp status", ["status", ...argv]);
}

/** The refusal for a command that no longer exists under this name; undefined for every current command. */
export function replacedCommandMessage(argv: readonly string[]): string | undefined {
  const [root, ...args] = argv;
  switch (root) {
    case "check":
      return message("check", "exp --dry=check", withOption(args, "--dry=check"));
    case "debug":
      return message("debug", "exp --dry=steps", withOption(args, "--dry=steps"));
    case "list":
      return message("list", "exp list --evals", ["list", "--evals", ...args]);
    case "accept":
      return message("accept", "exp accept", ["accept", ...args]);
    case "invocation":
    case "session":
      return replacedInvocation(root, args);
    case "exp":
      return replacedExpForm(args);
    default:
      return undefined;
  }
}

function replacedExpForm(args: readonly string[]): string | undefined {
  if (args[0] === "rename") return message("exp rename", "exp accept --to", replacedRename(args.slice(1)));
  const end = args.indexOf("--");
  const former = (end === -1 ? args : args.slice(0, end)).find((arg) => arg === "--after" || arg === "--teardown");
  return former === undefined
    ? undefined
    : message(former, "exp recover", ["recover", ...args.filter((arg) => arg !== former)]);
}
