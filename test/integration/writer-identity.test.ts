import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import { beforeAll, expect, test } from "vitest";
import {
  createRunWriterGeneration,
  observeRunWriterTermination,
} from "../../packages/niceeval/src/run/storage/owner-identity.ts";

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
let generation: string;
let identity: Record<string, string>;
beforeAll(() => {
  generation = createRunWriterGeneration("one");
  const separator = generation.indexOf(":");
  identity = JSON.parse(Buffer.from(generation.slice(separator + 1), "base64url").toString("utf8"));
});

// @feature docs/feature/run/architecture/lifecycle.md#崩溃与-recovery
test("a stored writer identity gives no way to check a guessed host name", () => {
  const { machineId, hostnameDigest } = identity;
  expect(hostnameDigest).toMatch(/^[0-9a-f]{64}$/u);
  expect(hostnameDigest).not.toBe(sha256(hostname()));
  // The digest takes in the machine identity, so that must not be stored beside it as it is.
  expect(machineId).toMatch(/^[0-9a-f]{64}$/u);
  if (process.platform === "linux") expect(machineId).not.toBe(readFileSync("/etc/machine-id", "utf8").trim());
});

// @feature docs/feature/run/architecture/lifecycle.md#崩溃与-recovery
test("a stored writer identity is still recognized on its own machine", () => {
  expect(observeRunWriterTermination(generation)).toEqual({ state: "active" });
});
