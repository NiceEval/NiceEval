import { queryOptions } from "@tanstack/react-query";
import { inspectionQueryOptions, type ViewGenerationBinding } from "../data/index.ts";
import { SelectionMissingError, projectOperation } from "../data/operations.ts";
import { groupOfTarget, type ViewManifest } from "../shell/manifest.ts";
import type { InsightTarget } from "../shell/types.ts";
import { closeOverview, type ClosedOverview, type ResultsPageModel, type TargetMode } from "./model.ts";

export function resultsQueryOptions(
  generation: ViewGenerationBinding,
  manifest: ViewManifest,
  overview: ClosedOverview,
  targetMode: TargetMode,
  target: Extract<InsightTarget, { readonly kind: "group" | "experiment" }>,
) {
  return queryOptions({
    queryKey: ["insight-results", generation.identity, targetMode, target] as const,
    queryFn: async (): Promise<ResultsPageModel> => {
      const selectedExperiments = selectedExperimentIds(manifest, overview, target);
      if (targetMode !== "current") return { targetMode, selectedExperiments };
      const document = await generation.queryClient.fetchQuery(
        inspectionQueryOptions(
          generation,
          projectOperation(selectedExperiments.length === 0 ? undefined : selectedExperiments),
        ),
      );
      return {
        targetMode,
        selectedExperiments,
        project: document.project,
        current: closeOverview({ overview: document.project, selection: document.selection }),
      };
    },
  });
}

function selectedExperimentIds(
  manifest: ViewManifest,
  overview: ClosedOverview,
  target: Extract<InsightTarget, { readonly kind: "group" | "experiment" }>,
): readonly string[] {
  if (target.kind === "experiment") {
    if (!overview.catalog.experiments.includes(target.experimentId))
      throw new SelectionMissingError("Experiment selection is unavailable.");
    return [target.experimentId];
  }
  if (manifest.groups.length === 0) return [];
  const group = groupOfTarget(manifest, target);
  if (group === undefined) throw new SelectionMissingError("Results selection is unavailable.");
  return group.members;
}
