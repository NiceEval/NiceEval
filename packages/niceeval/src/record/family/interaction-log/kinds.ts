/**
 * Every interaction `test(t)` can have with the Agent or the Sandbox, and how a replay compares it.
 * Names are the author-facing operation names, so one table covers the Sandbox surface member by member.
 */
export const INTERACTION_CLASSES = {
  newSession: "advance",
  turn: "advance",
  simulatedUserReply: "advance",
  runCommand: "advance",
  runShell: "advance",
  runCommandOrThrow: "advance",
  runShellOrThrow: "advance",
  writeText: "advance",
  writeBytes: "advance",
  upload: "advance",
  uploadFile: "advance",
  uploadDirectory: "advance",
  readText: "read",
  readBytes: "read",
  pathExists: "read",
  workdir: "read",
  elapsedMs: "read",
  agentJudge: "read",
  startCommand: "not-replayable",
  startShell: "not-replayable",
  downloadFile: "not-replayable",
  downloadDirectory: "not-replayable",
} as const;

export type InteractionKind = keyof typeof INTERACTION_CLASSES;
export type InteractionClass = (typeof INTERACTION_CLASSES)[InteractionKind];
export const INTERACTION_KINDS = Object.keys(INTERACTION_CLASSES) as [InteractionKind, ...InteractionKind[]];

/**
 * Version of the capture itself. Raise it when a defect made logs look exact that were not: logs of every other
 * version then stop counting as replayable. The source check has its own version.
 */
export const INTERACTION_CAPTURE_BEHAVIOR = 1;

/** Why a log cannot be replayed. The codes are the public `RegradeBlockedCode` values a recording can produce. */
export const INTERACTION_BLOCK_DETAILS = {
  "interaction-overlapped": ["overlapping", "facts-during-turn", "unstable-read"],
  "agent-judges-overlapped": ["overlapping"],
  "interaction-not-replayable": ["background-command", "download", "output-callback", "foreign-signal"],
  "source-not-closed": ["source"],
  "state-shared-with-agent": ["shared-module", "business-object"],
  "recording-incomplete": [
    "redacted",
    "capture-failed",
    "unsupported-value",
    "size-limit",
    "operation-threw",
    "still-open",
    "input-changed",
    "workspace-access",
  ],
} as const;

/** Where Eval source reads the outside world or shares a module with the Agent. */
export interface InteractionSourcePosition {
  /** Relative to the project root. */
  readonly path: string;
  readonly line: number;
}

export type InteractionBlockCode = keyof typeof INTERACTION_BLOCK_DETAILS;
/** The two reasons that the source check finds; each one names its place in the source. */
export type SourceBlockDetail = "source" | "shared-module";
export type InteractionBlock = {
  readonly [Code in InteractionBlockCode]: {
    readonly [Detail in (typeof INTERACTION_BLOCK_DETAILS)[Code][number]]: {
      readonly code: Code;
      readonly detail: Detail;
      /** Sequence numbers of the first interactions that show it; empty when it concerns the whole log. */
      readonly interactions: readonly number[];
    } & (Detail extends SourceBlockDetail
      ? { readonly summary: string; readonly source: InteractionSourcePosition }
      : unknown);
  }[(typeof INTERACTION_BLOCK_DETAILS)[Code][number]];
}[InteractionBlockCode];
