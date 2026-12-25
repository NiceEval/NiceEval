// @concord-file
// @concord-implements docs/feature/lint/cli.md#内置规则
// @concord-implements docs/feature/lint/architecture.md

import { childNodes, syntaxNode, type SyntaxNode } from "../runner/source-normalization.ts";
import { callArguments, fluentMethodChain, nodesOf, staticString } from "./ast-utils.ts";
import { calledMethod, isFunctionNode, type EmitDiagnostic, type InlineEvalTest } from "./eval-body.ts";

/** One arm of a branch. Two labels under different arms of the same branch never both run. */
interface Arm {
  readonly branch: SyntaxNode;
  readonly arm: number;
}

interface LabelSite {
  readonly offset: number;
  readonly label: string;
  /** Group titles from the outside in; a title that is not static text keeps its source. */
  readonly group: readonly string[];
  readonly arms: readonly Arm[];
}

function exclusive(left: LabelSite, right: LabelSite): boolean {
  return left.arms.some((a) => right.arms.some((b) => a.branch === b.branch && a.arm !== b.arm));
}

function leavesBlock(statement: SyntaxNode | undefined): boolean {
  if (statement === undefined) return false;
  if (statement.type === "BlockStatement") return leavesBlock(nodesOf(statement.body).at(-1));
  if (statement.type === "ExpressionStatement" && syntaxNode(statement.expression)) {
    return calledMethod(statement.expression)?.method === "skip";
  }
  return (
    statement.type === "ReturnStatement" ||
    statement.type === "ThrowStatement" ||
    statement.type === "ContinueStatement" ||
    statement.type === "BreakStatement"
  );
}

/** Reports a second Assertion that one Attempt adds under the same group path and static label. */
export function lintDuplicateLabels(input: {
  readonly eval: InlineEvalTest;
  readonly source: string;
  readonly line: (offset: number) => number;
  readonly emit: EmitDiagnostic;
}): void {
  const sites: LabelSite[] = [];
  const title = (node: SyntaxNode | undefined): string =>
    node === undefined ? "" : (staticString(node) ?? input.source.slice(node.start, node.end));

  const visitArms = (
    branch: SyntaxNode,
    arms: readonly unknown[],
    group: readonly string[],
    outer: readonly Arm[],
  ): void => {
    arms.forEach((arm, index) => {
      if (syntaxNode(arm)) visit(arm, group, [...outer, { branch, arm: index }]);
    });
  };

  const visitStatements = (statements: readonly SyntaxNode[], group: readonly string[], arms: readonly Arm[]): void => {
    let current = arms;
    for (const statement of statements) {
      visit(statement, group, current);
      // After `if (...) { ...; return; }` the rest of the block acts as the other arm.
      if (statement.type === "IfStatement" && syntaxNode(statement.consequent) && leavesBlock(statement.consequent)) {
        current = [...current, { branch: statement, arm: 1 }];
      }
    }
  };

  const visit = (node: SyntaxNode, group: readonly string[], arms: readonly Arm[]): void => {
    if (node.type === "BlockStatement") {
      visitStatements(nodesOf(node.body), group, arms);
      return;
    }
    if (node.type === "IfStatement" || node.type === "ConditionalExpression") {
      if (syntaxNode(node.test)) visit(node.test, group, arms);
      visitArms(node, [node.consequent, node.alternate], group, arms);
      return;
    }
    if (node.type === "SwitchStatement") {
      visitArms(node, nodesOf(node.cases), group, arms);
      return;
    }
    if (node.type === "TryStatement") {
      visitArms(node, [node.block, node.handler], group, arms);
      if (syntaxNode(node.finalizer)) visit(node.finalizer, group, arms);
      return;
    }
    const called = calledMethod(node);
    if (called?.method === "group") {
      const args = callArguments(node);
      const body = args.find(isFunctionNode);
      if (body !== undefined && syntaxNode(body.body)) {
        visit(body.body, [...group, title(args[0])], arms);
        return;
      }
    }
    if (called?.method === "label") {
      const label = staticString(callArguments(node)[0]);
      if (label !== undefined) {
        const own = chainGroups(node);
        sites.push({ offset: callArguments(node)[0]!.start, label, group: [...group, ...own], arms });
      }
    }
    for (const child of childNodes(node)) visit(child, group, arms);
  };

  /** `.group()` may also follow `.label()` in the same chain, so read the whole statement's chain. */
  const outerChains = new Map<SyntaxNode, SyntaxNode>();
  const indexChains = (node: SyntaxNode): void => {
    if (node.type === "CallExpression") {
      for (const link of fluentMethodChain(node)) if (!outerChains.has(link.call)) outerChains.set(link.call, node);
    }
    for (const child of childNodes(node)) indexChains(child);
  };
  const chainGroups = (label: SyntaxNode): readonly string[] =>
    fluentMethodChain(outerChains.get(label) ?? label)
      .filter((link) => link.method === "group")
      .map((link) => title(callArguments(link.call)[0]));

  indexChains(input.eval.test);
  if (syntaxNode(input.eval.test.body)) visit(input.eval.test.body, [], []);

  sites.sort((left, right) => left.offset - right.offset);
  sites.forEach((site, index) => {
    const first = sites
      .slice(0, index)
      .find(
        (other) =>
          other.label === site.label &&
          other.group.length === site.group.length &&
          other.group.every((segment, depth) => segment === site.group[depth]) &&
          !exclusive(other, site),
      );
    if (first === undefined) return;
    input.emit(
      site.offset,
      `Label ${JSON.stringify(site.label)} is already used on line ${input.line(first.offset)} in the same group.`,
      "Give each check its own label, or put the checks in different t.group(...) blocks, so results and comparisons can tell them apart.",
    );
  });
}
