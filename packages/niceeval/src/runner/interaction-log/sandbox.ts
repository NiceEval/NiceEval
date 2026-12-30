import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { InteractionParams, InteractionResult } from "../../record/family/interaction-log/definition.ts";
import { registeredSandboxContentSnapshotOf, type RegisteredSandboxContentSnapshot } from "../../sandbox/content.ts";
import { SandboxCommandExitError } from "../../sandbox/operations.ts";
import { resolveEvalLocalPath } from "../../sandbox/paths.ts";
import {
  activeEvidenceRedactor,
  commandSensitiveValues,
  createSensitiveTextRedactor,
  type RedactEvidenceText,
} from "../../sandbox/redaction.ts";
import type {
  BackgroundCommandOperations,
  CommandOptions,
  CommandResult,
  SandboxOperations,
  SandboxTransferOperations,
} from "../../sandbox/types.ts";
import { captureTransferInput } from "../transfer-inputs.ts";
import { holdsSensitiveValue, type InteractionPort, type OpenInteraction } from "./recorder.ts";

/** The Sandbox operations an author can call. An operation outside this type does not reach `t.sandbox`. */
export type AuthorSandboxOperations = SandboxOperations & SandboxTransferOperations & BackgroundCommandOperations;

export const interactionDigest = (value: string | Uint8Array): `sha256:${string}` =>
  `sha256:${createHash("sha256").update(value).digest("hex")}`;

/**
 * Records the author's own Sandbox calls. Wrap only the object behind `t.sandbox`: the Agent may hold the
 * same underlying Sandbox, and operations below this one call each other.
 */
export function recordSandboxInteractions(
  sandbox: AuthorSandboxOperations,
  recorder: InteractionPort,
  options: {
    readonly baseDir: string;
    readonly signal: AbortSignal;
    /** The values that the Attempt has registered as sensitive so far. */
    readonly redact?: RedactEvidenceText | undefined;
  },
): AuthorSandboxOperations {
  const settle = async <Value>(
    open: { readonly fail: () => void },
    run: () => Promise<Value>,
    complete: (value: Value) => void,
  ): Promise<Value> => {
    let value: Value;
    try {
      value = await run();
    } catch (error) {
      open.fail();
      throw error;
    }
    complete(value);
    return value;
  };

  type ReadKind = "readText" | "readBytes";
  /** Evals read files that may be missing, so that one error is recorded. Providers name it differently, so ask. */
  const readFile = async <Value>(
    open: OpenInteraction<ReadKind>,
    path: string,
    run: () => Promise<Value>,
    complete: (value: Value) => void,
  ): Promise<Value> => {
    let value: Value;
    try {
      value = await run();
    } catch (error) {
      const missing =
        error instanceof Error &&
        !options.signal.aborted &&
        (await sandbox.pathExists(path).then(
          (exists) => !exists,
          () => false,
        ));
      if (missing) open.complete(() => ({ outcome: "not-found", error: errorFacts(error) }));
      else open.fail();
      throw error;
    }
    complete(value);
    return value;
  };

  /** A sensitive value leaves its name only. One that is registered later is found when the log is sealed. */
  const sensitiveIn = (commandOptions: CommandOptions | undefined) => {
    const own = createSensitiveTextRedactor(new Set(commandSensitiveValues(commandOptions)));
    return (value: string) => own(value) !== value || (options.redact?.(value) ?? value) !== value;
  };
  const commandParams = (commandOptions: CommandOptions | undefined) =>
    encodeCommandOptions(commandOptions, sensitiveIn(commandOptions));
  const argv = (
    name: string,
    args: readonly string[] | undefined,
    commandOptions: CommandOptions | undefined,
  ): InteractionParams<"runCommand"> => ({
    command: name,
    args: [...(args ?? [])],
    options: commandParams(commandOptions),
  });
  const begin = <Kind extends CommandKind>(
    kind: Kind,
    params: () => InteractionParams<Kind>,
    commandOptions: CommandOptions | undefined,
  ) =>
    recorder.begin(kind, params, undefined, () => {
      const sensitive = sensitiveIn(commandOptions);
      return Object.values(commandOptions?.env ?? {}).filter((value) => !sensitive(value));
    });

  type CommandKind = "runCommand" | "runShell" | "runCommandOrThrow" | "runShellOrThrow";
  const command = async <Result extends CommandResult>(
    open: OpenInteraction<CommandKind>,
    commandOptions: CommandOptions | undefined,
    run: () => Promise<Result>,
  ): Promise<Result> => {
    if (commandOptions?.onStdout !== undefined || commandOptions?.onStderr !== undefined)
      open.block({ code: "interaction-not-replayable", detail: "output-callback" });
    if (commandOptions?.signal !== undefined && commandOptions.signal !== options.signal)
      open.block({ code: "interaction-not-replayable", detail: "foreign-signal" });
    try {
      const result = await run();
      open.complete(() => ({ outcome: "returned", ...commandResult(result) }));
      return result;
    } catch (error) {
      if (error instanceof SandboxCommandExitError)
        open.complete(() => ({ outcome: "exit-error", message: error.message, ...commandResult(error.result) }));
      else open.fail();
      throw error;
    }
  };

  type UploadKind = "upload" | "uploadFile" | "uploadDirectory";
  /**
   * Host files may change while they are sent; only an unchanged source is an exact record.
   * They can be large, so they are not kept: a value registered later makes the seal read the source again.
   */
  const upload = (
    kind: UploadKind,
    target: string | undefined,
    ignore: readonly string[],
    read: () => RegisteredSandboxContentSnapshot,
    run: () => Promise<void>,
  ): Promise<void> => {
    let digest: string | undefined;
    let sensitive = false;
    const checkedValues = options.redact?.valueCount?.();
    const open = recorder.begin(
      kind,
      () => {
        const source = read();
        digest = source.digest;
        sensitive = options.redact !== undefined && uploadHoldsSensitiveValue(source, options.redact);
        return { target: target ?? null, ignore: [...ignore], source: { kind: source.kind, digest: source.digest } };
      },
      undefined,
      () => [
        (redact) => {
          if (checkedValues !== undefined && redact.valueCount?.() === checkedValues) return false;
          try {
            const source = read();
            return source.digest !== digest || uploadHoldsSensitiveValue(source, redact);
          } catch {
            // The source is gone, so nothing shows that the digest gives no value away.
            return true;
          }
        },
      ],
    );
    if (sensitive) open.block({ code: "recording-incomplete", detail: "redacted" });
    return settle(open, run, () => {
      open.complete(() => {
        if (digest !== undefined && read().digest !== digest)
          open.block({ code: "recording-incomplete", detail: "input-changed" });
        return {};
      });
    });
  };
  const hostSource = (operation: "uploadFile" | "uploadDirectory", source: string | URL, ignore: readonly string[]) => {
    const resolved = resolveEvalLocalPath(options.baseDir, source);
    return captureTransferInput(operation, typeof resolved === "string" ? resolved : fileURLToPath(resolved), ignore);
  };

  return Object.freeze({
    get workdir() {
      const path = sandbox.workdir;
      recorder.begin("workdir", () => ({})).complete(() => ({ path }));
      return path;
    },
    runCommand: (name, args, commandOptions) =>
      command(
        begin("runCommand", () => argv(name, args, commandOptions), commandOptions),
        commandOptions,
        () => sandbox.runCommand(name, args, commandOptions),
      ),
    runShell: (script, commandOptions) =>
      command(
        begin("runShell", () => ({ script, options: commandParams(commandOptions) }), commandOptions),
        commandOptions,
        () => sandbox.runShell(script, commandOptions),
      ),
    runCommandOrThrow: (name, args, commandOptions) =>
      command(
        begin("runCommandOrThrow", () => argv(name, args, commandOptions), commandOptions),
        commandOptions,
        () => sandbox.runCommandOrThrow(name, args, commandOptions),
      ),
    runShellOrThrow: (script, commandOptions) =>
      command(
        begin("runShellOrThrow", () => ({ script, options: commandParams(commandOptions) }), commandOptions),
        commandOptions,
        () => sandbox.runShellOrThrow(script, commandOptions),
      ),
    readText: (path) => {
      const open = recorder.begin("readText", () => ({ path }));
      return readFile(
        open,
        path,
        () => sandbox.readText(path),
        (text) => open.complete(() => ({ outcome: "returned", text })),
      );
    },
    readBytes: (path) => {
      const open = recorder.begin("readBytes", () => ({ path }));
      return readFile(
        open,
        // Some Providers return a Buffer, whose methods a plain array does not have. A replay cannot know which.
        path,
        async () => Uint8Array.from(await sandbox.readBytes(path)),
        (bytes) => open.complete(() => ({ outcome: "returned", base64: Buffer.from(bytes).toString("base64") })),
      );
    },
    pathExists: (path) => {
      const open = recorder.begin("pathExists", () => ({ path }));
      return settle(
        open,
        () => sandbox.pathExists(path),
        (exists) => open.complete(() => ({ exists })),
      );
    },
    writeText: (path, content) => {
      const open = recorder.begin(
        "writeText",
        () => ({ path, digest: interactionDigest(content), byteLength: Buffer.byteLength(content) }),
        undefined,
        () => [content],
      );
      return settle(
        open,
        () => sandbox.writeText(path, content),
        () => open.complete(() => ({})),
      );
    },
    writeBytes: (path, content) => {
      const open = recorder.begin(
        "writeBytes",
        () => ({ path, digest: interactionDigest(content), byteLength: content.byteLength }),
        undefined,
        // Not slice(): on a Buffer that is a view, and the author may reuse the bytes.
        () => [new Uint8Array(content)],
      );
      return settle(
        open,
        () => sandbox.writeBytes(path, content),
        () => open.complete(() => ({})),
      );
    },
    upload: (content, target) =>
      upload(
        "upload",
        target,
        [],
        () => registeredSandboxContentSnapshotOf(content),
        () => sandbox.upload(content, target),
      ),
    uploadFile: (source, target) =>
      upload(
        "uploadFile",
        target,
        [],
        () => hostSource("uploadFile", source, []),
        () => sandbox.uploadFile(source, target),
      ),
    uploadDirectory: (source, target, uploadOptions) =>
      upload(
        "uploadDirectory",
        target,
        uploadOptions?.ignore ?? [],
        () => hostSource("uploadDirectory", source, uploadOptions?.ignore ?? []),
        () => sandbox.uploadDirectory(source, target, uploadOptions),
      ),
    startCommand: (name, args, commandOptions) => {
      const open = recorder.begin("startCommand", () => ({}));
      return settle(
        open,
        () => sandbox.startCommand(name, args, commandOptions),
        () => open.complete(() => ({})),
      );
    },
    startShell: (script, commandOptions) => {
      const open = recorder.begin("startShell", () => ({}));
      return settle(
        open,
        () => sandbox.startShell(script, commandOptions),
        () => open.complete(() => ({})),
      );
    },
    downloadFile: (source, target) => {
      const open = recorder.begin("downloadFile", () => ({}));
      return settle(
        open,
        () => sandbox.downloadFile(source, target),
        () => open.complete(() => ({})),
      );
    },
    downloadDirectory: (source, target, downloadOptions) => {
      const open = recorder.begin("downloadDirectory", () => ({}));
      return settle(
        open,
        () => sandbox.downloadDirectory(source, target, downloadOptions),
        () => open.complete(() => ({})),
      );
    },
  } satisfies Required<AuthorSandboxOperations>);
}

function uploadHoldsSensitiveValue(source: RegisteredSandboxContentSnapshot, redact: RedactEvidenceText): boolean {
  if (activeEvidenceRedactor(redact) === undefined) return false;
  if (source.kind === "file") return holdsSensitiveValue(Buffer.from(source.contentBase64, "base64"), redact);
  return source.entries.some(
    (entry) =>
      holdsSensitiveValue(entry.path, redact) ||
      (entry.kind === "symlink" && holdsSensitiveValue(entry.target, redact)) ||
      (entry.kind === "file" && holdsSensitiveValue(Buffer.from(entry.contentBase64, "base64"), redact)),
  );
}

/** Destructured completely, so a new command option cannot be left out of the record unnoticed. */
function encodeCommandOptions(
  options: CommandOptions = {},
  sensitive: (value: string) => boolean,
): InteractionParams<"runCommand">["options"] {
  const { cwd, user, timeoutMs, stream, env, sensitiveValues, onStdout, onStderr, signal, ...unregistered } =
    options as Required<CommandOptions>;
  // Callbacks and a foreign signal block the whole log where the command starts.
  // A digest of a short secret can be guessed, so `sensitiveValues` leave no trace.
  void [onStdout, onStderr, signal, sensitiveValues];
  const exhaustive: { readonly [Option in keyof typeof unregistered]: never } = unregistered;
  if (Object.values(exhaustive).some((value) => value !== undefined))
    throw new TypeError("Unregistered command option");
  return {
    ...(cwd === undefined ? {} : { cwd }),
    ...(user === undefined ? {} : { user }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(stream === undefined ? {} : { stream }),
    env: Object.entries(env ?? {})
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([name, value]) =>
        sensitive(value) ? { name, redacted: true as const } : { name, value: interactionDigest(value) },
      ),
  };
}

function commandResult(result: CommandResult): Omit<InteractionResult<"runCommand">, "outcome" | "message"> {
  const { stdout, stderr, exitCode, startError, command } = result;
  return {
    stdout,
    stderr,
    exitCode,
    ...(startError === undefined ? {} : { startError }),
    ...(command === undefined ? {} : { command }),
  };
}

function errorFacts(error: Error): Extract<InteractionResult<"readText">, { outcome: "not-found" }>["error"] {
  const { code } = error as { readonly code?: unknown };
  return {
    name: error.name,
    message: error.message,
    ...(typeof code === "string" || typeof code === "number" ? { code } : {}),
  };
}
