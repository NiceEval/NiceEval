// @concord-file
// @concord-implements docs/feature/inspection/cli.md
import { inspectionByteContinuation } from "./continuation.ts";
import { inspectionIdAspect, showCommand, type InspectionAddress, type InspectionFlagValues } from "./addressing.ts";
import type { InspectionLink, InspectionOperation } from "./protocol.ts";

/** Projects navigation from the identities already exposed by this result page. */
export function inspectionLinks(operation: InspectionOperation, document: unknown): readonly InspectionLink[] {
  const links: InspectionLink[] = [];
  const seen = new Set<string>();
  const add = (rel: InspectionLink["rel"], address: Partial<InspectionAddress>, flags: InspectionFlagValues = {}) => {
    const command = showCommand(address, flags);
    if (seen.has(command)) return;
    seen.add(command);
    links.push({ rel, command });
  };
  const history = "includeHistory" in operation && operation.includeHistory === true ? { "include-history": true } : {};
  const locator = "locator" in operation ? operation.locator : undefined;
  if (locator !== undefined && operation.kind === "attempt.get") {
    for (const rel of ["execution", "diff", "source", "timing", "usage"] as const) add(rel, { locator, aspect: rel });
  }
  if (operation.kind === "attempt.assertion.detail") add("attempt", { locator: operation.locator });
  if (
    operation.kind === "attempt.assertions" &&
    document !== null &&
    typeof document === "object" &&
    Reflect.get(document, "assertions")?.length === 0
  ) {
    add("execution", { locator: operation.locator, aspect: "execution" });
  }
  const visit = (value: unknown): void => {
    if (value === null || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (const entry of value) visit(entry);
      return;
    }
    for (const [key, child] of Object.entries(value)) {
      if (key === "archive" && (operation.kind === "attempt.trace" || operation.kind === "attempt.trace.detail"))
        continue;
      if (typeof child === "string" && child.length > 0) {
        if (["locator", "attemptLocator"].includes(key) && child.startsWith("@")) add("attempt", { locator: child });
        if (["runId", "originRunId", "sourceRunId"].includes(key)) add("run", { runIds: [child] });
        if (key === "experimentId") add("experiment", { experimentIds: [child] }, history);
        if (locator !== undefined) {
          if (
            key === "entryId" &&
            !(
              operation.kind === "attempt.assertion.detail" &&
              operation.entryId === child &&
              operation.projection !== "compact"
            )
          )
            add("assertion", { locator, id: child }, { full: true });
          if (key === "changeId") add("file-change", { locator, id: child });
          if (key === "artifactId" && child.startsWith("art_")) add("artifact", { locator, id: child });
          if (
            ["itemId", "toolOccurrenceId", "commandId", "eventId", "evidenceId", "turnId", "contentId", "id"].includes(
              key,
            ) &&
            operation.kind !== "attempt.trace.keys" &&
            inspectionIdAspect(child) === "execution"
          )
            add("execution-item", { locator, id: child });
        }
      }
      visit(child);
    }
  };
  visit(document);
  if (document !== null && typeof document === "object") {
    const nextPage = (body: unknown, address: Partial<InspectionAddress>, flags: InspectionFlagValues = {}) => {
      if (body === null || typeof body !== "object") return;
      const continuation = Reflect.get(body, "continuation");
      if (typeof continuation === "string") add("next-page", address, { ...flags, continuation });
    };
    if (operation.kind === "attempt.trace.keys") {
      nextPage(
        document,
        { locator: operation.locator, aspect: "execution", keys: true },
        { trace: operation.traceId, key: operation.keys },
      );
      const first = Reflect.get(document, "rows")?.find((row: { readonly kind: string }) => row.kind === "event");
      if (typeof first?.eventId === "string") add("execution-item", { locator: operation.locator, id: first.eventId });
    } else if (operation.kind === "attempt.assertion.detail") {
      nextPage(
        Reflect.get(document, "assertion"),
        { locator: operation.locator, id: operation.entryId },
        { full: operation.projection !== "compact" },
      );
    } else if (operation.kind === "attempt.usage") {
      nextPage(Reflect.get(document, "usage"), { locator: operation.locator, aspect: "usage" });
    } else if (operation.kind === "experiment.get") {
      nextPage(Reflect.get(document, "experiment")?.modelUsage, { experimentIds: [operation.experimentId] }, history);
    } else if (operation.kind === "experiments.assertions") {
      nextPage(
        Reflect.get(document, "matrix"),
        { experimentIds: [...new Set(operation.experimentIds)].sort(), aspect: "assertions" },
        { ...history, eval: operation.evalIdPrefix },
      );
    } else if (operation.kind === "attempt.diff") {
      nextPage(Reflect.get(document, "diff"), {
        locator: operation.locator,
        aspect: "diff",
        id: operation.changeId,
      });
    } else if (operation.kind === "run.list") {
      nextPage(document, { runs: true }, history);
    } else if (operation.kind === "attempt.timing") {
      nextPage(Reflect.get(document, "timing"), { locator: operation.locator, aspect: "timing" });
    } else if (operation.kind === "attempt.trace") {
      nextPage(
        Reflect.get(document, "trace")?.execution,
        { locator: operation.locator, aspect: "execution" },
        {
          trace: operation.traceId,
          from: operation.fromEventId,
          actor: operation.actorId,
          type: operation.eventType,
          outcome: operation.outcome,
        },
      );
    }
  }
  if (locator !== undefined && document !== null && typeof document === "object") {
    const body =
      operation.kind === "attempt.artifacts"
        ? Reflect.get(document, "artifacts")?.collection
        : operation.kind === "attempt.artifact"
          ? Reflect.get(document, "artifact")
          : operation.kind === "attempt.trace.detail"
            ? Reflect.get(document, "detail")
            : undefined;
    const id =
      operation.kind === "attempt.artifacts"
        ? "artifacts"
        : operation.kind === "attempt.artifact"
          ? operation.artifactId
          : operation.kind === "attempt.trace.detail" && operation.selector.kind === "execution-evidence"
            ? operation.selector.evidenceId
            : undefined;
    if (id !== undefined && body !== null && typeof body === "object" && typeof body.nextOffset === "number") {
      const source = Reflect.get(document, "source");
      const token = inspectionByteContinuation(
        { source: source.kind, cutoff: source.publicationCutoffIdentity, locator, id },
        body.nextOffset,
      );
      add("next-page", { locator, ...(id === "artifacts" ? { aspect: id } : { id }) }, { continuation: token });
    }
  }
  return links;
}
