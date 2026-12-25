import { extname } from "node:path";
import {
  parseSource,
  sourcePosition,
  syntaxNode,
  walkSyntax,
  type SyntaxNode,
} from "../runner/source-normalization.ts";
import { validateWorkspaceAccessMatch } from "./validation.ts";

export interface WorkspaceAccessStaticIssue {
  readonly code: "workspace-access.declaration-missing" | "workspace-access.selector-invalid";
  readonly method: "accessedWorkspace" | "didNotAccessWorkspace";
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly summary: string;
}

function tryEvalStaticLiteral(
  raw: unknown,
): { readonly known: true; readonly value: unknown } | { readonly known: false } {
  if (!syntaxNode(raw)) return { known: false };
  const node: SyntaxNode = raw;

  if (
    node.type === "ParenthesizedExpression" ||
    node.type === "TSAsExpression" ||
    node.type === "TSSatisfiesExpression" ||
    node.type === "TSNonNullExpression"
  ) {
    return tryEvalStaticLiteral(node.expression);
  }
  if (node.type === "Literal") {
    if (node.regex !== undefined || node.bigint !== undefined) return { known: false };
    return { known: true, value: node.value };
  }
  if (node.type === "TemplateLiteral") {
    const expressions = Array.isArray(node.expressions) ? node.expressions : [];
    const quasis = Array.isArray(node.quasis) ? node.quasis : [];
    if (expressions.length === 0 && quasis.length === 1) {
      const first = quasis[0];
      const cooked =
        first !== null &&
        typeof first === "object" &&
        "value" in first &&
        first.value !== null &&
        typeof first.value === "object" &&
        "cooked" in first.value
          ? (first.value as { cooked?: unknown }).cooked
          : undefined;
      if (typeof cooked === "string") return { known: true, value: cooked };
    }
    return { known: false };
  }
  if (node.type === "Identifier" && node.name === "undefined") {
    return { known: true, value: undefined };
  }
  if (node.type === "UnaryExpression" && node.prefix === true) {
    const arg = tryEvalStaticLiteral(node.argument);
    if (!arg.known) return { known: false };
    if (node.operator === "-" && typeof arg.value === "number") return { known: true, value: -arg.value };
    if (node.operator === "+" && typeof arg.value === "number") return { known: true, value: +arg.value };
    if (node.operator === "!" && typeof arg.value === "boolean") return { known: true, value: !arg.value };
    return { known: false };
  }
  if (node.type === "ArrayExpression") {
    const elements = Array.isArray(node.elements) ? node.elements : [];
    const items: unknown[] = [];
    for (const el of elements) {
      if (el === null || (syntaxNode(el) && el.type === "SpreadElement")) return { known: false };
      const parsed = tryEvalStaticLiteral(el);
      if (!parsed.known) return { known: false };
      items.push(parsed.value);
    }
    return { known: true, value: items };
  }
  if (node.type === "ObjectExpression") {
    const properties = Array.isArray(node.properties) ? node.properties : [];
    const obj: Record<string, unknown> = {};
    for (const prop of properties) {
      if (!syntaxNode(prop) || prop.type !== "Property" || prop.computed === true || prop.method === true) {
        return { known: false };
      }
      const keyNode = prop.key;
      let key: string | undefined;
      if (syntaxNode(keyNode)) {
        if (keyNode.type === "Identifier" && typeof keyNode.name === "string") {
          key = keyNode.name;
        } else if (
          keyNode.type === "Literal" &&
          (typeof keyNode.value === "string" || typeof keyNode.value === "number")
        ) {
          key = String(keyNode.value);
        }
      }
      if (key === undefined) return { known: false };
      const parsed = tryEvalStaticLiteral(prop.value);
      if (!parsed.known) return { known: false };
      obj[key] = parsed.value;
    }
    return { known: true, value: obj };
  }
  return { known: false };
}

function memberPropertyName(node: SyntaxNode): string | undefined {
  if (node.type !== "MemberExpression" || node.computed === true) return undefined;
  return syntaxNode(node.property) && node.property.type === "Identifier" && typeof node.property.name === "string"
    ? node.property.name
    : undefined;
}

/**
 * Inspects an Eval source file before any Sandbox or Agent is created:
 * - rejects calls to `*.sandbox.accessedWorkspace(...)` / `didNotAccessWorkspace(...)` when `workspaceAccess` is omitted;
 * - validates statically known match literal arguments early in `niceeval exp --dry=check`.
 */
export function inspectEvalSourceWorkspaceAccess(input: {
  readonly file: string;
  readonly sourceText: string;
  readonly hasWorkspaceAccessDeclaration: boolean;
}): readonly WorkspaceAccessStaticIssue[] {
  const parseFilename = extname(input.file) === "" ? `${input.file}.ts` : input.file;
  let program: SyntaxNode;
  try {
    program = parseSource(parseFilename, input.sourceText).program;
  } catch {
    return [];
  }

  const issues: WorkspaceAccessStaticIssue[] = [];

  walkSyntax(program, (node) => {
    if (node.type !== "CallExpression" || !syntaxNode(node.callee)) return;
    const callee = node.callee;
    const methodName = memberPropertyName(callee);
    if (methodName !== "accessedWorkspace" && methodName !== "didNotAccessWorkspace") return;
    if (!syntaxNode(callee.object) || memberPropertyName(callee.object) !== "sandbox") return;

    const { line, column } = sourcePosition(input.sourceText, node.start);
    if (!input.hasWorkspaceAccessDeclaration) {
      issues.push({
        code: "workspace-access.declaration-missing",
        method: methodName,
        file: input.file,
        line,
        column,
        summary: `t.sandbox.${methodName}() requires workspaceAccess: { collection: "required" | "best-effort" } on the Eval definition.`,
      });
    }

    const args = Array.isArray(node.arguments) ? node.arguments : [];
    const firstArg = args[0];
    if (firstArg === undefined) {
      issues.push({
        code: "workspace-access.selector-invalid",
        method: methodName,
        file: input.file,
        line,
        column,
        summary: `t.sandbox.${methodName}() requires a WorkspaceAccessMatch argument.`,
      });
    } else {
      const parsed = tryEvalStaticLiteral(firstArg);
      if (parsed.known) {
        try {
          validateWorkspaceAccessMatch(parsed.value, `t.sandbox.${methodName}()`);
        } catch (error) {
          issues.push({
            code: "workspace-access.selector-invalid",
            method: methodName,
            file: input.file,
            line,
            column,
            summary: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
  });

  return issues;
}
