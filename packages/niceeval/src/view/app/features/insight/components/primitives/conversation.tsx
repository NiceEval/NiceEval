import type { ReactElement } from "react";
import { cx, stripControl } from "./shared.ts";

export interface ConversationEntry {
  /** Stable item identity supplied by the trace; never derived from text or position. */
  readonly id: string;
  /** Items whose full detail belongs to this row: a tool call and its result share one. */
  readonly itemIds: readonly string[];
  readonly kind: string;
  readonly preview: string;
  /** Target used by matcher debugger navigation. */
  readonly anchor: string | undefined;
  readonly failed: boolean;
  readonly callPhase: "started" | "finished" | undefined;
  readonly callId: string | undefined;
  readonly callOutcome: "completed" | "failed" | "rejected" | "cancelled" | undefined;
}

export interface ConversationTurn {
  readonly key: string;
  readonly label: string;
  readonly verdict: "passed" | "failed" | "errored" | "skipped" | undefined;
  readonly entries: readonly ConversationEntry[];
  /** More events of this Turn exist than `entries` holds. */
  readonly partial: boolean;
}

export interface CommandEvidenceItem {
  readonly commandId: string;
  readonly phase: string;
  readonly display: string;
  readonly result: string;
  readonly classification: "succeeded" | "observed" | "failed";
  readonly stdout: string;
  readonly stderr: string;
}

export function sanitizeConversationPreview(text: string, max = 180): string {
  const oneLine = stripControl(text).replace(/\s+/g, " ").trim();
  return oneLine.length > max ? `${oneLine.slice(0, max)}…` : oneLine;
}

const COMMAND_TITLES = {
  succeeded: "COMMAND",
  failed: "FAILED COMMAND",
  observed: "NON-ZERO COMMAND · observed",
} as const;

export function CommandEvidenceCard({ command }: { readonly command: CommandEvidenceItem }): ReactElement {
  return (
    <article className={cx("niceeval-command-evidence-card", `niceeval-command-evidence--${command.classification}`)}>
      <header className="niceeval-conversation-turn-head">
        <span className="niceeval-conversation-turn-label">
          {COMMAND_TITLES[command.classification]} · {command.phase} · {command.result}
        </span>
      </header>
      <div className="niceeval-command-evidence-display">{command.display}</div>
      {(["stdout", "stderr"] as const).map((stream) =>
        command[stream] === "" ? null : (
          <details
            key={stream}
            className="niceeval-conversation-entry niceeval-conversation-entry--expandable"
            open={stream === "stderr"}
          >
            <summary className="niceeval-conversation-entry-summary">{stream}</summary>
            <pre className="niceeval-conversation-io">{command[stream]}</pre>
          </details>
        ),
      )}
    </article>
  );
}
