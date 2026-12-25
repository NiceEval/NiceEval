import { Context, Effect } from "effect";
import { reportDiagnostic, reportPausePrompt } from "../../runner/feedback/sink.ts";
import type { JsonValue } from "../../shared/types.ts";

/** Says why a command takes longer. It reports no problem, so it is not a warning. */
type RunArchiveProgressCode = "archives-loaded" | "archive-waiting";

export type RunArchiveNoticeCode =
  | RunArchiveProgressCode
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

export const isProgress = (code: RunArchiveNoticeCode): code is RunArchiveProgressCode =>
  code === "archives-loaded" || code === "archive-waiting";

/** A command that prints one JSON document replaces this to put the notices in it. */
export const RunArchiveNotices = Context.Reference<(notice: RunArchiveNotice) => Effect.Effect<void>>(
  "niceeval/run/ArchiveNotices",
  {
    defaultValue: () => (notice) =>
      Effect.sync(() => {
        // Goes to stderr at once, also before the run starts or while a live display is open.
        if (isProgress(notice.code)) return reportPausePrompt(notice.message);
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
