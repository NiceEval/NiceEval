import type { ExecutedSourceCheck } from "../interaction-log/recorder.ts";
import { evalModules, loadedModules, type EvalModuleProjection } from "../module-graph.ts";
import type { AgentRun, DiscoveredEval } from "../types.ts";
import { SOURCE_CLOSURE_BEHAVIOR, sourceClosureIssues } from "./source-closure.ts";

const checks = new WeakMap<
  EvalModuleProjection,
  { agentModules: ReadonlySet<string> | undefined; check: ExecutedSourceCheck }
>();

/**
 * The check of the source that this process loaded. An execution seals it, and a replay repeats it for the current
 * source. Undefined when the modules of the Eval are not known: nothing was proved, so the Attempt cannot be replayed.
 */
export function sourceCheckFor(
  evalDef: DiscoveredEval,
  run: Pick<AgentRun, "experimentExecutionSource">,
): ExecutedSourceCheck | undefined {
  const projection = evalModules(evalDef);
  if (projection === undefined) return undefined;
  const loaded = loadedModules(evalDef);
  if (loaded === undefined) return undefined;
  const agentModules = run.experimentExecutionSource?.agentModules();
  const known = checks.get(projection);
  if (known !== undefined && known.agentModules === agentModules) return known.check;
  const check = { behavior: SOURCE_CLOSURE_BEHAVIOR, issues: sourceClosureIssues(projection, agentModules, loaded) };
  checks.set(projection, { agentModules, check });
  return check;
}
