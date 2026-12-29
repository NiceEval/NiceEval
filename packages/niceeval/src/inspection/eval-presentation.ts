import * as Result from "effect/Result";
import { NiceEvalCurrentRecordAttachments } from "../record/family/current.ts";
import { InspectionSha256 } from "./bytes.ts";
import { canonicalJsonValue } from "./canonical.ts";
import type { IdentityManifestEntry } from "../record/family/identity-manifests/schema.ts";
import { archivedIdentityManifests } from "../run/archive/index.ts";
import { archivedRunOf } from "./archived.ts";
import { runAttachment, type LoadedInspectionRun } from "./facts.ts";
import { readCurrentAttachment } from "./trace.ts";

function recordedIdentityManifests(run: LoadedInspectionRun): readonly IdentityManifestEntry[] {
  const archived = archivedRunOf(run);
  if (archived !== undefined) return archivedIdentityManifests(archived);
  const persistence = NiceEvalCurrentRecordAttachments.identityManifests;
  const read = readCurrentAttachment(persistence, runAttachment(run, persistence.attachment.family));
  return read.state === "available" ? read.value.entries : [];
}

/** Compare sealed question definitions without treating a model change as a question change. */
export function inspectRunEvalDefinitionDigests(run: LoadedInspectionRun | undefined): ReadonlyMap<string, string> {
  const result = new Map<string, string>();
  if (!run) return result;
  for (const { evalId, niceeval, source, data } of recordedIdentityManifests(run)) {
    const evalSource = Object.fromEntries(Object.entries(source).filter(([path]) => !path.startsWith("experiments/")));
    if (Object.keys(evalSource).length === 0) continue;
    const encoded = canonicalJsonValue({ evalId, niceeval, source: evalSource, data });
    if (Result.isSuccess(encoded)) {
      result.set(evalId, new InspectionSha256().update(new TextEncoder().encode(encoded.success)).digestHex());
    }
  }
  return result;
}

/** Read-only Eval display metadata projected from a Run's optional eval-presentation attachment. */
export interface InspectionEvalPresentationEntry {
  readonly evalId: string;
  readonly description: string | null;
  readonly title: string | null;
  readonly domain: string | null;
  readonly tags: readonly string[];
}

/** Reads optional Eval presentation metadata (`description`, `title`, `domain`, `tags`) for a loaded Run. */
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
        title: entry.title ?? null,
        domain: entry.domain ?? null,
        tags: [...entry.tags],
      });
    }
  } catch {
    // Missing or unreadable optional presentation never blocks Run inspection.
  }
  return result;
}
