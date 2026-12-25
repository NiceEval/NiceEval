// Type-checks the TypeScript code blocks that the documentation site asks readers to copy.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import ts from "typescript";

const SITE = "apps/docs-site";
const LANGUAGES: Readonly<Record<string, string>> = { ts: "ts", typescript: "ts", tsx: "tsx" };

/**
 * A page may continue an earlier block or import the reader's own files, so names and
 * modules that do not resolve say nothing about the public API. TypeScript gives them the
 * type any, which also causes the implicit-any codes below. A top-level return (1108) comes from
 * the body of a function that the page shows without its signature.
 */
const OUTSIDE_THE_SNIPPET = new Set([1108, 2304, 2307, 2552, 2582, 2580, 7006, 7016, 7031, 18004]);

export interface DocsSnippet {
  readonly page: string;
  /** Line of the first code line in the page, starting at 1. */
  readonly line: number;
  readonly extension: string;
  readonly code: string;
}

export interface DocsSnippetFinding {
  readonly page: string;
  readonly line: number;
  readonly code: number;
  readonly message: string;
}

/** Returns the blocks that import from NiceEval or call the test context `t`; other blocks have no checkable API. */
export function extractDocsSnippets(page: string, source: string): readonly DocsSnippet[] {
  const snippets: DocsSnippet[] = [];
  const lines = source.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const open = /^(\s*)(`{3,})(\w+)?/u.exec(lines[index]!);
    if (open === null) continue;
    const indent = open[1]!.length;
    const start = index + 1;
    index = start;
    while (index < lines.length && !lines[index]!.trimStart().startsWith(open[2]!)) index += 1;
    const extension = LANGUAGES[open[3] ?? ""];
    if (extension === undefined) continue;
    const code = lines
      .slice(start, index)
      .map((line) => (line.slice(0, indent).trim() === "" ? line.slice(indent) : line))
      .join("\n");
    if (/\bfrom\s+["']niceeval(?:\/[^"']+)?["']|\bt\.\w/u.test(code))
      snippets.push({ page, line: start + 1, extension, code });
  }
  return snippets;
}

export function loadDocsSnippets(root: string): readonly DocsSnippet[] {
  return readdirSync(join(root, SITE), { recursive: true, encoding: "utf8" })
    .filter((path) => path.endsWith(".mdx") && !path.includes("node_modules"))
    .sort()
    .flatMap((path) => extractDocsSnippets(path, readFileSync(join(root, SITE, path), "utf8")));
}

/** Checks every snippet as its own module against the NiceEval source, without writing files. */
export function checkDocsSnippets(root: string, snippets: readonly DocsSnippet[]): readonly DocsSnippetFinding[] {
  const configPath = join(root, "examples/tsconfig.evals.json");
  const config = ts.getParsedCommandLineOfConfigFile(
    configPath,
    { noEmit: true },
    {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
        throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
      },
    },
  );
  if (config === undefined) throw new Error(`Cannot read ${relative(root, configPath)}`);

  const directory = resolve(root, "examples/.docs-snippets");
  if (existsSync(directory))
    throw new Error(`${relative(root, directory)} must not exist; snippets are checked in memory`);
  const files = new Map(
    snippets.map((snippet, index) => [join(directory, `${index}.${snippet.extension}`), snippet] as const),
  );
  files.set(join(directory, "test-context.ts"), {
    page: "",
    line: 1,
    extension: "ts",
    code: 'import type { ScoreTestContext } from "niceeval";\ndeclare global { const t: ScoreTestContext }',
  });
  const options = { ...config.options, moduleDetection: ts.ModuleDetectionKind.Force };
  const base = ts.createCompilerHost(options);
  const host: ts.CompilerHost = {
    ...base,
    fileExists: (path) => files.has(path) || base.fileExists(path),
    readFile: (path) => files.get(path)?.code ?? base.readFile(path),
    getSourceFile: (path, target, onError, fresh) => {
      const snippet = files.get(path);
      return snippet === undefined
        ? base.getSourceFile(path, target, onError, fresh)
        : ts.createSourceFile(path, snippet.code, target, true);
    },
  };
  const program = ts.createProgram([...files.keys()], options, host);

  const findings: DocsSnippetFinding[] = [];
  for (const [path, snippet] of files) {
    const file = program.getSourceFile(path)!;
    const syntax = program.getSyntacticDiagnostics(file);
    for (const diagnostic of syntax.length > 0 ? syntax : program.getSemanticDiagnostics(file)) {
      if (OUTSIDE_THE_SNIPPET.has(diagnostic.code)) continue;
      findings.push({
        page: `${SITE}/${snippet.page}`,
        line: snippet.line + file.getLineAndCharacterOfPosition(diagnostic.start ?? 0).line,
        code: diagnostic.code,
        message: ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"),
      });
    }
  }
  return findings;
}
