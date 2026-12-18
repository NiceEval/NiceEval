import { NiceEvalCurrentRecordAttachments } from "../record/family/current.ts";
import { runAttachment, type LoadedInspectionRun } from "./facts.ts";
import { readCurrentAttachment } from "./trace.ts";

export interface InspectionEvalPresentationEntry {
  readonly evalId: string;
  readonly description: string | null;
  readonly tags: readonly string[];
}

export function inspectRunEvalPresentations(
  run: LoadedInspectionRun | undefined,
): ReadonlyMap<string, InspectionEvalPresentationEntry> {
  const result = new Map<string, InspectionEvalPresentationEntry>();
  if (run === undefined) return result;
  const persistence = NiceEvalCurrentRecordAttachments.evalPresentation;
  const attachment = runAttachment(run, persistence.attachment.family);
  if (attachment === undefined) return result;
  try {
    const read = readCurrentAttachment(persistence, attachment);
    if (read.state !== "available") return result;
    for (const entry of read.value.entries) {
      result.set(entry.evalId, {
        evalId: entry.evalId,
        description: entry.description ?? null,
        tags: [...entry.tags],
      });
    }
  } catch {
    // Missing or unreadable optional presentation never blocks Run inspection.
  }
  return result;
}
