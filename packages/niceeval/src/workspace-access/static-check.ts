import ts from "typescript";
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
  node: ts.Expression,
): { readonly known: true; readonly value: unknown } | { readonly known: false } {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return { known: true, value: node.text };
  }
  if (ts.isNumericLiteral(node)) {
    return { known: true, value: Number(node.text) };
  }
  if (node.kind === ts.SyntaxKind.TrueKeyword) return { known: true, value: true };
  if (node.kind === ts.SyntaxKind.FalseKeyword) return { known: true, value: false };
  if (node.kind === ts.SyntaxKind.NullKeyword) return { known: true, value: null };
  if (ts.isIdentifier(node) && node.text === "undefined") return { known: true, value: undefined };
  if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isParenthesizedExpression(node)) {
    return tryEvalStaticLiteral(node.expression);
  }
  if (ts.isArrayLiteralExpression(node)) {
    const items: unknown[] = [];
    for (const el of node.elements) {
      if (ts.isSpreadElement(el)) return { known: false };
      const parsed = tryEvalStaticLiteral(el);
      if (!parsed.known) return { known: false };
      items.push(parsed.value);
    }
    return { known: true, value: items };
  }
  if (ts.isObjectLiteralExpression(node)) {
    const obj: Record<string, unknown> = {};
    for (const prop of node.properties) {
      if (!ts.isPropertyAssignment(prop)) return { known: false };
      const key =
        ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) || ts.isNumericLiteral(prop.name)
          ? prop.name.text
          : undefined;
      if (key === undefined) return { known: false };
      const parsed = tryEvalStaticLiteral(prop.initializer);
      if (!parsed.known) return { known: false };
      obj[key] = parsed.value;
    }
    return { known: true, value: obj };
  }
  return { known: false };
}

/**
 * Inspects an Eval source file before any Sandbox or Agent is created:
 * - rejects calls to `*.sandbox.accessedWorkspace(...)` / `didNotAccessWorkspace(...)` when `workspaceAccess` is omitted;
 * - validates statically known match literal arguments early in `niceeval check`.
 */
export function inspectEvalSourceWorkspaceAccess(input: {
  readonly file: string;
  readonly sourceText: string;
  readonly hasWorkspaceAccessDeclaration: boolean;
}): readonly WorkspaceAccessStaticIssue[] {
  const sf = ts.createSourceFile(input.file, input.sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const issues: WorkspaceAccessStaticIssue[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const methodName = node.expression.name.text;
      if (
        (methodName === "accessedWorkspace" || methodName === "didNotAccessWorkspace") &&
        ts.isPropertyAccessExpression(node.expression.expression) &&
        node.expression.expression.name.text === "sandbox"
      ) {
        const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
        const line = pos.line + 1;
        const column = pos.character + 1;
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
        const firstArg = node.arguments[0];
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
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return issues;
}
