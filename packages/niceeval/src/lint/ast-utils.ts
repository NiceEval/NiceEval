// @concord-file
// @concord-implements docs/feature/lint/architecture.md

import { sep } from "node:path";
import {
  parseSource,
  SourceParseError,
  syntaxNode,
  type SourceComment,
  type SyntaxNode,
} from "../runner/source-normalization.ts";

/**
 * Parses TypeScript/JavaScript source for static lint analysis. Falls back to
 * ESM `.mts` mode when a `.ts` file uses `import.meta` or top-level `await`
 * inside a repository whose `package.json` omits `"type": "module"`.
 */
export function parseLintSource(
  file: string,
  source: string,
): { readonly program: SyntaxNode; readonly comments: readonly SourceComment[] } {
  try {
    return parseSource(file, source);
  } catch (error) {
    if (error instanceof SourceParseError && file.endsWith(".ts") && error.message.includes("ts/commonjs:")) {
      return parseSource(`${file.slice(0, -3)}.mts`, source);
    }
    throw error;
  }
}

export interface FluentChainLink {
  readonly method: string;
  readonly call: SyntaxNode;
  readonly receiver: SyntaxNode | undefined;
}

export function toPosix(path: string): string {
  return path.split(sep).join("/");
}

export function nodesOf(value: unknown): SyntaxNode[] {
  return Array.isArray(value) ? value.filter(syntaxNode) : [];
}

export function unwrap(raw: unknown, unwrapChain = true): SyntaxNode | undefined {
  let current = syntaxNode(raw) ? raw : undefined;
  while (current !== undefined) {
    if (
      current.type === "ParenthesizedExpression" ||
      current.type === "TSAsExpression" ||
      current.type === "TSSatisfiesExpression" ||
      current.type === "TSNonNullExpression" ||
      (unwrapChain && current.type === "ChainExpression")
    ) {
      current = syntaxNode(current.expression) ? current.expression : undefined;
      continue;
    }
    return current;
  }
  return undefined;
}

export function identifierName(raw: unknown): string | undefined {
  const node = unwrap(raw);
  return node?.type === "Identifier" && typeof node.name === "string" ? node.name : undefined;
}

export function memberProperty(node: SyntaxNode): string | undefined {
  if (node.type !== "MemberExpression") return undefined;
  if (node.computed === true) {
    return staticString(node.property);
  }
  return identifierName(node.property);
}

export function uncomputedMemberProperty(node: SyntaxNode): string | undefined {
  if (node.type !== "MemberExpression" || node.computed === true) return undefined;
  return identifierName(node.property);
}

export function propertyKeyName(prop: SyntaxNode): string | undefined {
  if (prop.type !== "Property" || prop.computed === true) return undefined;
  const key = prop.key;
  if (!syntaxNode(key)) return undefined;
  if (key.type === "Identifier" && typeof key.name === "string") return key.name;
  if (key.type === "Literal" && typeof key.value === "string") return key.value;
  return undefined;
}

export function objectProperty(obj: SyntaxNode, name: string): SyntaxNode | undefined {
  if (obj.type !== "ObjectExpression") return undefined;
  for (const prop of nodesOf(obj.properties)) {
    if (propertyKeyName(prop) === name) return prop;
  }
  return undefined;
}

export function staticString(raw: unknown): string | undefined {
  const node = unwrap(raw);
  if (node === undefined) return undefined;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type === "TemplateLiteral") {
    const expressions = nodesOf(node.expressions);
    const quasis = nodesOf(node.quasis);
    if (expressions.length === 0 && quasis.length === 1) {
      const value = quasis[0]?.value;
      if (typeof value === "object" && value !== null && "cooked" in value && typeof value.cooked === "string") {
        return value.cooked;
      }
    }
  }
  if (node.type === "BinaryExpression" && node.operator === "+") {
    const left = staticString(node.left);
    const right = staticString(node.right);
    if (left !== undefined && right !== undefined) return left + right;
  }
  return undefined;
}

/**
 * Extracts static text from string literals, concatenated strings, or
 * TemplateLiterals (joining all cooked quasis when expressions are present).
 */
export function staticOrTemplateText(raw: unknown): string | undefined {
  const exact = staticString(raw);
  if (exact !== undefined) return exact;
  const node = unwrap(raw);
  if (node === undefined) return undefined;
  if (node.type === "TemplateLiteral") {
    const parts: string[] = [];
    for (const quasi of nodesOf(node.quasis)) {
      const value = quasi.value;
      if (typeof value === "object" && value !== null && "cooked" in value && typeof value.cooked === "string") {
        parts.push(value.cooked);
      }
    }
    return parts.join(" ");
  }
  if (node.type === "BinaryExpression" && node.operator === "+") {
    const left = staticOrTemplateText(node.left);
    const right = staticOrTemplateText(node.right);
    if (left !== undefined || right !== undefined) {
      return `${left ?? ""} ${right ?? ""}`.trim();
    }
  }
  return undefined;
}

export function staticStringHead(raw: unknown): string | undefined {
  const exact = staticString(raw);
  if (exact !== undefined) return exact;
  const node = unwrap(raw);
  if (node?.type === "TemplateLiteral") {
    const first = nodesOf(node.quasis)[0];
    const value = first?.value;
    if (typeof value === "object" && value !== null && "cooked" in value && typeof value.cooked === "string") {
      return value.cooked;
    }
  }
  return undefined;
}

/**
 * Evaluates simple static numeric literals and arithmetic expressions such as
 * `21 * 60_000` or `10 * 60 * 1000`, optionally resolving top-level const bindings.
 */
export function staticNumber(
  raw: unknown,
  bindings?: ReadonlyMap<string, SyntaxNode>,
  seen?: ReadonlySet<string>,
): number | undefined {
  const node = unwrap(raw);
  if (node === undefined) return undefined;
  if (node.type === "Literal" && typeof node.value === "number" && Number.isFinite(node.value)) {
    return node.value;
  }
  if (node.type === "Identifier" && typeof node.name === "string" && bindings !== undefined) {
    if (seen?.has(node.name)) return undefined;
    const init = bindings.get(node.name);
    if (init === undefined) return undefined;
    const nextSeen = new Set(seen);
    nextSeen.add(node.name);
    return staticNumber(init, bindings, nextSeen);
  }
  if (node.type === "UnaryExpression" && (node.operator === "-" || node.operator === "+")) {
    const value = staticNumber(node.argument, bindings, seen);
    if (value === undefined) return undefined;
    return node.operator === "-" ? -value : value;
  }
  if (node.type === "BinaryExpression") {
    const left = staticNumber(node.left, bindings, seen);
    const right = staticNumber(node.right, bindings, seen);
    if (left === undefined || right === undefined) return undefined;
    if (node.operator === "*") return left * right;
    if (node.operator === "+") return left + right;
    if (node.operator === "-") return left - right;
    if (node.operator === "/" && right !== 0) return left / right;
  }
  return undefined;
}

export function callArguments(node: SyntaxNode): SyntaxNode[] {
  return nodesOf(node.arguments);
}

/**
 * Unwinds a fluent method call chain `root.a().b().c()` from root-most call
 * to outer-most call.
 */
export function fluentMethodChain(callNode: SyntaxNode): readonly FluentChainLink[] {
  const links: FluentChainLink[] = [];
  let current: SyntaxNode | undefined = callNode;
  while (current !== undefined && current.type === "CallExpression") {
    const callee = unwrap(current.callee);
    if (callee === undefined || callee.type !== "MemberExpression") break;
    const method = uncomputedMemberProperty(callee);
    if (method === undefined) break;
    const receiver = unwrap(callee.object);
    links.push({ method, call: current, receiver });
    current = receiver?.type === "CallExpression" ? receiver : undefined;
  }
  links.reverse();
  return links;
}

export function calleeName(callNode: SyntaxNode): string | undefined {
  const callee = unwrap(callNode.callee);
  if (callee === undefined) return undefined;
  if (callee.type === "Identifier" && typeof callee.name === "string") return callee.name;
  if (callee.type === "MemberExpression") return uncomputedMemberProperty(callee);
  return undefined;
}

export function collectTopLevelConsts(program: SyntaxNode): Map<string, SyntaxNode> {
  const bindings = new Map<string, SyntaxNode>();
  for (const stmt of nodesOf(program.body)) {
    const decl = stmt.type === "ExportNamedDeclaration" && syntaxNode(stmt.declaration) ? stmt.declaration : stmt;
    if (decl.type === "VariableDeclaration" && decl.kind === "const") {
      for (const item of nodesOf(decl.declarations)) {
        const name = identifierName(item.id);
        const init = unwrap(item.init);
        if (name !== undefined && init !== undefined) {
          bindings.set(name, init);
        }
      }
    }
  }
  return bindings;
}

export function hasDefaultExport(program: SyntaxNode): boolean {
  for (const stmt of nodesOf(program.body)) {
    if (stmt.type === "ExportDefaultDeclaration") return true;
    if (stmt.type === "ExportNamedDeclaration") {
      for (const spec of nodesOf(stmt.specifiers)) {
        const exported = spec.exported;
        if (
          syntaxNode(exported) &&
          ((exported.type === "Identifier" && exported.name === "default") ||
            (exported.type === "Literal" && exported.value === "default"))
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

export function defaultExportNode(program: SyntaxNode): SyntaxNode | undefined {
  return nodesOf(program.body).find((stmt) => stmt.type === "ExportDefaultDeclaration");
}

export interface ImportedBinding {
  readonly local: string;
  readonly source: string;
  readonly imported: string | undefined;
  readonly kind: "named" | "default" | "namespace";
}

export function collectImports(program: SyntaxNode): Map<string, ImportedBinding> {
  const imports = new Map<string, ImportedBinding>();
  for (const stmt of nodesOf(program.body)) {
    if (stmt.type !== "ImportDeclaration" || stmt.importKind === "type") continue;
    const source = staticString(stmt.source);
    if (source === undefined) continue;
    for (const spec of nodesOf(stmt.specifiers)) {
      if (spec.importKind === "type") continue;
      const local = identifierName(spec.local);
      if (local === undefined) continue;
      if (spec.type === "ImportSpecifier") {
        const imported = identifierName(spec.imported) ?? staticString(spec.imported) ?? local;
        imports.set(local, { local, source, imported, kind: "named" });
      } else if (spec.type === "ImportDefaultSpecifier") {
        imports.set(local, { local, source, imported: "default", kind: "default" });
      } else if (spec.type === "ImportNamespaceSpecifier") {
        imports.set(local, { local, source, imported: undefined, kind: "namespace" });
      }
    }
  }
  return imports;
}

export function collectBindingNames(raw: unknown, out: Set<string>): void {
  const node = unwrap(raw);
  if (node === undefined) return;
  if (node.type === "Identifier" && typeof node.name === "string") {
    out.add(node.name);
    return;
  }
  if (node.type === "AssignmentPattern") {
    collectBindingNames(node.left, out);
    return;
  }
  if (node.type === "RestElement") {
    collectBindingNames(node.argument, out);
    return;
  }
  if (node.type === "ArrayPattern") {
    for (const el of nodesOf(node.elements)) collectBindingNames(el, out);
    return;
  }
  if (node.type === "ObjectPattern") {
    for (const prop of nodesOf(node.properties)) {
      if (prop.type === "RestElement") {
        collectBindingNames(prop.argument, out);
      } else if (prop.type === "Property") {
        collectBindingNames(prop.value, out);
      }
    }
    return;
  }
  if (node.type === "VariableDeclaration") {
    for (const decl of nodesOf(node.declarations)) {
      collectBindingNames(decl.id, out);
    }
  }
}
