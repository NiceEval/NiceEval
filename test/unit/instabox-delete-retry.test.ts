import { afterEach, describe, expect, test, vi } from "vitest";
import { InstaboxApi } from "../../packages/niceeval/src/sandbox/instabox/api.ts";
import { InstaboxBackend } from "../../packages/niceeval/src/sandbox/instabox/sandbox.ts";

describe("InstaboxBackend.stop transient deletion retry", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function createBackend() {
    const api = new InstaboxApi("test-api-key");
    return InstaboxBackend.create(
      api,
      {
        provider: "instabox",
        source: { _tag: "Template", id: "agent-browser" },
        resources: {},
        pathPrepend: [],
        lifetimeMs: 600_000,
      },
      { failFast: false, deadlineAt: Date.now() + 30_000, signal: new AbortController().signal },
    );
  }

  test("retries a transient DELETE failure with the same Idempotency-Key and settles on 404", async () => {
    const deleteKeys: string[] = [];
    let deleteAttempts = 0;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === "/v1/machines" && init?.method === "POST") {
        return Response.json({ id: "op-create", machineId: "m_transient", state: "succeeded", error: null });
      }
      if (url.pathname === "/v1/machines/m_transient" && init?.method === "DELETE") {
        deleteAttempts++;
        deleteKeys.push(new Headers(init.headers).get("Idempotency-Key") ?? "");
        if (deleteAttempts === 1) {
          throw new TypeError("fetch failed");
        }
        return Response.json({ error: { code: "not_found" } }, { status: 404 });
      }
      throw new Error(`Unexpected request: ${init?.method ?? "GET"} ${url.pathname}`);
    });

    const backend = await createBackend();
    await backend.stop();
    expect(deleteAttempts).toBe(2);
    expect(deleteKeys).toEqual([deleteKeys[0], deleteKeys[0]]);
  });

  test("fails immediately on non-retryable 403 and after 3 attempts on persistent 503", async () => {
    let forbiddenAttempts = 0;
    let unavailableAttempts = 0;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === "/v1/machines" && init?.method === "POST") {
        const name = JSON.parse(String(init.body)).name as string;
        const machineId = name.includes("403") ? "m_403" : "m_503";
        return Response.json({ id: `op-${machineId}`, machineId, state: "succeeded", error: null });
      }
      if (url.pathname === "/v1/machines/m_403" && init?.method === "DELETE") {
        forbiddenAttempts++;
        return Response.json({ error: { code: "forbidden" } }, { status: 403 });
      }
      if (url.pathname === "/v1/machines/m_503" && init?.method === "DELETE") {
        unavailableAttempts++;
        return Response.json({ error: { code: "service_unavailable" } }, { status: 503 });
      }
      throw new Error(`Unexpected request: ${init?.method ?? "GET"} ${url.pathname}`);
    });

    const api = new InstaboxApi("test-api-key");
    const backend403 = await InstaboxBackend.create(
      api,
      {
        provider: "instabox",
        source: { _tag: "Template", id: "agent-browser" },
        resources: {},
        pathPrepend: [],
        lifetimeMs: 600_000,
      },
      { failFast: false, deadlineAt: Date.now() + 30_000, signal: new AbortController().signal },
      undefined,
      undefined,
      undefined,
      undefined,
      { projectName: "p403", evalId: "e", purpose: "attempt" },
    );
    await expect(backend403.stop()).rejects.toThrow(/Instabox deletion confirmation failed/);
    expect(forbiddenAttempts).toBe(1);

    const backend503 = await InstaboxBackend.create(
      api,
      {
        provider: "instabox",
        source: { _tag: "Template", id: "agent-browser" },
        resources: {},
        pathPrepend: [],
        lifetimeMs: 600_000,
      },
      { failFast: false, deadlineAt: Date.now() + 30_000, signal: new AbortController().signal },
      undefined,
      undefined,
      undefined,
      undefined,
      { projectName: "p503", evalId: "e", purpose: "attempt" },
    );
    await expect(backend503.stop()).rejects.toThrow(/Instabox deletion confirmation failed/);
    expect(unavailableAttempts).toBe(3);
  });
});
