import { expectTypeOf } from "vitest";
import {
  discoverProjectEvals,
  exportPublicBundle,
  withInspectionQuery,
  withInspectionReader,
  type DiscoveredProjectEval,
} from "./host.ts";
import type {
  InspectionExperimentSnapshot,
  InspectionExperimentSnapshotOptions,
  InspectionHistoryBoundary,
  InspectionQuery,
  InspectionReader,
  InspectionSuccessDocumentFor,
  PublicInspectionBundleV1,
} from "./public.ts";

// @feature docs/feature/inspection/README.md#exact-read-and-comparison
export function inspectionHostTypes(cwd: string) {
  expectTypeOf(withInspectionQuery({ cwd }, () => 1 as const)).toEqualTypeOf<Promise<1>>();
  expectTypeOf(
    withInspectionQuery({ cwd, recordPath: "external.sqlite" }, (query) => {
      expectTypeOf(query).toEqualTypeOf<InspectionQuery>();
      // @ts-expect-error A locator belongs to the selected operation's request.
      void query.inspect<"run.list">({ kind: "run.list", locator: "@123" });
      return query.inspect<"run.list">({ kind: "run.list" });
    }),
  ).toEqualTypeOf<Promise<InspectionSuccessDocumentFor<"run.list">>>();

  expectTypeOf(
    withInspectionReader({ cwd }, (reader) => {
      expectTypeOf(reader).toEqualTypeOf<InspectionReader>();
      const boundary: InspectionHistoryBoundary = "execution-context";
      const options: InspectionExperimentSnapshotOptions = {
        includeHistory: true,
        historyBoundary: boundary,
        states: ["completed"],
      };
      // @ts-expect-error Unsupported historyBoundary literal is rejected.
      void reader.readExperimentSnapshot("exp", { includeHistory: true, historyBoundary: "invalid" });
      return reader.readExperimentSnapshot("exp", options);
    }),
  ).toEqualTypeOf<Promise<InspectionExperimentSnapshot>>();

  expectTypeOf(discoverProjectEvals({ cwd, prefix: "pilot" })).toEqualTypeOf<
    Promise<readonly DiscoveredProjectEval[]>
  >();
  expectTypeOf(exportPublicBundle({ cwd })).toEqualTypeOf<Promise<PublicInspectionBundleV1>>();
}
