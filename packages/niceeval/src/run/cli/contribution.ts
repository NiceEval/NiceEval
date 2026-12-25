import { importRuns, exportRuns } from "../host/transfer.ts";
import { SqliteRecordError } from "../../record/sqlite/errors.ts";
import { RunStorageError } from "../storage/errors.ts";
import { resolve } from "node:path";
import { Effect, Result, Schema } from "effect";
import type { ProjectStateDatabase } from "../../record/sqlite/project-state-database.ts";

import {
  CliArguments,
  CliConfirmation,
  CliInvocationFacts,
  CliOutput,
  type CliOptionDefinition,
  type CliParsedTokens,
} from "../../cli/application.ts";
import { CliFeatureError, type CliCommandContribution } from "../../cli/contribution.ts";
import { cliFailureDisplay } from "../../cli/feature-failure.ts";
import { normalizeExternalCause, type ExternalCause } from "../../shared/external-cause.ts";
import { canonicalJsonValue } from "../../inspection/canonical.ts";
import { rawRunHost } from "../host/runtime.ts";
import {
  RunStateSchema,
  type RunDamagedDocument,
  type RunImportDocument,
  type RunListDocument,
  type RunRecoverOrphanedDocument,
  type RunState,
} from "../protocol.ts";
import type { MissingAttachment } from "../../record/sqlite/closure.ts";
import { readRunDamage } from "../storage/index.ts";
import { projectStoreExists, recordSqlitePath } from "../../record/sqlite/project-store.ts";
import type { RunImportReceipt } from "../storage/transfer.ts";
import { RunDeleteError, RunReadError, RunRecoverError } from "../host/index.ts";

const help = (summary: string) => Object.freeze({ summary, visibility: "public" as const });
const option = (value: CliOptionDefinition): CliOptionDefinition => Object.freeze(value);

export const RUN_CLI_OPTIONS = Object.freeze({
  state: option({
    type: "string",
    multiple: true,
    help: help(
      "Filter by Run state; repeat to include several states (active, recovering, completed, interrupted, failed).",
    ),
  }),
  experiment: option({
    type: "string",
    multiple: true,
    help: help("Filter or export Runs by Experiment ID path prefix; repeat for export."),
  }),
  limit: option({ type: "string", help: help("Show only the newest n matching Runs; requires a positive integer.") }),
  record: option({
    type: "string",
    help: help("Read an external canonical SQLite Record without probing local owner processes."),
  }),
  orphaned: option({
    type: "boolean",
    help: help("Recover the frozen set of Runs whose owner termination can be proved; skip live or unknown owners."),
  }),
  run: option({
    type: "string",
    multiple: true,
    help: help("Select an exact Run ID for export; repeat to select multiple Runs."),
  }),
  out: option({ type: "string", help: help("Write the exported single-file Record to this path.") }),
  overwrite: option({
    type: "boolean",
    help: help("Atomically replace an existing file at --out during export."),
  }),
  public: option({
    type: "boolean",
    help: help(
      "Prune oversized raw blobs and optional internal families, redact secrets and host paths, and re-seal as a valid public portable Record.",
    ),
  }),
  "env-file": option({
    type: "string",
    help: help("Path to an env file whose secret values are redacted during --public export (defaults to .env)."),
  }),
  invocation: option({
    type: "string",
    help: help("Filter Run discovery by one exact Invocation ID."),
  }),
  json: option({ type: "boolean", help: help("Print machine-readable JSON.") }),
  yes: option({ type: "boolean", help: help("Confirm delete or recover.") }),
  help: option({ type: "boolean", short: "h", help: help("Print Run help.") }),
} satisfies Readonly<Record<string, CliOptionDefinition>>);

type Requirements = CliArguments | CliConfirmation | CliInvocationFacts | CliOutput | ProjectStateDatabase;
type HostFailure = RunReadError | RunDeleteError | RunRecoverError;
type RunCliCause = HostFailure | SqliteRecordError | ExternalCause;
type Error = CliFeatureError<RunCliCause>;

function failure(operation: string, cause: unknown, json = false): Error {
  const normalized = normalizeRunCliCause(cause);
  return new CliFeatureError({
    feature: "run",
    operation,
    cause: normalized,
    exitCode: 1,
    display: cliFailureDisplay(cause, { feature: "run", operation, display: runFailureDisplay(normalized, json) }),
  });
}

function normalizeRunCliCause(cause: unknown): RunCliCause {
  if (cause instanceof RunReadError || cause instanceof RunDeleteError || cause instanceof RunRecoverError)
    return cause;
  if (cause instanceof SqliteRecordError) return cause;
  return normalizeExternalCause(cause);
}

function runFailureDisplay(cause: RunCliCause, json: boolean): string | undefined {
  switch (cause._tag) {
    case "RunReadError":
    case "RunDeleteError":
    case "RunRecoverError":
      return `${json ? `${cause.code}: ` : ""}${cause.message}\n`;
    case "SqliteRecordError": {
      const code = cause.cause instanceof RunStorageError ? cause.cause.code : cause.code;
      if (code === "import-source-in-use" && !json) return `error: ${code}\n${cause.message}\n`;
      return `${json ? `${code}: ` : ""}${cause.message}\n`;
    }
    case "Error":
    case "Object":
    case "ThrownValue":
      return undefined;
    default:
      return cause satisfies never;
  }
}

function write(channel: "stdout" | "stderr", text: string) {
  return Effect.flatMap(CliOutput, (output) =>
    channel === "stdout" ? output.writeStdout(text) : output.writeStderr(text),
  ).pipe(Effect.mapError((cause) => failure(`write ${channel}`, cause)));
}

function invocationFacts() {
  return Effect.flatMap(CliInvocationFacts, ({ facts }) => facts).pipe(
    Effect.mapError((cause) => failure("read invocation facts", cause)),
  );
}

function writeJson(value: unknown) {
  const encoded = canonicalJsonValue(value);
  return Result.isFailure(encoded)
    ? Effect.fail(failure("encode JSON", encoded.failure))
    : write("stdout", encoded.success);
}

function usage(message: string) {
  return write("stderr", `${message}\n`).pipe(Effect.as(1));
}

function unsupportedOption(parsed: CliParsedTokens, allowed: readonly string[]): string | undefined {
  const permitted = new Set([...allowed, "help"]);
  return Object.entries(parsed.values).find(([name, value]) => value !== undefined && !permitted.has(name))?.[0];
}

function ownerReasonText(reason: string): string {
  switch (reason) {
    case "alive":
      return "owner still running";
    case "other-host":
    case "unknown:other-host":
      return "owner on another host";
    case "identity-not-recorded":
    case "unknown:identity-not-recorded":
      return "process identity not recorded";
    case "portable-record":
    case "unknown:portable-record":
      return "reading a portable Record";
    case "probe-failed":
    case "unknown:probe-failed":
      return "process check failed";
    default:
      return "owner termination could not be proved";
  }
}

function importDocument({ imported, alreadyPresent, skipped }: RunImportReceipt): RunImportDocument {
  const outcome = imported.length > 0 ? "imported" : alreadyPresent.length > 0 ? "already-present" : "nothing-imported";
  return {
    operation: "run.import",
    outcome,
    counts: { imported: imported.length, alreadyPresent: alreadyPresent.length, skipped: skipped.length },
    imported,
    alreadyPresent,
    skipped,
  };
}

function importSummary({ outcome, counts, skipped }: RunImportDocument): string {
  const heading =
    outcome === "nothing-imported"
      ? `No Runs were imported.${counts.skipped === 0 ? "" : ` Skipped ${counts.skipped}.`}`
      : `Imported ${counts.imported} Runs; already present ${counts.alreadyPresent}; skipped ${counts.skipped}.`;
  return `${[
    heading,
    ...skipped.map(
      (run) =>
        `  ${run.runId}  ${run.reason}${run.reason === "references-skipped" ? ` (${run.because.join(", ")})` : ""}`,
    ),
    ...(counts.skipped === 0 ? [] : ["The skipped Runs were not copied. Keep the source Record."]),
  ].join("\n")}\n`;
}

function importFailure(path: string, cause: SqliteRecordError): SqliteRecordError {
  if (cause.code !== "import-source-in-use") return cause;
  return new SqliteRecordError(
    cause.code,
    cause.operation,
    `${path} has writes that are not merged into the file yet.
Wait for its runs to finish, then import again.
If a run there was killed, first run in that project: niceeval run recover --orphaned`,
    { cause: cause.cause },
  );
}

function damageText(runId: string, missing: readonly MissingAttachment[]): string {
  return `${runId} cannot be closed because attachments it needs are missing:
${missing.map(({ attemptLocator, family }) => `  ${attemptLocator === undefined ? "Run" : `@${attemptLocator.replace(/^@/u, "")}`}: ${family}`).join("\n")}
Other Runs are unaffected and new experiments can start. Until this Run is deleted:
  the project Record cannot be opened with --record;
  Runs that use its results cannot be exported;
  Runs whose results it uses cannot be deleted.
Delete it with: niceeval run delete ${runId}
`;
}

function recoverOne(cwd: string, runId: string, json: boolean) {
  return Effect.gen(function* () {
    const result = yield* Effect.result(rawRunHost.recover({ cwd, runId }));
    if (Result.isSuccess(result)) {
      const receipt = result.success;
      if (json) yield* writeJson({ operation: "run.recover", ...receipt });
      else yield* write("stdout", `Recovered Run ${receipt.runId} as ${receipt.state}.\n`);
      return 0;
    }
    const cause = result.failure;
    if (cause.code !== "run-damaged") return yield* Effect.fail(failure("recover", cause, json));
    const missing = cause.missing ?? [];
    if (json)
      yield* writeJson({
        operation: "run.recover",
        outcome: "failed",
        error: { code: "run-damaged", runId, missing },
      } satisfies RunDamagedDocument);
    else yield* write("stderr", `error: run-damaged\n${damageText(runId, missing)}`);
    return 1;
  });
}

/** Undefined unless the Run is unfinished and can never close. */
function damageOf(cwd: string, runId: string) {
  const root = resolve(cwd, ".niceeval");
  if (!projectStoreExists(recordSqlitePath(root))) return Effect.succeed(undefined);
  return readRunDamage(root, runId).pipe(
    Effect.map((damage) => (damage === undefined || damage.missing.length === 0 ? undefined : damage)),
    Effect.mapError((cause) => failure("delete", cause)),
  );
}

function recoverySummary(items: RunRecoverOrphanedDocument["items"]): string {
  const groups = new Map<string, { outcome: string; reason: string; count: number }>();
  for (const item of items) {
    const reason =
      item.outcome === "skipped"
        ? ownerReasonText(item.reason ?? "unknown:identity-not-recorded")
        : item.outcome === "failed"
          ? recoveryFailureText(item.reason)
          : "";
    const label = `${item.outcome}${reason === "" ? "" : ` (${reason})`}`;
    groups.set(label, { outcome: item.outcome, reason, count: (groups.get(label)?.count ?? 0) + 1 });
  }
  return [...groups.values()]
    .map(({ outcome, reason, count }) => `${outcome} ×${count}${reason === "" ? "" : ` (${reason})`}`)
    .join("\n");
}

function recoveryFailureText(reason: string | undefined): string {
  switch (reason) {
    case "run-id-invalid":
      return "invalid Run ID";
    case "run-not-found":
      return "Run no longer exists";
    case "run-terminal":
      return "Run already finished";
    case "run-owner-active":
      return "owner still running";
    case "run-owner-termination-unproven":
      return "owner termination could not be proved";
    case "run-lifecycle-adapter-unavailable":
      return "Run recovery is unavailable";
    case "run-damaged":
      return "attachments the Run needs are missing";
    default:
      return "recovery could not be completed";
  }
}

function runCommand(argv: readonly string[]): Effect.Effect<number, Error, Requirements> {
  return Effect.gen(function* () {
    const parser = yield* CliArguments;
    const parsed = yield* Effect.try({
      try: () => parser.parse(argv, RUN_CLI_OPTIONS),
      catch: (cause) => failure("parse arguments", cause),
    });
    if (parsed.positionals[0] === "show")
      return yield* usage("run show is no longer supported. Use niceeval show run:<run-id>.");
    if (parsed.values.help === true) {
      yield* write(
        "stdout",
        `niceeval run — inspect and manage Run lifecycle

Usage:
  niceeval run list [--state <state>]... [--experiment <id-prefix>] [--limit <n>] [--invocation <invocation-id>] [--record <file>] [--json]
  niceeval run delete <run-id> [--yes] [--json]
  niceeval run recover <run-id> [--yes] [--json]
  niceeval run recover --orphaned [--yes] [--json]
  niceeval run import <record-file> [--json]
  niceeval run export [--run <run-id>...] [--experiment <id-prefix>...] --out <file> [--overwrite] [--public] [--env-file <file>] [--json]
`,
      );
      return 0;
    }
    const action = parsed.positionals[0];
    if (action === undefined || !["list", "delete", "recover", "import", "export"].includes(action)) {
      return yield* usage(
        `niceeval run expects exactly one of list, delete, recover, import, or export.
`.trimEnd(),
      );
    }
    const facts = yield* invocationFacts();
    const json = parsed.values.json === true;

    if (action === "import" || action === "export") {
      const unsupported = unsupportedOption(
        parsed,
        action === "import" ? ["json"] : ["json", "run", "experiment", "out", "overwrite", "public", "env-file"],
      );
      if (unsupported !== undefined) return yield* usage(`--${unsupported} is not valid with niceeval run ${action}.`);
      if (action === "import") {
        if (parsed.positionals.length !== 2 || parsed.positionals[1]!.length === 0) {
          return yield* usage("niceeval run import requires one Record file.");
        }
        const receipt = yield* importRuns(facts.cwd, parsed.positionals[1]!).pipe(
          Effect.mapError((cause) => failure("import", importFailure(parsed.positionals[1]!, cause), json)),
        );
        const document = importDocument(receipt);
        if (json) yield* writeJson(document);
        else yield* write("stdout", importSummary(document));
        return document.outcome === "nothing-imported" ? 1 : 0;
      } else {
        const rawRunIds = parsed.values.run;
        const rawExperiments = parsed.values.experiment;
        const runIds = Array.isArray(rawRunIds) ? rawRunIds : [];
        const experimentPrefixes = Array.isArray(rawExperiments) ? rawExperiments : [];
        const out = parsed.values.out;
        if (
          parsed.positionals.length !== 1 ||
          (runIds.length === 0 && experimentPrefixes.length === 0) ||
          runIds.some((id) => id.length === 0) ||
          experimentPrefixes.some((prefix) => prefix.replace(/\/+$/, "").length === 0) ||
          typeof out !== "string" ||
          out.length === 0
        ) {
          return yield* usage(
            "niceeval run export requires --out <file> and at least one --run <run-id> or --experiment <id-prefix>.",
          );
        }
        const isPublic = parsed.values.public === true;
        const overwrite = parsed.values.overwrite === true;
        const envFile = typeof parsed.values["env-file"] === "string" ? parsed.values["env-file"] : undefined;
        if (envFile !== undefined && !isPublic) {
          return yield* usage("--env-file requires --public on niceeval run export.");
        }
        if (envFile !== undefined && envFile.length === 0) {
          return yield* usage("--env-file requires a non-empty file path on niceeval run export.");
        }
        const receipt = yield* exportRuns(facts.cwd, runIds, out, experimentPrefixes, {
          public: isPublic,
          overwrite,
          ...(envFile === undefined ? {} : { envFile }),
        }).pipe(Effect.mapError((cause) => failure("export", cause, json)));
        if (json) yield* writeJson({ operation: "run.export", outcome: "exported", ...receipt });
        else yield* write("stdout", `Exported ${receipt.runIds.length} Runs to ${out}.\n`);
      }
      return 0;
    }

    if (action === "list") {
      if (parsed.positionals.length !== 1) {
        return yield* usage("niceeval run list does not accept positional selectors.");
      }
      const unsupported = unsupportedOption(parsed, ["state", "experiment", "limit", "invocation", "record", "json"]);
      if (unsupported !== undefined) return yield* usage(`--${unsupported} is not valid with niceeval run list.`);
      const states = parsed.values.state;
      const experiments = parsed.values.experiment;
      if (experiments !== undefined && (!Array.isArray(experiments) || experiments.length !== 1))
        return yield* usage("--experiment accepts exactly one Experiment ID path prefix.");
      if (
        states !== undefined &&
        (!Array.isArray(states) || states.length === 0 || states.some((state) => !Schema.is(RunStateSchema)(state)))
      ) {
        return yield* usage("--state must be active, recovering, completed, interrupted, or failed.");
      }
      const limit = parsed.values.limit;
      if (
        limit !== undefined &&
        (typeof limit !== "string" ||
          !/^\d+$/u.test(limit) ||
          !Number.isSafeInteger(Number(limit)) ||
          Number(limit) < 1)
      ) {
        return yield* usage("--limit requires a positive safe integer.");
      }
      const listed = yield* rawRunHost
        .list({
          cwd: facts.cwd,
          ...(Array.isArray(states) ? { states: states as [RunState, ...RunState[]] } : {}),
          ...(Array.isArray(experiments) ? { experimentIdPrefix: experiments[0]! } : {}),
          ...(typeof limit === "string" ? { limit: Number(limit) } : {}),
          ...(typeof parsed.values.record === "string" ? { record: parsed.values.record } : {}),
          ...(typeof parsed.values.invocation === "string" ? { invocationId: parsed.values.invocation } : {}),
        })
        .pipe(Effect.mapError((cause) => failure("list", cause, json)));
      if (json) {
        yield* writeJson({
          operation: "run.list",
          runs: listed.runs,
          omitted: listed.omitted,
          ...(listed.continuation === undefined ? {} : { continuation: listed.continuation }),
        } satisfies RunListDocument);
        return 0;
      }
      if (listed.runs.length === 0) {
        yield* write(
          "stdout",
          `No Runs found.
`,
        );
        return 0;
      }
      yield* write(
        "stdout",
        `${listed.runs
          .map(
            (run) =>
              `${run.runId}  ${run.state}  ${run.experimentId}  ${run.coverage.published}/${run.coverage.expected}  ${new Date(run.startedAt).toISOString()}${run.completedAt === undefined ? "" : `  ended ${run.completedAt}`}  ${run.invocationId}${run.owner === undefined ? "" : `  owner ${run.owner.state === "unknown" ? `unknown (${ownerReasonText(run.owner.reason)})` : run.owner.state === "alive" ? "running" : "stopped"}  observed ${run.owner.observedAt}`}`,
          )
          .join("\n")}\n`,
      );
      if (listed.omitted > 0) yield* write("stdout", `${listed.omitted} Runs omitted.\n`);
      if (listed.runs.some((run) => run.owner?.state === "gone"))
        yield* write("stdout", "Next: niceeval run recover --orphaned\n");
      return 0;
    }

    if (action === "recover" && parsed.values.orphaned === true) {
      if (parsed.positionals.length !== 1)
        return yield* usage("--orphaned and a positional Run ID are mutually exclusive.");
      const unsupported = unsupportedOption(parsed, ["json", "yes", "orphaned"]);
      if (unsupported !== undefined)
        return yield* usage(`--${unsupported} is not valid with niceeval run recover --orphaned.`);
      // This one pinned read freezes exact IDs before any confirmation. Each
      // mutation then enters the same actor as single-Run recovery.
      const listed = yield* rawRunHost
        .list({
          cwd: facts.cwd,
          states: ["active", "recovering"],
          record: undefined,
        })
        .pipe(Effect.mapError((cause) => failure("list orphaned", cause, json)));
      const selected = listed.runs.filter((run) => run.owner?.state === "gone");
      if (json && parsed.values.yes !== true)
        return yield* usage("run recover --orphaned --json requires --yes; no Runs were changed.");
      if (!json && selected.length > 0 && parsed.values.yes !== true) {
        yield* write(
          "stdout",
          `${selected.map((run) => `${run.runId}  ${run.state}  ${run.experimentId}`).join("\n")}\n`,
        );
        const confirmation = yield* CliConfirmation;
        const confirmed = yield* confirmation
          .confirm(`Recover ${selected.length} Runs as interrupted?`)
          .pipe(Effect.mapError((cause) => failure("confirm recovery", cause)));
        if (!confirmed)
          return yield* usage("Recovery cancelled. No Runs were changed. Use --yes to confirm noninteractively.");
      }
      const items: Array<RunRecoverOrphanedDocument["items"][number]> = [];
      for (const run of listed.runs) {
        if (run.owner?.state !== "gone") {
          const reason =
            run.owner?.state === "unknown"
              ? `unknown:${run.owner.reason}`
              : (run.owner?.state ?? "unknown:identity-not-recorded");
          items.push({ runId: run.runId, outcome: "skipped", reason });
          continue;
        }
        const result = yield* Effect.result(rawRunHost.recover({ cwd: facts.cwd, runId: run.runId }));
        items.push(
          Result.isFailure(result)
            ? { runId: run.runId, outcome: "failed", reason: result.failure.code }
            : { runId: run.runId, outcome: "recovered" },
        );
      }
      if (json) yield* writeJson({ operation: "run.recover-orphaned", items } satisfies RunRecoverOrphanedDocument);
      else {
        if (selected.length === 0) yield* write("stdout", "No orphaned runs\n");
        if (items.length > 0) yield* write("stdout", `${recoverySummary(items)}\nNext: niceeval run list --json\n`);
      }
      return items.some((item) => item.outcome === "failed") ? 1 : 0;
    }

    if (parsed.positionals.length !== 2) {
      return yield* usage(`niceeval run ${action} requires one exact Run ID.`);
    }
    const runId = parsed.positionals[1]!;
    const unsupported = unsupportedOption(parsed, ["json", "yes"]);
    if (unsupported !== undefined) return yield* usage(`--${unsupported} is not valid with niceeval run ${action}.`);
    if (parsed.values.yes !== true) {
      if (action === "recover" && !json) {
        const confirmation = yield* CliConfirmation;
        const confirmed = yield* confirmation
          .confirm(`Recover Run ${runId} as interrupted?`)
          .pipe(Effect.mapError((cause) => failure("confirm recovery", cause)));
        if (confirmed) return yield* recoverOne(facts.cwd, runId, json);
      }
      const damage = action === "delete" ? yield* damageOf(facts.cwd, runId) : undefined;
      if (json) {
        yield* writeJson({
          operation: `run.${action}`,
          outcome: "confirmation-required",
          runId,
          ...(damage === undefined ? {} : { damaged: true, publishedAttempts: damage.publishedAttempts }),
        });
      } else {
        if (damage !== undefined)
          yield* write(
            "stderr",
            `Run ${runId} is damaged and cannot be closed. Deleting it also deletes its ${damage.publishedAttempts} published Attempts.\n`,
          );
        yield* write(
          "stderr",
          `Run ${runId} is selected for ${action}. Review it, then rerun with --yes.
`,
        );
      }
      return 1;
    }
    if (action === "delete") {
      const receipt = yield* rawRunHost
        .delete({ cwd: facts.cwd, runId })
        .pipe(Effect.mapError((cause) => failure("delete", cause, json)));
      if (json) yield* writeJson({ operation: "run.delete", ...receipt });
      else
        yield* write(
          "stdout",
          `Deleted Run ${receipt.runId}.
`,
        );
      return 0;
    }
    return yield* recoverOne(facts.cwd, runId, json);
  });
}

export const runCliCommand: CliCommandContribution<Requirements, Error> = Object.freeze({
  name: "run",
  summary: "inspect and manage Run lifecycle",
  options: RUN_CLI_OPTIONS,
  run: runCommand,
});
