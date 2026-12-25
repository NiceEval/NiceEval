// rerun: pnpm e2e test --repo cli -- --run test/sandbox-project-preflight.test.ts

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "vitest";
import { cliE2E } from "./context.ts";
// @feature docs/feature/sandbox/README.md

test("Sandbox 缓存维护不加载项目配置，命令路由先完成用法检查", async () => {
  await cliE2E.case("sandbox-cache-without-project-preflight", async ({ commands: { niceeval }, paths }) => {
    await mkdir(join(paths.projectRoot, ".niceeval"));
    await writeFile(
      join(paths.projectRoot, "niceeval.config.ts"),
      'throw new Error("sandbox config must stay unloaded");\nexport default {};\n',
      "utf8",
    );
    await mkdir(join(paths.projectRoot, ".env"));
    const env = { NICEEVAL_HOME: join(paths.projectRoot, "maintenance-home") };

    for (const argv of [
      ["sandbox", "cache", "ls", "--json"],
      ["--json", "sandbox", "cache", "ls"],
    ]) {
      const receipt = await niceeval.run(argv, { env });
      expect(receipt.exitCode, receipt.diagnostic()).toBe(0);
      expect(JSON.parse(receipt.stdout)).toMatchObject({ kind: "sandbox.cache.inventory", entries: [] });
      expect(receipt.stderr).toBe("");
    }

    const duration = await niceeval.run(["sandbox", "cache", "prune", "--older-than", "invalid"], { env });
    expect(duration.exitCode, duration.diagnostic()).toBe(2);
    expect(duration.stdout).toBe("");
    expect(duration.stderr).toContain("--older-than requires a positive duration");
    expect(duration.stderr).not.toContain("Internal defect");
  });

  await cliE2E.case("contribution-routing-before-project-preflight", async ({ commands: { niceeval }, paths }) => {
    await writeFile(
      join(paths.projectRoot, "niceeval.config.ts"),
      'throw new Error("contribution routing must stay before project preflight");\nexport default {};\n',
      "utf8",
    );
    await mkdir(join(paths.projectRoot, ".env"));

    const helpCases = [
      { argv: ["--help", "sandbox", "cache", "ls"], expected: "niceeval —" },
      { argv: ["sandbox", "cache", "--help"], expected: "niceeval sandbox cache —" },
      { argv: ["docker", "--help"], expected: "niceeval docker —" },
      { argv: ["exp", "--help"], expected: "niceeval exp" },
      { argv: ["show", "--help"], expected: "niceeval show" },
      { argv: ["run", "--help"], expected: "niceeval run" },
      { argv: ["init", "--help"], expected: "niceeval init —" },
    ] as const;

    for (const { argv, expected } of helpCases) {
      const receipt = await niceeval.run(argv);
      expect(receipt.exitCode, receipt.diagnostic()).toBe(0);
      expect(receipt.stdout).toContain(expected);
      expect(receipt.stderr).not.toMatch(/ProjectCredentialsError|EISDIR|read-dotenv/);
      expect(receipt.stderr).not.toContain("contribution routing must stay before project preflight");
    }

    const rejectedCases = [
      { argv: ["docker", "cache", "inventory", "--record", ".niceeval/record"], option: "--record" },
      { argv: ["sandbox", "cache", "ls", "--domain", "docker-owned"], option: "--domain" },
    ] as const;

    for (const { argv, option } of rejectedCases) {
      const receipt = await niceeval.run(argv);
      expect(receipt.exitCode, receipt.diagnostic()).not.toBe(0);
      expect(receipt.stdout).toBe("");
      expect(receipt.stderr).toContain(`Unknown option '${option}'`);
      expect(receipt.stderr).not.toMatch(/ProjectCredentialsError|EISDIR|read-dotenv/);
      expect(receipt.stderr).not.toContain("contribution routing must stay before project preflight");
    }
  });
});
