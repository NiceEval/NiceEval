// Reading helpers shared by the checks of Eval source.
import { syntaxNode, type SyntaxNode } from "../source-normalization.ts";

export const EXPRESSION_WRAPPERS = new Set([
  "ParenthesizedExpression",
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSInstantiationExpression",
  "TSTypeAssertion",
  "ChainExpression",
]);
/** Fields that hold only types. */
export const TYPE_FIELDS = new Set([
  "typeAnnotation",
  "returnType",
  "typeParameters",
  "typeArguments",
  "superTypeArguments",
  "implements",
]);
export const TYPE_STATEMENTS = new Set(["TSInterfaceDeclaration", "TSTypeAliasDeclaration", "TSDeclareFunction"]);
export const nodes = (value: unknown): SyntaxNode[] => (Array.isArray(value) ? value.filter(syntaxNode) : []);
export const node = (value: unknown): SyntaxNode | undefined => (syntaxNode(value) ? value : undefined);
export const isFunction = (value: SyntaxNode): boolean =>
  value.type === "FunctionDeclaration" ||
  value.type === "FunctionExpression" ||
  value.type === "ArrowFunctionExpression";

export function bare(value: unknown): SyntaxNode | undefined {
  let current = node(value);
  while (current !== undefined && EXPRESSION_WRAPPERS.has(current.type)) current = node(current.expression);
  return current;
}
export const identifier = (value: unknown): string | undefined => {
  const current = bare(value);
  return current?.type === "Identifier" ? String(current.name) : undefined;
};
export function text(value: unknown): string | undefined {
  const current = bare(value);
  if (current?.type === "Literal" && typeof current.value === "string") return current.value;
  if (current?.type !== "TemplateLiteral" || nodes(current.expressions).length > 0) return undefined;
  const cooked = (nodes(current.quasis)[0]?.value as { cooked?: unknown } | undefined)?.cooked;
  return typeof cooked === "string" ? cooked : undefined;
}
export function patternNames(value: unknown): SyntaxNode[] {
  const current = node(value);
  switch (current?.type) {
    case "Identifier":
      return [current];
    case "AssignmentPattern":
      return patternNames(current.left);
    case "RestElement":
      return patternNames(current.argument);
    case "Property":
      return patternNames(current.value);
    case "ObjectPattern":
      return nodes(current.properties).flatMap(patternNames);
    case "ArrayPattern":
      return nodes(current.elements).flatMap(patternNames);
    default:
      return [];
  }
}
