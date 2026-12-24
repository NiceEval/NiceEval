import { describe, expect, test } from "vitest";
import type { InspectionSuccessDocumentFor } from "niceeval/inspection";
import { projectAssertions } from "../../packages/niceeval/src/view/app/features/insight/attempt/model/assemble.ts";

function makeAssertionDetailDoc(input: {
  readonly entryId: string;
  readonly label: string;
  readonly scoreMatchAudit?: unknown;
  readonly agentJudgeAudit?: unknown;
}): InspectionSuccessDocumentFor<"attempt.assertion.detail"> {
  return {
    assertion: {
      entryId: input.entryId,
      display: { label: input.label, groupPath: [] },
      entry: {
        entryId: input.entryId,
        display: { label: input.label, groupPath: [] },
        decision: { gate: "none", result: "matched" },
        contribution: { state: "earned", points: 4, earned: 4 },
        criterion: { state: "available", value: { kind: "builtin", id: "llm-measurement", data: { name: "judge" } } },
        evaluation: { kind: "ordinary", observed: { kind: "value", value: 1 } },
        materials: {
          source: { kind: "unavailable", reason: "not-recorded" },
          evidence: [],
          coverage: { state: "complete" },
          limitations: [],
        },
        policy: { condition: { state: "unavailable", reason: "not-declared" } },
        explanationRetention: { state: "not-recorded" },
        ...(input.scoreMatchAudit === undefined ? {} : { scoreMatchAudit: input.scoreMatchAudit }),
        ...(input.agentJudgeAudit === undefined ? {} : { agentJudgeAudit: input.agentJudgeAudit }),
      },
      sourceSites: [],
      check: {
        label: input.label,
        state: "matched",
        expected: null,
        observed: null,
        reason: null,
        anchor: null,
        children: [],
      },
      matcher: {
        state: "ordinary",
        sourceState: null,
        comparator: null,
        sourceLedger: null,
        receipt: null,
        result: null,
        targets: [],
        debugger: null,
        sandboxCommandJoin: { state: "unavailable", reason: "not-recorded" },
      },
    },
  } as unknown as InspectionSuccessDocumentFor<"attempt.assertion.detail">;
}

describe("View assertion model image projection", () => {
  const sha = "a".repeat(64);

  test("projects judge image descriptors and URLs for both scoreMatchAudit and agentJudgeAudit", () => {
    const docs = [
      makeAssertionDetailDoc({
        entryId: "assert_0000000000000001",
        label: "text-only",
      }),
      makeAssertionDetailDoc({
        entryId: "assert_0000000000000002",
        label: "llm-vision",
        scoreMatchAudit: {
          state: "available",
          audit: {
            kind: "images",
            images: [
              {
                imageId: "image-0",
                evidenceIndex: 0,
                mediaType: "image/png",
                byteLength: 1024,
                sha256: sha,
                paths: ["/before"],
                label: "before",
              },
              {
                imageId: "image-1",
                evidenceIndex: 1,
                mediaType: "image/jpeg",
                byteLength: 2048,
                sha256: sha,
                paths: ["/after"],
              },
            ],
          },
        },
      }),
      makeAssertionDetailDoc({
        entryId: "assert_0000000000000003",
        label: "aj-vision",
        agentJudgeAudit: {
          state: "available",
          audit: {
            trace: { id: "trace-1", byteLength: 512, sha256: sha },
            criterion: "check",
            prompt: "Inspect",
            submission: null,
            result: { state: "measured", value: 1 },
            images: [
              {
                imageId: "image-0",
                evidenceIndex: 0,
                mediaType: "image/png",
                byteLength: 4096,
                sha256: sha,
                paths: ["/screenshots/rendered"],
                label: "rendered",
              },
            ],
          },
        },
      }),
    ];

    const projected = projectAssertions(docs, "att_locator_1", "gen-42");
    expect(projected.state).toBe("available");
    if (projected.state !== "available") return;

    const textOnly = projected.data.attention.find((a) => a.display.name === "text-only");
    const llmVision = projected.data.attention.find((a) => a.display.name === "llm-vision");
    const ajVision = projected.data.attention.find((a) => a.display.name === "aj-vision");

    expect(textOnly?.evidence.images).toBeUndefined();
    expect(llmVision?.evidence.images).toEqual([
      {
        imageId: "image-0",
        mediaType: "image/png",
        byteLength: 1024,
        paths: ["/before"],
        label: "before",
        url: "/_niceeval/assertion-image?locator=att_locator_1&assertionId=assert_0000000000000002&imageId=image-0&generationId=gen-42",
      },
      {
        imageId: "image-1",
        mediaType: "image/jpeg",
        byteLength: 2048,
        paths: ["/after"],
        label: undefined,
        url: "/_niceeval/assertion-image?locator=att_locator_1&assertionId=assert_0000000000000002&imageId=image-1&generationId=gen-42",
      },
    ]);
    expect(ajVision?.evidence.images).toEqual([
      {
        imageId: "image-0",
        mediaType: "image/png",
        byteLength: 4096,
        paths: ["/screenshots/rendered"],
        label: "rendered",
        url: "/_niceeval/assertion-image?locator=att_locator_1&assertionId=assert_0000000000000003&imageId=image-0&generationId=gen-42",
      },
    ]);
  });
});
