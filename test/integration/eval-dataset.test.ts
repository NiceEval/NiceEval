import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import fc from "fast-check";
import { expect, test } from "vitest";
import { Effect } from "effect";
import { experimentHost } from "niceeval/experiment/host";
import { createRecordProject } from "./fixtures/record-harness/project.ts";

const ids = fc.uniqueArray(fc.nat(999), { minLength: 1, maxLength: 5 });

// @feature docs/feature/eval/README.md#dataset-fanout
test("array and keyed exports discover one correctly typed Eval per row", async () => {
  const cwd = await createRecordProject("niceeval-datasets-", { held: false });
  try {
    await fc.assert(
      fc.asyncProperty(ids, fc.boolean(), async (rows, useKeys) => {
        const declaration = (define: "defineEval" | "defineScoreEval") => `
          import { ${define} } from "niceeval";
          const rows = await Promise.resolve(${JSON.stringify(rows)});
          const row = () => ${define}({ description: "rows", tags: ["generated"], test() {} });
          export default ${useKeys ? "Object.fromEntries(rows.map((id) => [`row-${id}`, row()]))" : "rows.map(row)"};
        `;
        await Promise.all([
          writeFile(join(cwd, "evals", "pass.eval.ts"), declaration("defineEval")),
          writeFile(join(cwd, "evals", "score.eval.ts"), declaration("defineScoreEval")),
        ]);
        const { evals } = await Effect.runPromise(experimentHost.catalog({ cwd }));
        const observed = evals.filter(({ id }) => /^(pass|score)\//u.test(id));
        const expected = (["pass", "score"] as const).flatMap((evaluationKind) =>
          rows.map((row, index) => ({
            id: `${evaluationKind}/${useKeys ? `row-${row}` : String(index).padStart(4, "0")}`,
            evaluationKind,
            description: "rows",
            tags: ["generated"],
          })),
        );
        expect(observed).toEqual(expected.sort((a, b) => a.id.localeCompare(b.id)));
      }),
      {
        numRuns: 2,
        examples: [
          [[17, 4], true],
          [[4, 17], false],
        ],
      },
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
