// Inputs that a module graph depends on besides its own source: what it puts in a Sandbox and the packages it imports.
// Contract: docs/feature/experiments/architecture/cache.md, "差异说明".
import { relative, sep } from "node:path";

import { hashIdentityPayload } from "./execution-identity.ts";
import type { EvalModuleProjection } from "./module-graph.ts";

/** Digests by name, so a difference can say what changed. */
export interface DependencyInputs {
  /** Project-relative path of a file or directory given to a Sandbox. */
  readonly uploads: Readonly<Record<string, string>>;
  /** Import specifier of an installed package, with the content of the package and its dependencies. */
  readonly packages: Readonly<Record<string, string>>;
}

type Dependencies = Record<keyof DependencyInputs, Map<string, Set<string>>>;

function collect({ root, modules }: Pick<EvalModuleProjection, "root" | "modules">, found: Dependencies): void {
  const add = (inputs: Map<string, Set<string>>, name: string, digest: string): void => {
    inputs.set(name, (inputs.get(name) ?? new Set()).add(digest));
  };
  for (const fact of modules) {
    for (const input of fact.managedInputs ?? []) {
      if (input.kind !== "content" && input.kind !== "transfer") continue;
      const { transfer } = input;
      // Replay compares when an upload happens. The plan position would move with unrelated messages.
      const identity =
        transfer === undefined
          ? input.identity
          : [transfer.operation, transfer.target ?? null, transfer.ignore, transfer.contentIdentity];
      for (const path of input.paths)
        add(found.uploads, relative(root, path).split(sep).join("/"), hashIdentityPayload(identity));
    }
    for (const { external, specifier } of fact.edges)
      if (external !== undefined) add(found.packages, specifier, hashIdentityPayload(external));
  }
}

const digests = (inputs: ReadonlyMap<string, ReadonlySet<string>>): Record<string, string> =>
  Object.fromEntries([...inputs].map(([name, values]) => [name, hashIdentityPayload([...values].sort())]));

export function dependencyInputs(
  ...graphs: readonly Pick<EvalModuleProjection, "root" | "modules">[]
): DependencyInputs {
  const found: Dependencies = { uploads: new Map(), packages: new Map() };
  for (const graph of graphs) collect(graph, found);
  return { uploads: digests(found.uploads), packages: digests(found.packages) };
}

/**
 * The same content under another path is the same input, so identities leave out upload paths.
 * Undefined for a graph that uses neither, whose identity then says nothing about them.
 */
export function dependencyIdentity(graph: Pick<EvalModuleProjection, "root" | "modules">) {
  const { uploads, packages } = dependencyInputs(graph);
  if (Object.keys(uploads).length + Object.keys(packages).length === 0) return undefined;
  return { uploads: [...new Set(Object.values(uploads))].sort(), packages };
}
