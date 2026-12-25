// @concord-file
// @concord-implements docs/feature/replayable-grading/architecture.md#能否重放
//
// Decides whether running an Eval's source again must give the same result. It is an allow list: a syntax node,
// a name or an import that is not listed makes the source open. It does not evaluate anything.
import { isBuiltin } from "node:module";
import { relative, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { EvalModuleProjection, ModuleFact } from "../module-graph.ts";
import { childNodes, sourcePosition, syntaxNode, walkSyntax, type SyntaxNode } from "../source-normalization.ts";
import {
  CALLBACK_MEMBERS,
  FRESH_RESULT_MEMBERS,
  IMMEDIATE_IMPORTS,
  INDEXED_CALLBACK_MEMBERS,
  MUTATING_MEMBERS,
  PURE_GLOBALS,
  PURE_IMPORTS,
  PURE_MEMBERS,
  RUNTIME_MEMBERS,
  LOAD_GLOBALS,
  LOAD_IMPORTS,
  LOAD_MEMBERS,
  LOAD_OBJECTS,
} from "./pure-names.ts";
import { EvalReach, type ReachUnit } from "./reachability.ts";
import {
  bare,
  EXPRESSION_WRAPPERS,
  identifier,
  isFunction,
  node,
  nodes,
  patternNames,
  text,
  TYPE_FIELDS,
  TYPE_STATEMENTS,
} from "./syntax.ts";

/**
 * Sealed with the result of the check that runs during execution; a different number makes the Attempt run again.
 * Increase it whenever a source that this check used to accept would now be rejected, including by a shorter allow list:
 * the old acceptance was wrong. A change that only accepts more, or only rewords a summary, keeps the number.
 */
export const SOURCE_CLOSURE_BEHAVIOR = 2;

export interface SourceClosureIssue {
  readonly code: "source-not-closed" | "state-shared-with-agent";
  readonly summary: string;
  readonly source: { readonly path: string; readonly line: number };
}

const PLAIN_SYNTAX = new Set([
  "ArrayExpression",
  "ArrayPattern",
  "ArrowFunctionExpression",
  "AssignmentExpression",
  "AssignmentPattern",
  "AwaitExpression",
  "BinaryExpression",
  "BlockStatement",
  "BreakStatement",
  "CallExpression",
  "CatchClause",
  "ClassBody",
  "ClassDeclaration",
  "ClassExpression",
  "ConditionalExpression",
  "ContinueStatement",
  "DoWhileStatement",
  "EmptyStatement",
  "ExportAllDeclaration",
  "ExportDefaultDeclaration",
  "ExportNamedDeclaration",
  "ExpressionStatement",
  "ForInStatement",
  "ForOfStatement",
  "ForStatement",
  "FunctionDeclaration",
  "FunctionExpression",
  "Identifier",
  "IfStatement",
  "ImportDeclaration",
  "LabeledStatement",
  "Literal",
  "LogicalExpression",
  "MemberExpression",
  "MethodDefinition",
  "NewExpression",
  "ObjectExpression",
  "ObjectPattern",
  "PrivateIdentifier",
  "Program",
  "Property",
  "PropertyDefinition",
  "RestElement",
  "ReturnStatement",
  "SequenceExpression",
  "SpreadElement",
  "Super",
  "SwitchCase",
  "SwitchStatement",
  "TSEnumBody",
  "TSEnumDeclaration",
  "TSEnumMember",
  "TaggedTemplateExpression",
  "TemplateElement",
  "TemplateLiteral",
  "ThisExpression",
  "ThrowStatement",
  "TryStatement",
  "UnaryExpression",
  "UpdateExpression",
  "VariableDeclaration",
  "VariableDeclarator",
  "WhileStatement",
  "YieldExpression",
]);
const NUMERIC_OPERATORS = new Set(["-", "*", "/", "%", "**", "|", "&", "^", "<<", ">>", ">>>"]);
/** Methods the language calls without a visible call. */
const IMPLICIT_METHODS = new Set(["__proto__", "then", "toJSON", "toString", "valueOf"]);
const REASONS: Readonly<Record<string, string>> = {
  Date: "reads the current time",
  Intl: "depends on the host locale",
  Temporal: "reads the current time",
  process: "reads the process",
  performance: "reads the current time",
  crypto: "produces random values",
  fetch: "uses the network",
  console: "writes to the console",
  setTimeout: "depends on timing",
  setInterval: "depends on timing",
  setImmediate: "depends on timing",
  queueMicrotask: "depends on timing",
  WeakRef: "depends on garbage collection",
  FinalizationRegistry: "depends on garbage collection",
  Function: "runs generated code",
  eval: "runs generated code",
  globalThis: "reads global state",
  global: "reads global state",
  Proxy: "hides property access",
  Reflect: "hides property access",
  random: "produces random values",
  constructor: "can run generated code",
  race: "depends on timing",
  any: "depends on timing",
  stack: "reads a stack trace",
};
const HOST_GLOBALS = new Set([...Object.getOwnPropertyNames(globalThis), "require", "module", "exports", "arguments"]);

type FunctionContext = {
  readonly parent: FunctionContext | undefined;
  /** True while the module is being evaluated: the module body and callbacks it calls at once. */
  readonly load: boolean;
  readonly strictClass: boolean;
  /** `this` is an object under construction. */
  readonly constructs: boolean;
};
type Binding = {
  readonly name: string;
  readonly owner: FunctionContext;
  readonly kind: "const" | "let" | "var" | "function" | "class" | "parameter" | "import" | "enum";
  readonly init: SyntaxNode | undefined;
  /** Set for a plain `import`: the module text and the exported name. */
  readonly imported?: { readonly module: string; readonly name: string; readonly local: boolean };
  readonly loopOver?: SyntaxNode;
  /** The numeric second parameter of an array callback. */
  readonly index?: boolean;
  readonly assigned: SyntaxNode[];
};
type Scope = { readonly parent: Scope | undefined; readonly names: Map<string, Binding> };

/** Every engine reads these texts as the same moment. A date without a time is UTC. */
const ZONED_TIME = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2}))?$/u;

/** The content of `Object.freeze({...})` or `Object.freeze([...])`. */
function frozenArgument(value: SyntaxNode): SyntaxNode | undefined {
  const callee = value.type === "CallExpression" ? bare(value.callee) : undefined;
  if (callee?.type !== "MemberExpression" || callee.computed === true) return undefined;
  if (identifier(callee.object) !== "Object" || identifier(callee.property) !== "freeze") return undefined;
  const args = nodes(value.arguments);
  return args.length === 1 ? bare(args[0]) : undefined;
}
const items = (array: SyntaxNode): SyntaxNode[] | undefined => {
  const all = Array.isArray(array.elements) ? array.elements : [];
  const found = nodes(all).filter((item) => item.type !== "SpreadElement");
  return found.length === all.length ? found : undefined;
};
/** Undefined when the object has a method, an accessor, a spread, or a name that is computed or special. */
const plainValues = (object: SyntaxNode): SyntaxNode[] | undefined => {
  const all = nodes(object.properties);
  const plain = all.filter((property) => {
    const name = identifier(property.key) ?? text(property.key) ?? "";
    const value = bare(property.value);
    if (property.type !== "Property" || property.kind !== "init" || property.computed === true) return false;
    return value !== undefined && !isFunction(value) && !IMPLICIT_METHODS.has(name);
  });
  return plain.length === all.length ? plain.map((property) => property.value as SyntaxNode) : undefined;
};
/** An array or object literal, frozen or not, that holds only such literals and primitive values. */
function literalData(value: unknown): SyntaxNode | undefined {
  const outer = bare(value);
  const current = outer && (frozenArgument(outer) ?? outer);
  const isData = (part: SyntaxNode): boolean => isFrozen(part) || literalData(part) !== undefined;
  if (current?.type === "ArrayExpression") return items(current)?.every(isData) === true ? current : undefined;
  if (current?.type === "ObjectExpression") return plainValues(current)?.every(isData) === true ? current : undefined;
  return undefined;
}

/** What the author can write instead. The first match counts. */
const SANDBOX_CODE = /defineSandboxCommand|secretEnvFile/u;
const ADVICE: readonly (readonly [RegExp, string])[] = [
  [SANDBOX_CODE, "use shell() or command(), whose content NiceEval can compare"],
  [/Date\.parse/u, 'give it a literal with its zone such as "2026-01-01T00:00:00Z", or compare the text'],
  [/current time/u, 'use t.elapsedMs, or a time with its zone such as Date.parse("2026-01-01T00:00:00Z")'],
  [/random values/u, "use a fixed value, or set one in the Experiment's flags and read t.flags"],
  [/reads the process|imports (?:\w+ from )?node:(?:os|process)/u, "set it in the Experiment's flags and read t.flags"],
  [/uses the network/u, "run the request in the Sandbox with t.sandbox.runCommand"],
  [/host locale/u, "compare with < and >, or format the text without the locale"],
  [/node:fs/u, "load the file with loadText or loadJson from niceeval/loaders"],
  [/project is stored/u, 'give new URL("./file", import.meta.url) directly to a loader or an upload'],
  [/name is computed/u, "read from a const object literal, or use a Map"],
  [/project code while the module loads/u, "call it inside test(t)"],
  [/keeps an? |position of a regular/u, "create it inside test(t)"],
  [/outlives? one Attempt/u, "create the value inside test(t)"],
  [/holds state that/u, "wrap every array and object of the constant in Object.freeze(...), or build it in a function"],
  [/depends on timing/u, "wait for the Agent or a Sandbox command instead"],
  [/^(?:imports|exports|loads) /u, "write the needed function in the project, or run it in the Sandbox"],
];
const ANY_ADVICE = "run it in the Sandbox, or keep it out of what test(t) uses";
const LOAD_ADVICE = "a field may only read while its module loads, so do this in a Sandbox action or before the run";
function withAdvice(reason: string, onlyLoads = false): string {
  const advice = ADVICE.find(([pattern]) => pattern.test(reason))?.[1] ?? ANY_ADVICE;
  return `${reason}; ${onlyLoads && !SANDBOX_CODE.test(reason) ? LOAD_ADVICE : advice}`;
}

function hasFunction(root: SyntaxNode): boolean {
  let found = false;
  walkSyntax(root, (current) => {
    if (isFunction(current)) found = true;
  });
  return found;
}

class ModuleClosure {
  readonly issues: { readonly node: SyntaxNode; readonly summary: string }[] = [];
  usesAssert = false;
  readonly catches: SyntaxNode[] = [];
  private readonly module: FunctionContext = { parent: undefined, load: true, strictClass: false, constructs: false };
  /** Members that this Eval's own objects and classes define, so a call may not reach the built-in one. */
  private readonly ownMembers: ReadonlySet<string>;
  private readonly fact: ModuleFact;
  private readonly localImports: ReadonlyMap<string, ModuleFact>;
  private readonly reach: EvalReach;
  /**
   * True in code that `test(t)` cannot reach. It only computes values while the module loads, and an identity compares
   * them, so it may read the outside world. It may still not change anything.
   */
  private onlyLoads = false;

  constructor(
    fact: ModuleFact,
    ownMembers: ReadonlySet<string>,
    modules: ReadonlyMap<string, ModuleFact>,
    reach: EvalReach,
  ) {
    this.fact = fact;
    this.reach = reach;
    this.ownMembers = ownMembers;
    this.localImports = new Map(
      fact.edges.flatMap((edge) => {
        const target = edge.path === undefined ? undefined : modules.get(edge.path);
        return target === undefined ? [] : [[edge.specifier, target] as const];
      }),
    );
  }

  check(): void {
    const program = this.fact.program;
    if (program === undefined) return;
    for (const edge of this.fact.edges)
      if (this.reach.runsEdge(edge))
        this.reject({ type: "Edge", start: edge.start, end: edge.end }, `loads ${edge.specifier} while it runs`);
    const scope = this.scope(undefined, nodes(program.body), this.module);
    this.hoistVar(program, scope, this.module);
    this.collectAssignments(program);
    this.visitAll(program, program, scope, this.module);
  }

  private reject(at: SyntaxNode, reason: string): void {
    this.issues.push({ node: at, summary: withAdvice(reason, this.onlyLoads) });
  }

  // Scopes

  private define(scope: Scope, name: SyntaxNode, input: Omit<Binding, "name" | "assigned">): void {
    const id = String(name.name);
    const sameValue = input.imported?.module === "node:buffer" && input.imported.name === id;
    if (!sameValue && (HOST_GLOBALS.has(id) || PURE_GLOBALS.has(id))) this.reject(name, `redefines the global ${id}`);
    const previous = scope.names.get(id);
    // Two declarations of one name leave nothing known about its value.
    const init = previous === undefined ? input.init : undefined;
    scope.names.set(id, { ...input, init, name: id, assigned: this.assignmentsTo(id) });
  }

  private scope(parent: Scope | undefined, statements: readonly SyntaxNode[], owner: FunctionContext): Scope {
    const scope: Scope = { parent, names: new Map() };
    for (const outer of statements) {
      const statement =
        outer.type === "ExportNamedDeclaration" || outer.type === "ExportDefaultDeclaration"
          ? (node(outer.declaration) ?? outer)
          : outer;
      if (statement.declare === true) continue;
      if (statement.type === "VariableDeclaration" && statement.kind !== "var")
        this.declareVariables(scope, statement, owner, undefined);
      if (statement.type === "FunctionDeclaration" && syntaxNode(statement.id))
        this.define(scope, statement.id, { owner, kind: "function", init: statement });
      if (statement.type === "ClassDeclaration" && syntaxNode(statement.id))
        this.define(scope, statement.id, { owner, kind: "class", init: undefined });
      if (statement.type === "TSEnumDeclaration" && syntaxNode(statement.id))
        this.define(scope, statement.id, { owner, kind: "enum", init: undefined });
      if (statement.type === "ImportDeclaration" && statement.importKind !== "type") {
        const module = text(statement.source) ?? "";
        for (const specifier of nodes(statement.specifiers)) {
          if (specifier.importKind === "type" || !syntaxNode(specifier.local)) continue;
          const name =
            specifier.type === "ImportNamespaceSpecifier"
              ? "*"
              : specifier.type === "ImportDefaultSpecifier"
                ? "default"
                : (identifier(specifier.imported) ?? text(specifier.imported) ?? "");
          const imported = { module, name, local: this.localImports.has(module) };
          this.define(scope, specifier.local, { owner, kind: "import", init: undefined, imported });
        }
      }
    }
    return scope;
  }

  private declareVariables(
    scope: Scope,
    declaration: SyntaxNode,
    owner: FunctionContext,
    loopOver: SyntaxNode | undefined,
  ): void {
    const kind = declaration.kind;
    if (kind !== "const" && kind !== "let" && kind !== "var") {
      this.reject(declaration, `uses ${String(kind)} declarations`);
      return;
    }
    if (declaration.declare === true) return;
    for (const declarator of nodes(declaration.declarations)) {
      const plain = node(declarator.id)?.type === "Identifier";
      for (const name of patternNames(declarator.id))
        this.define(scope, name, {
          owner,
          kind,
          init: plain && kind !== "var" ? node(declarator.init) : undefined,
          ...(plain && loopOver !== undefined ? { loopOver } : {}),
        });
    }
  }

  /** `var` belongs to the enclosing function whatever block it is written in. */
  private hoistVar(root: SyntaxNode, scope: Scope, owner: FunctionContext): void {
    const scan = (current: SyntaxNode): void => {
      if (current !== root && (isFunction(current) || current.type.startsWith("Class"))) return;
      if (current.type === "VariableDeclaration" && current.kind === "var")
        this.declareVariables(scope, current, owner, undefined);
      childNodes(current).forEach(scan);
    };
    scan(root);
  }

  private readonly assignments = new Map<string, SyntaxNode[]>();
  private assignmentsTo(name: string): SyntaxNode[] {
    const found = this.assignments.get(name) ?? [];
    this.assignments.set(name, found);
    return found;
  }
  /** Assignments are matched by name across the module, which can only add doubt to a binding. */
  private collectAssignments(program: SyntaxNode): void {
    walkSyntax(program, (current) => {
      const target =
        current.type === "AssignmentExpression"
          ? current.left
          : current.type === "UpdateExpression"
            ? current.argument
            : current.type === "ForOfStatement" || current.type === "ForInStatement"
              ? current.left
              : undefined;
      const bareTarget = bare(target);
      for (const name of patternNames(bareTarget)) this.assignmentsTo(String(name.name)).push(current);
    });
  }

  private lookup(scope: Scope | undefined, name: string): Binding | undefined {
    for (let current = scope; current !== undefined; current = current.parent) {
      const binding = current.names.get(name);
      if (binding !== undefined) return binding;
    }
    return undefined;
  }

  // Traversal

  private visitAll(parent: SyntaxNode, target: SyntaxNode, scope: Scope, context: FunctionContext): void {
    for (const [field, value] of Object.entries(target)) {
      if (TYPE_FIELDS.has(field)) continue;
      for (const child of Array.isArray(value) ? nodes(value) : nodes([value]))
        this.visit(child, parent, scope, context);
    }
  }

  private visit(current: SyntaxNode, parent: SyntaxNode, scope: Scope, context: FunctionContext): void {
    const reach = this.reach.at(current);
    if (reach === "none") return;
    const outer = this.onlyLoads;
    if (reach !== undefined) this.onlyLoads = reach === "load";
    this.visitReached(current, parent, scope, context);
    this.onlyLoads = outer;
  }

  private visitReached(current: SyntaxNode, parent: SyntaxNode, scope: Scope, context: FunctionContext): void {
    if (TYPE_STATEMENTS.has(current.type) || current.declare === true) return;
    if (EXPRESSION_WRAPPERS.has(current.type)) {
      const inner = node(current.expression);
      if (inner !== undefined) this.visit(inner, parent, scope, context);
      return;
    }
    if (current.type === "MetaProperty") return this.metaProperty(current, parent);
    if (!PLAIN_SYNTAX.has(current.type)) {
      this.reject(current, `uses syntax that cannot be checked (${current.type})`);
      return;
    }
    if (nodes(current.decorators).length > 0) this.reject(current, "uses decorators");
    switch (current.type) {
      case "ImportDeclaration":
        return this.imports(current);
      case "ExportAllDeclaration":
      case "ExportNamedDeclaration":
        return this.exports(current, scope, context);
      case "Identifier":
        return this.identifier(current, parent, scope);
      case "ThisExpression":
        // Outside a class, a plain call gives a non-strict function the global object.
        if (!context.strictClass) this.reject(current, "uses this outside a class");
        return;
      case "FunctionDeclaration":
      case "FunctionExpression":
      case "ArrowFunctionExpression":
        return this.function(current, scope, context, { load: false, constructs: false });
      case "ClassDeclaration":
      case "ClassExpression":
        return this.class(current, scope, context);
      case "BlockStatement":
        return this.visitAll(current, current, this.scope(scope, nodes(current.body), context), context);
      case "SwitchStatement": {
        const discriminant = node(current.discriminant);
        if (discriminant !== undefined) this.visit(discriminant, current, scope, context);
        const cases = nodes(current.cases);
        const inner = this.scope(
          scope,
          cases.flatMap((item) => nodes(item.consequent)),
          context,
        );
        for (const item of cases) this.visitAll(item, item, inner, context);
        return;
      }
      case "ForStatement":
      case "ForOfStatement":
      case "ForInStatement":
        return this.loop(current, scope, context);
      case "CatchClause": {
        const inner: Scope = { parent: scope, names: new Map() };
        for (const name of patternNames(current.param))
          this.define(inner, name, { owner: context, kind: "parameter", init: undefined });
        if (syntaxNode(current.param) && !this.onlyLoads) this.catches.push(current);
        return this.visitAll(current, current, inner, context);
      }
      case "MemberExpression":
        return this.member(current, parent, scope, context);
      case "Property":
      case "PropertyDefinition":
      case "MethodDefinition":
        return this.property(current, parent, scope, context);
      case "AssignmentExpression":
        this.assign(current.left, scope, context);
        return this.visitAll(current, current, scope, context);
      case "UpdateExpression":
        this.assign(current.argument, scope, context);
        return this.visitAll(current, current, scope, context);
      case "UnaryExpression":
        if (current.operator === "delete") this.assign(current.argument, scope, context);
        return this.visitAll(current, current, scope, context);
      case "CallExpression":
      case "NewExpression":
        return this.call(current, scope, context);
      case "TaggedTemplateExpression":
        if (context.load && !this.onlyLoads && !this.isMemberOf(current.tag, "String", "raw"))
          this.reject(current, "calls project code while the module loads");
        return this.visitAll(current, current, scope, context);
      case "Literal": {
        // A match moves lastIndex, so the next Attempt would start from another position.
        const flags = (current.regex as { flags?: string } | null | undefined)?.flags ?? "";
        const used = parent.type === "CallExpression" || parent.type === "MemberExpression";
        if (context.load && !this.onlyLoads && !used && /[gy]/u.test(flags))
          this.reject(current, "keeps the position of a regular expression");
        return;
      }
      case "BreakStatement":
      case "ContinueStatement":
        return;
      case "LabeledStatement": {
        const body = node(current.body);
        if (body !== undefined) this.visit(body, current, scope, context);
        return;
      }
      case "TSEnumMember": {
        const value = node(current.initializer);
        if (value !== undefined) this.visit(value, current, scope, context);
        return;
      }
      case "TSEnumDeclaration": {
        const body = node(current.body);
        const members = nodes(body?.members ?? current.members);
        const inner: Scope = { parent: scope, names: new Map() };
        for (const member of members)
          if (node(member.id)?.type === "Identifier")
            this.define(inner, member.id as SyntaxNode, { owner: context, kind: "enum", init: undefined });
        for (const member of members) this.visit(member, current, inner, context);
        return;
      }
      default:
        return this.visitAll(current, current, scope, context);
    }
  }

  private metaProperty(current: SyntaxNode, parent: SyntaxNode): void {
    if (identifier(current.meta) === "new") return;
    if (this.onlyLoads && ["url", "dirname", "filename"].includes(this.memberName(parent) ?? "")) return;
    this.reject(parent, "reads where the project is stored");
  }

  private imports(current: SyntaxNode): void {
    if (current.importKind === "type") return;
    const module = text(current.source) ?? "";
    const specifiers = nodes(current.specifiers).filter((specifier) => specifier.importKind !== "type");
    if (nodes(current.specifiers).length > 0 && specifiers.length === 0) return;
    if (this.localImports.has(module)) return;
    // Loading a package may run anything. Built-in modules and NiceEval matter only where a name of them is used.
    if (!PURE_IMPORTS.has(module) && (specifiers.length === 0 || !isBuiltin(module))) {
      this.reject(current, `imports ${module}`);
      return;
    }
    for (const specifier of specifiers) {
      const reach = this.reach.importReach(specifier);
      if (reach === undefined) continue;
      this.onlyLoads = reach === "load";
      const allowed = this.allowedImports(module) ?? new Set<string>();
      if (module === "node:assert" && reach === "test") this.usesAssert = true;
      const name =
        specifier.type === "ImportSpecifier"
          ? (identifier(specifier.imported) ?? text(specifier.imported) ?? "")
          : // A namespace or default object is checked where a member is read.
            undefined;
      if (name !== undefined && !allowed.has(name)) this.reject(specifier, `imports ${name} from ${module}`);
      if (name === undefined && !module.startsWith("node:")) this.reject(specifier, `imports all of ${module}`);
      else if (name === undefined && this.reach.isPassedOn(specifier))
        this.reject(specifier, `passes on all of ${module}`);
    }
  }

  private allowedImports(module: string): ReadonlySet<string> | undefined {
    const pure = PURE_IMPORTS.get(module);
    const more = this.onlyLoads ? LOAD_IMPORTS.get(module) : undefined;
    return pure !== undefined && more !== undefined ? new Set([...pure, ...more]) : (pure ?? more);
  }

  private exports(current: SyntaxNode, scope: Scope, context: FunctionContext): void {
    if (current.exportKind === "type") return;
    const module = text(current.source);
    if (module !== undefined) {
      if (!this.localImports.has(module)) this.reject(current, `exports ${module}`);
      return;
    }
    const declaration = node(current.declaration);
    if (declaration !== undefined) this.visit(declaration, current, scope, context);
  }

  private identifier(current: SyntaxNode, parent: SyntaxNode, scope: Scope): void {
    const name = String(current.name);
    const binding = this.lookup(scope, name);
    if (binding === undefined) {
      if (this.onlyLoads && this.isHostRead(current, parent)) return;
      if (!PURE_GLOBALS.has(name)) this.reject(current, this.describe(name, `reads the global ${name}`));
      // Its static properties hold the last match of any code in the process.
      else if (name === "RegExp" && !this.isDirectUse(current, parent))
        this.reject(current, "reads the state of the last match");
      return;
    }
    const imported = binding.imported;
    if (imported === undefined || imported.local || !["*", "default"].includes(imported.name)) return;
    // An object holding a whole Node.js module may only be used to name one of its listed functions.
    const callsDefault =
      imported.name === "default" &&
      this.allowedImports(imported.module)?.has("default") === true &&
      parent.type === "CallExpression" &&
      bare(parent.callee) === current;
    if (!callsDefault && !(parent.type === "MemberExpression" && bare(parent.object) === current))
      this.reject(current, `passes on all of ${imported.module}`);
  }

  /** A read of the clock, the environment or the host, but not an object whose other members could change it. */
  private isHostRead(current: SyntaxNode, parent: SyntaxNode): boolean {
    const name = String(current.name);
    if (LOAD_GLOBALS.has(name)) return true;
    return (
      parent.type === "MemberExpression" &&
      bare(parent.object) === current &&
      LOAD_OBJECTS.get(name)?.has(this.memberName(parent) ?? "") === true
    );
  }

  private isDirectUse(current: SyntaxNode, parent: SyntaxNode): boolean {
    return (
      ((parent.type === "CallExpression" || parent.type === "NewExpression") && bare(parent.callee) === current) ||
      (parent.type === "BinaryExpression" && parent.operator === "instanceof" && bare(parent.right) === current) ||
      (parent.type === "MemberExpression" && this.memberName(parent) === "escape")
    );
  }

  private describe(name: string, fallback: string): string {
    return Object.hasOwn(REASONS, name) ? `${REASONS[name]} (${name})` : fallback;
  }

  private function(
    current: SyntaxNode,
    scope: Scope,
    context: FunctionContext,
    options: { readonly load: boolean; readonly constructs: boolean; readonly index?: boolean },
  ): void {
    const inner: FunctionContext = {
      parent: context,
      load: options.load,
      strictClass: context.strictClass,
      constructs: current.type === "ArrowFunctionExpression" ? context.constructs : options.constructs,
    };
    const parameters: Scope = { parent: scope, names: new Map() };
    if (current.type === "FunctionExpression" && syntaxNode(current.id))
      this.define(parameters, current.id, { owner: inner, kind: "function", init: undefined });
    nodes(current.params).forEach((parameter, position) => {
      const plain = parameter.type === "Identifier";
      for (const name of patternNames(parameter))
        this.define(parameters, name, {
          owner: inner,
          kind: "parameter",
          init: undefined,
          ...(plain && options.index === true && position === 1 ? { index: true } : {}),
        });
    });
    for (const parameter of nodes(current.params)) this.visit(parameter, current, parameters, inner);
    const body = node(current.body);
    if (body === undefined) return;
    if (body.type !== "BlockStatement" && body.type !== "FunctionBody") {
      this.visit(body, current, parameters, inner);
      return;
    }
    const statements = this.scope(parameters, nodes(body.body), inner);
    this.hoistVar(body, statements, inner);
    this.visitAll(body, body, statements, inner);
  }

  private class(current: SyntaxNode, scope: Scope, context: FunctionContext): void {
    const inner: Scope = { parent: scope, names: new Map() };
    if (current.type === "ClassExpression" && syntaxNode(current.id))
      this.define(inner, current.id, { owner: context, kind: "class", init: undefined });
    const strict: FunctionContext = { ...context, strictClass: true, constructs: false };
    if (syntaxNode(current.superClass)) this.visit(current.superClass, current, inner, strict);
    for (const member of nodes(node(current.body)?.body)) this.visit(member, current, inner, strict);
  }

  private loop(current: SyntaxNode, scope: Scope, context: FunctionContext): void {
    const inner: Scope = { parent: scope, names: new Map() };
    const head = node(current.type === "ForStatement" ? current.init : current.left);
    if (head?.type === "VariableDeclaration" && head.kind !== "var")
      this.declareVariables(inner, head, context, current.type === "ForOfStatement" ? node(current.right) : undefined);
    else if (head !== undefined && head.type !== "VariableDeclaration" && current.type !== "ForStatement")
      this.assign(head, scope, context);
    this.visitAll(current, current, inner, context);
  }

  // Members

  private memberName(member: SyntaxNode): string | undefined {
    if (member.computed !== true) {
      const property = node(member.property);
      return property?.type === "Identifier" ? String(property.name) : undefined;
    }
    const literal = bare(member.property);
    if (literal?.type === "Literal" && typeof literal.value === "number") return String(literal.value);
    return text(member.property);
  }

  private isMemberOf(value: unknown, object: string, member: string): boolean {
    const current = bare(value);
    return (
      current?.type === "MemberExpression" &&
      identifier(current.object) === object &&
      this.memberName(current) === member
    );
  }

  private name(at: SyntaxNode, name: string): void {
    if (this.onlyLoads && LOAD_MEMBERS.has(name)) return;
    if (RUNTIME_MEMBERS.has(name) && !PURE_MEMBERS.has(name) && !MUTATING_MEMBERS.has(name))
      this.reject(
        at,
        this.describe(name, name.includes("ocale") ? `depends on the host locale (${name})` : `reads ${name}`),
      );
  }

  private member(current: SyntaxNode, parent: SyntaxNode, scope: Scope, context: FunctionContext): void {
    const object = node(current.object);
    if (object !== undefined) this.visit(object, current, scope, context);
    if (node(current.property)?.type === "PrivateIdentifier") return;
    const name = this.memberName(current);
    if (name === undefined) {
      const plain = this.onlyLoads || this.plainData(object, scope) !== undefined;
      if (plain && this.isPlainRead(current, parent)) {
        if (syntaxNode(current.property)) this.visit(current.property, current, scope, context);
        return;
      }
      this.key(current.property, current, scope, context);
      return;
    }
    if (current.computed === true && syntaxNode(current.property))
      this.visit(current.property, current, scope, context);
    this.name(current, name);
    const imported = this.lookup(scope, identifier(object) ?? "")?.imported;
    if (imported !== undefined && !imported.local) {
      const allowed = this.allowedImports(imported.module);
      if (["*", "default"].includes(imported.name) && allowed?.has(name) !== true)
        this.reject(current, `uses ${name} from ${imported.module}`);
    }
    if (!MUTATING_MEMBERS.has(name)) return;
    const assigns = name === "assign" && identifier(object) === "Object";
    const called = parent.type === "CallExpression" && bare(parent.callee) === current;
    const changed = assigns && called ? nodes(parent.arguments)[0] : object;
    this.mutate(current, changed, scope, context, parent);
  }

  /** Members that an assignment, an update or `delete` changes. */
  private readonly targets = new WeakSet<SyntaxNode>();
  /** The value of a property is read, neither called nor changed. */
  private isPlainRead(current: SyntaxNode, parent: SyntaxNode): boolean {
    return !this.targets.has(current) && bare(parent.callee ?? parent.tag) !== current;
  }

  /** A `const` literal of plain data, or a part of it. Its own names and the inherited ones are all harmless to read. */
  private plainData(value: unknown, scope: Scope): SyntaxNode | undefined {
    const current = bare(value);
    if (current?.type === "Identifier") {
      const binding = this.lookup(scope, String(current.name));
      const imported = binding?.imported?.local === true;
      if (binding === undefined || (!imported && (binding.kind !== "const" || binding.loopOver !== undefined))) return;
      const init = imported ? this.reach.constantOf(this.fact.path, binding.name) : bare(binding.init);
      return literalData(init);
    }
    if (current?.type !== "MemberExpression") return undefined;
    const owner = this.plainData(current.object, scope);
    const name = this.memberName(current);
    if (owner?.type !== "ObjectExpression" || name === undefined) return undefined;
    const found = nodes(owner.properties).findLast(
      (property) => (identifier(property.key) ?? text(property.key)) === name,
    );
    return literalData(found?.value);
  }

  /** A computed name could be `constructor`, so its value must be known not to be. */
  private key(value: unknown, at: SyntaxNode, scope: Scope, context: FunctionContext): void {
    const current = bare(value);
    if (current === undefined) return;
    this.visit(current, at, scope, context);
    const literal = text(current);
    if (literal !== undefined) this.name(at, literal);
    else if (!this.isSafeKey(current, scope, new Set())) this.reject(at, "reads a property whose name is computed");
  }

  private isSafeKey(value: unknown, scope: Scope, seen: Set<Binding>): boolean {
    const current = bare(value);
    if (current === undefined) return false;
    if (this.isNumeric(current, scope, seen)) return true;
    const literal = text(current);
    if (literal !== undefined) return !RUNTIME_MEMBERS.has(literal) || PURE_MEMBERS.has(literal);
    if (current.type === "MemberExpression" && identifier(current.object) === "Symbol")
      return ["iterator", "asyncIterator", "toStringTag"].includes(this.memberName(current) ?? "");
    if (current.type === "ConditionalExpression")
      return this.isSafeKey(current.consequent, scope, seen) && this.isSafeKey(current.alternate, scope, seen);
    const binding = current.type === "Identifier" ? this.lookup(scope, String(current.name)) : undefined;
    if (binding === undefined || binding.kind !== "const" || seen.has(binding)) return false;
    seen.add(binding);
    if (binding.loopOver !== undefined) {
      const list = bare(binding.loopOver);
      return (
        list?.type === "ArrayExpression" &&
        Array.isArray(list.elements) &&
        list.elements.every((element) => this.isSafeKey(element, scope, seen))
      );
    }
    return this.isSafeKey(binding.init, scope, seen);
  }

  private isNumeric(value: unknown, scope: Scope, seen: Set<Binding>): boolean {
    const current = bare(value);
    if (current === undefined) return false;
    switch (current.type) {
      case "Literal":
        return typeof current.value === "number";
      case "UnaryExpression":
        return ["+", "-", "~"].includes(String(current.operator));
      case "UpdateExpression":
        return true;
      case "BinaryExpression":
        return (
          NUMERIC_OPERATORS.has(String(current.operator)) ||
          (current.operator === "+" &&
            this.isNumeric(current.left, scope, new Set(seen)) &&
            this.isNumeric(current.right, scope, new Set(seen)))
        );
      case "Identifier": {
        const binding = this.lookup(scope, String(current.name));
        if (binding === undefined || seen.has(binding)) return false;
        seen.add(binding);
        if (binding.index === true) return binding.assigned.length === 0;
        if (binding.kind !== "const" && binding.kind !== "let") return false;
        return (
          this.isNumeric(binding.init, scope, seen) &&
          binding.assigned.every(
            (write) =>
              write.type === "UpdateExpression" ||
              (write.type === "AssignmentExpression" &&
                identifier(write.left) !== undefined &&
                (NUMERIC_OPERATORS.has(String(write.operator).slice(0, -1)) ||
                  (["=", "+="].includes(String(write.operator)) && this.isNumeric(write.right, scope, new Set(seen))))),
          )
        );
      }
      default:
        return false;
    }
  }

  private property(current: SyntaxNode, parent: SyntaxNode, scope: Scope, context: FunctionContext): void {
    const pattern = parent.type === "ObjectPattern";
    const name = current.computed === true ? text(current.key) : (identifier(current.key) ?? text(current.key));
    if (current.computed === true && pattern) this.key(current.key, current, scope, context);
    else if (current.computed === true && syntaxNode(current.key)) this.visit(current.key, current, scope, context);
    if (pattern && name !== undefined) {
      this.name(current, name);
      if (MUTATING_MEMBERS.has(name)) this.reject(current, `may change shared state (${name})`);
    }
    const defined = bare(current.value);
    const hidden = name === undefined && defined !== undefined && isFunction(defined);
    if (!pattern && (hidden || IMPLICIT_METHODS.has(name ?? "")))
      this.reject(current, `defines ${name ?? "a computed method"}, which the language may call by itself`);
    const value = node(current.value);
    if (value === undefined) return;
    // Reading a property runs a getter without a visible call.
    if (current.kind === "get" && childNodes(value).some((child) => hasFunction(child)))
      this.reject(current, "defines a getter that makes functions");
    if (current.type === "MethodDefinition" && isFunction(value))
      return this.function(value, scope, context, { load: false, constructs: current.kind === "constructor" });
    // Instance fields run once per object, static fields once per process.
    const fields = current.type === "PropertyDefinition" && current.static !== true;
    this.visit(value, current, scope, fields ? { ...context, load: false, constructs: true } : context);
  }

  // Shared state

  private assign(value: unknown, scope: Scope, context: FunctionContext): void {
    const target = bare(value);
    if (target === undefined) return;
    if (target.type === "MemberExpression") this.targets.add(target);
    if (target.type === "MemberExpression") return this.mutate(target, node(target.object), scope, context, undefined);
    if (target.type === "Identifier") {
      const binding = this.lookup(scope, String(target.name));
      if (binding === undefined) this.reject(target, `writes the global ${String(target.name)}`);
      else if (binding.owner.load && (!context.load || (this.onlyLoads && binding.owner === this.module)))
        this.reject(target, `changes ${binding.name}, which outlives one Attempt`);
      return;
    }
    if (target.type === "AssignmentPattern") return this.assign(target.left, scope, context);
    if (target.type === "RestElement") return this.assign(target.argument, scope, context);
    if (target.type === "Property") return this.assign(target.value, scope, context);
    for (const child of nodes(target.type === "ObjectPattern" ? target.properties : target.elements))
      this.assign(child, scope, context);
  }

  /** Changing an object is allowed only when this function made it, so the change cannot outlive the Attempt. */
  private mutate(
    at: SyntaxNode,
    object: SyntaxNode | undefined,
    scope: Scope,
    context: FunctionContext,
    parent: SyntaxNode | undefined,
  ): void {
    // A method taken as a value can be applied to any object.
    const direct = parent === undefined || (parent.type === "CallExpression" && bare(parent.callee) === at);
    const target = direct ? bare(object) : undefined;
    if (target?.type === "ThisExpression" && context.constructs) return;
    if (target !== undefined && this.isFresh(target, scope, context)) return;
    this.reject(at, "changes an object that may outlive one Attempt");
  }

  private isFresh(value: unknown, scope: Scope, context: FunctionContext, seen = new Set<Binding>()): boolean {
    const current = bare(value);
    if (current === undefined) return false;
    if (current.type === "ArrayExpression" || current.type === "ObjectExpression") return true;
    if (current.type === "NewExpression") {
      // Object() returns its argument and a typed array may be a view of shared memory.
      const name = identifier(current.callee);
      return (
        ["Array", "Map", "Set", "WeakMap", "WeakSet"].includes(name ?? "") && this.lookup(scope, name!) === undefined
      );
    }
    if (current.type === "CallExpression") {
      const callee = bare(current.callee);
      if (callee?.type !== "MemberExpression") return false;
      const name = this.memberName(callee) ?? "";
      if (this.ownMembers.has(name)) return false;
      if (["sort", "reverse", "fill"].includes(name)) return this.isFresh(callee.object, scope, context, seen);
      if (name === "from" || name === "parse") return ["Array", "JSON"].includes(identifier(callee.object) ?? "");
      return FRESH_RESULT_MEMBERS.has(name);
    }
    if (current.type !== "Identifier") return false;
    const binding = this.lookup(scope, String(current.name));
    // `list = list.sort()` leads back here and adds no other source of the value.
    if (binding !== undefined && seen.has(binding)) return true;
    if (binding !== undefined) seen.add(binding);
    return (
      binding !== undefined &&
      (binding.kind === "const" || binding.kind === "let") &&
      (context.load || !binding.owner.load) &&
      !(this.onlyLoads && binding.owner === this.module) &&
      binding.loopOver === undefined &&
      binding.init !== undefined &&
      bare(binding.init)?.type !== "Identifier" &&
      this.isFresh(binding.init, scope, context, seen) &&
      binding.assigned.every(
        (write) =>
          write.type === "AssignmentExpression" &&
          write.operator === "=" &&
          bare(write.right)?.type !== "Identifier" &&
          this.isFresh(write.right, scope, context, seen),
      )
    );
  }

  // Calls

  private call(current: SyntaxNode, scope: Scope, context: FunctionContext): void {
    const callee = bare(current.callee);
    const member = callee?.type === "MemberExpression" ? this.memberName(callee) : undefined;
    const direct = callee?.type === "Identifier" ? this.lookup(scope, String(callee.name)) : undefined;
    const args = nodes(current.arguments);
    if (member !== undefined && ["catch", "then", "allSettled"].includes(member)) this.catches.push(current);
    const niceeval = direct?.imported !== undefined && !direct.imported.local ? direct.imported : undefined;
    const ownsLocation =
      (niceeval?.module.startsWith("niceeval") ?? false) || member === "uploadFile" || member === "uploadDirectory";
    if (context.load && !this.onlyLoads) this.loadCall(current, callee, member, direct, args, scope);
    if (this.isMemberOf(callee, "Date", "parse") && !this.onlyLoads && this.lookup(scope, "Date") === undefined) {
      if (args.length === 1 && ZONED_TIME.test(text(args[0]) ?? "")) return;
      this.reject(current, "parses a time in the time zone of the host (Date.parse)");
    }
    if (callee !== undefined) this.visit(callee, current, scope, context);
    const called = member !== undefined && CALLBACK_MEMBERS.has(member);
    const immediate = context.load && (called || niceeval === undefined || IMMEDIATE_IMPORTS.has(niceeval.name));
    const dataFirst = member !== undefined && ["from", "groupBy", "parse", "stringify"].includes(member);
    args.forEach((argument, position) => {
      const value = bare(argument);
      if (value === undefined) return;
      if (isFunction(value)) {
        this.function(value, scope, context, {
          load: immediate,
          constructs: false,
          index: member !== undefined && INDEXED_CALLBACK_MEMBERS.has(member) && !this.ownMembers.has(member),
        });
        return;
      }
      if (ownsLocation && this.isLocation(value, scope)) return;
      if (
        context.load &&
        !this.onlyLoads &&
        called &&
        !(dataFirst && position === 0) &&
        this.mayBeProjectFunction(value, scope)
      )
        this.reject(value, "calls project code while the module loads");
      this.visit(value, current, scope, context);
    });
  }

  /** Module evaluation may only build values: a project function called here could keep state in a closure. */
  private loadCall(
    current: SyntaxNode,
    callee: SyntaxNode | undefined,
    member: string | undefined,
    direct: Binding | undefined,
    args: readonly SyntaxNode[],
    scope: Scope,
  ): void {
    if (member === "digest") this.digested(callee, scope);
    if (this.isCreateHash(callee, scope) && !this.finishedHashes.has(current)) {
      this.reject(current, "keeps a hash for every Attempt");
      return;
    }
    const reject = (): void => this.reject(current, "calls project code while the module loads");
    if (callee?.type === "Identifier") {
      const name = String(callee.name);
      if (direct !== undefined) {
        if (direct.imported === undefined || direct.imported.local) reject();
        return;
      }
      if (name === "RegExp" || name === "Promise") this.reject(current, `keeps a ${name} for every Attempt`);
      return;
    }
    if (member === undefined || ["apply", "bind", "call"].includes(member)) return reject();
    if (this.ownMembers.has(member) && !this.startsFromNiceEval(callee)) return reject();
    if (["entries", "keys", "values"].includes(member) && identifier(callee?.object) === "Object") return;
    if (["entries", "keys", "values", "matchAll", "from"].includes(member) && identifier(callee?.object) !== "Array")
      return this.reject(current, "keeps an iterator or buffer for every Attempt");
    if (!PURE_MEMBERS.has(member) && !MUTATING_MEMBERS.has(member) && !this.startsFromNiceEval(callee)) reject();
    void args;
  }

  /** Hashes whose text or bytes are taken at once, so that nobody can add to them later. */
  private readonly finishedHashes = new WeakSet<SyntaxNode>();
  private digested(digest: SyntaxNode | undefined, scope: Scope): void {
    let call = bare(digest?.object);
    while (call?.type === "CallExpression") {
      const callee = bare(call.callee);
      if (this.isCreateHash(callee, scope)) this.finishedHashes.add(call);
      if (callee?.type !== "MemberExpression" || this.memberName(callee) !== "update") return;
      call = bare(callee.object);
    }
  }
  private isCreateHash(callee: SyntaxNode | undefined, scope: Scope): boolean {
    const member = callee?.type === "MemberExpression";
    const imported = this.lookup(scope, identifier(member ? callee.object : callee) ?? "")?.imported;
    if (imported?.module !== "node:crypto" || imported.local) return false;
    return (member ? this.memberName(callee) : imported.name) === "createHash";
  }

  /** `sandboxLayer().before(...)` keeps calling the value NiceEval returned. */
  private startsFromNiceEval(value: unknown): boolean {
    let current = bare(value);
    while (current?.type === "MemberExpression" || current?.type === "CallExpression")
      current = bare(current.type === "MemberExpression" ? current.object : current.callee);
    const imported = current?.type === "Identifier" ? this.moduleImports().get(String(current.name)) : undefined;
    return imported !== undefined && (imported.module.startsWith("niceeval") || imported.module.startsWith("node:"));
  }
  private importsCache: Map<string, { readonly module: string }> | undefined;
  private moduleImports(): ReadonlyMap<string, { readonly module: string }> {
    if (this.importsCache !== undefined) return this.importsCache;
    const found = new Map<string, { readonly module: string }>();
    for (const statement of nodes(this.fact.program?.body))
      if (statement.type === "ImportDeclaration" && !this.localImports.has(text(statement.source) ?? ""))
        for (const specifier of nodes(statement.specifiers)) {
          const local = identifier(specifier.local);
          if (local !== undefined) found.set(local, { module: text(statement.source) ?? "" });
        }
    this.importsCache = found;
    return found;
  }

  private mayBeProjectFunction(value: SyntaxNode, scope: Scope): boolean {
    if (["Literal", "TemplateLiteral", "ArrayExpression", "ObjectExpression"].includes(value.type)) return false;
    const name = identifier(value);
    const binding = name === undefined ? undefined : this.lookup(scope, name);
    if (name !== undefined && binding === undefined) return false;
    if (binding?.init !== undefined && binding.kind === "const")
      return !["Literal", "TemplateLiteral", "ArrayExpression", "ObjectExpression"].includes(
        bare(binding.init)?.type ?? "",
      );
    return true;
  }

  /** `new URL("./file", import.meta.url)` given straight to a loader or an upload, which records the content. */
  private isLocation(value: SyntaxNode, scope: Scope): boolean {
    if (value.type === "CallExpression")
      return (
        identifier(value.callee) !== undefined &&
        isDeepStrictEqual(this.lookup(scope, identifier(value.callee)!)?.imported, {
          module: "node:url",
          name: "fileURLToPath",
          local: false,
        }) &&
        nodes(value.arguments).length === 1 &&
        this.isLocation(bare(nodes(value.arguments)[0]) ?? value, scope)
      );
    if (value.type !== "NewExpression" || identifier(value.callee) !== "URL") return false;
    if (this.lookup(scope, "URL") !== undefined) return false;
    const [path, base, ...rest] = nodes(value.arguments);
    const url = bare(base);
    return (
      rest.length === 0 &&
      text(path) !== undefined &&
      url?.type === "MemberExpression" &&
      this.memberName(url) === "url" &&
      node(url.object)?.type === "MetaProperty"
    );
  }
}

/** Property names that the source itself defines as methods or function values. */
function definedMembers(modules: readonly ModuleFact[]): ReadonlySet<string> {
  const names = new Set<string>();
  for (const { program } of modules) {
    if (program === undefined) continue;
    walkSyntax(program, (current) => {
      if (!["Property", "MethodDefinition", "PropertyDefinition"].includes(current.type)) return;
      const value = bare(current.value);
      if (
        value === undefined ||
        ["Literal", "TemplateLiteral", "ArrayExpression", "ObjectExpression"].includes(value.type)
      )
        return;
      const name = identifier(current.key) ?? text(current.key);
      if (name !== undefined) names.add(name);
    });
  }
  return names;
}

/** Data that nobody can change: every array and object in it is frozen by itself. */
function isFrozen(value: unknown): boolean {
  const current = bare(value);
  if (current === undefined) return false;
  if (current.type === "Literal") return current.regex === undefined || current.regex === null;
  if (current.type === "UnaryExpression") return isFrozen(current.argument);
  if (text(current) !== undefined) return true;
  const content = frozenArgument(current);
  if (content?.type === "ArrayExpression") return items(content)?.every(isFrozen) === true;
  return content?.type === "ObjectExpression" && plainValues(content)?.every(isFrozen) === true;
}

/** A declaration that a module may share: a function, or a constant that nobody can change. */
const isShareable = ({ kind, constant }: ReachUnit): boolean =>
  kind === "function" || (constant !== undefined && isFrozen(constant));

const pathIn = ({ root }: EvalModuleProjection, path: string): string => relative(root, path).split(sep).join("/");

const closedAlone = new WeakMap<EvalModuleProjection, boolean>();
/** An Eval that is closed never changes a module, whoever else loads it. */
function isClosedAlone(projection: EvalModuleProjection): boolean {
  const known = closedAlone.get(projection) ?? sourceClosureIssues(projection, new Set()).length === 0;
  closedAlone.set(projection, known);
  return known;
}

/**
 * Every reason why this Eval's source cannot be replayed, in source order. No issue means the source is closed.
 * `agentModules` comes from `agentModulePaths`. Undefined means unknown, which never counts as nothing shared.
 * `fieldsCompared` is false when a field of the Eval holds a function that runs later, so its value alone says nothing.
 * `loaded` holds the other Evals of the process. One of them that is not closed may change a module they share.
 */
export function sourceClosureIssues(
  projection: EvalModuleProjection,
  agentModules: ReadonlySet<string> | undefined,
  loaded: readonly EvalModuleProjection[] = [],
  { fieldsCompared = true }: { readonly fieldsCompared?: boolean } = {},
): readonly SourceClosureIssue[] {
  const byPath = new Map(projection.modules.map((fact) => [fact.path, fact]));
  const ownMembers = definedMembers(projection.modules);
  const reach = new EvalReach(projection, fieldsCompared);
  const issues: (SourceClosureIssue & { readonly start: number })[] = [];
  const add = (fact: ModuleFact, at: SyntaxNode, code: SourceClosureIssue["code"], summary: string): void => {
    const path = pathIn(projection, fact.path);
    issues.push({ code, summary, source: { path, line: sourcePosition(fact.source, at.start).line }, start: at.start });
  };
  const start: SyntaxNode = { type: "Program", start: 0, end: 0 };
  const changers = loaded.filter(({ entry }) => entry !== projection.entry);
  const entry = projection.modules[0];
  if (agentModules === undefined && entry !== undefined)
    add(
      entry,
      start,
      "state-shared-with-agent",
      "may load the same modules as the Agent, whose modules are not all known; import them by a literal path",
    );
  const checked = projection.modules.map((fact) => {
    const closure = new ModuleClosure(fact, ownMembers, byPath, reach);
    if (fact.program === undefined) {
      if (!fact.path.endsWith(".json")) add(fact, start, "source-not-closed", "is not JavaScript, TypeScript or JSON");
      else if (agentModules?.has(fact.path) && reach.dataReach(fact.path) === "test")
        add(fact, start, "state-shared-with-agent", "is also loaded by the Agent; load it with loadJson");
      return { fact, closure };
    }
    closure.check();
    for (const issue of closure.issues) add(fact, issue.node, "source-not-closed", issue.summary);
    const state = reach.testUnits(fact.path).find((unit) => !isShareable(unit))?.node;
    if (state !== undefined && agentModules?.has(fact.path))
      add(fact, state, "state-shared-with-agent", withAdvice("holds state that the Agent also loads"));
    const changer = state && changers.find((other) => other.modules.includes(fact) && !isClosedAlone(other));
    if (state !== undefined && changer !== undefined)
      add(
        fact,
        state,
        "source-not-closed",
        withAdvice(`holds state that ${pathIn(changer, changer.entry!)} may change`),
      );
    return { fact, closure };
  });
  // The text of an assertion error depends on whether the terminal shows colours, so nobody may read it.
  if (checked.some(({ closure }) => closure.usesAssert))
    for (const { fact, closure } of checked)
      for (const at of closure.catches)
        add(
          fact,
          at,
          "source-not-closed",
          "may read the text of an assertion error; use t.check instead of node:assert, or do not catch the error",
        );
  const order = new Map(projection.modules.map((fact, index) => [pathIn(projection, fact.path), index]));
  return issues
    .toSorted((a, b) => order.get(a.source.path)! - order.get(b.source.path)! || a.start - b.start)
    .filter(
      (issue, index, all) =>
        index === 0 || all[index - 1]!.start !== issue.start || all[index - 1]!.source.path !== issue.source.path,
    )
    .map(({ code, summary, source }) => ({ code, summary, source }));
}
