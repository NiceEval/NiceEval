import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { RunSandboxStateSchema } from "../state/protocol.ts";

export const EMPTY_PUBLICATION_CUTOFF_IDENTITY = "niceeval.empty-publication-cutoff" as const;

const NonNegativeIntegerSchema = Schema.Number.pipe(
  Schema.check(Schema.makeFilter((value) => Number.isSafeInteger(value) && value >= 0)),
);

export const RunStateSchema = Schema.Literals(["active", "recovering", "completed", "interrupted", "failed"]);

export const RUN_ABSENCE_REASONS = [
  "early-exit-satisfied",
  "budget-exhausted",
  "stopped-by-failure",
  "interrupted-before-publication",
  "dispatch-failed",
  "execution-not-requested",
] as const;

export const RunAbsenceReasonSchema = Schema.Literals(RUN_ABSENCE_REASONS);

export const RunPendingPublicationSchema = Schema.Struct({ state: Schema.Literal("pending") });
export const RunPublishedPublicationSchema = Schema.Struct({
  state: Schema.Literal("published"),
  action: Schema.Literals(["executed", "regraded", "carried", "accepted"]),
  attemptId: Schema.String,
  attemptLocator: Schema.String,
  originRunId: Schema.String,
  originSlotId: Schema.String,
});
export const RunAbsentPublicationSchema = Schema.Struct({
  state: Schema.Literal("absent"),
  reason: RunAbsenceReasonSchema,
});

export const RunSlotPublicationSchema = Schema.Union([
  RunPendingPublicationSchema,
  RunPublishedPublicationSchema,
  RunAbsentPublicationSchema,
]);

export const RunSlotSchema = Schema.Struct({
  slotId: Schema.String,
  evalId: Schema.String,
  attemptOrdinal: NonNegativeIntegerSchema,
  executionIdentityDigest: Schema.String,
  publication: RunSlotPublicationSchema,
});

const RunCoverageSchema = Schema.Struct({
  published: NonNegativeIntegerSchema,
  expected: NonNegativeIntegerSchema,
  missing: NonNegativeIntegerSchema,
});

/** Observe a live Run owner; unknown observations explain why recovery cannot be authorized. */
export const RunOwnerObservationSchema = Schema.Union([
  Schema.Struct({ state: Schema.Literals(["alive", "gone"]), observedAt: Schema.String }),
  Schema.Struct({
    state: Schema.Literal("unknown"),
    reason: Schema.Literals(["other-host", "identity-not-recorded", "portable-record", "probe-failed"]),
    observedAt: Schema.String,
  }),
]);

const RunFactsSchema = Schema.Struct({
  runId: Schema.String,
  invocationId: Schema.String,
  experimentId: Schema.String,
  state: RunStateSchema,
  startedAt: Schema.String,
  completedAt: Schema.optional(Schema.String),
  coverage: RunCoverageSchema,
  /** Present only for active or recovering Runs; never use this observation as mutation authority. */
  owner: Schema.optional(RunOwnerObservationSchema),
});

export const RunSummarySchema = RunFactsSchema.pipe(
  Schema.fieldsAssign({
    /** Present only for terminal Runs in the project's own store; an observation of the project directory, not a result. */
    archive: Schema.optional(Schema.Literals(["ready", "pending"])),
  }),
);

export const RunDetailSchema = RunFactsSchema.pipe(
  Schema.fieldsAssign({
    slots: Schema.Array(RunSlotSchema),
    sandboxState: RunSandboxStateSchema,
  }),
);

export const PublicationCutoffSchema = Schema.Struct({
  identity: Schema.String,
  revision: NonNegativeIntegerSchema,
});

/** Something that needs attention although the command did what it was asked to do. */
export const RunWarningSchema = Schema.Struct({
  code: Schema.Literals([
    "archive-pending",
    "archive-conversation-too-large",
    "archive-cleanup-pending",
    "archive-invalid",
    "store-newer",
  ]),
  message: Schema.String,
  runId: Schema.optionalKey(Schema.String),
  data: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
});
const warnings = Schema.optionalKey(Schema.Array(RunWarningSchema));

export const RunListDocumentSchema = Schema.Struct({
  operation: Schema.Literal("run.list"),
  runs: Schema.Array(RunSummarySchema),
  /** Count matching Runs excluded by the requested limit at the same cutoff. */
  omitted: NonNegativeIntegerSchema,
  continuation: Schema.optional(Schema.String),
});

export const RunGetDocumentSchema = Schema.Struct({
  operation: Schema.Literal("run.get"),
  run: RunDetailSchema,
});

/** Why a Run was not imported; `because` names the skipped Runs it refers to directly. */
export const RunImportSkipSchema = Schema.Union([
  Schema.Struct({ runId: Schema.String, reason: Schema.Literals(["archived", "active"]) }),
  Schema.Struct({
    runId: Schema.String,
    reason: Schema.Literal("references-skipped"),
    because: Schema.Array(Schema.String),
  }),
]);

export const RunImportDocumentSchema = Schema.Struct({
  operation: Schema.Literal("run.import"),
  outcome: Schema.Literals(["imported", "already-present", "nothing-imported"]),
  counts: Schema.Struct({
    imported: NonNegativeIntegerSchema,
    alreadyPresent: NonNegativeIntegerSchema,
    skipped: NonNegativeIntegerSchema,
  }),
  imported: Schema.Array(Schema.String),
  alreadyPresent: Schema.Array(Schema.String),
  /** Runs that stay only in the source Record. */
  skipped: Schema.Array(RunImportSkipSchema),
  warnings,
});
export const RunExportDocumentSchema = Schema.Struct({
  operation: Schema.Literal("run.export"),
  outcome: Schema.Literal("exported"),
  runIds: Schema.Array(Schema.String),
  experimentIds: Schema.Array(Schema.String),
});

/** Decode the independent outcomes returned by `run recover --orphaned --yes --json`. */
export const RunRecoverOrphanedDocumentSchema = Schema.Struct({
  operation: Schema.Literal("run.recover-orphaned"),
  items: Schema.Array(
    Schema.Struct({
      runId: Schema.String,
      outcome: Schema.Literals(["recovered", "skipped", "failed"]),
      reason: Schema.optional(Schema.String),
    }),
  ),
  warnings,
});

/** Decode the actual terminal state after exact Run recovery or terminal residue repair. */
export const RunRecoverDocumentSchema = Schema.Struct({
  operation: Schema.Literal("run.recover"),
  runId: Schema.String,
  state: Schema.Literals(["completed", "interrupted", "failed"]),
  warnings,
});

/** Decode the confirmation that a Run is deleted; a warning names archive files that could not be removed yet. */
export const RunDeleteDocumentSchema = Schema.Struct({
  operation: Schema.Literal("run.delete"),
  runId: Schema.String,
  state: Schema.Literal("deleted"),
  warnings,
});

/** Decode the refusal to delete a Run whose archive cannot be removed; neither has changed. */
export const RunArchiveDeleteFailedDocumentSchema = Schema.Struct({
  operation: Schema.Literal("run.delete"),
  outcome: Schema.Literal("failed"),
  error: Schema.Struct({
    code: Schema.Literal("run-archive-delete-failed"),
    runId: Schema.String,
    path: Schema.String,
    cause: Schema.String,
  }),
});

/** Decode the refusal to export Runs that were loaded from archives, each with the version that has its evidence. */
export const RunArchivedDocumentSchema = Schema.Struct({
  operation: Schema.Literal("run.export"),
  outcome: Schema.Literal("failed"),
  error: Schema.Struct({
    code: Schema.Literal("run-archived"),
    runs: Schema.Array(Schema.Struct({ runId: Schema.String, niceevalVersion: Schema.String })),
    olderStore: Schema.optionalKey(Schema.String),
  }),
});

/** Decode the store that `run upgrade` created, found, or with `--dry` would create. */
export const RunUpgradeDocumentSchema = Schema.Struct({
  operation: Schema.Literal("run.upgrade"),
  outcome: Schema.Literals(["created", "already-current", "would-create"]),
  store: Schema.String,
  /** The Runs from `.niceeval/archive`, with the number of Attempts each executed; empty when already current. */
  runs: Schema.Array(
    Schema.Struct({ runId: Schema.String, experimentId: Schema.String, attempts: NonNegativeIntegerSchema }),
  ),
  olderStores: Schema.Array(Schema.String),
});

/** Decode why `run upgrade` created no store. */
export const RunUpgradeFailedDocumentSchema = Schema.Struct({
  operation: Schema.Literal("run.upgrade"),
  outcome: Schema.Literal("failed"),
  error: Schema.Struct({
    code: Schema.String,
    message: Schema.String,
    /** Only for `archive-invalid`. */
    archives: Schema.optionalKey(
      Schema.Array(Schema.Struct({ runId: Schema.String, reason: Schema.String, message: Schema.String })),
    ),
  }),
});

/** Decode the refusal to recover a Run that can never close. */
export const RunDamagedDocumentSchema = Schema.Struct({
  operation: Schema.Literal("run.recover"),
  outcome: Schema.Literal("failed"),
  error: Schema.Struct({
    code: Schema.Literal("run-damaged"),
    runId: Schema.String,
    missing: Schema.Array(Schema.Struct({ attemptLocator: Schema.optionalKey(Schema.String), family: Schema.String })),
  }),
});

export const RunDocumentSchema = Schema.Union([
  RunDamagedDocumentSchema,
  RunDeleteDocumentSchema,
  RunArchiveDeleteFailedDocumentSchema,
  RunArchivedDocumentSchema,
  RunUpgradeDocumentSchema,
  RunUpgradeFailedDocumentSchema,
  RunRecoverDocumentSchema,
  RunImportDocumentSchema,
  RunExportDocumentSchema,
  RunListDocumentSchema,
  RunGetDocumentSchema,
  RunRecoverOrphanedDocumentSchema,
]);

/** Describes Run publication lifecycle rather than evaluation quality; a completed Run can contain failed Attempts. */
export type RunState = Schema.Schema.Type<typeof RunStateSchema>;
/** Explains why a terminal Run has no published Attempt for one planned slot; absence is not a failed or lost Attempt. */
export type RunAbsenceReason = Schema.Schema.Type<typeof RunAbsenceReasonSchema>;
/** Distinguishes pending, published and terminally absent slots; a published reference preserves the Attempt's original Run identity. */
export type RunSlotPublication = Schema.Schema.Type<typeof RunSlotPublicationSchema>;
/** Identifies a frozen planned Attempt slot with a zero-based ordinal; its publication field determines whether an Attempt is available. */
export type RunSlot = Schema.Schema.Type<typeof RunSlotSchema>;
/** Summarizes Run identity, lifecycle and expected versus published coverage; missing members are not automatically failed evaluations. */
export type RunSummary = Schema.Schema.Type<typeof RunSummarySchema>;
/** Describes a Run and its frozen planned slots with publication state; expected membership may exceed published membership. */
export type RunDetail = Schema.Schema.Type<typeof RunDetailSchema>;
/** Pins a Record identity and publication revision for consistent reads; it is not a wall-clock timestamp. */
export type PublicationCutoff = Schema.Schema.Type<typeof PublicationCutoffSchema>;
/** Reports what `run import` copied, already had, and left in the source Record. */
export type RunImportDocument = Schema.Schema.Type<typeof RunImportDocumentSchema>;
/** Reports that a Run can never close, with the attachments it needs. */
export type RunDamagedDocument = Schema.Schema.Type<typeof RunDamagedDocumentSchema>;
/** Reports something that needs attention after a Run command succeeded. */
export type RunWarning = Schema.Schema.Type<typeof RunWarningSchema>;
/** Confirms that a Run is deleted. */
export type RunDeleteDocument = Schema.Schema.Type<typeof RunDeleteDocumentSchema>;
/** Reports that a Run was not deleted because its archive cannot be removed. */
export type RunArchiveDeleteFailedDocument = Schema.Schema.Type<typeof RunArchiveDeleteFailedDocumentSchema>;
/** Reports that selected Runs have no full evidence to export. */
export type RunArchivedDocument = Schema.Schema.Type<typeof RunArchivedDocumentSchema>;
/** Reports the result store that `run upgrade` created, found or would create. */
export type RunUpgradeDocument = Schema.Schema.Type<typeof RunUpgradeDocumentSchema>;
/** Reports why `run upgrade` created no result store. */
export type RunUpgradeFailedDocument = Schema.Schema.Type<typeof RunUpgradeFailedDocumentSchema>;
/** Names a Run that `run import` left in the source Record, and why. */
export type RunImportSkip = Schema.Schema.Type<typeof RunImportSkipSchema>;
/** Carries a page of Run summaries and optional continuation; Run creation makes an active Run discoverable before Attempts finish. */
export type RunListDocument = Schema.Schema.Type<typeof RunListDocumentSchema>;
/** Read the owner state and observation time attached to a nonterminal Run. */
export type RunOwnerObservation = Schema.Schema.Type<typeof RunOwnerObservationSchema>;
/** Inspect each recovered, skipped, or failed Run after an orphan recovery request. */
export type RunRecoverOrphanedDocument = Schema.Schema.Type<typeof RunRecoverOrphanedDocumentSchema>;
/** Carries exact Run detail in the machine protocol; it is a readonly value rather than a live lifecycle handle. */
export type RunGetDocument = Schema.Schema.Type<typeof RunGetDocumentSchema>;
/** Inspect the preserved or recovered terminal state of an exact Run. */
export type RunRecoverDocument = Schema.Schema.Type<typeof RunRecoverDocumentSchema>;
/** A Run machine document; inspect operation before consuming operation-specific data. */
export type RunDocument = Schema.Schema.Type<typeof RunDocumentSchema>;

/** Returns a validated Run document or rejection reason; successful protocol decoding does not imply successful evaluation quality. */
export type RunProtocolDecodeResult<Value extends RunDocument = RunDocument> =
  | { readonly success: true; readonly value: Value }
  | { readonly success: false; readonly reason: string };

/** Strictly decode one public Run machine document. */
export function decodeRunDocument(input: unknown): RunProtocolDecodeResult {
  const decoded = Schema.decodeUnknownResult(RunDocumentSchema, {
    errors: "all",
    onExcessProperty: "error",
  })(input);
  return Result.isSuccess(decoded)
    ? { success: true, value: decoded.success }
    : { success: false, reason: String(decoded.failure) };
}
