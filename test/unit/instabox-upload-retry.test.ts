import { createHash } from "node:crypto";
import { afterEach, expect, test, vi } from "vitest";
import { InstaboxApi } from "../../packages/niceeval/src/sandbox/instabox/api.ts";
import { InstaboxBackend } from "../../packages/niceeval/src/sandbox/instabox/sandbox.ts";

afterEach(() => vi.unstubAllGlobals());

async function backendWithTimeouts(timeouts: number, corrupt = false) {
  const writes: string[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname === "/v1/machines" && init?.method === "POST")
      return Response.json({ id: "op-create", machineId: "m_upload", state: "succeeded", error: null });
    if (url.pathname === "/v1/machines/m_upload/files" && init?.method === "PUT") {
      writes.push(url.searchParams.get("path")!);
      if (writes.length <= timeouts) throw new DOMException("The operation timed out", "TimeoutError");
      const bytes = Buffer.from(init.body as Uint8Array);
      const sha256 = createHash("sha256")
        .update(corrupt ? "other bytes" : bytes)
        .digest("hex");
      return Response.json({ path: writes.at(-1), size: bytes.length, sha256, mode: "0644", created: true });
    }
    throw new Error(`Unexpected request: ${init?.method ?? "GET"} ${url.pathname}`);
  });
  const backend = await InstaboxBackend.create(
    new InstaboxApi("test-api-key"),
    {
      provider: "instabox",
      source: { _tag: "Template", id: "agent-browser" },
      resources: {},
      pathPrepend: [],
      lifetimeMs: 600_000,
    },
    { failFast: false, deadlineAt: Date.now() + 30_000, signal: new AbortController().signal },
  );
  return { backend, writes };
}

test("a directory upload sends its own archive again after a timeout and expands it once", async () => {
  const { backend, writes } = await backendWithTimeouts(2);
  const runCommandOrThrow = vi.fn(async () => ({ exitCode: 0 as const, stdout: "", stderr: "" }));
  await backend.uploadContentDirectory({ entries: [], digest: "empty" } as never, "/work/target", {
    runCommandOrThrow,
  } as never);
  expect(writes).toHaveLength(3);
  expect(new Set(writes).size).toBe(1);
  expect(writes[0]).toMatch(/^\/tmp\/niceeval-upload-.+\.tar$/);
  expect(runCommandOrThrow).toHaveBeenCalledTimes(1);
});

test("a directory upload stops after three timeouts without expanding anything", async () => {
  const { backend, writes } = await backendWithTimeouts(3);
  const runCommandOrThrow = vi.fn();
  await expect(
    backend.uploadContentDirectory({ entries: [], digest: "empty" } as never, "/work/target", {
      runCommandOrThrow,
    } as never),
  ).rejects.toThrow("timed out");
  expect(writes).toHaveLength(3);
  expect(runCommandOrThrow).not.toHaveBeenCalled();
});

test("a file write is not sent again after a timeout, because the late write could replace newer content", async () => {
  const { backend, writes } = await backendWithTimeouts(1);
  await expect(backend.writeText("/work/file", "first")).rejects.toThrow("timed out");
  expect(writes).toEqual(["/work/file"]);
});

test("a write whose stored bytes differ from the sent ones fails", async () => {
  const { backend } = await backendWithTimeouts(0, true);
  await expect(backend.writeText("/work/file", "first")).rejects.toThrow("changed their content");
});
