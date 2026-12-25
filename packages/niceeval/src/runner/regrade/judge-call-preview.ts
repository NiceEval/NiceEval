import type { JudgeCalls, JudgeUsageEntry } from "../../o11y/judge-usage.ts";
import { restoreBuiltinJudge } from "./sealed-judge.ts";

/** Counts the Judge calls that a replay would make, and lets none of them happen. */
export class JudgeCallPreview implements JudgeCalls {
  /** By entry index. `atMost` counts its remaining calls; null when nothing bounds them. */
  readonly unanswered = new Map<number, { readonly name: string; readonly atMost: number | null }>();
  private readonly onAwaited: (entryIndex: number, label: string | undefined) => void;

  /** `onAwaited` runs when author code would continue with an answer that only a real call can give. */
  constructor(onAwaited: (entryIndex: number, label: string | undefined) => void) {
    this.onAwaited = onAwaited;
  }

  forEntry(entryIndex: number): JudgeUsageEntry {
    return {
      begin: () => undefined,
      close: () => {},
      withhold: ({ name, audit, answeredCalls }) => {
        const restored = restoreBuiltinJudge(name, audit);
        const limit = restored === undefined ? (audit.definition.limits.maxCalls ?? null) : restored.atMostCalls;
        this.unanswered.set(entryIndex, {
          name,
          atMost: limit === null ? null : Math.max(1, limit - answeredCalls),
        });
      },
    };
  }

  awaited(entryIndex: number, label: string | undefined): void {
    if (this.unanswered.has(entryIndex)) this.onAwaited(entryIndex, label);
  }
}
