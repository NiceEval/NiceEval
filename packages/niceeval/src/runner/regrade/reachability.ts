// @concord-file
// @concord-implements docs/feature/replayable-grading/architecture.md#能否重放
//
// Finds which code of an Eval `test(t)` can reach. Names are matched per module without scopes, so a shadowed name
// counts as reached: every doubt adds code to the stricter side.
import type { EvalModuleProjection, ModuleFact } from "../module-graph.ts";
import type { SyntaxNode } from "../source-normalization.ts";
import {
  bare,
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
 * "test": `test(t)` can run it or read its value. "load": it only runs while the module loads, to compute fields that
 * an identity holds by value. Code that neither can reach has no reach.
 */
export type Reach = "test" | "load";
/** "result": what the entry exports. All of it counts as "test" except the compared fields of its `defineEval` calls. */
type UnitReach = Reach | "result";
const STRENGTH: Record<UnitReach, number> = { load: 0, result: 1, test: 2 };

/** A top-level declaration, or a top-level statement that declares nothing. */
interface Unit {
  readonly module: ModuleNames;
  readonly node: SyntaxNode;
  /** A function runs only when something names it; a value and a statement run while the module loads. */
  readonly kind: "function" | "value" | "statement";
  /** Written with `const` and one plain name. */
  readonly constant: SyntaxNode | undefined;
}
interface Import {
  readonly specifier: SyntaxNode;
  /** Undefined for a package or a built-in module. */
  readonly path: string | undefined;
  readonly module: string;
  readonly name: string;
}
interface ModuleNames {
  readonly fact: ModuleFact;
  readonly units: readonly Unit[];
  readonly locals: ReadonlyMap<string, readonly Unit[]>;
  readonly imports: ReadonlyMap<string, Import>;
  /** Exported name to the local name, or to the name another module exports. */
  readonly exports: ReadonlyMap<string, { readonly name: string; readonly path?: string | undefined }>;
  readonly stars: readonly (string | undefined)[];
}

const DEFINE_EVAL = new Set(["defineEval", "defineScoreEval"]);
/**
 * Fields whose value alone decides the result, and which an identity or the duration limit compares.
 * The table and its evidence are in architecture.md. `description` is in no identity and `plugins` may hold functions.
 */
const COMPARED_FIELDS = new Set(["sandbox", "metadata", "tags", "diff", "workspaceAccess", "timeoutMs", "judge"]);
/** Options that an identity holds by name only, because their value may be a credential. */
const NAMED_ONLY = new Set(["apiKey", "credentialEnv", "headers"]);

function readNames(fact: ModuleFact, modules: ReadonlyMap<string, ModuleFact>): ModuleNames {
  const units: Unit[] = [];
  const locals = new Map<string, Unit[]>();
  const imports = new Map<string, Import>();
  const exports = new Map<string, { name: string; path?: string | undefined }>();
  const stars: (string | undefined)[] = [];
  const names: ModuleNames = { fact, units, locals, imports, exports, stars };
  const pathOf = (specifier: string): string | undefined => {
    const path = fact.edges.find((edge) => edge.specifier === specifier)?.path;
    return path !== undefined && modules.has(path) ? path : undefined;
  };
  const add = (at: SyntaxNode, kind: Unit["kind"], declared: readonly SyntaxNode[], constant?: SyntaxNode): void => {
    const unit: Unit = { module: names, node: at, kind, constant };
    units.push(unit);
    for (const { name } of declared) locals.set(String(name), [...(locals.get(String(name)) ?? []), unit]);
  };
  const declare = (statement: SyntaxNode): readonly SyntaxNode[] => {
    if (statement.type === "VariableDeclaration") {
      return nodes(statement.declarations).flatMap((declarator) => {
        const declared = patternNames(declarator.id);
        const init = bare(declarator.init);
        const plain = statement.kind === "const" && node(declarator.id)?.type === "Identifier";
        const kind = plain && init !== undefined && isFunction(init) ? "function" : "value";
        add(declarator, kind, declared, plain ? init : undefined);
        return declared;
      });
    }
    const declared = nodes([statement.id]);
    if (statement.type === "FunctionDeclaration") add(statement, "function", declared);
    else if (statement.type === "ClassDeclaration" || statement.type === "TSEnumDeclaration")
      add(statement, "value", declared);
    else add(statement, "statement", declared);
    return declared;
  };
  for (const statement of nodes(fact.program?.body)) {
    if (TYPE_STATEMENTS.has(statement.type) || statement.declare === true) continue;
    switch (statement.type) {
      case "ImportDeclaration": {
        const module = text(statement.source) ?? "";
        for (const specifier of nodes(statement.specifiers)) {
          const local = identifier(specifier.local);
          if (local === undefined || specifier.importKind === "type" || statement.importKind === "type") continue;
          const name =
            specifier.type === "ImportNamespaceSpecifier"
              ? "*"
              : specifier.type === "ImportDefaultSpecifier"
                ? "default"
                : (identifier(specifier.imported) ?? text(specifier.imported) ?? "");
          imports.set(local, { specifier, path: pathOf(module), module, name });
        }
        break;
      }
      case "ExportAllDeclaration": {
        const path = pathOf(text(statement.source) ?? "");
        const alias = identifier(statement.exported) ?? text(statement.exported);
        if (alias === undefined) stars.push(path);
        else exports.set(alias, { name: "*", path });
        break;
      }
      case "ExportNamedDeclaration": {
        const declaration = node(statement.declaration);
        if (declaration !== undefined) {
          if (TYPE_STATEMENTS.has(declaration.type) || declaration.declare === true) break;
          for (const { name } of declare(declaration)) exports.set(String(name), { name: String(name) });
          break;
        }
        const from = text(statement.source);
        for (const specifier of nodes(statement.specifiers)) {
          const local = identifier(specifier.local) ?? text(specifier.local);
          const exported = identifier(specifier.exported) ?? text(specifier.exported);
          if (local !== undefined && exported !== undefined)
            exports.set(exported, from === undefined ? { name: local } : { name: local, path: pathOf(from) });
        }
        break;
      }
      case "ExportDefaultDeclaration": {
        const declaration = node(statement.declaration);
        if (declaration === undefined || TYPE_STATEMENTS.has(declaration.type)) break;
        const own = nodes([declaration.id]);
        const init = bare(declaration)!;
        add(declaration, isFunction(init) ? "function" : "value", own, init);
        // No declaration can take this name, so it cannot meet a local one.
        locals.set("default", [units.at(-1)!]);
        exports.set("default", { name: "default" });
        break;
      }
      default:
        declare(statement);
    }
  }
  return names;
}

export class EvalReach {
  private readonly modules: ReadonlyMap<string, ModuleNames>;
  private readonly unitOf = new Map<SyntaxNode, Unit>();
  private readonly reached = new Map<Unit, UnitReach>();
  private readonly users = new Map<Unit, Set<Unit>>();
  /** Units through which code outside a `defineEval` call can decide what `test(t)` does. */
  private readonly escalated = new Set<Unit>();
  /** Parts of a "load" unit that `test(t)` reaches, or whose value no identity holds. */
  private readonly testParts = new Set<SyntaxNode>();
  /** Compared fields of a `defineEval` call, and the unit they are in. */
  private readonly comparedParts = new Map<SyntaxNode, Unit>();
  private readonly specifiers = new Map<SyntaxNode, Reach>();
  /** Imports of a package or built-in module that a project module exports again. */
  private readonly passedOn = new Set<SyntaxNode>();
  private readonly data = new Map<string, Reach>();
  private readonly edges = new Set<object>();
  private definesEval = false;
  private readonly entry: ModuleFact | undefined;

  /** `fieldsCompared` is false when a field holds a function that runs later, whose reads no identity can hold. */
  constructor(projection: EvalModuleProjection, fieldsCompared: boolean) {
    this.entry = projection.modules[0];
    const facts = new Map(projection.modules.map((fact) => [fact.path, fact]));
    this.modules = new Map(projection.modules.map((fact) => [fact.path, readNames(fact, facts)]));
    const units = [...this.modules.values()].flatMap((module) => module.units);
    for (const unit of units) this.unitOf.set(unit.node, unit);
    for (const unit of units) if (unit.kind === "statement") this.mark(unit, "test");
    for (const unit of units) if (unit.kind === "value") this.mark(unit, fieldsCompared ? "load" : "test");
    // Whoever uses a function that builds an Eval hands it parts of `test(t)`.
    for (const unit of this.escalated) for (const user of this.users.get(unit) ?? []) this.escalate(user);
    // Code that chooses which Eval is exported, or builds the list of them, decides what `test(t)` does.
    if (this.entry !== undefined)
      for (const unit of this.exported(this.entry.path, "default", "test")) this.produceUnit(unit);
    if (!this.definesEval) for (const unit of units) if (unit.kind === "value") this.mark(unit, "test");
  }

  /** Undefined for a node that starts no unit; "none" for a unit that nothing reaches. */
  at(current: SyntaxNode): Reach | "none" | undefined {
    if (this.testParts.has(current)) return "test";
    const owner = this.comparedParts.get(current);
    if (owner !== undefined) return this.reached.get(owner) === "test" ? "test" : "load";
    const unit = this.unitOf.get(current);
    if (unit === undefined) return undefined;
    const reach = this.reached.get(unit) ?? "none";
    return reach === "result" ? "test" : reach;
  }
  importReach = (specifier: SyntaxNode): Reach | undefined => this.specifiers.get(specifier);
  /** Whoever uses the name in another module is not checked against what that import may give. */
  isPassedOn = (specifier: SyntaxNode): boolean => this.passedOn.has(specifier);
  /** The reach of a module that is not code, such as JSON. */
  dataReach = (path: string): Reach | undefined => this.data.get(path);
  runsEdge = (edge: object): boolean => this.edges.has(edge);

  /** Declarations of a module that `test(t)` can read, or that decide which Eval is exported. */
  testUnits(path: string): readonly Unit[] {
    return (this.modules.get(path)?.units ?? []).filter((unit) => {
      const reach = this.reached.get(unit);
      return reach === "test" || (reach === "result" && !this.isEvalCall(unit, unit.constant));
    });
  }

  /** The value of a `const` in this module or the module it is imported from. */
  constantOf(path: string, name: string): SyntaxNode | undefined {
    const module = this.modules.get(path);
    if (module === undefined) return undefined;
    const imported = module.imports.get(name);
    const found =
      imported === undefined
        ? module.locals.get(name)
        : imported.path === undefined
          ? undefined
          : this.exported(imported.path, imported.name, undefined);
    return found?.length === 1 ? found[0]!.constant : undefined;
  }

  private advance(unit: Unit, reach: UnitReach): boolean {
    const known = this.reached.get(unit);
    if (known !== undefined && STRENGTH[known] >= STRENGTH[reach]) return false;
    this.reached.set(unit, reach);
    return true;
  }

  private mark(unit: Unit, reach: Reach): void {
    if (!this.advance(unit, reach)) return;
    this.scan(unit, unit.node, reach, false);
    this.followEdges(unit);
  }

  /** Marks a unit whose value is an exported Eval or a list of them. */
  private produceUnit(unit: Unit): void {
    if (unit.constant === undefined) return this.mark(unit, "test");
    if (!this.advance(unit, "result")) return;
    this.produce(unit, unit.constant);
    this.followEdges(unit);
  }

  /** Follows the places from which an Eval gets into the exported value unread. All other code is "test". */
  private produce(unit: Unit, value: SyntaxNode): void {
    const current = bare(value) ?? value;
    const parts = (field: unknown): void => nodes(field).forEach((part) => this.produce(unit, part));
    switch (current.type) {
      case "CallExpression":
        if (!this.isEvalCall(unit, current)) break;
        return this.evalCall(unit, current);
      case "Identifier": {
        const name = String(current.name);
        const imported = unit.module.imports.get(name);
        if (imported !== undefined && imported.path === undefined) break;
        if (imported?.path !== undefined && this.modules.get(imported.path)?.fact.program === undefined) break;
        const targets =
          imported?.path === undefined
            ? (unit.module.locals.get(name) ?? [])
            : this.exported(imported.path, imported.name, "test");
        return targets.forEach((target) => this.produceUnit(target));
      }
      case "ConditionalExpression":
        this.scan(unit, current.test as SyntaxNode, "test", false);
        return parts([current.consequent, current.alternate]);
      case "ArrayExpression":
        return parts(current.elements);
      case "ObjectExpression":
        return parts(current.properties);
      case "Property":
        if (current.kind !== "init" || current.computed === true) break;
        return parts([current.value]);
      case "SpreadElement":
        return parts([current.argument]);
    }
    this.scan(unit, current, "test", false);
  }

  private followEdges(unit: Unit): void {
    for (const edge of unit.module.fact.edges) {
      if (edge.kind === "import" || edge.kind === "export") continue;
      if (edge.start < unit.node.start || edge.end > unit.node.end) continue;
      this.edges.add(edge);
      if (edge.path !== undefined) this.reachExport(unit, edge.path, "*", "test");
    }
  }

  private escalate(unit: Unit): void {
    this.escalated.add(unit);
    this.mark(unit, "test");
  }

  private scan(unit: Unit, current: SyntaxNode, reach: Reach, inFunction: boolean): void {
    if (TYPE_STATEMENTS.has(current.type) || current.declare === true) return;
    if (current.type === "Identifier") return this.refer(unit, String(current.name), reach);
    const inside = inFunction || isFunction(current);
    const next = (value: unknown, as = reach): void => {
      const child = node(value);
      if (child !== undefined) this.scan(unit, child, as, inside);
    };
    if (reach === "load") {
      if (this.isEvalCall(unit, current)) return inFunction ? this.escalate(unit) : this.evalCall(unit, current);
      if (this.isUncertain(current)) {
        // What a function puts here may come from its caller, and a name in a text may be used anywhere.
        if (inFunction || current.type !== "Property") return this.escalate(unit);
        this.testParts.add(current);
        return this.scan(unit, current, "test", inside);
      }
    }
    switch (current.type) {
      case "MemberExpression":
        next(current.object);
        if (current.computed === true) next(current.property);
        return;
      case "Property":
      case "PropertyDefinition":
      case "MethodDefinition":
        if (current.computed === true) next(current.key);
        return next(current.value);
      default:
        for (const [field, value] of Object.entries(current))
          if (!TYPE_FIELDS.has(field)) for (const child of Array.isArray(value) ? value : [value]) next(child);
    }
  }

  private isEvalCall(unit: Unit, current: SyntaxNode | undefined): boolean {
    if (current?.type !== "CallExpression") return false;
    const imported = unit.module.imports.get(identifier(current.callee) ?? "");
    return imported?.module === "niceeval" && DEFINE_EVAL.has(imported.name);
  }

  private evalCall(unit: Unit, call: SyntaxNode): void {
    this.definesEval ||= unit.module.fact === this.entry;
    this.scan(unit, call.callee as SyntaxNode, "test", false);
    for (const argument of nodes(call.arguments)) this.definition(unit, argument);
  }

  private definition(unit: Unit, argument: SyntaxNode): void {
    const fields = bare(argument);
    const parts = fields?.type === "ObjectExpression" ? nodes(fields.properties) : [argument];
    for (const part of parts) {
      const name = identifier(part.key) ?? text(part.key);
      const plain = part.type === "Property" && part.computed !== true && part.kind === "init";
      if (plain && name !== undefined && COMPARED_FIELDS.has(name)) {
        this.comparedParts.set(part, unit);
        this.scan(unit, part, "load", false);
      } else {
        // The check looks through type casts, so the part is known by the expression inside them.
        this.testParts.add(bare(part) ?? part);
        this.scan(unit, part, "test", false);
      }
    }
  }

  /** Code that may build an Eval in another way, or a value that no identity holds. */
  private isUncertain(current: SyntaxNode): boolean {
    if (current.type === "Property" || current.type === "MethodDefinition") {
      const name = identifier(current.key) ?? text(current.key) ?? "";
      return bare(current.value)?.type !== "Literal" && (name === "test" || NAMED_ONLY.has(name));
    }
    if (current.type === "MemberExpression") return NAMED_ONLY.has(identifier(current.property) ?? "");
    return NAMED_ONLY.has(text(current) ?? "");
  }

  private refer(unit: Unit, name: string, reach: Reach): void {
    for (const target of unit.module.locals.get(name) ?? []) this.use(unit, target, reach);
    const imported = unit.module.imports.get(name);
    if (imported === undefined) return;
    this.markImport(imported, reach);
    // Any use that is not a visible call could build an Eval elsewhere.
    if (reach === "load" && imported.module === "niceeval" && DEFINE_EVAL.has(imported.name)) this.escalate(unit);
    if (imported.path !== undefined) this.reachExport(unit, imported.path, imported.name, reach);
  }

  private markImport({ specifier }: Import, reach: Reach): void {
    if (this.specifiers.get(specifier) !== "test") this.specifiers.set(specifier, reach);
  }

  private use(user: Unit, target: Unit, reach: Reach): void {
    this.users.set(target, (this.users.get(target) ?? new Set()).add(user));
    this.mark(target, reach);
  }

  private reachExport(user: Unit, path: string, name: string, reach: Reach): void {
    if (this.modules.get(path)?.fact.program === undefined) {
      if (this.data.get(path) !== "test") this.data.set(path, reach);
      return;
    }
    for (const target of this.exported(path, name, reach)) this.use(user, target, reach);
  }

  /**
   * What one exported name may stand for. A name that cannot be followed stands for the whole module.
   * An import of a package or built-in module has no unit, so it is marked with `reach` here.
   */
  private exported(path: string, name: string, reach: Reach | undefined, seen = new Set<string>()): readonly Unit[] {
    const module = this.modules.get(path);
    const key = JSON.stringify([path, name]);
    if (module === undefined || seen.has(key)) return [];
    seen.add(key);
    const others = (): readonly Unit[] =>
      module.stars.flatMap((star) => (star === undefined ? [] : this.exported(star, name, reach, seen)));
    if (name === "*") {
      const indirect = [...module.exports.keys()].flatMap((exported) => this.exported(path, exported, reach, seen));
      return [...module.units, ...indirect, ...others()];
    }
    const target = module.exports.get(name);
    if (target === undefined) {
      const found = others();
      return found.length > 0 ? found : module.units;
    }
    if (target.path !== undefined) return this.exported(target.path, target.name, reach, seen);
    const imported = module.imports.get(target.name);
    if (imported?.path !== undefined) return this.exported(imported.path, imported.name, reach, seen);
    if (imported !== undefined && reach !== undefined) {
      this.markImport(imported, reach);
      this.passedOn.add(imported.specifier);
    }
    return module.locals.get(target.name) ?? [];
  }
}

export type { Unit as ReachUnit };
