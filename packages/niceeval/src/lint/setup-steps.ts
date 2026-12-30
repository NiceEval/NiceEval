// @concord-file
// @concord-implements docs/feature/lint/cli.md#内置规则
// @concord-implements docs/feature/lint/architecture.md

import { walkSyntax, type SyntaxNode } from "../runner/source-normalization.ts";
import {
  callArguments,
  identifierName,
  nodesOf,
  objectProperty,
  staticOrTemplateText,
  staticString,
  uncomputedMemberProperty,
  unwrap,
} from "./ast-utils.ts";
import { calledMethod, isFunctionNode, type EmitDiagnostic } from "./eval-body.ts";

const SHELL_METHODS = new Set(["runShell", "runShellOrThrow"]);

/** Two slow steps in one script already lose the first one's work when the second fails. */
const MINIMUM_SLOW_STEPS = 2;

/**
 * Commands that are slow enough to deserve their own cached step. Checks, file moves and the
 * unpacking that belongs to one download are not listed, so a script that installs one tool stays one step.
 */
const SLOW_STEPS: readonly { readonly name: string; readonly command: RegExp }[] = [
  {
    name: "install system packages",
    command: /^(?:apt-get|apt|yum|dnf|apk|brew)\b(?:\s+-\S+|\s+\S*\$\S+)*\s+(?:install|add)\b/u,
  },
  {
    name: "install packages",
    command: /^(?:npm|pnpm|yarn|bun)\s+(?:-\S+\s+(?:\S+\s+)??)*(?:install|ci|add|i)\b|^yarn(?:\s+--\S+)*$/u,
  },
  { name: "install packages", command: /^(?:uv\s+)?pip3?\s+install\b|^uv\s+sync\b|^python3?\s+-m\s+pip\s+install\b/u },
  { name: "install packages", command: /^(?:cargo|go|gem|bundle|composer|poetry)\s+install\b/u },
  {
    name: "run a remote install script",
    command: /^(?:curl|wget)\b[^|]*\|\s*(?:\w+=\S+\s+)*(?:sudo\s+)?(?:ba|z)?sh\b/u,
  },
  { name: "clone a repository", command: /^git\s+(?:-\S+\s+\S+\s+)*clone\b/u },
  {
    name: "build",
    command:
      /^(?:npm|pnpm|yarn|bun)\s+(?:-\S+\s+(?:\S+\s+)??)*(?:run\s+)?build\b|^(?:cargo|go|docker|docker\s+compose|docker\s+buildx)\s+build\b|^make\b/u,
  },
];

const HEREDOC = /<<-?\s*(["']?)([A-Za-z_]\w*)\1/gu;

/** Drops heredoc bodies and comments, joins continued lines, and blanks quoted text so its contents never read as commands. */
function commandLines(script: string): readonly string[] {
  const kept: string[] = [];
  const pending: string[] = [];
  for (const line of script.replace(/\\\r?\n/gu, " ").split(/\r?\n/u)) {
    if (pending.length > 0) {
      if (line.trim() === pending[0]) pending.shift();
      continue;
    }
    for (const match of line.matchAll(HEREDOC)) pending.push(match[2]!);
    kept.push(line);
  }
  return kept
    .join("\n")
    .replace(/'[^']*'|"(?:\\.|[^"\\])*"/gu, '""')
    .split("\n")
    .map((line) => line.replace(/(?:^|\s)#.*$/u, ""));
}

function slowStep(command: string): string | undefined {
  const bare = command
    .trim()
    .replace(/^(?:(?:if|then|else|elif|do|while|until|!|\{|\()\s*)+/u, "")
    .replace(/^(?:sudo\s+(?:-\S+\s+)*|env\s+|time\s+|[A-Za-z_]\w*=\S*\s+)+/u, "");
  return SLOW_STEPS.find((step) => step.command.test(bare))?.name;
}

/** Slow steps in source order. `a || b` runs one of the two, and system packages count once across package managers. */
export function slowSetupSteps(script: string): readonly string[] {
  const steps: string[] = [];
  for (const line of commandLines(script)) {
    for (const sequence of line.split(/&&|;/u)) {
      const name = sequence
        .split("||")
        .map(slowStep)
        .find((step) => step !== undefined);
      if (name === undefined || (name === "install system packages" && steps.includes(name))) continue;
      steps.push(name);
    }
  }
  return steps;
}

function scriptText(raw: unknown, bindings: ReadonlyMap<string, SyntaxNode>): string | undefined {
  let node = unwrap(raw);
  if (node?.type === "Identifier" && typeof node.name === "string") node = bindings.get(node.name);
  if (node?.type === "ObjectExpression") return scriptText(objectProperty(node, "command")?.value, bindings);
  if (node?.type === "CallExpression") {
    const called = calledMethod(node);
    if (called?.method !== "join" || called.receiver.type !== "ArrayExpression") return undefined;
    const separator = staticString(callArguments(node)[0]) ?? ",";
    return nodesOf(called.receiver.elements)
      .map((element) => staticOrTemplateText(element) ?? "")
      .join(separator);
  }
  return staticOrTemplateText(node);
}

function importsSandboxShell(program: SyntaxNode): string | undefined {
  for (const statement of nodesOf(program.body)) {
    if (statement.type !== "ImportDeclaration" || staticString(statement.source) !== "niceeval/sandbox") continue;
    for (const specifier of nodesOf(statement.specifiers)) {
      if (identifierName(specifier.imported) === "shell") return identifierName(specifier.local);
    }
  }
  return undefined;
}

/** Reports one preparation script that packs several slow steps, so none of them is cached or reported on its own. */
export function lintSetupSteps(input: {
  readonly program: SyntaxNode;
  readonly topLevelConsts: ReadonlyMap<string, SyntaxNode>;
  readonly emit: EmitDiagnostic;
}): void {
  const report = (call: SyntaxNode): void => {
    const script = scriptText(callArguments(call)[0], input.topLevelConsts);
    if (script === undefined) return;
    const steps = slowSetupSteps(script);
    if (steps.length < MINIMUM_SLOW_STEPS) return;
    input.emit(
      call.start,
      `This setup script runs ${steps.length} slow steps: ${steps.join(", ")}. A change or failure in one repeats them all.`,
      "Give each slow step its own .before(...), in the order they run, so NiceEval can cache each one and name the step that failed.",
    );
  };

  const shellName = importsSandboxShell(input.program);
  const seen = new Set<SyntaxNode>();
  walkSyntax(input.program, (node) => {
    if (node.type !== "CallExpression") return;
    if (shellName !== undefined && identifierName(node.callee) === shellName) {
      report(node);
      return;
    }
    if (calledMethod(node)?.method !== "before") return;
    for (const argument of callArguments(node)) {
      const name = identifierName(argument);
      const body = name === undefined ? argument : input.topLevelConsts.get(name);
      if (body === undefined || !isFunctionNode(body)) continue;
      walkSyntax(body, (inner) => {
        if (inner.type !== "CallExpression" || seen.has(inner)) return;
        const callee = unwrap(inner.callee);
        const method = callee === undefined ? undefined : uncomputedMemberProperty(callee);
        if (method === undefined || !SHELL_METHODS.has(method)) return;
        seen.add(inner);
        report(inner);
      });
    }
  });
}
