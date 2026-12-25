// @concord-file
// @concord-implements docs/feature/replayable-grading/architecture.md#重放
import { relative } from "node:path";
import { Effect } from "effect";
import { acquireFreshImportGeneration } from "../../fresh-import.ts";
import { canonicalProjectRoot } from "../../shared/project-root.ts";
import type { EvalManifest } from "../../record/manifest.ts";
import { loadEvalEntry } from "../discover.ts";
import { streamHashEffect } from "../fingerprint.ts";
import {
  attachEvalModules,
  attachLoadedModules,
  evalModules,
  loadedModules,
  rootedModuleIdentity,
} from "../module-graph.ts";
import { discoverEval, type DiscoveredEval } from "../types.ts";

/**
 * Loads a planned Eval into modules that nothing has run yet: module state that another Eval or an earlier replay
 * changed must not reach this one. Undefined when the files are no longer the ones that were planned.
 */
export const loadPlannedEval = Effect.fn("regrade.loadEval")(function* (
  projectRoot: string,
  planned: DiscoveredEval,
  manifest: Pick<EvalManifest, "data">,
) {
  const modules = evalModules(planned);
  if (modules === undefined) return undefined;
  const evals = yield* Effect.scoped(
    Effect.flatMap(acquireFreshImportGeneration(projectRoot), (generation) =>
      loadEvalEntry(projectRoot, planned.sourcePath, generation),
    ),
  );
  const loaded = evals.find(({ id }) => id === planned.id);
  const current = loaded === undefined ? undefined : evalModules(loaded);
  if (loaded === undefined || current === undefined) return undefined;
  if (rootedModuleIdentity(current, { role: "eval" }) !== rootedModuleIdentity(modules, { role: "eval" }))
    return undefined;
  const root = canonicalProjectRoot(projectRoot);
  for (const path of [...loaded.loaderDataPaths, ...loaded.criteriaPaths, ...loaded.privatePaths])
    if ((yield* streamHashEffect(path)) !== manifest.data[relative(root, path)]) return undefined;
  const { definition } = loaded;
  const [bound] = attachLoadedModules(
    [attachEvalModules(discoverEval(definition, { ...planned, definition }), modules)],
    loadedModules(planned) ?? [],
  );
  return bound;
});
