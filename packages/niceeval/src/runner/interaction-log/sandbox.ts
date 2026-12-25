import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { InteractionParams, InteractionResult } from "../../record/family/interaction-log/definition.ts";
import { registeredSandboxContentSnapshotOf } from "../../sandbox/content.ts";
import { SandboxCommandExitError } from "../../sandbox/operations.ts";
import { resolveEvalLocalPath } from "../../sandbox/paths.ts";
import type {
  BackgroundCommandOperations,
  CommandOptions,
  CommandResult,
  SandboxOperations,
  SandboxTransferOperations,
} from "../../sandbox/types.ts";
import { captureTransferInput } from "../transfer-inputs.ts";
import type { InteractionPort, OpenInteraction } from "./recorder.ts";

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
  options: { readonly baseDir: string; readonly signal: AbortSignal },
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
  /** Host files may change while they are sent; only an unchanged source is an exact record. */
  const upload = (
    kind: UploadKind,
    target: string | undefined,
    ignore: readonly string[],
    read: () => InteractionParams<UploadKind>["source"],
    run: () => Promise<void>,
  ): Promise<void> => {
    let before: InteractionParams<UploadKind>["source"] | undefined;
    const open = recorder.begin(kind, () => ({
      target: target ?? null,
      ignore: [...ignore],
      source: (before = read()),
    }));
    return settle(open, run, () => {
      open.complete(() => {
        if (before !== undefined && read().digest !== before.digest)
          open.block({ code: "recording-incomplete", detail: "input-changed" });
        return {};
      });
    });
  };
  const hostSource = (operation: "uploadFile" | "uploadDirectory", source: string | URL, ignore: readonly string[]) => {
    const resolved = resolveEvalLocalPath(options.baseDir, source);
    const snapshot = captureTransferInput(
      operation,
      typeof resolved === "string" ? resolved : fileURLToPath(resolved),
      ignore,
    );
    return { kind: snapshot.kind, digest: snapshot.digest };
  };

  return Object.freeze({
    get workdir() {
      const path = sandbox.workdir;
      recorder.begin("workdir", () => ({})).complete(() => ({ path }));
      return path;
    },
    runCommand: (name, args, commandOptions) =>
      command(
        recorder.begin("runCommand", () => argv(name, args, commandOptions)),
        commandOptions,
        () => sandbox.runCommand(name, args, commandOptions),
      ),
    runShell: (script, commandOptions) =>
      command(
        recorder.begin("runShell", () => ({ script, options: commandParams(commandOptions) })),
        commandOptions,
        () => sandbox.runShell(script, commandOptions),
      ),
    runCommandOrThrow: (name, args, commandOptions) =>
      command(
        recorder.begin("runCommandOrThrow", () => argv(name, args, commandOptions)),
        commandOptions,
        () => sandbox.runCommandOrThrow(name, args, commandOptions),
      ),
    runShellOrThrow: (script, commandOptions) =>
      command(
        recorder.begin("runShellOrThrow", () => ({ script, options: commandParams(commandOptions) })),
        commandOptions,
        () => sandbox.runShellOrThrow(script, commandOptions),
      ),
    readText: (path) => {
      const open = recorder.begin("readText", () => ({ path }));
      return settle(
        open,
        () => sandbox.readText(path),
        (text) => open.complete(() => ({ text })),
      );
    },
    readBytes: (path) => {
      const open = recorder.begin("readBytes", () => ({ path }));
      return settle(
        open,
        // Some Providers return a Buffer, whose methods a plain array does not have. A replay cannot know which.
        async () => Uint8Array.from(await sandbox.readBytes(path)),
        (bytes) => open.complete(() => ({ base64: Buffer.from(bytes).toString("base64") })),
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
      const open = recorder.begin("writeText", () => ({
        path,
        digest: interactionDigest(content),
        byteLength: Buffer.byteLength(content),
      }));
      return settle(
        open,
        () => sandbox.writeText(path, content),
        () => open.complete(() => ({})),
      );
    },
    writeBytes: (path, content) => {
      const open = recorder.begin("writeBytes", () => ({
        path,
        digest: interactionDigest(content),
        byteLength: content.byteLength,
      }));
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
        () => {
          const snapshot = registeredSandboxContentSnapshotOf(content);
          return { kind: snapshot.kind, digest: snapshot.digest };
        },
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

const argv = (
  command: string,
  args: readonly string[] | undefined,
  options: CommandOptions | undefined,
): InteractionParams<"runCommand"> => ({ command, args: [...(args ?? [])], options: commandParams(options) });

/** Destructured completely, so a new command option cannot be left out of the record unnoticed. */
function commandParams(options: CommandOptions = {}): InteractionParams<"runCommand">["options"] {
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
      .map(([name, value]) => ({ name, value: interactionDigest(value) })),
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
