// @concord-file
// @concord-implements docs/feature/lint/cli.md#内置规则
// @concord-implements docs/feature/lint/architecture.md

import { walkSyntax } from "../runner/source-normalization.ts";
import { callArguments, identifierName, uncomputedMemberProperty, unwrap } from "./ast-utils.ts";
import { calledMethod, type EmitDiagnostic, type InlineEvalTest } from "./eval-body.ts";

/** Every author method that adds an Assertion, on `t`, a Session, a Turn, a Judge or `t.sandbox`. */
const REGISTERING_METHODS = new Set([
  "check",
  "require",
  "judge",
  "grade",
  "score",
  "succeeded",
  "calledTool",
  "notCalledTool",
  "toolOrder",
  "usedNoTools",
  "noFailedActions",
  "event",
  "notEvent",
  "eventOrder",
  "loadedSkill",
  "notLoadedSkill",
  "maxTokens",
  "maxCost",
  "noChanges",
  "changedOnlyWithin",
  "unchangedWithin",
  "fileChanged",
  "fileDeleted",
  "notInDiff",
  "accessedWorkspace",
  "didNotAccessWorkspace",
]);

/** Reports a test that adds no Assertion and hands `t`, a Session or a Turn to no other code. */
export function lintMissingChecks(input: {
  readonly eval: InlineEvalTest;
  readonly scoreEval: boolean;
  readonly emit: EmitDiagnostic;
}): void {
  const { definition, test, contextParam } = input.eval;
  if (contextParam === undefined) return;

  // Values derived from `t` can add Assertions wherever they end up.
  const handles = new Set([contextParam]);
  const readsHandle = (raw: unknown): boolean => {
    let found = false;
    const node = unwrap(raw);
    if (node !== undefined) {
      walkSyntax(node, (inner) => {
        if (inner.type === "Identifier" && typeof inner.name === "string" && handles.has(inner.name)) found = true;
      });
    }
    return found;
  };

  let checked = false;
  walkSyntax(test, (node) => {
    if (checked) return;
    if (node.type === "VariableDeclarator" && readsHandle(node.init)) {
      const name = identifierName(node.id);
      // A destructured method is called without its receiver, so its later use is not visible here.
      if (name === undefined) checked = true;
      else handles.add(name);
    }
    // Throwing is how a test reports a problem without an Assertion.
    if (node.type === "ThrowStatement") checked = true;
    if (node.type !== "CallExpression" && node.type !== "NewExpression") return;
    const called = calledMethod(node);
    if (called !== undefined && (REGISTERING_METHODS.has(called.method) || called.method === "skip")) {
      checked = true;
      return;
    }
    const callee = unwrap(node.callee);
    const ownMethod = callee?.type === "MemberExpression" && readsHandle(callee.object);
    if (!ownMethod && callArguments(node).some(readsHandle)) checked = true;
    if (callee?.type === "MemberExpression" && ownMethod && uncomputedMemberProperty(callee) === undefined) {
      checked = true;
    }
  });
  if (checked) return;

  input.emit(
    definition.start,
    input.scoreEval
      ? "This Score Eval has no check, so every Attempt that runs to the end scores 0 whatever the Agent does."
      : "This Eval has no check, so every Attempt that runs to the end passes whatever the Agent does.",
    "Add a check on the result, such as t.check(turn.reply, ...), turn.calledTool(...), or t.sandbox.fileChanged(...).",
  );
}
