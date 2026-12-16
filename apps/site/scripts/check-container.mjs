import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { request } from "node:http";
import { setTimeout } from "node:timers/promises";

const origin = "http://127.0.0.1:3000";

function get(path, headers = {}) {
  return new Promise((resolve, reject) => {
    request(new URL(path, origin), { headers }, resolve).on("error", reject).end();
  });
}

for (let attempt = 0; ; attempt++) {
  try {
    const response = await fetch(origin, { signal: AbortSignal.timeout(1000) });
    assert.equal(response.status, 200);
    await response.body.cancel();
    break;
  } catch (error) {
    if (attempt === 29) throw error;
    await setTimeout(1000);
  }
}

for (const path of ["/INIT.md", "/robots.txt"]) {
  const response = await fetch(new URL(path, origin), { redirect: "manual" });
  assert.equal(response.status, 200, path);
  if (path === "/INIT.md") assert.match(response.headers.get("content-type") ?? "", /^text\/markdown\b/);
  await response.body.cancel();
}

const htmlCacheControl = "public, max-age=0, must-revalidate";
let staticAsset;
for (const path of [
  "/",
  "/zh",
  "/niceeval-eval",
  "/zh/niceeval-eval",
  "/blog",
  "/zh/blog",
  "/blog/introducing-memorybench",
  "/zh/blog/introducing-memorybench",
]) {
  const page = await fetch(new URL(path, origin), { redirect: "manual" });
  assert.equal(page.status, 200, path);
  assert.match(page.headers.get("content-type") ?? "", /^text\/html\b/, path);
  assert.equal(page.headers.get("cache-control"), htmlCacheControl, path);
  const etag = page.headers.get("etag");
  assert.ok(etag, `${path} missing ETag`);
  if (path === "/") {
    staticAsset = (await page.text()).match(/<script[^>]*\bsrc="(\/_next\/static\/[^" ]+\.js)"/)?.[1];
  } else {
    await page.body.cancel();
  }

  const unchanged = await get(path, { "If-None-Match": etag });
  unchanged.resume();
  assert.equal(unchanged.statusCode, 304, path);
  assert.equal(unchanged.headers.etag, etag, path);
  assert.equal(unchanged.headers["cache-control"], htmlCacheControl, path);
}

const missingPost = await get("/blog/nonexistent--cache-check");
missingPost.resume();
assert.equal(missingPost.statusCode, 404);
assert.notEqual(missingPost.headers["cache-control"], htmlCacheControl);

assert.ok(staticAsset, "Homepage missing a Next.js static script");
const asset = await get(staticAsset);
asset.resume();
assert.equal(asset.statusCode, 200, staticAsset);
assert.match(asset.headers["cache-control"] ?? "", /\bimmutable\b/, staticAsset);
assert.ok(asset.headers.etag, `${staticAsset} missing ETag`);
const unchangedAsset = await get(staticAsset, { "If-None-Match": asset.headers.etag });
unchangedAsset.resume();
assert.equal(unchangedAsset.statusCode, 304, staticAsset);

const response = await get("/docs/quickstart?from=smoke", { Host: "www.niceeval.com" });
response.resume();
assert.equal(response.statusCode, 308);
assert.equal(response.headers.location, "https://niceeval.com/docs/quickstart?from=smoke");

const { rewrites } = JSON.parse(await readFile("apps/site/.next/routes-manifest.json", "utf8"));
const destinations = rewrites.afterFiles.filter(({ destination }) => destination.startsWith("https://"));
assert.deepEqual(
  destinations.map(({ source, destination }) => [source, destination]),
  [
    ["/llms-full.txt", "https://niceeval.mintlify.site/docs/llms-full.txt"],
    ["/docs", "https://niceeval.mintlify.site/docs"],
    ["/docs/:match*", "https://niceeval.mintlify.site/docs/:match*"],
    ["/showcase/memory", "https://coding-agent-memory-evals.vercel.app"],
    ["/showcase/memory/:match*", "https://coding-agent-memory-evals.vercel.app/:match*"],
    ["/showcase/terminal-bench", "https://terminal-bench-gray.vercel.app"],
    ["/showcase/terminal-bench/:match*", "https://terminal-bench-gray.vercel.app/:match*"],
  ],
);
