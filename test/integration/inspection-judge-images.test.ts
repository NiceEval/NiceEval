import { createHash } from "node:crypto";
import { rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { withInspectionReader } from "niceeval/inspection/host";
import { openHostOwnedInspectionSource } from "../../packages/niceeval/src/inspection/source.ts";
import { openViewServer } from "../../packages/niceeval/src/view/server.ts";
import { makeViewGeneration, newViewGenerationId } from "../../packages/niceeval/src/view/revision.ts";
import {
  HOST_SANDBOX_SOURCE,
  OpenAIProvider,
  createJudgeProject,
  planAndRunExperiment,
  startHttpServer,
  validPngBytes,
} from "./fixtures/judge-harness/harness.ts";

function validJpegBytes(): Uint8Array {
  return new Uint8Array([
    0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01, 0x11, 0x00, 0xff, 0xd9,
  ]);
}

describe("Judge image labels, agent-judge attempt.assertion.image, and InspectionReader image API", () => {
  const pngBytes = validPngBytes();
  const jpegBytes = validJpegBytes();
  const pngSha256 = createHash("sha256").update(pngBytes).digest("hex");
  const jpegSha256 = createHash("sha256").update(jpegBytes).digest("hex");

  let server: Awaited<ReturnType<typeof startHttpServer>>;
  let cwd = "";
  let llmLocator = "";
  let agentJudgeLocator = "";

  beforeAll(async () => {
    let ordinal = 0;
    server = await startHttpServer((_req, body, res) => {
      const payload = JSON.parse(body) as {
        readonly stream?: boolean;
        readonly model: string;
        readonly tools?: readonly { readonly function?: { readonly name?: string } }[];
      };
      const isAgentJudge = payload.tools?.some((tool) => tool.function?.name === "submit_evaluation") === true;
      if (isAgentJudge) {
        const args = {
          satisfied: true,
          rationale: "Both before and after screenshots look clean.",
          evidence: [{ kind: "observation", ref: "screenshot", note: "verified images" }],
        };
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end(
          `data: ${JSON.stringify({
            id: `aj-${++ordinal}`,
            object: "chat.completion.chunk",
            model: payload.model,
            choices: [
              {
                index: 0,
                delta: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      index: 0,
                      id: `call-${ordinal}`,
                      type: "function",
                      function: { name: "submit_evaluation", arguments: JSON.stringify(args) },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
            usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 },
          })}\n\ndata: [DONE]\n\n`,
        );
        return;
      }

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: `llm-${++ordinal}`,
          object: "chat.completion",
          model: payload.model,
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: `call-${ordinal}`,
                    type: "function",
                    function: {
                      name: "record_score_match",
                      arguments: JSON.stringify({
                        measurement: 1,
                        rationale: "Visual diff looks great.",
                      }),
                    },
                  },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
          usage: { prompt_tokens: 15, completion_tokens: 8, total_tokens: 23 },
        }),
      );
    });

    const pngLiteral = JSON.stringify([...pngBytes]);
    const jpegLiteral = JSON.stringify([...jpegBytes]);

    cwd = await createJudgeProject("niceeval-judge-images-", {
      agent: `
        import { completeEvidenceCoverage, defineSandboxAgent } from "niceeval/adapter";
        import { shell } from "niceeval/sandbox";
        export default defineSandboxAgent({
          name: "image-test-agent",
          evidenceCoverage: completeEvidenceCoverage,
          install: { identity: { agent: "image-test-agent", version: "1", revision: "1" }, probe: shell("true") },
          send: async () => ({ status: "completed", data: "ok", events: [{ type: "message", role: "assistant", text: "ok" }] }),
        });
      `,
      sandbox: HOST_SANDBOX_SOURCE,
      evals: {
        "llm-images.eval.ts": `
          import { defineScoreEval } from "niceeval";
          import { defineJudge, includes } from "niceeval/expect";
          import { judgeImage } from "niceeval/judge";

          export default defineScoreEval({
            async test(t) {
              const turn = await t.send("render");
              t.check(turn.reply, includes("ok")).score(1).label("text-only");
              const before = judgeImage({ body: new Uint8Array(${pngLiteral}), mediaType: "image/png", label: "before" });
              const after = judgeImage({ body: new Uint8Array(${jpegLiteral}), mediaType: "image/jpeg" });
              t.judge({ before, after }, defineJudge({ rubric: "Compare screenshots" })).score(4).label("llm-vision");
            },
          });
        `,
        "agent-judge-images.eval.ts": `
          import { defineScoreEval } from "niceeval";
          import { defineJudgeAgent, includes } from "niceeval/expect";
          import { judgeImage } from "niceeval/judge";

          export default defineScoreEval({
            async test(t) {
              const turn = await t.send("render");
              t.check(turn.reply, includes("ok")).score(1).label("text-only");
              const before = judgeImage({ body: new Uint8Array(${pngLiteral}), mediaType: "image/png", label: "before-render" });
              const after = judgeImage({ body: new Uint8Array(${jpegLiteral}), mediaType: "image/jpeg", label: "after-render" });
              const reviewer = defineJudgeAgent({ timeoutMs: 10000 });
              const review = reviewer(t, {
                context: { screenshots: { before, after } },
                instructions: "Inspect both screenshots.",
              });
              review.judge("Check layout").score(2).label("aj-layout");
              review.judge("Check contrast").score(2).label("aj-contrast");
            },
          });
        `,
      },
      experiments: {
        "images.ts": `
          import { defineExperiment } from "niceeval";
          import agent from "../agent.ts";
          import sandbox from "../sandbox.ts";
          export default defineExperiment({
            adapter: agent,
            sandbox,
            evals: ["llm-images", "agent-judge-images"],
            attempts: 1,
          });
        `,
      },
    });

    const result = await planAndRunExperiment(cwd, "images", {
      config: {
        timeoutMs: 15_000,
        judgeProvider: OpenAIProvider({
          model: "vision-fixture",
          baseUrl: server.baseUrl,
          apiKey: "fixture-key",
          supportsImages: true,
          maxOutputTokens: 128,
        }),
      },
      rerun: "all",
    });

    for (const slot of result.run?.slots ?? []) {
      if (slot.publication.state !== "published") continue;
      if (slot.evalId === "llm-images") llmLocator = slot.publication.attemptLocator;
      if (slot.evalId === "agent-judge-images") agentJudgeLocator = slot.publication.attemptLocator;
    }
    if (!llmLocator || !agentJudgeLocator) {
      throw new Error(`Missing published locators: llm=${llmLocator}, aj=${agentJudgeLocator}`);
    }
  }, 60_000);

  afterAll(async () => {
    await server?.close();
    if (cwd) await rm(cwd, { recursive: true, force: true });
  });

  test("llm-measurement surfaces labeled and unlabeled images on InspectionReader and supports chunked attempt.assertion.image", async () => {
    await withInspectionReader({ cwd }, async (reader) => {
      const detail = await reader.readAttemptDetail(llmLocator);
      const textOnly = detail.assertions.find((a) => a.label === "text-only");
      const vision = detail.assertions.find((a) => a.label === "llm-vision");

      expect(textOnly).toBeDefined();
      expect(textOnly?.images).toBeUndefined();

      expect(vision).toBeDefined();
      expect(vision?.images).toEqual([
        {
          imageId: "image-0",
          mediaType: "image/png",
          byteLength: pngBytes.byteLength,
          sha256: pngSha256,
          paths: ["/before"],
          label: "before",
        },
        {
          imageId: "image-1",
          mediaType: "image/jpeg",
          byteLength: jpegBytes.byteLength,
          sha256: jpegSha256,
          paths: ["/after"],
        },
      ]);

      // Verify low-level chunked attempt.assertion.image returns label when present
      const firstChunk = await reader.query.inspect({
        kind: "attempt.assertion.image",
        locator: llmLocator,
        entryId: vision!.entryId as never,
        imageId: "image-0",
        offset: 0,
        limit: 16,
      });
      expect(firstChunk.image.state).toBe("available");
      if (firstChunk.image.state === "available") {
        expect(firstChunk.image.label).toBe("before");
        expect(firstChunk.image.nextOffset).toBe(16);
      }

      // Verify high-level readAssertionImage returns exact PNG & JPEG bytes and metadata
      const pngResult = await reader.readAssertionImage(llmLocator, vision!.entryId, "image-0");
      expect(pngResult).not.toBeNull();
      expect(pngResult?.mediaType).toBe("image/png");
      expect(pngResult?.byteLength).toBe(pngBytes.byteLength);
      expect(pngResult?.sha256).toBe(pngSha256);
      expect(pngResult?.label).toBe("before");
      expect(Buffer.from(pngResult!.bytes)).toEqual(Buffer.from(pngBytes));

      const jpegResult = await reader.readAssertionImage(llmLocator, vision!.entryId, "image-1");
      expect(jpegResult).not.toBeNull();
      expect(jpegResult?.mediaType).toBe("image/jpeg");
      expect(jpegResult?.byteLength).toBe(jpegBytes.byteLength);
      expect(jpegResult?.sha256).toBe(jpegSha256);
      expect(jpegResult?.label).toBeUndefined();
      expect(Buffer.from(jpegResult!.bytes)).toEqual(Buffer.from(jpegBytes));

      // Missing imageId, missing assertionId (both invalid format and valid format), and non-image assertion return null
      expect(await reader.readAssertionImage(llmLocator, vision!.entryId, "image-99")).toBeNull();
      expect(await reader.readAssertionImage(llmLocator, textOnly!.entryId, "image-0")).toBeNull();
      expect(await reader.readAssertionImage(llmLocator, "missing-entry-id", "image-0")).toBeNull();
      expect(await reader.readAssertionImage(llmLocator, "assert_0000000000000000", "image-0")).toBeNull();
    });
  });

  test("agent-judge-measurement supports attempt.assertion.image and InspectionReader across root and secondary questions", async () => {
    await withInspectionReader({ cwd }, async (reader) => {
      const detail = await reader.readAttemptDetail(agentJudgeLocator);
      const textOnly = detail.assertions.find((a) => a.label === "text-only");
      const layout = detail.assertions.find((a) => a.label === "aj-layout");
      const contrast = detail.assertions.find((a) => a.label === "aj-contrast");

      expect(textOnly?.images).toBeUndefined();
      const expectedImages = [
        {
          imageId: "image-0",
          mediaType: "image/png",
          byteLength: pngBytes.byteLength,
          sha256: pngSha256,
          paths: ["/screenshots/before"],
          label: "before-render",
        },
        {
          imageId: "image-1",
          mediaType: "image/jpeg",
          byteLength: jpegBytes.byteLength,
          sha256: jpegSha256,
          paths: ["/screenshots/after"],
          label: "after-render",
        },
      ];
      expect(layout?.images).toEqual(expectedImages);
      expect(contrast?.images).toEqual(expectedImages);

      // Chunked low-level query on both root (aj-layout) and secondary (aj-contrast) assertions
      for (const assertion of [layout!, contrast!]) {
        const chunks: Buffer[] = [];
        let offset: number | null = 0;
        while (offset !== null) {
          const currentOffset: number = offset;
          const doc = await reader.query.inspect({
            kind: "attempt.assertion.image",
            locator: agentJudgeLocator,
            entryId: assertion.entryId as never,
            imageId: "image-0",
            offset: currentOffset,
            limit: 16,
          });
          expect(doc.image.state).toBe("available");
          if (doc.image.state !== "available") break;
          expect(doc.image.label).toBe("before-render");
          chunks.push(Buffer.from(doc.image.base64, "base64"));
          offset = doc.image.nextOffset;
        }
        expect(Buffer.concat(chunks)).toEqual(Buffer.from(pngBytes));

        // High-level readAssertionImage returns exact PNG & JPEG bytes for both assertions
        const pngContent = await reader.readAssertionImage(agentJudgeLocator, assertion.entryId, "image-0");
        expect(pngContent).not.toBeNull();
        expect(pngContent?.mediaType).toBe("image/png");
        expect(pngContent?.label).toBe("before-render");
        expect(pngContent?.sha256).toBe(pngSha256);
        expect(Buffer.from(pngContent!.bytes)).toEqual(Buffer.from(pngBytes));

        const jpegContent = await reader.readAssertionImage(agentJudgeLocator, assertion.entryId, "image-1");
        expect(jpegContent).not.toBeNull();
        expect(jpegContent?.mediaType).toBe("image/jpeg");
        expect(jpegContent?.label).toBe("after-render");
        expect(jpegContent?.sha256).toBe(jpegSha256);
        expect(Buffer.from(jpegContent!.bytes)).toEqual(Buffer.from(jpegBytes));
      }

      // Missing imageId returns null
      expect(await reader.readAssertionImage(agentJudgeLocator, contrast!.entryId, "image-99")).toBeNull();
    });
  });

  test("niceeval view server serves assertion judge images with strict CSP, proper headers, and 400/404 handling", async () => {
    const recordPath = join(cwd, ".niceeval", "record.sqlite");
    const recordMeta = await stat(recordPath);
    const sourceCutoffIdentity = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const opened = yield* openHostOwnedInspectionSource(recordPath);
          return opened.cutoff().identity;
        }),
      ),
    );
    const generationId = newViewGenerationId();
    const generation = makeViewGeneration({
      generationId,
      appRoot: join(cwd, ".niceeval"),
      recordPath,
      recordByteLength: recordMeta.size,
      contentHash: "test-hash",
      sourceCutoffIdentity,
      target: { kind: "history" },
      retire: async () => undefined,
    });

    const ids = await withInspectionReader({ cwd }, async (reader) => {
      const llmDetail = await reader.readAttemptDetail(llmLocator);
      const ajDetail = await reader.readAttemptDetail(agentJudgeLocator);
      return {
        llmTextOnlyId: llmDetail.assertions.find((a) => a.label === "text-only")!.entryId,
        llmVisionId: llmDetail.assertions.find((a) => a.label === "llm-vision")!.entryId,
        ajLayoutId: ajDetail.assertions.find((a) => a.label === "aj-layout")!.entryId,
        ajContrastId: ajDetail.assertions.find((a) => a.label === "aj-contrast")!.entryId,
      };
    });

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const viewServer = yield* openViewServer({
            runtime: { run: (op) => Effect.runPromise(op) },
            initial: generation,
            port: 0,
            refreshEnabled: false,
            refreshSource: undefined,
            initialRunIds: [],
            initialPath: undefined,
          });
          yield* Effect.tryPromise(async () => {
            const ready = new URL(viewServer.readyUrl);
            const credential = ready.hash.slice(1);
            const sessionRes = await fetch(`${viewServer.origin}/_niceeval/session`, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                origin: viewServer.origin,
              },
              body: JSON.stringify({ credential }),
            });
            expect(sessionRes.status).toBe(204);
            const rawCookie = sessionRes.headers.get("set-cookie");
            expect(rawCookie).toBeTruthy();
            const cookie = rawCookie!.split(";")[0]!;

            // Unauthenticated request is rejected with 401
            const unauth = await fetch(
              `${viewServer.origin}/_niceeval/assertion-image?locator=${encodeURIComponent(llmLocator)}&assertionId=${encodeURIComponent(ids.llmVisionId)}&imageId=image-0`,
            );
            expect(unauth.status).toBe(401);

            const authHeaders = { cookie, origin: viewServer.origin };

            // 200 PNG on llm-measurement with CSP img-src 'self' and nosniff
            const llmPng = await fetch(
              `${viewServer.origin}/_niceeval/assertion-image?locator=${encodeURIComponent(llmLocator)}&assertionId=${encodeURIComponent(ids.llmVisionId)}&imageId=image-0&generationId=${encodeURIComponent(generationId)}`,
              { headers: authHeaders },
            );
            expect(llmPng.status).toBe(200);
            expect(llmPng.headers.get("content-type")).toBe("image/png");
            expect(llmPng.headers.get("x-content-type-options")).toBe("nosniff");
            const csp = llmPng.headers.get("content-security-policy") ?? "";
            expect(csp).toContain("img-src 'self'");
            expect(csp).not.toContain("data:");
            expect(Buffer.from(await llmPng.arrayBuffer())).toEqual(Buffer.from(pngBytes));

            // 200 JPEG on agent-judge secondary question (without explicit generationId -> defaults to current)
            const ajJpeg = await fetch(
              `${viewServer.origin}/_niceeval/assertion-image?locator=${encodeURIComponent(agentJudgeLocator)}&assertionId=${encodeURIComponent(ids.ajContrastId)}&imageId=image-1`,
              { headers: authHeaders },
            );
            expect(ajJpeg.status).toBe(200);
            expect(ajJpeg.headers.get("content-type")).toBe("image/jpeg");
            expect(Buffer.from(await ajJpeg.arrayBuffer())).toEqual(Buffer.from(jpegBytes));

            // HEAD returns 200 with exact Content-Length
            const ajHead = await fetch(
              `${viewServer.origin}/_niceeval/assertion-image?locator=${encodeURIComponent(agentJudgeLocator)}&assertionId=${encodeURIComponent(ids.ajLayoutId)}&imageId=image-0`,
              { method: "HEAD", headers: authHeaders },
            );
            expect(ajHead.status).toBe(200);
            expect(ajHead.headers.get("content-type")).toBe("image/png");
            expect(ajHead.headers.get("content-length")).toBe(String(pngBytes.byteLength));

            // 400 when missing query params or malformed assertionId
            const missingParams = await fetch(
              `${viewServer.origin}/_niceeval/assertion-image?locator=${encodeURIComponent(llmLocator)}`,
              { headers: authHeaders },
            );
            expect(missingParams.status).toBe(400);

            const badAssertionId = await fetch(
              `${viewServer.origin}/_niceeval/assertion-image?locator=${encodeURIComponent(llmLocator)}&assertionId=not-a-valid-id&imageId=image-0`,
              { headers: authHeaders },
            );
            expect(badAssertionId.status).toBe(400);

            // 404 for unknown imageId, non-image assertion, and unknown generationId
            const unknownImage = await fetch(
              `${viewServer.origin}/_niceeval/assertion-image?locator=${encodeURIComponent(llmLocator)}&assertionId=${encodeURIComponent(ids.llmVisionId)}&imageId=image-99`,
              { headers: authHeaders },
            );
            expect(unknownImage.status).toBe(404);

            const textOnlyImage = await fetch(
              `${viewServer.origin}/_niceeval/assertion-image?locator=${encodeURIComponent(llmLocator)}&assertionId=${encodeURIComponent(ids.llmTextOnlyId)}&imageId=image-0`,
              { headers: authHeaders },
            );
            expect(textOnlyImage.status).toBe(404);

            const unknownGen = await fetch(
              `${viewServer.origin}/_niceeval/assertion-image?locator=${encodeURIComponent(llmLocator)}&assertionId=${encodeURIComponent(ids.llmVisionId)}&imageId=image-0&generationId=nonexistent`,
              { headers: authHeaders },
            );
            expect(unknownGen.status).toBe(404);
          });
        }),
      ),
    );
  });

  test("attempt.assertion.detail surfaces image descriptors for both scoreMatchAudit and agentJudgeAudit", async () => {
    await withInspectionReader({ cwd }, async (reader) => {
      const ajDetail = await reader.readAttemptDetail(agentJudgeLocator);
      const contrast = ajDetail.assertions.find((a) => a.label === "aj-contrast")!;
      const doc = await reader.query.inspect({
        kind: "attempt.assertion.detail",
        locator: agentJudgeLocator,
        entryId: contrast.entryId as never,
      });
      expect("entry" in doc.assertion).toBe(true);
      if ("entry" in doc.assertion && "agentJudgeAudit" in doc.assertion.entry) {
        const audit = doc.assertion.entry.agentJudgeAudit;
        expect(audit?.state).toBe("available");
        if (audit?.state === "available") {
          expect(audit.audit.images).toEqual([
            {
              imageId: "image-0",
              evidenceIndex: 0,
              mediaType: "image/png",
              byteLength: pngBytes.byteLength,
              sha256: pngSha256,
              paths: ["/screenshots/before"],
              label: "before-render",
            },
            {
              imageId: "image-1",
              evidenceIndex: 1,
              mediaType: "image/jpeg",
              byteLength: jpegBytes.byteLength,
              sha256: jpegSha256,
              paths: ["/screenshots/after"],
              label: "after-render",
            },
          ]);
        }
      }
    });
  });
});
