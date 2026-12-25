import { join } from "node:path";
import { Effect, Result } from "effect";
import { makeRecordRoot, NodeRecordLive, recordHost } from "../../../../packages/niceeval/src/record/index.ts";
import {
  readInteractionLog,
  type InteractionLogRead,
} from "../../../../packages/niceeval/src/runner/interaction-log/read.ts";

/** The interaction log of every published Attempt in a project's store, by Eval ID. */
export function readInteractionLogs(
  cwd: string,
  sourceCheckBehavior: number,
): Promise<Record<string, InteractionLogRead>> {
  const root = makeRecordRoot(join(cwd, ".niceeval"));
  if (Result.isFailure(root)) throw new Error("Invalid fixture root");
  return Effect.runPromise(
    Effect.gen(function* () {
      const reader = yield* recordHost.openRead({ root: root.success });
      const logs: Record<string, InteractionLogRead> = {};
      for (const ref of (yield* reader.selectRuns()).runRefs) {
        const run = yield* reader.readRun(ref);
        if (run.state !== "available") throw new Error("Missing Run");
        for (const member of run.value.members) {
          if (member.attempt === undefined) continue;
          const attempt = yield* reader.readAttempt(member.attempt);
          if (attempt.state !== "available") throw new Error("Missing Attempt");
          logs[attempt.value.document.evalId] = yield* readInteractionLog(reader, attempt.value, {
            sourceCheckBehavior,
          });
        }
      }
      return logs;
    }).pipe(Effect.scoped, Effect.provide(NodeRecordLive)),
  );
}
