import { createHash } from "node:crypto";
import { Effect } from "effect";
import type { DiffArtifact, WindowChange } from "../../assertions/types.ts";
import { createAgentWorkspaceDiff, type AgentWorkspaceDiff } from "../../assertions/workspace-diff.ts";
import { NiceEvalRecordAttachments } from "../../record/family/current.ts";
import type { FileEndpoint } from "../../record/family/file-changes.ts";
import type { RecordReadSession } from "../../record/host/index.ts";
import type { ReadableAttempt } from "../../record/host/types.ts";

/** The workspace diff that the execution's checks saw. Undefined unless every change was collected. */
export const readSealedWorkspaceDiff = (reader: RecordReadSession, attempt: ReadableAttempt) =>
  Effect.gen(function* () {
    const read = yield* reader.read(attempt.owner, NiceEvalRecordAttachments.fileChanges);
    if (read.state !== "available" || read.value.collection.state !== "complete") return undefined;
    const incomplete = { found: false };
    const side = Effect.fnUntraced(function* (endpoint: FileEndpoint) {
      if (endpoint.state === "absent") return {};
      const { revision } = endpoint;
      if (revision.kind === "elided" && revision.reason === "binary") return { bytes: revision.byteLength };
      if (revision.kind === "text" && revision.content.state === "available") {
        const text = yield* read.content.text(revision.content.content);
        if (createHash("sha256").update(text, "utf8").digest("hex") === revision.sha256) return { text };
      }
      incomplete.found = true;
      return {};
    });
    const windows: DiffArtifact = [];
    for (const { windowId, changes } of read.value.windows) {
      const restored: Record<string, WindowChange> = {};
      for (const change of changes) {
        const before: { text?: string; bytes?: number } = yield* side(change.before);
        const after: { text?: string; bytes?: number } = yield* side(change.after);
        restored[change.path] = {
          status: change.kind === "created" ? "added" : change.kind,
          ...(before.text === undefined ? {} : { before: before.text }),
          ...(after.text === undefined ? {} : { after: after.text }),
          ...(before.bytes === undefined && after.bytes === undefined
            ? {}
            : {
                elided: {
                  reason: "binary",
                  ...(before.bytes === undefined ? {} : { beforeBytes: before.bytes }),
                  ...(after.bytes === undefined ? {} : { afterBytes: after.bytes }),
                },
              }),
        };
      }
      windows.push({ window: windowId, changes: restored });
    }
    if (incomplete.found) return undefined;
    return createAgentWorkspaceDiff({ windows, policy: read.value.attribution.policy }) satisfies AgentWorkspaceDiff;
  });
