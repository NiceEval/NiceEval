import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { Effect } from "effect";

import { repositoryRoot } from "../../root.js";
import { DocsFileError, errorMessage } from "./errors.js";

export const REPOSITORY_ROOT = repositoryRoot();

export function absolutePath(path: string): string {
  return join(REPOSITORY_ROOT, path);
}

function removeIgnoringFailure(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true });
  } catch {
    // Cleanup must not replace the primary typed failure.
  }
}

export const atomicWriteText = Effect.fn("docs.atomicWriteText")(function* (
  path: string,
  content: string,
  expected?: string,
) {
  const target = absolutePath(path);
  const temporary = `${target}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
  yield* Effect.acquireRelease(Effect.succeed(temporary), (file) => Effect.sync(() => removeIgnoringFailure(file)));
  yield* Effect.try({
    try: () => {
      mkdirSync(dirname(target), { recursive: true });
      if (expected !== undefined && readFileSync(target, "utf8") !== expected) {
        throw new Error("file changed while the command was running; retry against the new file");
      }
      const descriptor = openSync(temporary, "wx");
      try {
        writeFileSync(descriptor, content);
        fsyncSync(descriptor);
      } finally {
        closeSync(descriptor);
      }
      renameSync(temporary, target);
    },
    catch: (error) => new DocsFileError({ operation: "atomic write", path, message: errorMessage(error) }),
  });
}, Effect.scoped);
