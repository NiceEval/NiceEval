import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  checkDocsSnippets,
  extractDocsSnippets,
  loadDocsSnippets,
} from "../../../packages/repo-tools/src/docs/snippet-checker.js";

const ROOT = resolve(import.meta.dirname, "../../..");
const TIMEOUT_MS = 120_000;

function check(code: string) {
  return checkDocsSnippets(ROOT, extractDocsSnippets("page.mdx", `Intro\n\n\`\`\`ts\n${code}\n\`\`\`\n`));
}

describe("documentation snippets", () => {
  it(
    "every example on the site matches the public types",
    () => {
      const findings = checkDocsSnippets(ROOT, loadDocsSnippets(ROOT));
      expect(findings.map(({ page, line, code, message }) => `${page}:${line} TS${code} ${message}`)).toEqual([]);
    },
    TIMEOUT_MS,
  );

  it(
    "reports a removed option or method at its line in the page",
    () => {
      const removedOption = check(
        'import { defineEval } from "niceeval";\nexport default defineEval({\n  async setup() {},\n  async test() {},\n});',
      );
      expect(removedOption).toMatchObject([{ page: "apps/docs-site/page.mdx", line: 6, code: 2353 }]);
      expect(check('t.closeQA("Did it answer?");')).toMatchObject([{ line: 4, code: 2339 }]);
    },
    TIMEOUT_MS,
  );

  it(
    "accepts names, modules and functions that the page leaves to the reader",
    () => {
      expect(
        check('import { includes } from "niceeval/expect";\nimport { app } from "./app.ts";\nt.check(app(input), includes("ok"));'),
      ).toEqual([]);
    },
    TIMEOUT_MS,
  );
});
