import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Data, Effect, FileSystem, Option } from "effect";
import { Argument as Args, Command, Flag as Options } from "effect/cli";
import {
  diffCodeCommandContribution,
  generateBundledIndex,
  referenceCommandContribution,
  siteCommandContribution,
} from "./docs/index.js";
import type { TerminalDelivery } from "./docs/internal/command.js";
import { makeDocsCommand } from "./docs/internal/command.js";
import { checkExamples, syncExamples } from "./examples/index.js";
import {
  acceptPreview,
  buildPreview,
  canonicalJson,
  exportConcordChanges,
  type PreviewError,
  renderPreviewError,
} from "./preview/index.js";
import { checkRepository, setupRepositoryEnvironment } from "./repository/index.js";

const ROOT = process.cwd();

class CliInputError extends Data.TaggedError("CliInputError")<{
  readonly path: string;
  readonly message: string;
}> {}

const jsonOption = Options.Boolean("json").pipe(
  Options.withDefault(false),
  Options.withDescription("Emit the complete structured outcome as JSON."),
);
const dryRunOption = Options.Boolean("dry-run").pipe(
  Options.withDefault(false),
  Options.withDescription("Validate and return the planned outcome without writing."),
);
const inputOption = Options.String("input").pipe(Options.withDescription("Path to a JSON input document."));

function readText(path: string) {
  if (path === "-") {
    return Effect.callback<string, CliInputError>((resume) => {
      let source = "";
      const onData = (chunk: string | Buffer) => {
        source += chunk.toString();
      };
      const onEnd = () => resume(Effect.succeed(source));
      const onError = (error: Error) => resume(Effect.fail(new CliInputError({ path, message: String(error) })));
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", onData);
      process.stdin.once("end", onEnd);
      process.stdin.once("error", onError);
      return Effect.sync(() => {
        process.stdin.off("data", onData);
        process.stdin.off("end", onEnd);
        process.stdin.off("error", onError);
      });
    });
  }
  return Effect.flatMap(FileSystem.FileSystem, (fs) => fs.readFileString(path)).pipe(
    Effect.mapError((error) => new CliInputError({ path, message: String(error) })),
  );
}

function readJson(path: string) {
  return readText(path).pipe(
    Effect.flatMap((source) =>
      Effect.try({
        try: () => JSON.parse(source) as unknown,
        catch: (error) =>
          new CliInputError({
            path,
            message: error instanceof Error ? error.message : String(error),
          }),
      }),
    ),
  );
}

function deliverTerminal(delivery: TerminalDelivery) {
  return Effect.sync(() => {
    if (delivery.stdout !== "") process.stdout.write(delivery.stdout);
    if (delivery.stderr !== "") process.stderr.write(delivery.stderr);
    if (delivery.exitCode !== 0) process.exitCode = delivery.exitCode;
  });
}

function resultOk(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return true;
  const record = value as Record<string, unknown>;
  if (typeof record.ok === "boolean") return record.ok;
  return record.receipt === undefined ? true : resultOk(record.receipt);
}

function emit(value: unknown, json: boolean, rendered?: string, exitCode = resultOk(value) ? 0 : 1) {
  const record = typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
  const human = typeof record?.summary === "string" ? `${record.summary}\n` : `${JSON.stringify(value, null, 2)}\n`;
  const output = json ? `${JSON.stringify(value, null, 2)}\n` : (rendered ?? human);
  return deliverTerminal({ stdout: output, stderr: "", exitCode });
}

function renderUnhandledError(error: unknown): string {
  if (typeof error === "object" && error !== null) {
    const tagged = error as {
      readonly _tag?: unknown;
      readonly detail?: unknown;
      readonly message?: unknown;
      readonly receipt?: { readonly problems?: unknown };
    };
    const name =
      typeof tagged._tag === "string" ? tagged._tag : error instanceof Error ? error.name : "RepositoryToolError";
    const message =
      typeof tagged.detail === "string" && tagged.detail.length > 0
        ? tagged.detail
        : typeof tagged.message === "string" && tagged.message.length > 0
          ? tagged.message
          : undefined;
    if (message !== undefined) return `${name}: ${message}`;
    if (Array.isArray(tagged.receipt?.problems) && tagged.receipt.problems.length > 0) {
      return `${name}: ${tagged.receipt.problems.map(String).join("; ")}`;
    }
    try {
      return `${name}: ${JSON.stringify(error, null, 2)}`;
    } catch {
      return String(error);
    }
  }
  return String(error);
}

const docsContributions = Object.freeze([
  referenceCommandContribution,
  diffCodeCommandContribution,
  siteCommandContribution,
] as const);
const docs = makeDocsCommand(docsContributions, deliverTerminal);

const examplesCheck = Command.make(
  "check",
  {
    name: Args.String("tier-name").pipe(Args.optional),
    json: jsonOption,
  },
  ({ json, name }) => checkExamples(Option.getOrUndefined(name)).pipe(Effect.flatMap((receipt) => emit(receipt, json))),
).pipe(Command.withDescription("Check example tier state without writing Git objects or files."));
const examplesApply = Command.make(
  "apply",
  {
    name: Args.String("tier-name").pipe(Args.optional),
    json: jsonOption,
  },
  ({ json, name }) => {
    const selected = Option.getOrUndefined(name);
    return syncExamples(selected).pipe(Effect.flatMap((receipt) => emit(receipt, json)));
  },
).pipe(Command.withDescription("Synchronize all or one named example tier."));
const examplesSync = Command.make("sync").pipe(
  Command.withDescription("Check or synchronize example tier chains."),
  Command.withSubcommands([examplesCheck, examplesApply]),
);
const examples = Command.make("examples").pipe(
  Command.withDescription("Maintain runnable examples."),
  Command.withSubcommands([examplesSync]),
);

const packageDocsIndex = Command.make(
  "docs-index",
  {
    dryRun: dryRunOption,
    json: jsonOption,
  },
  ({ dryRun, json }) => generateBundledIndex(dryRun).pipe(Effect.flatMap((receipt) => emit(receipt, json))),
).pipe(Command.withDescription("Generate the package-owned bundled documentation index."));
const packageSurface = Command.make("package").pipe(
  Command.withDescription("Build package-owned generated surfaces."),
  Command.withSubcommands([packageDocsIndex]),
);

const repositoryCheck = Command.make("check", { json: jsonOption }, ({ json }) =>
  checkRepository().pipe(Effect.flatMap((receipt) => emit(receipt, json))),
).pipe(Command.withDescription("Check hooks and host prerequisites without writing."));
const repositoryApply = Command.make(
  "apply",
  {
    dryRun: dryRunOption,
    json: jsonOption,
  },
  ({ dryRun, json }) => setupRepositoryEnvironment(dryRun).pipe(Effect.flatMap((receipt) => emit(receipt, json))),
).pipe(Command.withDescription("Apply repository-local hooks after prerequisite checks."));
const repositorySetup = Command.make("setup").pipe(
  Command.withDescription("Check or apply repository setup."),
  Command.withSubcommands([repositoryCheck, repositoryApply]),
);
const repository = Command.make("repository").pipe(
  Command.withDescription("Maintain repository-local setup."),
  Command.withSubcommands([repositorySetup]),
);

function emitCanonicalReceipt(receipt: unknown) {
  return deliverTerminal({ stdout: `${canonicalJson(receipt)}\n`, stderr: "", exitCode: 0 });
}

function runPreviewReceipt<A, R>(effect: Effect.Effect<A, PreviewError, R>) {
  return Effect.matchEffect(effect, {
    onFailure: (error) => deliverTerminal({ stdout: "", stderr: `${renderPreviewError(error)}\n`, exitCode: 1 }),
    onSuccess: emitCanonicalReceipt,
  });
}

const previewBuild = Command.make(
  "build",
  {
    local: Options.Boolean("local").pipe(
      Options.withDefault(false),
      Options.withDescription("Run explicitly as a local build without reading or fabricating Netlify identity."),
    ),
    base: Options.String("base").pipe(Options.optional),
    head: Options.String("head").pipe(Options.withDefault("HEAD")),
    baseLabel: Options.String("base-label").pipe(Options.optional),
  },
  ({ local, base, head, baseLabel }) =>
    runPreviewReceipt(
      buildPreview({
        local,
        ...(Option.isSome(base)
          ? {
              comparison: {
                base: base.value,
                head,
                ...(Option.isSome(baseLabel) ? { baseLabel: baseLabel.value } : {}),
              },
            }
          : {}),
      }),
    ),
).pipe(
  Command.withDescription("Build and seal the pinned Preview repository with the exact current NiceEval tarball."),
);

const previewAccept = Command.make(
  "accept",
  {
    input: inputOption.pipe(
      Options.withDescription(
        "JSON input path, or - for stdin; contains the build receipt, read-only Netlify deploy metadata, GitHub current head, and current-head check.",
      ),
    ),
  },
  ({ input }) => readJson(input).pipe(Effect.flatMap((value) => runPreviewReceipt(acceptPreview(value)))),
).pipe(Command.withDescription("Verify an immutable deployed Preview manifest and emit an acceptance receipt."));

const previewChanges = Command.make(
  "changes",
  {
    root: Options.String("root").pipe(Options.withDefault(ROOT)),
    base: Options.String("base"),
    head: Options.String("head").pipe(Options.withDefault("HEAD")),
    baseLabel: Options.String("base-label").pipe(Options.optional),
    out: Options.String("out"),
  },
  ({ root, base, head, baseLabel, out }) =>
    runPreviewReceipt(
      exportConcordChanges({
        root,
        base,
        head,
        ...(Option.isSome(baseLabel) ? { baseLabel: baseLabel.value } : {}),
        out,
      }),
    ),
).pipe(
  Command.withDescription(
    "Export and verify a static Concord comparison using the installed pinned package; no platform query or deployment.",
  ),
);

const preview = Command.make("preview").pipe(
  Command.withDescription("Build and accept NiceEval pull request and production previews."),
  Command.withSubcommands([previewBuild, previewAccept, previewChanges]),
);

const root = Command.make("niceeval-repo").pipe(
  Command.withDescription("NiceEval repository maintenance commands."),
  Command.withSubcommands([docs, examples, packageSurface, repository, preview]),
);

Command.run(root, { version: "1" }).pipe(
  Effect.catch((error) => deliverTerminal({ stdout: "", stderr: `${renderUnhandledError(error)}\n`, exitCode: 1 })),
  Effect.provide(NodeServices.layer),
  NodeRuntime.runMain,
);
