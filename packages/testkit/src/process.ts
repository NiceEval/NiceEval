import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { spawnTestkitProcess } from "./resource-registration.js";
import { Result, Schema } from "effect";
import {
  decodeInspectionDocument,
  narrowInspectionExplanation,
  narrowInspectionSuccess,
  type InspectionDocument,
  type InspectionExplanationDocumentFor,
  type InspectionFailureDocument,
  type InspectionOperationId,
  type InspectionSuccessDocumentFor,
} from "./inspection-protocol.js";
import { decodeRunDocument, type RunDocument, type RunListDocument } from "./run-protocol.js";
import {
  decodeExpActivityEvent,
  type ExpActivityEvent,
  decodeExpPrepareEvent,
  type ExpPrepareEvent,
  decodeExpKeptEvent,
  type ExpKeptEvent,
  decodeExpStartEvent,
  type ExpStartEvent,
  decodeExpTerminalEvent,
  ExpDiagnosticEventSchema,
  decodeExpProgressEvent,
  type ExpProgressEvent,
  type ExpTerminalEvent,
  type InvocationReceipt,
} from "./exp-protocol.js";

export type Argv = readonly [string, ...string[]];

export interface RunProcessOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

export interface DiagnosticTruncation {
  stdout: boolean;
  stderr: boolean;
}

const NonNegativeIntegerSchema = Schema.Number.pipe(
  Schema.check(Schema.makeFilter((value) => Number.isInteger(value) && value >= 0)),
);

// Decode with the product's runtime, as for terminal receipts. The installed
// candidate may own a separate Effect instance; do not compose its filter AST
// into the harness's Schema runtime.
export const ExpStartEventSchema = Schema.declare<ExpStartEvent>(
  (input): input is ExpStartEvent => {
    try {
      decodeExpStartEvent(input);
      return true;
    } catch {
      return false;
    }
  },
  { title: "exp start event" },
);

export type { ExpStartEvent } from "./exp-protocol.js";

const ExpProgressEventSchema = Schema.declare<ExpProgressEvent>(
  (input): input is ExpProgressEvent => {
    try {
      decodeExpProgressEvent(input);
      return true;
    } catch {
      return false;
    }
  },
  { title: "niceeval.exp progress event" },
);

const ExpActivityEventSchema = Schema.declare<ExpActivityEvent>(
  (input): input is ExpActivityEvent => {
    try {
      decodeExpActivityEvent(input);
      return true;
    } catch {
      return false;
    }
  },
  { title: "exp activity event" },
);

const ExpPrepareEventSchema = Schema.declare<ExpPrepareEvent>(
  (input): input is ExpPrepareEvent => {
    try {
      decodeExpPrepareEvent(input);
      return true;
    } catch {
      return false;
    }
  },
  { title: "exp preparation event" },
);

const ExpFailureEventSchema = Schema.Struct({
  event: Schema.Literal("failure"),
  locator: Schema.String,
  evalId: Schema.String,
  experimentId: Schema.String,
  displayName: Schema.String,
  verdict: Schema.Literals(["failed", "errored"]),
  fact: Schema.String,
  matcher: Schema.optional(Schema.String),
  expected: Schema.optional(Schema.Unknown),
  received: Schema.optional(Schema.Unknown),
});

export const ExpErrorEventSchema = Schema.Struct({
  event: Schema.Literal("error"),
  locator: Schema.String,
  evalId: Schema.String,
  experimentId: Schema.String,
  displayName: Schema.String,
  phase: Schema.String,
  reason: Schema.String,
});
export type ExpErrorEvent = Schema.Schema.Type<typeof ExpErrorEventSchema>;

const ExpEvalBaseSchema = Schema.Struct({
  event: Schema.Literal("eval"),
  locator: Schema.String,
  evalId: Schema.String,
  experimentId: Schema.String,
  displayName: Schema.String,
  verdict: Schema.Literals(["passed", "failed", "scored", "errored", "skipped"]),
  attempts: NonNegativeIntegerSchema,
});

export const ExpEvalEventSchema = Schema.Union([
  ExpEvalBaseSchema.pipe(
    Schema.fieldsAssign({
      passed: NonNegativeIntegerSchema,
      planned: Schema.optional(Schema.Never),
      unstarted: Schema.optional(Schema.Never),
      reason: Schema.optional(Schema.Never),
    }),
  ),
  ExpEvalBaseSchema.pipe(
    Schema.fieldsAssign({
      passed: Schema.optional(Schema.Never),
      planned: NonNegativeIntegerSchema,
      unstarted: NonNegativeIntegerSchema,
      reason: Schema.Literal("early_exit"),
    }),
  ),
]);

export type ExpEvalEvent = Schema.Schema.Type<typeof ExpEvalEventSchema>;

const ExpKeptEventSchema = Schema.declare<ExpKeptEvent>(
  (input): input is ExpKeptEvent => {
    try {
      decodeExpKeptEvent(input);
      return true;
    } catch {
      return false;
    }
  },
  { title: "exp kept event" },
);
const ExpNoticeEventSchema = Schema.Struct({
  event: Schema.Literal("notice"),
  code: Schema.String,
  level: Schema.Literal("info"),
  message: Schema.String,
  phase: Schema.optional(Schema.String),
  experimentId: Schema.optional(Schema.String),
  displayName: Schema.optional(Schema.String),
  evalId: Schema.optional(Schema.String),
  resource: Schema.optional(Schema.Literal("case-lock")),
  previousPid: Schema.optional(NonNegativeIntegerSchema),
  previousHost: Schema.optional(Schema.String),
});
const ExpWarningEventSchema = Schema.Struct({
  event: Schema.Literal("warning"),
  code: Schema.String,
  level: Schema.Literals(["warning", "error"]),
  message: Schema.String,
  phase: Schema.optional(Schema.String),
  experimentId: Schema.optional(Schema.String),
  displayName: Schema.optional(Schema.String),
  evalId: Schema.optional(Schema.String),
  planned: Schema.optional(NonNegativeIntegerSchema),
  errored: Schema.optional(NonNegativeIntegerSchema),
});
const ExpBudgetExhaustedEventSchema = Schema.Struct({
  event: Schema.Literal("budget_exhausted"),
  experimentId: Schema.String,
  displayName: Schema.String,
  spent: NonNegativeIntegerSchema,
  unstarted: NonNegativeIntegerSchema,
});
const ExpReporterErrorEventSchema = Schema.Struct({
  event: Schema.Literal("reporter_error"),
  reporter: Schema.String,
  required: Schema.Boolean,
  message: Schema.String,
});
const ExpInterruptedEventSchema = Schema.Struct({ event: Schema.Literal("interrupted") });
const ExpJudgePrecheckEventSchema = Schema.Struct({
  event: Schema.Literal("judge_precheck"),
  status: Schema.Literals(["started", "done", "failed"]),
  durationMs: Schema.optional(NonNegativeIntegerSchema),
});
const ExpExperimentHookEventSchema = Schema.Struct({
  event: Schema.Literals(["experiment_setup", "experiment_teardown"]),
  experimentId: Schema.String,
  displayName: Schema.String,
  status: Schema.Literals(["started", "done", "failed"]),
  durationMs: Schema.optional(NonNegativeIntegerSchema),
});
const ExpLockWaitEventSchema = Schema.Struct({
  event: Schema.Literal("lock_wait"),
  experimentId: Schema.String,
  displayName: Schema.String,
  evalId: Schema.String,
  status: Schema.Literals(["started", "resolved"]),
  holderPid: Schema.optional(NonNegativeIntegerSchema),
  holderHost: Schema.optional(Schema.String),
  resolution: Schema.optional(Schema.Literals(["carried", "dispatched"])),
  waitedMs: Schema.optional(NonNegativeIntegerSchema),
});

/** `niceeval exp --json` 的公开原始事件联合；Testkit 不改变字段或判定。 */
export const ExpEventSchema = Schema.Union([
  ExpStartEventSchema,
  ExpActivityEventSchema,
  ExpProgressEventSchema,
  ExpPrepareEventSchema,
  ExpFailureEventSchema,
  ExpErrorEventSchema,
  ExpEvalEventSchema,
  ExpKeptEventSchema,
  ExpNoticeEventSchema,
  ExpWarningEventSchema,
  ExpBudgetExhaustedEventSchema,
  ExpDiagnosticEventSchema,
  ExpReporterErrorEventSchema,
  ExpInterruptedEventSchema,
  ExpJudgePrecheckEventSchema,
  ExpExperimentHookEventSchema,
  ExpLockWaitEventSchema,
]);
export type ExpEvent = Schema.Schema.Type<typeof ExpEventSchema>;

export const DIAGNOSTIC_LIMIT = 4096;

const TERM_GRACE_MS = 2000;

export class ProcessStartError extends Error {
  readonly argv: Argv;
  readonly cwd: string;
  override readonly cause: unknown;

  constructor(argv: Argv, cwd: string, cause: unknown) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    super(`Failed to start process ${JSON.stringify([...argv])} in ${cwd}: ${reason}`, { cause });
    this.name = "ProcessStartError";
    this.argv = argv;
    this.cwd = cwd;
    this.cause = cause;
  }
}

export class ProcessReceipt {
  readonly argv: Argv;
  readonly cwd: string;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly durationMs: number;
  readonly timedOut: boolean;
  readonly diagnosticTruncation: DiagnosticTruncation;

  constructor(fields: {
    argv: Argv;
    cwd: string;
    exitCode: number | null;
    signal: NodeJS.Signals | null;
    stdout: string;
    stderr: string;
    durationMs: number;
    timedOut: boolean;
  }) {
    this.argv = fields.argv;
    this.cwd = fields.cwd;
    this.exitCode = fields.exitCode;
    this.signal = fields.signal;
    this.stdout = fields.stdout;
    this.stderr = fields.stderr;
    this.durationMs = fields.durationMs;
    this.timedOut = fields.timedOut;
    this.diagnosticTruncation = {
      stdout: fields.stdout.length > DIAGNOSTIC_LIMIT,
      stderr: fields.stderr.length > DIAGNOSTIC_LIMIT,
    };
  }

  diagnostic(): string {
    const lines = [
      `$ ${this.argv.join(" ")}  (cwd: ${this.cwd})`,
      `exit: ${this.exitCode}  signal: ${this.signal}  timedOut: ${this.timedOut}  duration: ${this.durationMs}ms`,
      "--- stdout ---",
      truncateForDisplay(this.stdout, "stdout"),
      "--- stderr ---",
      truncateForDisplay(this.stderr, "stderr"),
    ];
    return lines.join("\n");
  }

  json<T = unknown>(): T {
    const text = this.stdout;
    try {
      return JSON.parse(text) as T;
    } catch (cause) {
      throw new Error(
        `json(): stdout is not a single complete JSON document (line ${lineOfFirstContent(text)}): ${reasonOf(cause)}\n\n${this.diagnostic()}`,
        { cause },
      );
    }
  }

  ndjson<T = unknown>(): T[] {
    const text = this.stdout;
    if (text.length === 0) {
      throw new Error(`ndjson(): stdout is empty\n\n${this.diagnostic()}`);
    }
    if (!text.endsWith("\n")) {
      throw new Error(`ndjson(): stdout must end with a trailing newline\n\n${this.diagnostic()}`);
    }
    const lines = text.split("\n");
    lines.pop();
    const out: T[] = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] as string;
      const lineNo = i + 1;
      if (line.length === 0) {
        throw new Error(
          `ndjson(): blank line at line ${lineNo}; whitespace noise is not accepted\n\n${this.diagnostic()}`,
        );
      }
      try {
        out.push(JSON.parse(line) as T);
      } catch (cause) {
        throw new Error(`ndjson(): malformed JSON at line ${lineNo}: ${reasonOf(cause)}\n\n${this.diagnostic()}`, {
          cause,
        });
      }
    }
    return out;
  }

  /**
   * Strictly read `niceeval exp --json` and return its only terminal
   * InvocationReceipt. It does not infer any Eval outcome from the stream.
   */
  expReceipt(): InvocationReceipt {
    return this.expTerminal().receipt;
  }

  /** Strictly decode the sole terminal receipt and invocation-summary envelope. */
  expTerminal(): ExpTerminalEvent {
    const events = this.ndjson<unknown>();
    const first = events[0];
    if (!isExpStartEvent(first)) {
      throw new Error(
        `expTerminal(): stdout does not start with a valid niceeval.exp start event\n\n${this.diagnostic()}`,
      );
    }

    const receiptIndexes = events.flatMap((event, index) => (isReceiptEvent(event) ? [index] : []));
    if (receiptIndexes.length !== 1 || receiptIndexes[0] !== events.length - 1) {
      throw new Error(
        `expTerminal(): stdout must contain exactly one receipt event as its final line\n\n${this.diagnostic()}`,
      );
    }

    const terminal = events.at(-1);
    try {
      return decodeExpTerminalEvent(terminal);
    } catch (cause) {
      throw new Error(
        `expTerminal(): stdout does not end with a valid terminal receipt envelope: ${reasonOf(cause)}\n\n${this.diagnostic()}`,
        { cause },
      );
    }
  }

  /** Strictly decode the public Eval conclusion events from `niceeval exp --json`. */
  expEvalEvents(): ExpEvalEvent[] {
    return this.expEvents().filter((event): event is ExpEvalEvent => "event" in event && event.event === "eval");
  }

  /** Strictly decode public execution-error events from `niceeval exp --json`. */
  expErrorEvents(): ExpErrorEvent[] {
    return this.expEvents().filter((event): event is ExpErrorEvent => "event" in event && event.event === "error");
  }

  /** Strictly decode every public event in `niceeval exp --json`. */
  expEvents(): ExpEvent[] {
    const events = this.ndjson<unknown>();
    this.expTerminal();
    const decoded: ExpEvent[] = [];
    for (const event of events.slice(0, -1)) {
      const result = decodeSchema(ExpEventSchema, event);
      if (Result.isFailure(result)) {
        throw new Error(
          `expEvents(): stdout contains an invalid niceeval.exp event: ${String(result.failure)}\n\n${this.diagnostic()}`,
        );
      }
      decoded.push(result.success);
    }
    return decoded;
  }

  /** Strictly decode a `niceeval show --json` failure envelope. */
  inspectionFailure(): InspectionFailureDocument {
    const document = this.inspectionDocument("inspectionFailure");
    if (document.outcome !== "failure") this.inspectionMismatch("inspectionFailure", "failure", document);
    return document;
  }

  inspectionSuccess<Kind extends InspectionOperationId>(operation: Kind): InspectionSuccessDocumentFor<Kind> {
    const narrowed = narrowInspectionSuccess(this.inspectionDocument("inspectionSuccess", operation), operation);
    if (!narrowed.success) throw new Error(`inspectionSuccess(): ${narrowed.reason}\n\n${this.diagnostic()}`);
    return narrowed.value;
  }

  inspectionExplanation<Kind extends InspectionOperationId>(operation: Kind): InspectionExplanationDocumentFor<Kind> {
    const narrowed = narrowInspectionExplanation(
      this.inspectionDocument("inspectionExplanation", operation),
      operation,
    );
    if (!narrowed.success) throw new Error(`inspectionExplanation(): ${narrowed.reason}\n\n${this.diagnostic()}`);
    return narrowed.value;
  }

  overview(): InspectionSuccessDocumentFor<"overview.get"> {
    return this.inspectionSuccess("overview.get");
  }
  experiment(): InspectionSuccessDocumentFor<"experiment.get"> {
    return this.inspectionSuccess("experiment.get");
  }
  runsList(): InspectionSuccessDocumentFor<"run.list"> {
    return this.inspectionSuccess("run.list");
  }
  run(): InspectionSuccessDocumentFor<"run.get"> {
    return this.inspectionSuccess("run.get");
  }
  attempt(): InspectionSuccessDocumentFor<"attempt.get"> {
    return this.inspectionSuccess("attempt.get");
  }
  attemptAssertionDetail(): InspectionSuccessDocumentFor<"attempt.assertion.detail"> {
    return this.inspectionSuccess("attempt.assertion.detail");
  }
  attemptSources(): InspectionSuccessDocumentFor<"attempt.sources"> {
    return this.inspectionSuccess("attempt.sources");
  }

  /** Strictly decode a successful `niceeval show --json` attempt.trace document. */
  attemptTrace(): InspectionSuccessDocumentFor<"attempt.trace"> {
    return this.inspectionSuccess("attempt.trace");
  }

  attemptTraceDetail(): InspectionSuccessDocumentFor<"attempt.trace.detail"> {
    return this.inspectionSuccess("attempt.trace.detail");
  }

  /** Strictly decode a successful `niceeval show --json` attempt.timing document. */
  attemptTiming(): InspectionSuccessDocumentFor<"attempt.timing"> {
    return this.inspectionSuccess("attempt.timing");
  }

  attemptUsage(): InspectionSuccessDocumentFor<"attempt.usage"> {
    return this.inspectionSuccess("attempt.usage");
  }
  attemptDiff(): InspectionSuccessDocumentFor<"attempt.diff"> {
    return this.inspectionSuccess("attempt.diff");
  }
  attemptArtifacts(): InspectionSuccessDocumentFor<"attempt.artifacts"> {
    return this.inspectionSuccess("attempt.artifacts");
  }
  runsCompare(): InspectionSuccessDocumentFor<"runs.compare"> {
    return this.inspectionSuccess("runs.compare");
  }

  /** Strictly decode `niceeval run list --json`; distinct from Inspection `runsList()`. */
  runListDocument(): RunListDocument {
    const document = this.runDocument("runListDocument");
    if (document.operation !== "run.list") {
      this.runMismatch("runListDocument", "run.list", document);
    }
    return document;
  }

  /** Strictly decode the canonical Inspection result from `niceeval run show --json`. */
  runGetDocument(): InspectionSuccessDocumentFor<"run.get"> {
    return this.run();
  }

  private inspectionDocument(api: string, operation?: InspectionOperationId): InspectionDocument {
    const documents = this.ndjson<unknown>().map((input) => {
      const decoded = decodeInspectionDocument(input);
      if (!decoded.success)
        throw new Error(
          `${api}(): stdout is not a valid Inspection document: ${decoded.reason}\n\n${this.diagnostic()}`,
        );
      return decoded.value;
    });
    const selected =
      operation === undefined ? documents : documents.filter((document) => document.operation === operation);
    if (selected.length !== 1)
      throw new Error(
        `${api}(): expected one matching Inspection document, received ${selected.length}\n\n${this.diagnostic()}`,
      );
    return selected[0]!;
  }

  private inspectionMismatch(api: string, expected: string, document: InspectionDocument): never {
    throw new Error(`${api}(): expected ${expected}, received ${document.outcome}\n\n${this.diagnostic()}`);
  }

  private runDocument(api: string): RunDocument {
    const decoded = decodeRunDocument(this.json<unknown>());
    if (!decoded.success) {
      throw new Error(
        `${api}(): stdout is not a valid Run machine document: ${decoded.reason}\n\n${this.diagnostic()}`,
      );
    }
    return decoded.value;
  }

  private runMismatch(api: string, expected: string, document: RunDocument): never {
    throw new Error(`${api}(): expected ${expected}, received ${document.operation}\n\n${this.diagnostic()}`);
  }
}

function decodeSchema<A>(schema: Schema.Codec<A, unknown, never>, input: unknown): Result.Result<A, unknown> {
  try {
    return Result.succeed(Schema.decodeUnknownSync(schema, { errors: "all", onExcessProperty: "error" })(input));
  } catch (cause) {
    return Result.fail(cause);
  }
}

function isExpStartEvent(value: unknown): value is ExpStartEvent {
  return Result.isSuccess(Schema.decodeUnknownResult(ExpStartEventSchema)(value));
}

function isReceiptEvent(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    (value as { type?: unknown }).type === "receipt"
  );
}

function truncateForDisplay(text: string, stream: "stdout" | "stderr"): string {
  if (text.length <= DIAGNOSTIC_LIMIT) {
    return text;
  }
  const omitted = text.length - DIAGNOSTIC_LIMIT;
  return `${text.slice(0, DIAGNOSTIC_LIMIT)}\n… <${stream} truncated: ${omitted} bytes omitted>`;
}

function lineOfFirstContent(text: string): number {
  const match = /^\n*/.exec(text);
  return (match?.[0].length ?? 0) + 1;
}

function reasonOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function mergedEnv(env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return env === undefined ? process.env : { ...process.env, ...env };
}

function isClosed(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

function killWithEscalation(child: ChildProcess, graceMs: number): void {
  if (isClosed(child)) {
    return;
  }
  child.kill("SIGTERM");
  const escalation = setTimeout(() => {
    if (!isClosed(child)) {
      child.kill("SIGKILL");
    }
  }, graceMs);
  escalation.unref();
}

export async function runProcess(argv: Argv, options: RunProcessOptions = {}): Promise<ProcessReceipt> {
  const cwd = options.cwd ?? process.cwd();
  const timeoutMs = options.timeoutMs;
  const startedAt = Date.now();
  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  const env = mergedEnv(options.env);
  const child = spawnTestkitProcess(argv, env, false, ([file, ...args]) =>
    spawn(file, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] }),
  );
  child.stdout?.on("data", (chunk: Buffer) => {
    stdoutChunks.push(chunk);
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    stderrChunks.push(chunk);
  });

  return await new Promise<ProcessReceipt>((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finish = (exitCode: number | null, signal: NodeJS.Signals | null) => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      resolve(
        new ProcessReceipt({
          argv,
          cwd,
          exitCode,
          signal,
          stdout: Buffer.concat(stdoutChunks).toString("utf8"),
          stderr: Buffer.concat(stderrChunks).toString("utf8"),
          durationMs: Date.now() - startedAt,
          timedOut,
        }),
      );
    };

    child.on("error", (cause) => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      reject(new ProcessStartError(argv, cwd, cause));
    });
    child.on("close", (code, signal) => {
      finish(code, signal);
    });

    if (timeoutMs !== undefined) {
      timer = setTimeout(() => {
        timedOut = true;
        killWithEscalation(child, TERM_GRACE_MS);
      }, timeoutMs);
    }
  });
}

export function command(prefix: Argv) {
  return {
    run(args: readonly string[], options?: RunProcessOptions): Promise<ProcessReceipt> {
      const argv = [...prefix, ...args] as Argv;
      return runProcess(argv, options);
    },
  };
}
