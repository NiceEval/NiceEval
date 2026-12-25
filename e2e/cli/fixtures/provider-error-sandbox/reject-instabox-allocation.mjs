// External Instabox HTTP boundary: every allocation is rejected before a machine exists.
const originalFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
  if (url.origin !== "https://api.instabox.sh") return originalFetch(input, init);
  if (url.pathname === "/v1/snapshots") return Response.json({ snapshots: [] });
  if (url.pathname !== "/v1/machines" || init?.method !== "POST") {
    throw new Error(`Unexpected Instabox fixture request: ${init?.method ?? "GET"} ${url.pathname}`);
  }
  return Response.json(
    { error: { code: "prefix_allocation_failed", requestId: "req_prefix_capacity_123" } },
    { status: 400 },
  );
};
