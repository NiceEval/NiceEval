import { canonicalScoreMatchAuditJson as canonical, type ScoreMatchAuditAny } from "./score-match-audit.ts";

/** A Judge result of an earlier grading, together with the grading whose Judge calls produced it. */
export interface PriorJudgeResult {
  readonly gradingId: string;
  readonly name: string;
  readonly audit: ScoreMatchAuditAny;
}

interface JudgeQuestion {
  readonly name: string;
  readonly definitionDigest: string;
  readonly input: string;
  readonly images: readonly {
    readonly mediaType: string;
    readonly sha256: string;
    readonly paths: readonly string[];
    readonly label?: string;
  }[];
}

export interface PriorJudgeResults {
  /** Each earlier result answers one entry. Two entries that ask the same thing keep their own answers. */
  readonly take: (question: JudgeQuestion) => PriorJudgeResult | undefined;
}

/** Complete means every call was answered and the measurement came out; redacted text is not what the model read. */
export function isCompleteJudgeAudit(audit: ScoreMatchAuditAny): boolean {
  return (
    audit.redacted === undefined &&
    audit.result.state === "measured" &&
    audit.calls.every((call) => call.state === "admitted" && call.result.state === "completed")
  );
}

/** The question one call puts to the model. The cache key only affects cost. */
export function judgeCallRequest(call: { readonly request: string } | { readonly requestTemplate: string }): string {
  const { prompt_cache_key: _cacheKey, ...question } = JSON.parse(
    "request" in call ? call.request : call.requestTemplate,
  ) as Record<string, unknown>;
  return canonical(question);
}

/** The caller supplies results only when the Judge model that produced them is still configured. */
export function createPriorJudgeResults(results: readonly PriorJudgeResult[]): PriorJudgeResults {
  const byQuestion = new Map<string, PriorJudgeResult[]>();
  for (const result of results) {
    if (!isCompleteJudgeAudit(result.audit)) continue;
    const { definition, input } = result.audit;
    const images = result.audit.kind === "images" ? result.audit.images : [];
    const key = questionKey({ name: result.name, definitionDigest: definition.digest, input, images });
    byQuestion.set(key, [...(byQuestion.get(key) ?? []), result]);
  }
  return { take: (question) => byQuestion.get(questionKey(question))?.shift() };
}

function questionKey({ name, definitionDigest, input, images }: JudgeQuestion): string {
  return canonical({
    name,
    definitionDigest,
    input,
    images: images.map(({ mediaType, sha256, paths, label }) => ({ mediaType, sha256, paths, label: label ?? null })),
  });
}
