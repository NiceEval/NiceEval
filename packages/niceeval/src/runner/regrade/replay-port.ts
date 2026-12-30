import {
  encodeExactJson,
  INTERACTION_CLASSES,
  type InteractionKind,
  type InteractionParams,
  type InteractionResult,
  type InteractionSourcePosition,
} from "../../record/family/interaction-log/definition.ts";
import type { AuthorSandboxOperations } from "../interaction-log/sandbox.ts";
import type { InteractionPort, OpenInteraction } from "../interaction-log/recorder.ts";
import type { RecordedInteraction } from "../interaction-log/read.ts";
import { SandboxCommandExitError } from "../../sandbox/operations.ts";
import type { CommandResult, SuccessfulCommandResult } from "../../sandbox/types.ts";

/** Why an execution cannot answer the current source. The codes are the public `RegradeBlockedCode` values. */
export interface ReplayBlocked {
  readonly code:
    | "interaction-changed"
    | "interaction-missing"
    | "interaction-unrecorded"
    | "interaction-overlapped"
    | "interaction-not-replayable"
    | "recording-incomplete"
    | "sandbox-required"
    | "replay-failed"
    | "source-not-closed";
  readonly summary: string;
  readonly source?: InteractionSourcePosition | undefined;
}

/** Thrown into author code once the replay is blocked. Catching it changes nothing: the replay has already failed. */
export class ReplayBlockedError extends Error {
  readonly blocked: ReplayBlocked;
  constructor(blocked: ReplayBlocked) {
    super(blocked.summary);
    this.name = "ReplayBlockedError";
    this.blocked = blocked;
  }
}

type Turn = InteractionResult<"turn">;
type TurnEntry = RecordedInteraction & {
  readonly body: Extract<RecordedInteraction["body"], { readonly kind: "turn" | "simulatedUserReply" }>;
};
interface Pending {
  readonly endedAt: number;
  readonly settle: () => void;
}

const NOUNS: Readonly<Record<InteractionKind, string>> = {
  newSession: "new Session",
  turn: "message",
  simulatedUserReply: "simulated user reply",
  runCommand: "command",
  runShell: "command",
  runCommandOrThrow: "command",
  runShellOrThrow: "command",
  writeText: "file write",
  writeBytes: "file write",
  upload: "upload",
  uploadFile: "upload",
  uploadDirectory: "upload",
  readText: "file read",
  readBytes: "file read",
  pathExists: "path check",
  workdir: "read of the working directory",
  elapsedMs: "read of the elapsed time",
  agentJudge: "Agent Judge review",
  startCommand: "background command",
  startShell: "background command",
  downloadFile: "download",
  downloadDirectory: "download",
};

/**
 * Answers `test(t)` from the recorded interactions of one execution. It takes the place of the recorder, so every author
 * call reaches it through the same code, with the same parameters, as during the execution. The first difference blocks
 * the replay for good.
 */
export class InteractionReplay implements InteractionPort {
  readonly blocked: Promise<ReplayBlocked>;
  private block_: ReplayBlocked | undefined;
  private resolveBlocked!: (blocked: ReplayBlocked) => void;
  private readonly captureSource: () => InteractionSourcePosition | undefined;
  /** Interactions that moved the execution on, in order. */
  private readonly advances: readonly RecordedInteraction[];
  /** `reads[n]` happened after `n` of them. */
  private readonly reads: readonly (readonly RecordedInteraction[])[];
  private readonly sessionScopes = new Map<number, string>();
  private position = 0;
  private clockReads = 0;
  private openAdvance: RecordedInteraction | undefined;
  private openReads = 0;
  private openStops = 0;
  /** The interaction that began in this synchronous step; its operation takes the answer right after. */
  private begun: RecordedInteraction | undefined;
  private readonly pending: Pending[] = [];
  /** Files that a read did not find. The recording layer asks for them once more after the error. */
  private readonly missingFiles = new Set<string>();
  private releasing = false;

  constructor(
    interactions: readonly RecordedInteraction[],
    options: { readonly captureSource?: (() => InteractionSourcePosition | undefined) | undefined } = {},
  ) {
    this.captureSource = options.captureSource ?? (() => undefined);
    this.blocked = new Promise((resolve) => {
      this.resolveBlocked = resolve;
    });
    const advances: RecordedInteraction[] = [];
    const reads: RecordedInteraction[][] = [[]];
    for (const [index, entry] of interactions.entries()) {
      // A review can write files, so whatever follows it depends on it.
      const advance =
        entry.kind === "agentJudge" ? index < interactions.length - 1 : INTERACTION_CLASSES[entry.kind] === "advance";
      if (advance) {
        advances.push(entry);
        reads.push([]);
      } else reads.at(-1)!.push(entry);
      const { body } = entry;
      if (body.kind === "newSession") this.sessionScopes.set(body.result.session, body.result.sessionScopeId);
      if (body.kind === "turn") this.sessionScopes.set(body.params.session, body.result.sessionScopeId);
      if (body.kind === "simulatedUserReply")
        this.sessionScopes.set(body.params.session, body.result.turn.sessionScopeId);
    }
    this.advances = advances;
    this.reads = reads;
  }

  get failure(): ReplayBlocked | undefined {
    return this.block_;
  }

  /** Latches the first reason. Returns the error to throw where an answer is due at once. */
  stop(blocked: ReplayBlocked): ReplayBlockedError {
    if (this.block_ === undefined) {
      let source: InteractionSourcePosition | undefined = blocked.source;
      try {
        source ??= this.captureSource();
      } catch {
        // A location only helps the reader.
      }
      this.block_ = { ...blocked, ...(source === undefined ? {} : { source }) };
      this.resolveBlocked(this.block_);
    }
    return new ReplayBlockedError(this.block_);
  }

  begin<Kind extends InteractionKind>(
    kind: Kind,
    params: () => InteractionParams<Kind>,
    modelDigest?: string | undefined,
  ): OpenInteraction<Kind> {
    this.begun = undefined;
    const entry = this.match(kind, params, modelDigest);
    if (entry === undefined) return BLOCKED_INTERACTION;
    const advance = entry === this.advances[this.position];
    if (advance) {
      this.position += 1;
      this.clockReads = 0;
      this.openAdvance = entry;
    } else {
      this.openReads += 1;
      if (kind === "elapsedMs") this.clockReads += 1;
    }
    this.begun = entry;
    let open = true;
    const end = (): boolean => {
      if (!open) return false;
      open = false;
      if (advance) this.openAdvance = undefined;
      else this.openReads -= 1;
      return true;
    };
    return {
      complete: (result) => {
        if (!end() || this.block_ !== undefined) return;
        // What the author now holds must be what the execution handed over, down to the evidence of a Turn.
        let same = false;
        try {
          same = canonical(result()) === canonical(entry.body.result);
        } catch {
          // Not a value the log can hold, so not the recorded one either.
        }
        if (!same)
          this.stop({
            code: "recording-incomplete",
            summary: `the recorded ${describe(entry)} cannot be restored exactly`,
          });
      },
      fail: () => {
        if (end())
          this.stop({ code: "recording-incomplete", summary: `the recorded ${describe(entry)} cannot be answered` });
      },
      block: (cause) => this.block(cause),
    };
  }

  block(cause: { readonly code: string; readonly detail: string }): void {
    this.stop({
      code: cause.code === "interaction-not-replayable" ? "interaction-not-replayable" : "recording-incomplete",
      summary: `uses something a replay cannot give back (${cause.detail})`,
    });
  }

  observeFacts(): void {
    if (this.openAdvance !== undefined)
      this.stop({
        code: "interaction-overlapped",
        summary: `reads the conversation while a ${NOUNS[this.openAdvance.kind]} is open`,
      });
  }

  /**
   * Follows one `require()`. The log does not say when a Judge answered, so nothing else that the author can wait for
   * may be open at the same time.
   */
  async whileStopping<Value>(run: () => Promise<Value>): Promise<Value> {
    if (this.openStops > 0 || this.openReads > 0 || this.openAdvance !== undefined)
      throw this.stop({ code: "interaction-overlapped", summary: "waits for a check while something else is open" });
    this.openStops += 1;
    try {
      return await run();
    } finally {
      this.openStops -= 1;
    }
  }

  /** The clock is read before its interaction begins. */
  elapsedMs(): number | undefined {
    const entry = this.clockEntries()[this.clockReads];
    if (entry?.body.kind !== "elapsedMs") throw this.unrecorded("elapsedMs");
    return entry.body.result.ms ?? undefined;
  }

  /** The Turn that the open message or simulated user reply led to. */
  turn(): Turn {
    const { body } = this.openTurn();
    return body.kind === "turn" ? body.result : body.result.turn;
  }

  /** What the simulated user wrote in the open reply. */
  simulatedMessage(): InteractionResult<"simulatedUserReply">["message"] {
    const { body } = this.openTurn();
    if (body.kind !== "simulatedUserReply") throw this.stop(NOT_OPEN);
    return body.result.message;
  }

  sessionScopeId(session: number): string | undefined {
    return this.sessionScopes.get(session);
  }

  /** Answers the open Turn when the recorded order allows it. */
  answerTurn(): Promise<Turn> {
    const entry = this.openTurn();
    return this.answer(entry, () => (entry.body.kind === "turn" ? entry.body.result : entry.body.result.turn));
  }

  /** The Sandbox behind the author's view. Every operation answers the interaction that has just begun. */
  sandbox(): AuthorSandboxOperations {
    const take = <Kind extends InteractionKind>(kind: Kind): Promise<InteractionResult<Kind>> => {
      const entry = this.begun;
      this.begun = undefined;
      // The latch already ends the replay; a rejection would let author code run on with an invented error.
      if (entry === undefined || entry.kind !== kind) return new Promise(() => {});
      return this.answer(entry, () => entry.body.result as InteractionResult<Kind>);
    };
    const command = async (kind: "runCommand" | "runShell"): Promise<CommandResult> => commandResult(await take(kind));
    const commandOrThrow = async (kind: "runCommandOrThrow" | "runShellOrThrow"): Promise<SuccessfulCommandResult> => {
      const recorded = await take(kind);
      const result = commandResult(recorded);
      if (recorded.outcome === "returned") return { ...result, exitCode: 0 };
      const error = new SandboxCommandExitError(result);
      if (recorded.message !== undefined) error.message = recorded.message;
      throw error;
    };
    const nothing = async (kind: InteractionKind): Promise<void> => {
      await take(kind);
    };
    const found = <Result extends InteractionResult<"readText"> | InteractionResult<"readBytes">>(
      path: string,
      result: Result,
    ): Extract<Result, { readonly outcome: "returned" }> => {
      if (result.outcome === "returned") return result as Extract<Result, { readonly outcome: "returned" }>;
      this.missingFiles.add(path);
      const { name, message, code } = result.error;
      throw Object.assign(new Error(message), { name }, code === undefined ? {} : { code });
    };
    const unavailable = () => new Promise<never>(() => {});
    const workdir = () => {
      const entry = this.reads[this.position]!.find(({ kind }) => kind === "workdir");
      if (entry?.body.kind !== "workdir") throw this.unrecorded("workdir");
      return entry.body.result.path;
    };
    return {
      get workdir() {
        return workdir();
      },
      runCommand: () => command("runCommand"),
      runShell: () => command("runShell"),
      runCommandOrThrow: () => commandOrThrow("runCommandOrThrow"),
      runShellOrThrow: () => commandOrThrow("runShellOrThrow"),
      readText: async (path) => found(path, await take("readText")).text,
      readBytes: async (path) => Buffer.from(found(path, await take("readBytes")).base64, "base64"),
      pathExists: async (path) => {
        if (this.begun?.kind !== "pathExists" && this.missingFiles.has(path)) return false;
        return (await take("pathExists")).exists;
      },
      writeText: () => nothing("writeText"),
      writeBytes: () => nothing("writeBytes"),
      upload: () => nothing("upload"),
      uploadFile: () => nothing("uploadFile"),
      uploadDirectory: () => nothing("uploadDirectory"),
      startCommand: unavailable,
      startShell: unavailable,
      downloadFile: unavailable,
      downloadDirectory: unavailable,
    };
  }

  /** `test(t)` settled: every interaction that moved the execution on must have been asked for again. */
  finish(): void {
    if (this.block_ !== undefined) return;
    if (this.openAdvance !== undefined || this.openReads > 0 || this.openStops > 0) {
      this.stop({ code: "interaction-overlapped", summary: "ends while an operation is still open" });
      return;
    }
    if (!this.leavePosition()) return;
    const next = this.advances[this.position];
    if (next !== undefined) this.missing(next);
  }

  private match<Kind extends InteractionKind>(
    kind: Kind,
    params: () => InteractionParams<Kind>,
    modelDigest: string | undefined,
  ): RecordedInteraction | undefined {
    if (this.block_ !== undefined) return undefined;
    const noun = NOUNS[kind];
    if (INTERACTION_CLASSES[kind] === "not-replayable") {
      this.stop({ code: "interaction-not-replayable", summary: `starts a ${noun}` });
      return undefined;
    }
    const advance = INTERACTION_CLASSES[kind] === "advance";
    if (this.openAdvance !== undefined || this.openStops > 0 || (advance && this.openReads > 0)) {
      this.stop({ code: "interaction-overlapped", summary: `starts a ${noun} while something else is open` });
      return undefined;
    }
    let asked: string;
    try {
      asked = canonical(params());
    } catch {
      this.stop({ code: "recording-incomplete", summary: `the parameters of a ${noun} cannot be compared` });
      return undefined;
    }
    if (!advance) {
      const recorded =
        kind === "elapsedMs"
          ? this.clockEntries()[this.clockReads]
          : this.reads[this.position]!.find((entry) => entry.kind === kind && canonical(entry.body.params) === asked);
      if (recorded === undefined) this.unrecorded(kind);
      return recorded;
    }
    if (!this.leavePosition()) return undefined;
    const next = this.advances[this.position];
    if (next === undefined) {
      this.unrecorded(kind);
      return undefined;
    }
    if (next.kind === kind && canonical(next.body.params) === asked && next.modelDigest === (modelDigest ?? null))
      return next;
    this.stop({
      code: "interaction-changed",
      summary:
        next.kind === kind
          ? `${noun} ${this.ordinal(next)} differs from the recorded one`
          : `starts a ${noun} where the execution had ${describe(next)}`,
    });
    return undefined;
  }

  /** One read of the clock more or less would shift the others to a moment that is not theirs. */
  private leavePosition(): boolean {
    const skipped = this.clockEntries()[this.clockReads];
    if (skipped === undefined) return true;
    this.missing(skipped);
    return false;
  }

  private clockEntries(): readonly RecordedInteraction[] {
    return this.reads[this.position]!.filter(({ kind }) => kind === "elapsedMs");
  }

  private missing(entry: RecordedInteraction): void {
    this.stop({
      code: "interaction-missing",
      summary: `no longer makes the recorded ${describe(entry)}`,
      ...(entry.source === null ? {} : { source: entry.source }),
    });
  }

  private unrecorded(kind: InteractionKind): ReplayBlockedError {
    return this.stop({
      code: "interaction-unrecorded",
      summary: `needs a ${NOUNS[kind]} that was not recorded here`,
    });
  }

  private ordinal(entry: RecordedInteraction): number {
    return this.advances.filter(({ kind, sequence }) => kind === entry.kind && sequence <= entry.sequence).length;
  }

  private openTurn(): TurnEntry {
    const entry = this.openAdvance;
    if (entry?.body.kind !== "turn" && entry?.body.kind !== "simulatedUserReply") throw this.stop(NOT_OPEN);
    return entry as TurnEntry;
  }

  /**
   * Open operations return one by one in the order in which they ended, each in its own macrotask, so that author code
   * between two of them runs as far as it did.
   */
  private answer<Value>(entry: RecordedInteraction, read: () => Value): Promise<Value> {
    return new Promise((resolve) => {
      this.pending.push({
        endedAt: entry.endedAt ?? Number.POSITIVE_INFINITY,
        settle: () => resolve(structuredClone(read())),
      });
      this.release();
    });
  }

  private release(): void {
    if (this.releasing) return;
    this.releasing = true;
    setImmediate(() => {
      this.releasing = false;
      if (this.block_ !== undefined) return;
      const first = this.pending.toSorted((left, right) => left.endedAt - right.endedAt)[0];
      if (first === undefined) return;
      this.pending.splice(this.pending.indexOf(first), 1);
      first.settle();
      if (this.pending.length > 0) this.release();
    });
  }
}

const NOT_OPEN: ReplayBlocked = { code: "recording-incomplete", summary: "no recorded Turn is open" };

const BLOCKED_INTERACTION: OpenInteraction<InteractionKind> = Object.freeze({
  complete: () => {},
  fail: () => {},
  block: () => {},
});

const describe = (entry: RecordedInteraction): string =>
  entry.source === null ? NOUNS[entry.kind] : `${NOUNS[entry.kind]} at ${entry.source.path}:${entry.source.line}`;

function commandResult(recorded: InteractionResult<"runCommand">): CommandResult {
  const { outcome: _outcome, message: _message, ...result } = recorded;
  return result;
}

/** Key order carries no meaning in parameters or results, and an absent property equals an undefined one. */
function canonical(value: unknown): string {
  const sort = (part: unknown): unknown => {
    if (Array.isArray(part)) return part.map(sort);
    if (part === null || typeof part !== "object") return part;
    return Object.fromEntries(
      Object.entries(part)
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
        .map(([key, entry]) => [key, sort(entry)]),
    );
  };
  return JSON.stringify(sort(JSON.parse(encodeExactJson(value))));
}
