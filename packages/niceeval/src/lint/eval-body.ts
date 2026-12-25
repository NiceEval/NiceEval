// @concord-file
// @concord-implements docs/feature/lint/architecture.md

import { childNodes, syntaxNode, type SyntaxNode } from "../runner/source-normalization.ts";
import {
  callArguments,
  calleeName,
  identifierName,
  nodesOf,
  objectProperty,
  uncomputedMemberProperty,
  unwrap,
} from "./ast-utils.ts";

/** One `test(t)` written inline in a `defineEval()` or `defineScoreEval()` call. */
export interface InlineEvalTest {
  readonly definition: SyntaxNode;
  readonly test: SyntaxNode;
  /** `undefined` when the parameter is destructured, renamed through a pattern, or absent. */
  readonly contextParam: string | undefined;
}

export type EmitDiagnostic = (offset: number, message: string, suggestion: string) => void;

export function isFunctionNode(node: SyntaxNode): boolean {
  return (
    node.type === "FunctionDeclaration" || node.type === "FunctionExpression" || node.type === "ArrowFunctionExpression"
  );
}

export function collectInlineEvalTests(program: SyntaxNode): readonly InlineEvalTest[] {
  const found: InlineEvalTest[] = [];
  const visit = (node: SyntaxNode): void => {
    if (node.type === "CallExpression") {
      const name = calleeName(node);
      const config = unwrap(callArguments(node)[0]);
      if ((name === "defineEval" || name === "defineScoreEval") && config?.type === "ObjectExpression") {
        const test = unwrap(objectProperty(config, "test")?.value);
        if (test !== undefined && isFunctionNode(test)) {
          found.push({ definition: node, test, contextParam: identifierName(nodesOf(test.params)[0]) });
        }
      }
    }
    for (const child of childNodes(node)) visit(child);
  };
  visit(program);
  return found;
}

/** The name of a method call such as `turn.succeeded()`; computed access has no static name. */
export function calledMethod(node: SyntaxNode): { readonly method: string; readonly receiver: SyntaxNode } | undefined {
  if (node.type !== "CallExpression") return undefined;
  const callee = unwrap(node.callee);
  if (callee?.type !== "MemberExpression") return undefined;
  const method = uncomputedMemberProperty(callee);
  const receiver = unwrap(callee.object);
  return method === undefined || receiver === undefined || !syntaxNode(receiver) ? undefined : { method, receiver };
}
