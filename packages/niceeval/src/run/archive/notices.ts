import { Context, Effect } from "effect";
import { reportDiagnostic } from "../../runner/feedback/sink.ts";
import type { JsonValue } from "../../shared/types.ts";
import { writeStderrLine } from "../../tty-line.ts";

export type RunArchiveNoticeCode =
  | "archives-loaded"
  | "archive-pending"
  | "archive-conversation-too-large"
  | "archive-cleanup-pending"
  | "archive-invalid"
  | "store-newer";

/** Something a command must say about archives without changing its result or exit code. */
export interface RunArchiveNotice {
  readonly code: RunArchiveNoticeCode;
  readonly message: string;
  readonly runId?: string;
  readonly data?: Readonly<Record<string, JsonValue>>;
}

/** A command that prints one JSON document replaces this to put the notices in it. */
export const RunArchiveNotices = Context.Reference<(notice: RunArchiveNotice) => Effect.Effect<void>>(
  "niceeval/run/ArchiveNotices",
  {
    defaultValue: () => (notice) =>
      Effect.sync(() => {
        // Says why the first command after an upgrade took longer. It is not an event of an Invocation, and it
        // happens before any live display starts.
        if (notice.code === "archives-loaded") return writeStderrLine(`${notice.message}\n`);
        reportDiagnostic({
          key: notice.runId === undefined ? notice.code : `${notice.code}:${notice.runId}`,
          code: notice.code,
          severity: "warning",
          message: notice.message,
          identity: undefined,
          data: { ...(notice.runId === undefined ? {} : { runId: notice.runId }), ...notice.data },
        });
      }),
  },
);

export const reportArchiveNotice = (notice: RunArchiveNotice): Effect.Effect<void> =>
  Effect.flatMap(RunArchiveNotices, (report) => report(notice));
