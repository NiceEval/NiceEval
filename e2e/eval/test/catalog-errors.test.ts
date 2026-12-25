import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "vitest";
import { evalE2E } from "./context.ts";

// @feature docs/feature/eval/README.md
test.concurrent("exp list --evals 指出无效 Eval 的文件、原因与修正动作", async () => {
  await evalE2E.case("catalog-errors", async ({ commands: { niceeval }, paths: { projectRoot } }) => {
    await rm(join(projectRoot, "evals"), { recursive: true });
    await mkdir(join(projectRoot, "evals"));
    await writeFile(join(projectRoot, "evals/broken.eval.ts"), "export default 42;\n");
    const result = await niceeval.run(["exp", "list", "--evals"]);
    expect(result.exitCode, result.diagnostic()).toBe(1);
    expect(result.stderr).toContain("discovery.invalid-export");
    expect(result.stderr).toContain("evals/broken.eval.ts");
    expect(result.stderr).toContain("Default-export defineEval()");
  });
});
