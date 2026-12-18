import { Effect } from "effect";
import {
  CliArguments,
  CliInvocationFacts,
  CliOutput,
  type CliOptionDefinition,
  type CliParsedTokens,
} from "../../cli/application.ts";
import type { CliFeatureError, CliCommandContribution } from "../../cli/contribution.ts";
import { externalCliFailure } from "../../cli/feature-failure.ts";
import { ProjectConfiguration } from "../../cli/project-configuration.ts";
import type { ExternalCause } from "../../shared/external-cause.ts";
import { doctorExitCode, doctorIncusProvider, renderIncusDoctorReport } from "../incus.ts";
import { runIncusMaintenance } from "../incus/maintenance.ts";
import { runSandboxCacheMaintenance } from "../remote-snapshot/maintenance.ts";

/** Sandbox owns this schema: its flags never enter the core CLI parser. */
export const SANDBOX_CLI_OPTIONS = Object.freeze({
  development: Object.freeze({
    type: "boolean",
    help: Object.freeze({
      summary: "Diagnose the isolated Incus development domain instead of reference.",
      visibility: "public",
    }),
  }),
  json: Object.freeze({
    type: "boolean",
    help: Object.freeze({ summary: "Print sandbox maintenance output as JSON.", visibility: "public" }),
  }),
  apply: Object.freeze({
    type: "string",
    help: Object.freeze({ summary: "Apply an immutable Incus GC preview by plan id.", visibility: "public" }),
  }),
  "unused-for": Object.freeze({
    type: "string",
    help: Object.freeze({
      summary: "Preview Incus artifacts unused for a duration such as 30d.",
      visibility: "public",
    }),
  }),
  provider: Object.freeze({
    type: "string",
    help: Object.freeze({
      summary: "Filter remote snapshot cache entries by provider (instabox, e2b, opensandbox).",
      visibility: "public",
    }),
  }),
  project: Object.freeze({
    type: "string",
    help: Object.freeze({
      summary: "Filter remote snapshot cache entries by project name.",
      visibility: "public",
    }),
  }),
  state: Object.freeze({
    type: "string",
    multiple: true,
    help: Object.freeze({
      summary:
        "Filter remote snapshot cache listing by state; repeat to include several states (ready, deleting, preparing, deleted, all).",
      visibility: "public",
    }),
  }),
  "older-than": Object.freeze({
    type: "string",
    help: Object.freeze({
      summary: "Include ready snapshots older than a duration such as 7d or 24h when pruning.",
      visibility: "public",
    }),
  }),
  all: Object.freeze({
    type: "boolean",
    help: Object.freeze({
      summary: "Include all unheld ready snapshots in the current execution domain when pruning.",
      visibility: "public",
    }),
  }),
  remote: Object.freeze({
    type: "boolean",
    help: Object.freeze({
      summary: "Also inspect remote niceeval-* snapshots on the provider account (Instabox).",
      visibility: "public",
    }),
  }),
  untracked: Object.freeze({
    type: "boolean",
    help: Object.freeze({
      summary:
        "Also prune remote niceeval-* snapshots absent from the current ledger (requires --older-than or --all).",
      visibility: "public",
    }),
  }),
  dry: Object.freeze({
    type: "boolean",
    help: Object.freeze({
      summary: "Preview remote snapshot cache prune candidates without mutating the ledger or provider.",
      visibility: "public",
    }),
  }),
  help: Object.freeze({
    type: "boolean",
    short: "h",
    help: Object.freeze({ summary: "Show Sandbox command help.", visibility: "public" }),
  }),
} satisfies Readonly<Record<string, CliOptionDefinition>>);

const SANDBOX_HELP = `niceeval sandbox — diagnose and maintain sandbox providers

Usage:
  niceeval sandbox provider doctor incus [--development]
  niceeval sandbox provider inventory incus [--development] [--json]
  niceeval sandbox provider gc incus [--development] [--unused-for <duration>] [--json]
  niceeval sandbox provider gc incus [--development] --apply <plan-id> [--json]
  niceeval sandbox cache ls [--provider <provider>] [--project <name>] [--state <state>] [--remote] [--json]
  niceeval sandbox cache prune [--provider <provider>] [--project <name>] [--older-than <duration> | --all] [--untracked] [--dry] [--json]

Native Debugging & Management:
  NiceEval delegates direct interaction and resource inspection to native provider CLIs:
  - Docker:   docker start <id> && docker exec -it <id> /bin/bash, docker ps -a, docker rm -f <id>
  - Instabox: instabox ssh <id>, instabox list, instabox rm <id>

Commands:
  provider   diagnose and maintain a sandbox provider (currently incus)
  cache      inspect and prune remote snapshot before-cache entries
`;

const CACHE_HELP = `niceeval sandbox cache — inspect and prune remote snapshot before-cache entries

Usage:
  niceeval sandbox cache ls [--provider <instabox|e2b|opensandbox>] [--project <name>] [--state <ready|deleting|preparing|deleted|all>] [--remote] [--json]
  niceeval sandbox cache prune [--provider <instabox|e2b|opensandbox>] [--project <name>] [--older-than <duration>] [--all] [--untracked] [--dry] [--json]

Safety:
  - Never deletes snapshots with active run or sandbox holds.
  - Never deletes non-niceeval-* or declared Base snapshots.
  - By default, prune only settles ledger rows already in 'deleting' state.
  - Pass --older-than <duration> or --all to also retire and delete unheld 'ready' snapshots in the current account domain.
  - Pass --untracked (with --older-than or --all) only when no other machine or NICEEVAL_HOME shares the remote account.
`;

const PROVIDER_DOCTOR_HELP = `niceeval sandbox provider doctor — diagnose a sandbox provider

Usage:
  niceeval sandbox provider doctor incus [--development]
  niceeval sandbox provider inventory incus [--development] [--json]
  niceeval sandbox provider gc incus [--development] [--unused-for <duration>] [--json]
  niceeval sandbox provider gc incus [--development] --apply <plan-id> [--json]

Default reports the Incus reference domain. --development reports the isolated
development domain separately. Doctor is fail closed and read-only; it never
creates, pulls, imports, or destroys allocations.
`;

const SANDBOX_SUBCOMMANDS = ["provider", "cache"] as const;
type SandboxSubcommand = (typeof SANDBOX_SUBCOMMANDS)[number];

interface ParsedSandboxArgs {
  readonly positionals: readonly string[];
  readonly providedOptions: readonly string[];
  readonly help: boolean;
  readonly development: boolean;
  readonly json: boolean;
  readonly apply: string | undefined;
  readonly unusedFor: string | undefined;
  readonly provider: string | undefined;
  readonly project: string | undefined;
  readonly states: readonly string[];
  readonly olderThan: string | undefined;
  readonly all: boolean;
  readonly remote: boolean;
  readonly untracked: boolean;
  readonly dry: boolean;
}

type SandboxCliError = CliFeatureError<ExternalCause>;

function sandboxFailure(operation: string, cause: unknown, exitCode = 1): SandboxCliError {
  return externalCliFailure(cause, {
    feature: "sandbox",
    operation,
    exitCode,
    display: undefined,
  });
}

function isSandboxSubcommand(value: string | undefined): value is SandboxSubcommand {
  return value !== undefined && (SANDBOX_SUBCOMMANDS as readonly string[]).includes(value);
}

function parseSandboxArgs(
  argv: readonly string[],
  parse: (argv: readonly string[], options: Readonly<Record<string, CliOptionDefinition>>) => CliParsedTokens,
): ParsedSandboxArgs {
  const parsed = parse(argv, SANDBOX_CLI_OPTIONS);
  return {
    positionals: parsed.positionals,
    providedOptions: parsed.tokens.filter((token) => token.kind === "option").map((token) => token.name),
    help: parsed.values.help === true,
    development: parsed.values.development === true,
    json: parsed.values.json === true,
    apply: typeof parsed.values.apply === "string" ? parsed.values.apply : undefined,
    unusedFor: typeof parsed.values["unused-for"] === "string" ? parsed.values["unused-for"] : undefined,
    provider: typeof parsed.values.provider === "string" ? parsed.values.provider : undefined,
    project: typeof parsed.values.project === "string" ? parsed.values.project : undefined,
    states: Array.isArray(parsed.values.state)
      ? parsed.values.state.filter((value): value is string => typeof value === "string")
      : typeof parsed.values.state === "string"
        ? [parsed.values.state]
        : [],
    olderThan: typeof parsed.values["older-than"] === "string" ? parsed.values["older-than"] : undefined,
    all: parsed.values.all === true,
    remote: parsed.values.remote === true,
    untracked: parsed.values.untracked === true,
    dry: parsed.values.dry === true,
  };
}

const SANDBOX_SUBCOMMAND_OPTIONS: Readonly<Record<SandboxSubcommand, readonly string[]>> = {
  provider: ["development", "help", "json", "apply", "unused-for"],
  cache: ["help", "json", "provider", "project", "state", "older-than", "all", "remote", "untracked", "dry"],
};

function write(channel: "stdout" | "stderr", text: string): Effect.Effect<void, SandboxCliError, CliOutput> {
  return Effect.flatMap(CliOutput, (output) =>
    channel === "stdout" ? output.writeStdout(text) : output.writeStderr(text),
  ).pipe(Effect.mapError((cause) => sandboxFailure(`write ${channel}`, cause)));
}

function unknownSandboxCommand(command: string | undefined): string {
  return command === undefined
    ? `usage: niceeval sandbox <${SANDBOX_SUBCOMMANDS.join("|")}> …\n`
    : `unknown sandbox command ${JSON.stringify(command)}\n${SANDBOX_HELP}`;
}

function runProviderDoctor(parsed: ParsedSandboxArgs): Effect.Effect<number, SandboxCliError, CliOutput> {
  return Effect.gen(function* () {
    const [, action, provider] = parsed.positionals;
    if (action === "inventory" || action === "gc") {
      if (
        provider !== "incus" ||
        parsed.positionals.length !== 3 ||
        (action === "inventory" && (parsed.apply !== undefined || parsed.unusedFor !== undefined)) ||
        (parsed.apply !== undefined && (parsed.apply.trim() === "" || parsed.unusedFor !== undefined))
      ) {
        yield* write("stderr", `Invalid Incus maintenance arguments.\n${PROVIDER_DOCTOR_HELP}`);
        return 2;
      }
      const result = yield* runIncusMaintenance({
        action,
        domain: parsed.development ? "development" : "reference",
        json: parsed.json,
        apply: parsed.apply,
        unusedFor: parsed.unusedFor,
      });
      if (result.stdout !== "") yield* write("stdout", result.stdout);
      if (result.stderr !== "") yield* write("stderr", result.stderr);
      return result.exitCode;
    }
    if (parsed.json || parsed.apply !== undefined || parsed.unusedFor !== undefined) {
      yield* write("stderr", `Incus maintenance flags require inventory or gc.\n`);
      return 2;
    }
    if (action === undefined || action === "help") {
      yield* write("stdout", PROVIDER_DOCTOR_HELP);
      return action === undefined ? 1 : 0;
    }
    if (action !== "doctor") {
      yield* write("stderr", `unknown sandbox provider command ${JSON.stringify(action)}\n${PROVIDER_DOCTOR_HELP}`);
      return 1;
    }
    if (provider === undefined) {
      yield* write("stderr", `usage: niceeval sandbox provider doctor <provider>\n${PROVIDER_DOCTOR_HELP}`);
      return 1;
    }
    if (provider !== "incus") {
      yield* write(
        "stderr",
        `sandbox provider doctor does not support ${JSON.stringify(provider)}. Currently only incus is implemented.\n`,
      );
      return 1;
    }
    if (parsed.positionals.length > 3) {
      yield* write(
        "stderr",
        `niceeval sandbox provider doctor incus does not accept extra arguments.\n${PROVIDER_DOCTOR_HELP}`,
      );
      return 1;
    }
    const report = yield* Effect.tryPromise({
      try: () =>
        doctorIncusProvider({
          domain: parsed.development ? "development" : "reference",
        }),
      catch: (cause) => sandboxFailure("doctor incus provider", cause),
    });
    yield* write("stdout", renderIncusDoctorReport(report));
    return doctorExitCode(report);
  });
}

function runCacheMaintenance(
  parsed: ParsedSandboxArgs,
): Effect.Effect<number, SandboxCliError, CliOutput | CliInvocationFacts | ProjectConfiguration> {
  return Effect.gen(function* () {
    const [, action] = parsed.positionals;
    if (action === undefined || action === "help") {
      yield* write("stdout", CACHE_HELP);
      return action === undefined ? 1 : 0;
    }
    if ((action !== "ls" && action !== "prune") || parsed.positionals.length > 2) {
      yield* write("stderr", `Invalid sandbox cache arguments.\n${CACHE_HELP}`);
      return 2;
    }
    if (action === "ls" && (parsed.olderThan !== undefined || parsed.all || parsed.untracked || parsed.dry)) {
      yield* write("stderr", `niceeval sandbox cache ls does not accept prune flags.\n${CACHE_HELP}`);
      return 2;
    }
    if (action === "prune" && (parsed.states.length > 0 || parsed.remote)) {
      yield* write("stderr", `niceeval sandbox cache prune does not accept --state or --remote.\n${CACHE_HELP}`);
      return 2;
    }
    if (action === "prune" || parsed.remote) {
      const invocationFacts = yield* CliInvocationFacts;
      const invocation = yield* invocationFacts.facts.pipe(Effect.catch(() => Effect.succeed(undefined)));
      if (invocation !== undefined) {
        const configuration = yield* ProjectConfiguration;
        yield* configuration.prepare(invocation.cwd).pipe(Effect.catch(() => Effect.void));
      }
    }
    const result = yield* runSandboxCacheMaintenance({
      action,
      provider: parsed.provider,
      project: parsed.project,
      states: parsed.states,
      olderThan: parsed.olderThan,
      all: parsed.all,
      remote: parsed.remote,
      untracked: parsed.untracked,
      dry: parsed.dry,
      json: parsed.json,
    });
    if (result.stdout !== "") yield* write("stdout", result.stdout);
    if (result.stderr !== "") yield* write("stderr", result.stderr);
    return result.exitCode;
  });
}

/**
 * Feature-owned root contribution. Syntax outcomes deliberately finish before
 * credential preparation, so help, version, empty input, and unknown input do
 * not load .env, config, or a provider SDK.
 */
export const sandboxCliCommand: CliCommandContribution<
  CliArguments | CliOutput | CliInvocationFacts | ProjectConfiguration,
  SandboxCliError
> = Object.freeze({
  name: "sandbox",
  summary: "diagnose and maintain sandbox providers",
  options: SANDBOX_CLI_OPTIONS,
  run: (argv: readonly string[]) =>
    Effect.gen(function* () {
      const argumentsService = yield* CliArguments;
      const parsed = yield* Effect.try({
        try: () => parseSandboxArgs(argv, argumentsService.parse),
        catch: (cause) =>
          sandboxFailure(
            "parse sandbox command",
            cause,
            (argv[0] === "provider" && (argv[1] === "inventory" || argv[1] === "gc")) || argv[0] === "cache" ? 2 : 1,
          ),
      });

      const subcommand = parsed.positionals[0];
      if (subcommand === undefined && parsed.help) {
        yield* write("stdout", SANDBOX_HELP);
        return 0;
      }
      if (!isSandboxSubcommand(subcommand)) {
        yield* write("stderr", unknownSandboxCommand(subcommand));
        return 1;
      }
      const unsupportedOption = parsed.providedOptions.find(
        (name) => !SANDBOX_SUBCOMMAND_OPTIONS[subcommand].includes(name),
      );
      if (unsupportedOption !== undefined) {
        yield* write("stderr", `niceeval sandbox ${subcommand} does not accept --${unsupportedOption}.\n`);
        return 2;
      }
      if (parsed.help) {
        yield* write("stdout", subcommand === "cache" ? CACHE_HELP : PROVIDER_DOCTOR_HELP);
        return 0;
      }
      if (subcommand === "cache") {
        return yield* runCacheMaintenance(parsed);
      }
      return yield* runProviderDoctor(parsed);
    }),
});
