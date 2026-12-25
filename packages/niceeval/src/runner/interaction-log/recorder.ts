import {
  decodeInteractionBody,
  encodeExactJson,
  INTERACTION_CAPTURE_BEHAVIOR,
  INTERACTION_CLASSES,
  InteractionValueUnsupported,
  type InteractionBlock,
  type InteractionKind,
  type InteractionParams,
  type InteractionResult,
  type InteractionSourcePosition,
} from "../../record/family/interaction-log/definition.ts";
import { activeEvidenceRedactor, redactJsonEvidence, type RedactEvidenceText } from "../../sandbox/redaction.ts";

/** Total stored size of one log. A longer one keeps its order and reason only. */
export const MAX_INTERACTION_LOG_BYTES = 256 * 1024 * 1024;

/** What the check of the Eval source found while it ran. `behavior` is the version of the check itself. */
export interface ExecutedSourceCheck {
  readonly behavior: number;
  readonly issues: readonly {
    readonly code: "source-not-closed" | "state-shared-with-agent";
    readonly summary: string;
    readonly source: InteractionSourcePosition;
  }[];
}

/** One open interaction. Every method is safe to call late or twice and never throws. */
export interface OpenInteraction<Kind extends InteractionKind> {
  complete(result: () => InteractionResult<Kind>): void;
  /** The operation rejected with an error a replay cannot rebuild. */
  fail(): void;
  block(block: BlockCause): void;
}

type BlockCause = InteractionBlock extends infer Block
  ? Block extends InteractionBlock
    ? Omit<Block, "interactions">
    : never
  : never;

/**
 * Content that the log stores only as a digest. A digest of a short secret can be guessed, so content that holds a
 * registered value keeps the whole log out of the store, also when the value is registered later.
 * A function answers for content that is too large to keep until then.
 */
export type DigestedContent = string | Uint8Array | ((redact: RedactEvidenceText) => boolean);

export function holdsSensitiveValue(content: string | Uint8Array, redact: RedactEvidenceText): boolean {
  const changed = (text: string) => redact(text) !== text;
  if (typeof content === "string") return changed(content);
  const bytes = Buffer.from(content.buffer, content.byteOffset, content.byteLength);
  return changed(bytes.toString("utf8")) || changed(bytes.toString("utf16le"));
}

interface Entry {
  readonly sequence: number;
  readonly kind: InteractionKind;
  readonly startedAt: number;
  readonly source: InteractionSourcePosition | null;
  readonly modelDigest: string | null;
  endedAt: number | null;
  params: string | undefined;
  result: string | undefined;
  digested: readonly DigestedContent[];
}

/** What author calls report to: the recorder during an execution, the recorded interactions during a replay. */
export type InteractionPort = Pick<InteractionRecorder, "begin" | "block" | "observeFacts">;

export interface SealedInteraction {
  readonly sequence: number;
  readonly kind: InteractionKind;
  readonly startedAt: number;
  readonly endedAt: number | null;
  readonly source: InteractionSourcePosition | null;
  /** Kept in every log; only simulated-user replies have one. */
  readonly modelDigest: string | null;
  readonly body: Uint8Array | null;
}

export interface SealedInteractionLog {
  readonly captureBehavior: number;
  readonly sourceCheck: { readonly behavior: number } | null;
  readonly replay:
    | { readonly state: "replayable" }
    | { readonly state: "not-replayable"; readonly blocks: readonly [InteractionBlock, ...InteractionBlock[]] };
  readonly interactions: readonly SealedInteraction[];
}

/**
 * Records what `test(t)` exchanged with the Agent and the Sandbox. Capture never changes the operation:
 * whatever goes wrong here makes the log not replayable and nothing else.
 * From the first reason on nothing can be replayed, so only order, kinds and positions are kept.
 */
export class InteractionRecorder {
  private readonly entries: Entry[] = [];
  private readonly blocks = new Map<string, InteractionBlock>();
  private readonly captureSource: () => InteractionSourcePosition | undefined;
  private readonly maximumBytes: number;
  private clock = 0;
  private storedBytes = 0;
  private testFinished = false;
  private sourceCheck: { readonly behavior: number } | null = null;
  private sealed = false;

  constructor(
    options: {
      readonly captureSource?: (() => InteractionSourcePosition | undefined) | undefined;
      readonly maximumBytes?: number | undefined;
    } = {},
  ) {
    this.captureSource = options.captureSource ?? (() => undefined);
    this.maximumBytes = options.maximumBytes ?? MAX_INTERACTION_LOG_BYTES;
  }

  /** Call synchronously, before the operation starts: the call order is the recorded order. */
  begin<Kind extends InteractionKind>(
    kind: Kind,
    params: () => InteractionParams<Kind>,
    modelDigest?: string | undefined,
    digested?: () => readonly DigestedContent[],
  ): OpenInteraction<Kind> {
    // `onCleanup` callbacks and abandoned author code run after the test and cannot reach the grading.
    if (this.sealed || (this.testFinished && kind !== "agentJudge")) return CLOSED_INTERACTION;
    let source: InteractionSourcePosition | undefined;
    try {
      source = this.captureSource();
    } catch {
      // A location only helps the reader; the record is complete without it.
    }
    const entry: Entry = {
      sequence: this.entries.length + 1,
      kind,
      startedAt: ++this.clock,
      source: source ?? null,
      modelDigest: modelDigest ?? null,
      endedAt: null,
      params: undefined,
      result: undefined,
      digested: [],
    };
    this.entries.push(entry);
    if (INTERACTION_CLASSES[kind] === "not-replayable")
      this.block(
        { code: "interaction-not-replayable", detail: kind.startsWith("start") ? "background-command" : "download" },
        [entry.sequence],
      );
    entry.params = this.encode(entry, () => {
      const value = params();
      entry.digested = digested?.() ?? [];
      // Kept in memory until the log is sealed, so it counts against the same limit.
      for (const content of entry.digested)
        if (typeof content !== "function") this.storedBytes += Buffer.byteLength(content);
      return value;
    });
    const end = (): boolean => {
      if (this.sealed || entry.endedAt !== null) return false;
      entry.endedAt = ++this.clock;
      return true;
    };
    return {
      complete: (result) => {
        if (end()) entry.result = this.encode(entry, result);
      },
      fail: () => {
        if (end()) this.block({ code: "recording-incomplete", detail: "operation-threw" }, [entry.sequence]);
      },
      block: (cause) => this.block(cause, [entry.sequence]),
    };
  }

  /** Reasons that come from outside the interactions, such as an unclosed source or a missing access record. */
  block(cause: BlockCause, interactions: readonly number[] = []): void {
    if (this.sealed) return;
    const place = "source" in cause ? `/${cause.source.path}:${cause.source.line}/${cause.summary}` : "";
    const key = `${cause.code}/${cause.detail}${place}`;
    if (!this.blocks.has(key)) this.blocks.set(key, { ...cause, interactions } as InteractionBlock);
    for (const kept of this.entries) {
      kept.params = kept.result = undefined;
      kept.digested = [];
    }
  }

  /** Seals the check made during execution. A passed check is recorded too: without one nothing was proved. */
  checkSource({ behavior, issues }: ExecutedSourceCheck): void {
    if (this.sealed) return;
    this.sourceCheck = { behavior };
    for (const { code, summary, source } of issues)
      this.block(
        code === "source-not-closed"
          ? { code, detail: "source", summary, source }
          : { code, detail: "shared-module", summary, source },
      );
  }

  /** Session facts change while a Turn is open, at a moment no replay can find again. */
  observeFacts(): void {
    if (this.testFinished) return;
    const open = this.entries.find(
      ({ kind, endedAt }) => endedAt === null && (kind === "turn" || kind === "simulatedUserReply"),
    );
    if (open !== undefined)
      this.block({ code: "interaction-overlapped", detail: "facts-during-turn" }, [open.sequence]);
  }

  /** `test(t)` settled. Only an Agent Judge review may still start. */
  finishTest(): void {
    this.testFinished = true;
    for (const entry of this.entries) {
      if (entry.endedAt === null && entry.kind !== "agentJudge") {
        this.block({ code: "recording-incomplete", detail: "still-open" }, [entry.sequence]);
        return;
      }
    }
  }

  /** Hands the log over once and keeps nothing: closures of the Attempt hold this recorder until the Invocation ends. */
  seal(redact?: RedactEvidenceText | undefined): SealedInteractionLog {
    if (this.sealed) throw new Error("An interaction log is sealed once");
    if (!this.testFinished) {
      this.finishTest();
      // A timeout or a failed preparation: what the test would have done next is unknown.
      this.block({ code: "recording-incomplete", detail: "still-open" });
    }
    try {
      this.checkOrder();
      if (this.blocks.size === 0) this.checkRepeatedReads();
      if (this.blocks.size === 0) this.checkBodies();
      if (this.blocks.size === 0) this.checkRedaction(redact);
    } catch {
      this.block({ code: "recording-incomplete", detail: "capture-failed" });
    }
    const blocks = [...this.blocks.values()];
    const [first, ...rest] = blocks;
    const log: SealedInteractionLog = {
      captureBehavior: INTERACTION_CAPTURE_BEHAVIOR,
      sourceCheck: this.sourceCheck,
      replay: first === undefined ? { state: "replayable" } : { state: "not-replayable", blocks: [first, ...rest] },
      interactions: this.entries.map((entry) => ({
        sequence: entry.sequence,
        kind: entry.kind,
        startedAt: entry.startedAt,
        endedAt: entry.endedAt,
        source: entry.source,
        modelDigest: entry.modelDigest,
        body: first === undefined ? new TextEncoder().encode(bodyText(entry)) : null,
      })),
    };
    this.sealed = true;
    this.entries.length = 0;
    return log;
  }

  private encode(entry: Entry, read: () => unknown): string | undefined {
    if (this.blocks.size > 0) return undefined;
    try {
      const text = encodeExactJson(read());
      this.storedBytes += Buffer.byteLength(text);
      if (this.storedBytes <= this.maximumBytes) return text;
      this.block({ code: "recording-incomplete", detail: "size-limit" }, [entry.sequence]);
    } catch (error) {
      this.block(
        {
          code: "recording-incomplete",
          detail: error instanceof InteractionValueUnsupported ? "unsupported-value" : "capture-failed",
        },
        [entry.sequence],
      );
    }
    return undefined;
  }

  /** An interaction next to an open advancing one has no certain position in the Sandbox's history. */
  private checkOrder(): void {
    type Open = { readonly sequence: number; readonly endedAt: number };
    let advance: Open = { sequence: 0, endedAt: 0 };
    let read: Open = { sequence: 0, endedAt: 0 };
    for (const entry of this.entries) {
      const endedAt = entry.endedAt ?? Number.POSITIVE_INFINITY;
      // A review can write files, so whatever follows it depends on it.
      const kind =
        entry.kind === "agentJudge" && entry.sequence < this.entries.length
          ? "advance"
          : INTERACTION_CLASSES[entry.kind];
      // The working directory never changes, so the moment of the read does not matter.
      if (kind === "not-replayable" || entry.kind === "workdir") continue;
      const other =
        advance.endedAt > entry.startedAt
          ? advance
          : kind === "advance" && read.endedAt > entry.startedAt
            ? read
            : undefined;
      if (other !== undefined) {
        const judges = entry.kind === "agentJudge" && this.entries[other.sequence - 1]?.kind === "agentJudge";
        this.block({ code: judges ? "agent-judges-overlapped" : "interaction-overlapped", detail: "overlapping" }, [
          other.sequence,
          entry.sequence,
        ]);
      }
      const self = { sequence: entry.sequence, endedAt };
      if (kind === "advance") {
        if (endedAt > advance.endedAt) advance = self;
      } else if (endedAt > read.endedAt) read = self;
    }
  }

  /** The Sandbox changed by itself when one read gives two results with nothing in between. */
  private checkRepeatedReads(): void {
    let position = new Map<string, Entry>();
    for (const entry of this.entries) {
      if (INTERACTION_CLASSES[entry.kind] === "advance" || entry.kind === "agentJudge") position = new Map();
      if (INTERACTION_CLASSES[entry.kind] !== "read" || entry.kind === "elapsedMs" || entry.kind === "agentJudge")
        continue;
      const key = `${entry.kind} ${entry.params}`;
      const earlier = position.get(key);
      if (earlier === undefined) position.set(key, entry);
      else if (earlier.result !== entry.result)
        this.block({ code: "interaction-overlapped", detail: "unstable-read" }, [earlier.sequence, entry.sequence]);
    }
  }

  /** A value its schema does not know would only be discovered when it is needed. */
  private checkBodies(): void {
    for (const entry of this.entries) {
      if (decodeInteractionBody(entry.kind, new TextEncoder().encode(bodyText(entry))).state === "available") continue;
      this.block({ code: "recording-incomplete", detail: "unsupported-value" }, [entry.sequence]);
      return;
    }
  }

  /** The log is either exact or absent, so a registered secret in it means it cannot be stored. */
  private checkRedaction(redact: RedactEvidenceText | undefined): void {
    const active = activeEvidenceRedactor(redact);
    if (active === undefined) return;
    for (const entry of this.entries) {
      const body = bodyText(entry);
      const read =
        entry.kind === "readBytes" ? (JSON.parse(entry.result!) as InteractionResult<"readBytes">) : undefined;
      const bytes = read?.outcome === "returned" ? Buffer.from(read.base64, "base64") : undefined;
      const changed = (text: string) => active(text) !== text;
      if (
        redactJsonEvidence(body, active) !== body ||
        changed(body) ||
        entry.digested.some((content) =>
          typeof content === "function" ? content(active) : holdsSensitiveValue(content, active),
        ) ||
        (bytes !== undefined && holdsSensitiveValue(bytes, active))
      ) {
        this.block({ code: "recording-incomplete", detail: "redacted" }, [entry.sequence]);
        return;
      }
    }
  }
}

const CLOSED_INTERACTION: OpenInteraction<InteractionKind> = Object.freeze({
  complete: () => {},
  fail: () => {},
  block: () => {},
});

const bodyText = (entry: Entry): string => `{"params":${entry.params},"result":${entry.result}}`;
