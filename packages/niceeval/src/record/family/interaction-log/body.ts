import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type { InteractionKind } from "./kinds.ts";

/**
 * Parameters and results are stored as JSON text in Content, never as Record text fields:
 * Record text rejects control characters, while a command may print any of them.
 * JSON escapes lone surrogates, so every JavaScript string survives the round trip.
 */
const Digest = Schema.String.check(Schema.isPattern(/^sha256:[a-f0-9]{64}$/u));
const Count = Schema.Number.check(Schema.makeFilter((value) => Number.isSafeInteger(value) && value >= 0));
const Nothing = Schema.Struct({});
const Optional = Schema.optionalKey;

const CommandOptions = Schema.Struct({
  cwd: Optional(Schema.String),
  user: Optional(Schema.String),
  timeoutMs: Optional(Schema.Number),
  stream: Optional(Schema.Boolean),
  /**
   * Names with value digests, sorted by name. Values are never stored. A value registered as sensitive has no digest,
   * because the digest of a short secret can be guessed.
   */
  env: Schema.Array(
    Schema.Union([
      Schema.Struct({ name: Schema.String, value: Digest }),
      Schema.Struct({ name: Schema.String, redacted: Schema.Literal(true) }),
    ]),
  ),
});
const Argv = Schema.Struct({
  command: Schema.String,
  args: Schema.Array(Schema.String),
  options: CommandOptions,
});
const Script = Schema.Struct({ script: Schema.String, options: CommandOptions });
const CommandResult = Schema.Struct({
  /** `exit-error`: an `OrThrow` form rejected with `SandboxCommandExitError` built from this result. */
  outcome: Schema.Literals(["returned", "exit-error"]),
  /** Message of that error; the Runner may have built it with redaction. */
  message: Optional(Schema.String),
  stdout: Schema.String,
  stderr: Schema.String,
  exitCode: Schema.Number,
  startError: Optional(Schema.String),
  command: Optional(Schema.String),
});
const Path = Schema.Struct({ path: Schema.String });
/** The file did not exist. A replay throws an Error with these properties. */
const NotFound = Schema.Struct({
  outcome: Schema.Literal("not-found"),
  error: Schema.Struct({
    name: Schema.String,
    message: Schema.String,
    code: Optional(Schema.Union([Schema.String, Schema.Number])),
  }),
});
const fileRead = <Fields extends Schema.Struct.Fields>(content: Fields) =>
  Schema.Union([Schema.Struct({ outcome: Schema.Literal("returned"), ...content }), NotFound]);
const Written = Schema.Struct({ path: Schema.String, digest: Digest, byteLength: Count });
/** The digest covers every selected path, mode, link target and file content. */
const Uploaded = Schema.Struct({
  target: Schema.NullOr(Schema.String),
  ignore: Schema.Array(Schema.String),
  source: Schema.Struct({ kind: Schema.Literals(["file", "directory"]), digest: Digest }),
});

const Message = Schema.Struct({ text: Schema.String, responses: Schema.Array(Schema.Unknown) });
const TurnResult = Schema.Struct({
  turnId: Schema.String,
  sessionScopeId: Schema.String,
  /** The Agent's own session ID as the Session handle reports it after this Turn. */
  nativeSessionId: Schema.NullOr(Schema.String),
  window: Schema.NullOr(Schema.String),
  status: Schema.Literals(["completed", "failed", "waiting"]),
  events: Schema.Array(Schema.Unknown),
  data: Optional(Schema.Unknown),
  usage: Optional(Schema.Unknown),
  evidenceCoverage: Schema.Unknown,
  observed: Schema.Unknown,
  /** Every physical Agent call of this Turn, rejected retries included. */
  usageContributions: Schema.Array(Schema.Unknown),
  /** Agent calls that a retry replaced, with their events. A Judge that reads the history must know of them. */
  rejectedSends: Schema.Array(Schema.Struct({ sendAttempt: Count, events: Schema.Array(Schema.Unknown) })),
});

export const INTERACTION_BODY_SCHEMAS = {
  newSession: { params: Nothing, result: Schema.Struct({ session: Count, sessionScopeId: Schema.String }) },
  turn: {
    params: Schema.Struct({
      session: Count,
      ...Message.fields,
      files: Schema.Array(
        Schema.Struct({ filename: Optional(Schema.String), mimeType: Schema.String, digest: Digest }),
      ),
    }),
    result: TurnResult,
  },
  /** A model writes the message, so a replay compares what led to it and takes the message from the result. */
  simulatedUserReply: {
    params: Schema.Struct({
      session: Count,
      sourceTurnId: Schema.String,
      /** Everything the author defines about the user: its instructions and time budget. */
      definitionDigest: Digest,
      /** Name of the model that wrote the message, for display. The entry's `modelDigest` is what counts. */
      model: Schema.NullOr(Schema.String),
      /** The user handle, numbered by first reply, and which of its replies this is. One handle keeps one conversation. */
      user: Count,
      reply: Count,
    }),
    result: Schema.Struct({ message: Message, turn: TurnResult }),
  },
  runCommand: { params: Argv, result: CommandResult },
  runCommandOrThrow: { params: Argv, result: CommandResult },
  runShell: { params: Script, result: CommandResult },
  runShellOrThrow: { params: Script, result: CommandResult },
  writeText: { params: Written, result: Nothing },
  writeBytes: { params: Written, result: Nothing },
  upload: { params: Uploaded, result: Nothing },
  uploadFile: { params: Uploaded, result: Nothing },
  uploadDirectory: { params: Uploaded, result: Nothing },
  readText: { params: Path, result: fileRead({ text: Schema.String }) },
  readBytes: { params: Path, result: fileRead({ base64: Schema.String }) },
  pathExists: { params: Path, result: Schema.Struct({ exists: Schema.Boolean }) },
  workdir: { params: Nothing, result: Schema.Struct({ path: Schema.String }) },
  elapsedMs: { params: Nothing, result: Schema.Struct({ ms: Schema.NullOr(Schema.Number) }) },
  agentJudge: {
    params: Schema.Struct({
      definitionDigest: Digest,
      model: Schema.NullOr(Schema.String),
      materialDigest: Digest,
      steps: Schema.Array(Schema.Unknown),
    }),
    result: Nothing,
  },
  startCommand: { params: Nothing, result: Nothing },
  startShell: { params: Nothing, result: Nothing },
  downloadFile: { params: Nothing, result: Nothing },
  downloadDirectory: { params: Nothing, result: Nothing },
} satisfies Record<InteractionKind, { readonly params: Schema.Top; readonly result: Schema.Top }>;

type Bodies = typeof INTERACTION_BODY_SCHEMAS;
export type InteractionParams<Kind extends InteractionKind> = Schema.Schema.Type<Bodies[Kind]["params"]>;
export type InteractionResult<Kind extends InteractionKind> = Schema.Schema.Type<Bodies[Kind]["result"]>;
export type InteractionBody = {
  readonly [Kind in InteractionKind]: {
    readonly kind: Kind;
    readonly params: InteractionParams<Kind>;
    readonly result: InteractionResult<Kind>;
  };
}[InteractionKind];

export class InteractionValueUnsupported extends TypeError {
  readonly path: string;
  constructor(path: string) {
    super(`Interaction value at ${path} has no exact JSON form`);
    this.name = "InteractionValueUnsupported";
    this.path = path;
  }
}

/**
 * JSON text that decodes to an equal value, or a throw. `JSON.stringify` alone would silently
 * turn NaN into null, a Date into a string and -0 into 0. Absent and undefined properties are the same here.
 */
export function encodeExactJson(value: unknown): string {
  const ancestors = new Set<object>();
  const check = (candidate: unknown, path: string): void => {
    if (candidate === null || typeof candidate === "string" || typeof candidate === "boolean") return;
    if (typeof candidate === "number") {
      if (!Number.isFinite(candidate) || Object.is(candidate, -0)) throw new InteractionValueUnsupported(path);
      return;
    }
    if (typeof candidate !== "object" || ancestors.has(candidate)) throw new InteractionValueUnsupported(path);
    ancestors.add(candidate);
    if (Array.isArray(candidate)) {
      for (let index = 0; index < candidate.length; index++) check(candidate[index], `${path}/${index}`);
    } else {
      const prototype: unknown = Object.getPrototypeOf(candidate);
      if ((prototype !== Object.prototype && prototype !== null) || "toJSON" in candidate)
        throw new InteractionValueUnsupported(path);
      for (const [key, entry] of Object.entries(candidate)) {
        if (entry !== undefined) check(entry, `${path}/${key}`);
      }
    }
    ancestors.delete(candidate);
  };
  check(value, "");
  return JSON.stringify(value);
}

export type InteractionBodyInvalid = { readonly state: "invalid"; readonly message: string };

export function decodeInteractionBody(
  kind: InteractionKind,
  bytes: Uint8Array,
): { readonly state: "available"; readonly body: InteractionBody } | InteractionBodyInvalid {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return { state: "invalid", message: `The recorded ${kind} is not JSON` };
  }
  const schemas = INTERACTION_BODY_SCHEMAS[kind];
  const decoded = Schema.decodeUnknownResult(Schema.Struct({ params: schemas.params, result: schemas.result }), {
    onExcessProperty: "error",
  })(value);
  return Result.isFailure(decoded)
    ? { state: "invalid", message: `The recorded ${kind} does not match its schema` }
    : { state: "available", body: { kind, ...decoded.success } as InteractionBody };
}
