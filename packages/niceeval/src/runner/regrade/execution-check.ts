import type { ExecutedSourceCheck } from "../interaction-log/recorder.ts";
import { hasOpaqueSandboxLayer } from "../identity-ownership.ts";
import { evalModules, loadedModules, type EvalModuleProjection } from "../module-graph.ts";
import type { AgentRun, DiscoveredEval } from "../types.ts";
import { SOURCE_CLOSURE_BEHAVIOR, sourceClosureIssues } from "./source-closure.ts";

const checks = new WeakMap<
  EvalModuleProjection,
  { agentModules: ReadonlySet<string> | undefined; fieldsCompared: boolean; check: ExecutedSourceCheck }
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
  const fieldsCompared = !hasOpaqueSandboxLayer(evalDef);
  const known = checks.get(projection);
  if (known?.agentModules === agentModules && known?.fieldsCompared === fieldsCompared) return known.check;
  const issues = sourceClosureIssues(projection, agentModules, loaded, { fieldsCompared });
  const check = { behavior: SOURCE_CLOSURE_BEHAVIOR, issues };
  checks.set(projection, { agentModules, fieldsCompared, check });
  return check;
}
