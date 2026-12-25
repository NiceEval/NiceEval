// rerun: pnpm e2e test --repo cli -- --run test/cache-inventory.test.ts

import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "vitest";
import {
  decodeDockerCacheInventoryDocument,
  decodeDockerCacheGcPreviewDocument,
  decodeDockerCacheGcOutcomeDocument,
} from "niceeval/sandbox";
import { cliE2E } from "./context.ts";

// @feature docs/feature/sandbox/README.md

test("共享 BuildKit 容量只作为未验证 Provider observation 展示", async () => {
  await cliE2E.case("cache-inventory", {}, async ({ commands: { niceeval }, paths }) => {
    const fakeBin = join(paths.projectRoot, "fixtures/cache-inventory/bin");
    const stateRoot = join(paths.projectRoot, "state");
    const niceevalHome = join(paths.projectRoot, "niceeval-home");
    const rootHelp = await niceeval.run(["--help"]);
    expect(rootHelp.exitCode, rootHelp.diagnostic()).toBe(0);
    expect(rootHelp.stdout).toMatch(/^Maintenance: .*\bdocker\b.*`niceeval <command> --help`/mu);
    expect(rootHelp.stdout).not.toContain("niceeval cache");

    const dockerHelp = await niceeval.run(["docker", "--help"]);
    expect(dockerHelp.exitCode, dockerHelp.diagnostic()).toBe(0);
    expect(dockerHelp.stdout).not.toContain("profile");
    expect(dockerHelp.stdout).toContain("cache");

    const cacheHelp = await niceeval.run(["docker", "cache", "--help"]);
    expect(cacheHelp.exitCode, cacheHelp.diagnostic()).toBe(0);
    expect(cacheHelp.stdout).toContain("docker cache inventory");
    expect(cacheHelp.stdout).toContain("docker cache gc");

    const unknownDocker = await niceeval.run(["docker", "volume", "list"]);
    expect(unknownDocker.exitCode, unknownDocker.diagnostic()).not.toBe(0);
    expect(unknownDocker.stderr).toContain('Unknown Docker command "volume"');

    const removedRoot = await niceeval.run(["cache", "inventory", "--json"]);
    expect(removedRoot.exitCode, removedRoot.diagnostic()).not.toBe(0);
    expect(removedRoot.stderr).toContain('Unknown command "cache"');

    const result = await niceeval.run(["docker", "cache", "inventory", "--json"], {
      env: { PATH: `${fakeBin}:${process.env.PATH ?? ""}`, XDG_STATE_HOME: stateRoot, NICEEVAL_HOME: niceevalHome },
    });

    expect(result.exitCode, result.diagnostic()).toBe(0);
    expect(result.stderr).toBe("");
    const document = decodeDockerCacheInventoryDocument(result.json<unknown>());
    expect(document).not.toHaveProperty("format");
    expect(document).not.toHaveProperty("schemaVersion");
    expect(document.domains).toEqual([
      {
        domainId: expect.any(String),
        providerFamily: "docker",
        backendKind: "docker-images",
        state: "verified-managed",
        entryCount: 0,
        entryKinds: { taskBuild: 0, sandboxBeforeCache: 0 },
      },
    ]);
    expect(document.providerObservations).toEqual([
      {
        scope: "provider",
        providerFamily: "docker",
        backendKind: "buildkit",
        state: "unverified",
        observedAt: expect.any(String),
        totalBytes: 40_300_000_000,
        reclaimableEstimateBytes: 21_500_000_000,
        reason: "shared-builder-unattributed",
      },
    ]);
    expect(result.stdout).not.toContain("evictable");
    expect(result.stdout).not.toContain("planId");

    const human = await niceeval.run(["--", "docker", "cache", "inventory"], {
      env: { PATH: `${fakeBin}:${process.env.PATH ?? ""}`, XDG_STATE_HOME: stateRoot, NICEEVAL_HOME: niceevalHome },
    });
    expect(human.exitCode, human.diagnostic()).toBe(0);
    expect(human.stderr).toBe("");
    expect(human.stdout).toContain("Docker images · managed");
    expect(human.stdout).toContain("BuildKit · unverified shared-builder capacity");
    expect(human.stdout).toContain("NiceEval ownership unknown · not eligible for NiceEval GC");

    const domainId = document.domains[0]!.domainId;
    const detail = await niceeval.run(["docker", "cache", "inventory", "--domain", domainId, "--json"], {
      env: { PATH: `${fakeBin}:${process.env.PATH ?? ""}`, XDG_STATE_HOME: stateRoot, NICEEVAL_HOME: niceevalHome },
    });
    expect(detail.exitCode, detail.diagnostic()).toBe(0);
    expect(decodeDockerCacheInventoryDocument(detail.json<unknown>())).toMatchObject({
      scope: { kind: "domain", domainId },
      entries: [],
      providerObservations: [],
    });

    const preview = await niceeval.run(["docker", "cache", "gc", "--domain", domainId, "--json"], {
      env: { PATH: `${fakeBin}:${process.env.PATH ?? ""}`, XDG_STATE_HOME: stateRoot, NICEEVAL_HOME: niceevalHome },
    });
    expect(preview.exitCode, preview.diagnostic()).toBe(0);
    const previewDocument = decodeDockerCacheGcPreviewDocument(preview.json<unknown>());
    expect(Object.keys(previewDocument).sort()).toEqual(["plan", "summary"]);
    expect(previewDocument.plan.candidates).toEqual([]);

    const apply = await niceeval.run(
      ["docker", "cache", "gc", "--domain", domainId, "--apply", previewDocument.plan.planId, "--json"],
      {
        env: { PATH: `${fakeBin}:${process.env.PATH ?? ""}`, XDG_STATE_HOME: stateRoot, NICEEVAL_HOME: niceevalHome },
      },
    );
    expect(apply.exitCode, apply.diagnostic()).toBe(0);
    const applied = decodeDockerCacheGcOutcomeDocument(apply.json<unknown>());
    expect(applied).toMatchObject({ outcomes: [] });
    expect(applied).not.toHaveProperty("format");
    expect(applied).not.toHaveProperty("schemaVersion");

    for (const [name, prepare, expectedPath] of [
      [
        "catalog",
        async (root: string) => {
          const cache = join(root, "niceeval", "cache", "v2");
          await mkdir(cache, { recursive: true });
          await writeFile(join(cache, "catalog.sqlite"), "legacy catalog bytes");
        },
        "catalog.sqlite",
      ],
      [
        "domains",
        async (root: string) => mkdir(join(root, "niceeval", "cache", "v2", "domains"), { recursive: true }),
        "domains",
      ],
      [
        "registry",
        async (root: string) => {
          const domain = join(root, "niceeval", "cache", "v2", "domains", "legacy-domain");
          await mkdir(domain, { recursive: true });
          await writeFile(join(domain, "registry.sqlite"), "legacy registry bytes");
        },
        "domains",
      ],
    ] as const) {
      const legacyStateRoot = join(paths.projectRoot, `legacy-${name}-state`);
      await prepare(legacyStateRoot);
      const rejected = await niceeval.run(["docker", "cache", "inventory", "--json"], {
        env: {
          PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
          XDG_STATE_HOME: legacyStateRoot,
          NICEEVAL_HOME: join(paths.projectRoot, `legacy-${name}-home`),
        },
      });
      expect(rejected.exitCode, rejected.diagnostic()).not.toBe(0);
      expect(rejected.stderr).toContain("Legacy Docker cache bytes");
      expect(rejected.stderr).toContain(expectedPath);
      expect(existsSync(join(legacyStateRoot, "fake-cache-inventory-volume"))).toBe(false);
    }
  });
});
