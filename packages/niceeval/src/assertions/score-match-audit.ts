import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { JUDGE_REASONING_EFFORTS } from "../judge/provider.ts";
import { isAuditPrimitive, unitSchema } from "./score-match-schemas.ts";
import {
  probabilityTolerance,
  typeSafeProbabilities,
  typeSafeScoreProjection,
  typeSafeChoiceProjection,
  typeSafeUsageSchema,
} from "./score-match-protocol.ts";
import { typesafeItemInstructions, typesafeMaterialInstructions } from "./score-match.prompt.ts";
import { InspectionSha256, utf8ByteLength } from "../inspection/bytes.ts";
import type { ScoreMatchContext } from "./match.ts";
import { encodeAssertionSnapshotJson } from "./snapshot-json.ts";

export type ScoreMatchAuditFailure = {
  readonly state: "unavailable" | "errored";
  readonly code: string;
  readonly message: string;
};
export type ScoreMatchAuditAttempt = {
  readonly ordinal: number;
  readonly transport: "attempted";
  readonly promptCacheKeyOmitted?: true;
  readonly result:
    | { readonly state: "returned"; readonly response: string }
    | { readonly state: "failed"; readonly code: string; readonly message: string }
    | { readonly state: "interrupted" };
};
export type ScoreMatchAuditCall =
  | {
      readonly ordinal: number;
      readonly operation: "score" | "classify" | "extract" | "batchClassify";
      readonly state: "rejected";
      readonly transport: "not-sent";
      readonly failure: ScoreMatchAuditFailure;
    }
  | {
      readonly ordinal: number;
      readonly operation: "score" | "classify" | "extract" | "batchClassify";
      readonly state: "admitted";
      readonly request: string;
      readonly attempts: readonly ScoreMatchAuditAttempt[];
      readonly result:
        | { readonly state: "completed"; readonly output: string }
        | ScoreMatchAuditFailure
        | { readonly state: "interrupted" };
    };
/** Stores the managed scoring definition, input, calls and terminal result; historical audit data is evidence rather than an instruction to rerun the model. */
// Identity/canonical boundary: audit limits are enumerated when hashing and encoding.
export interface ScoreMatchAudit {
  readonly kind: "chat";

  readonly definition: {
    readonly version: string;
    readonly config: string;
    readonly digest: string;
    readonly limits: {
      readonly maxCalls?: number;
      readonly maxMaterialBytes?: number;
      readonly contextWindow?: number;
    };
  };
  readonly input: string;
  /** Present when secrets were removed from the definition or input, which no longer equal what the model received. */
  readonly redacted?: true;
  /** JSON Pointers into input that hold NiceEval conversations. Only these may be trimmed to fit a model. */
  readonly conversations?: readonly string[];
  readonly calls: readonly ScoreMatchAuditCall[];
  readonly result:
    | { readonly state: "measured"; readonly value: number }
    | ScoreMatchAuditFailure
    | { readonly state: "interrupted" };
}
/** Carries chunked audit text with byte lengths and digest for verification; content chunks must be interpreted with their manifest. */
export interface ScoreMatchAuditEnvelope {
  readonly manifest: {
    readonly byteLength: number;
    readonly digest: string;
    readonly chunkByteLengths: readonly number[];
  };
  readonly content: readonly string[];
}
type PrimitiveOptions<K extends keyof ScoreMatchContext["llm"]> = Parameters<ScoreMatchContext["llm"][K]>[0];
export type TypeSafeMapping =
  | { readonly operation: "score"; readonly input: PrimitiveOptions<"score"> }
  | { readonly operation: "classify"; readonly input: PrimitiveOptions<"classify"> }
  | { readonly operation: "batchClassify"; readonly input: PrimitiveOptions<"batchClassify"> };
export type TypeSafeAuditCall =
  | Extract<ScoreMatchAuditCall, { readonly state: "rejected" }>
  | (Omit<Extract<ScoreMatchAuditCall, { readonly state: "admitted" }>, "operation"> & {
      readonly operation: TypeSafeMapping["operation"];
      readonly mapping: TypeSafeMapping;
    });
export interface TypedScoreMatchAudit extends Omit<ScoreMatchAudit, "kind" | "calls"> {
  readonly kind: "typed";

  readonly calls: readonly TypeSafeAuditCall[];
}
export interface ScoreMatchAuditImage {
  readonly imageId: string;
  readonly evidenceIndex: number;
  readonly mediaType: "image/png" | "image/jpeg";
  readonly byteLength: number;
  readonly sha256: string;
  readonly paths: readonly string[];
  readonly label?: string;
}
const AuditImageSchema = Schema.Struct({
  imageId: Schema.String,
  evidenceIndex: Schema.Number,
  mediaType: Schema.Literals(["image/png", "image/jpeg"]),
  byteLength: Schema.Number,
  sha256: Schema.String,
  paths: Schema.Array(Schema.String),
  label: Schema.optionalKey(Schema.String),
});
const decodeAuditImage = Schema.decodeUnknownResult(
  Schema.declare<typeof AuditImageSchema.Type>(
    Schema.is(AuditImageSchema.annotate({ parseOptions: { onExcessProperty: "error" } })),
  ),
);
const AuditLimitsSchema = Schema.Struct({
  maxCalls: Schema.optionalKey(Schema.Number),
  maxMaterialBytes: Schema.optionalKey(Schema.Number),
  contextWindow: Schema.optionalKey(Schema.Number),
});
const decodeAuditLimits = Schema.decodeUnknownResult(
  Schema.declare<typeof AuditLimitsSchema.Type>(
    Schema.is(AuditLimitsSchema.annotate({ parseOptions: { onExcessProperty: "error" } })),
  ),
);
export type ImageScoreMatchAuditCall =
  | Extract<ScoreMatchAuditCall, { readonly state: "rejected" }>
  | {
      readonly ordinal: number;
      readonly operation: ScoreMatchAuditCall["operation"];
      readonly state: "admitted";
      readonly requestTemplate: string;
      /** When present, the original wire digest cannot be verified from the redacted template. */
      readonly wireBodyVerification?: "unavailable-redacted-template";
      readonly wireBody: { readonly byteLength: number; readonly sha256: string };
      readonly attempts: readonly ScoreMatchAuditAttempt[];
      readonly result: Extract<ScoreMatchAuditCall, { readonly state: "admitted" }>["result"];
    };
/** Stores an image-aware scoring audit with image references and call templates; image bytes are read separately through the owning assertion. */
export interface ImageScoreMatchAudit extends Omit<ScoreMatchAudit, "kind" | "calls"> {
  readonly kind: "images";

  readonly images: readonly ScoreMatchAuditImage[];
  readonly calls: readonly ImageScoreMatchAuditCall[];
}
/** Carries sealed PNG or JPEG bytes for one indexed audit image; bytes are image content rather than a filesystem path. */
export interface ScoreMatchAuditImageContent {
  readonly evidenceIndex: number;
  readonly mediaType: "image/png" | "image/jpeg";
  readonly bytes: Uint8Array;
}
/** Current scoring audit variants distinguished by provider and material kind. */
export type ScoreMatchAuditAny = ScoreMatchAudit | TypedScoreMatchAudit | ImageScoreMatchAudit;

/** Result of validating current managed scoring audit evidence. */
export type ScoreMatchAuditReadResult =
  | { readonly state: "available"; readonly audit: ScoreMatchAuditAny }
  | { readonly state: "invalid" };

const encoder = new TextEncoder();

function record(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return Predicate.isObject(value) ? value : undefined;
}

function exact(value: unknown, keys: readonly string[]): Readonly<Record<string, unknown>> | undefined {
  const candidate = record(value);
  if (candidate === undefined) return undefined;
  const ownKeys = Reflect.ownKeys(candidate);
  if (ownKeys.some((key) => typeof key !== "string")) return undefined;
  const actual = (ownKeys as string[]).sort();
  const expected = [...keys].sort();
  if (actual.length !== expected.length || !actual.every((key, index) => key === expected[index])) return undefined;
  const captured: Record<string, unknown> = {};
  for (const key of actual) {
    const descriptor = Reflect.getOwnPropertyDescriptor(candidate, key);
    if (descriptor === undefined || !descriptor.enumerable || !("value" in descriptor)) return undefined;
    captured[key] = descriptor.value;
  }
  return captured;
}

export function canonicalScoreMatchAuditJson(value: unknown): string {
  return encodeAssertionSnapshotJson(value, true);
}

function sha256(value: string): string {
  return new InspectionSha256().update(encoder.encode(value)).digestHex();
}

export function scoreMatchDefinitionDigest(input: {
  readonly version: string;
  readonly config: string;
  readonly limits: ScoreMatchAudit["definition"]["limits"];
}): string {
  return sha256(
    canonicalScoreMatchAuditJson({
      version: input.version,
      config: input.config,
      limits: input.limits,
    }),
  );
}

function positiveInteger(value: unknown, maximum: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= maximum;
}
const text = Schema.is(Schema.NonEmptyString);
function failure(value: unknown): value is ScoreMatchAuditFailure {
  const item = exact(value, ["state", "code", "message"]);
  return (
    item !== undefined &&
    (item.state === "unavailable" || item.state === "errored") &&
    text(item.code) &&
    text(item.message)
  );
}
const unit = Schema.is(unitSchema);

type PrimitiveRequest =
  | { readonly operation: "score" }
  | { readonly operation: "extract"; readonly maxItems: number | undefined }
  | {
      readonly operation: "classify";
      readonly evidenceIds: ReadonlySet<string> | undefined;
      readonly choices: ReadonlySet<string>;
    }
  | { readonly operation: "batch"; readonly choices: ReadonlySet<string>; readonly itemIds: ReadonlySet<string> };

function primitiveRequest(operation: ScoreMatchAuditCall["operation"], value: unknown): PrimitiveRequest | undefined {
  const body = record(value);
  if (body === undefined || !Array.isArray(body.messages)) return undefined;
  const legacy = body.messages.length === 2;
  if (!legacy && body.messages.length !== 3) return undefined;
  if (
    body.prompt_cache_key !== undefined &&
    (legacy || typeof body.prompt_cache_key !== "string" || !/^[a-f0-9]{64}$/u.test(body.prompt_cache_key))
  )
    return undefined;
  if (
    body.reasoning_effort !== undefined &&
    (typeof body.reasoning_effort !== "string" ||
      !(JUDGE_REASONING_EFFORTS as readonly string[]).includes(body.reasoning_effort))
  )
    return undefined;
  const toolChoice = exact(body.tool_choice, ["type", "function"]);
  const chosenFunction = exact(toolChoice?.function, ["name"]);
  if (toolChoice?.type !== "function" || chosenFunction?.name !== "record_score_match") return undefined;
  if (!Array.isArray(body.tools) || body.tools.length !== 1) return undefined;
  const tool = exact(body.tools[0], ["type", "function"]);
  const toolFunction = record(tool?.function);
  if (tool?.type !== "function" || toolFunction?.name !== "record_score_match") return undefined;
  const systemMessage = exact(body.messages[0], ["role", "content"]);
  const userMessage = exact(body.messages[1], ["role", "content"]);
  const criteriaMessage = legacy ? systemMessage : exact(body.messages[2], ["role", "content"]);
  if (
    systemMessage?.role !== "system" ||
    userMessage?.role !== "user" ||
    criteriaMessage?.role !== "system" ||
    typeof systemMessage.content !== "string" ||
    typeof userMessage.content !== "string" ||
    typeof criteriaMessage.content !== "string"
  )
    return undefined;
  let system: unknown;
  let user: unknown;
  let criteria: unknown;
  try {
    system = JSON.parse(systemMessage.content);
    user = JSON.parse(userMessage.content);
    criteria = legacy ? system : JSON.parse(criteriaMessage.content);
  } catch {
    return undefined;
  }
  if (
    canonicalScoreMatchAuditJson(system) !== systemMessage.content ||
    canonicalScoreMatchAuditJson(user) !== userMessage.content ||
    canonicalScoreMatchAuditJson(criteria) !== criteriaMessage.content ||
    (!legacy && !text(exact(system, ["instruction"])?.instruction))
  )
    return undefined;
  function operationSystemKeys(): string[] {
    if (operation === "score") return ["operation", "rubric", "anchors"];
    if (operation === "classify" || operation === "batchClassify") return ["operation", "rubric", "choices"];
    return ["operation", "rubric", ...(Object.hasOwn(record(criteria) ?? {}, "maxItems") ? ["maxItems"] : [])];
  }
  const systemKeys = operationSystemKeys();
  const evidenceIds = operation === "classify" ? record(criteria)?.evidenceIds : undefined;
  if (evidenceIds !== undefined && !validEvidenceIds(evidenceIds)) return undefined;
  const systemInput = exact(criteria, [
    ...systemKeys,
    legacy ? "instruction" : "output",
    ...(evidenceIds === undefined ? [] : ["evidenceIds"]),
  ]);
  const userInput = exact(user, operation === "batchClassify" ? ["material", "items"] : ["material"]);
  if (
    systemInput === undefined ||
    userInput === undefined ||
    !text(legacy ? systemInput.instruction : systemInput.output) ||
    systemInput.operation !== operation ||
    !text(systemInput.rubric)
  )
    return undefined;
  if (operation === "score") {
    if (!Array.isArray(systemInput.anchors) || systemInput.anchors.length < 2) return undefined;
    let previous = -1;
    for (const raw of systemInput.anchors) {
      const anchor = exact(raw, ["measurement", "description"]);
      if (
        anchor === undefined ||
        !unit(anchor.measurement) ||
        anchor.measurement <= previous ||
        !text(anchor.description)
      )
        return undefined;
      previous = anchor.measurement;
    }
    if (record(systemInput.anchors[0])?.measurement !== 0 || record(systemInput.anchors.at(-1))?.measurement !== 1)
      return undefined;
    return { operation: "score" };
  }
  if (operation === "extract") {
    return systemInput.maxItems === undefined || positiveInteger(systemInput.maxItems, Number.MAX_SAFE_INTEGER)
      ? { operation: "extract", maxItems: systemInput.maxItems }
      : undefined;
  }
  if (
    !Array.isArray(systemInput.choices) ||
    systemInput.choices.length < 2 ||
    systemInput.choices.length > 32 ||
    systemInput.choices.some((choice) => !text(choice))
  )
    return undefined;
  const choices = new Set(systemInput.choices as string[]);
  if (choices.size !== systemInput.choices.length) return undefined;
  if (operation === "classify")
    return {
      choices,
      operation: "classify",
      evidenceIds: evidenceIds === undefined ? undefined : new Set(evidenceIds as string[]),
    };
  if (!Array.isArray(userInput.items) || userInput.items.length === 0 || userInput.items.length > 32) return undefined;
  const itemIds = new Set<string>();
  for (const raw of userInput.items) {
    const item = exact(raw, ["id", "text"]);
    if (item === undefined || !text(item.id) || !text(item.text) || itemIds.has(item.id)) return undefined;
    itemIds.add(item.id);
  }
  return { operation: "batch", choices, itemIds };
}

function primitiveOutput(operation: ScoreMatchAuditCall["operation"], output: string, request: string): boolean {
  let value: unknown;
  let requestValue: unknown;
  try {
    value = JSON.parse(output);
    requestValue = JSON.parse(request);
  } catch {
    return false;
  }
  if (canonicalScoreMatchAuditJson(value) !== output || canonicalScoreMatchAuditJson(requestValue) !== request)
    return false;
  const requestInput = primitiveRequest(operation, requestValue);
  if (requestInput === undefined) return false;
  if (requestInput.operation === "score") return isAuditPrimitive.score(value);
  if (requestInput.operation === "classify") {
    const evidenceIds = requestInput.evidenceIds;
    if (evidenceIds === undefined) {
      return isAuditPrimitive.classify(value) && requestInput.choices.has(value.choice);
    }
    return (
      isAuditPrimitive.citedClassify(value) &&
      requestInput.choices.has(value.choice) &&
      validEvidenceIds(value.citations, true) &&
      value.citations.every((id) => evidenceIds.has(id))
    );
  }
  if (requestInput.operation === "extract") {
    return (
      isAuditPrimitive.extract(value) &&
      (requestInput.maxItems === undefined || (value.complete === true && value.items.length <= requestInput.maxItems))
    );
  }
  if (!isAuditPrimitive.batch(value)) return false;
  const ids = new Set<string>();
  for (const result of value.items) {
    if (ids.has(result.id) || !requestInput.choices.has(result.choice)) return false;
    ids.add(result.id);
  }
  return requestInput.itemIds.size === ids.size && [...requestInput.itemIds].every((id) => ids.has(id));
}

function validAttempt(value: unknown, ordinal: number): value is ScoreMatchAuditAttempt {
  const omission = record(value)?.promptCacheKeyOmitted;
  const item = exact(value, [
    "ordinal",
    "transport",
    "result",
    ...(omission === true ? ["promptCacheKeyOmitted"] : []),
  ]);
  if (item === undefined || item.ordinal !== ordinal || item.transport !== "attempted") return false;
  const result = record(item.result);
  if (result?.state === "returned")
    return exact(result, ["state", "response"]) !== undefined && typeof result.response === "string";
  if (result?.state === "failed")
    return exact(result, ["state", "code", "message"]) !== undefined && text(result.code) && text(result.message);
  return result?.state === "interrupted" && exact(result, ["state"]) !== undefined;
}

function validCall(value: unknown, ordinal: number): value is ScoreMatchAuditCall {
  const item = record(value);
  if (
    item === undefined ||
    item.ordinal !== ordinal ||
    !["score", "classify", "extract", "batchClassify"].includes(String(item.operation))
  )
    return false;
  if (item.state === "rejected") {
    return (
      exact(item, ["ordinal", "operation", "state", "transport", "failure"]) !== undefined &&
      item.transport === "not-sent" &&
      failure(item.failure)
    );
  }
  const admitted = exact(item, ["ordinal", "operation", "state", "request", "attempts", "result"]);
  if (
    admitted === undefined ||
    admitted.state !== "admitted" ||
    typeof admitted.request !== "string" ||
    !Array.isArray(admitted.attempts) ||
    admitted.attempts.length > 3 ||
    admitted.attempts.some((attempt, index) => !validAttempt(attempt, index + 1))
  )
    return false;
  try {
    const requestValue: unknown = JSON.parse(admitted.request);
    if (
      canonicalScoreMatchAuditJson(requestValue) !== admitted.request ||
      primitiveRequest(item.operation as ScoreMatchAuditCall["operation"], requestValue) === undefined
    )
      return false;
    const firstOmission = admitted.attempts.findIndex((attempt) => attempt.promptCacheKeyOmitted === true);
    if (
      firstOmission !== -1 &&
      (typeof record(requestValue)?.prompt_cache_key !== "string" ||
        admitted.attempts.slice(firstOmission).some((attempt) => attempt.promptCacheKeyOmitted !== true))
    )
      return false;
  } catch {
    return false;
  }
  const result = record(admitted.result);
  if (result?.state === "completed")
    return (
      exact(result, ["state", "output"]) !== undefined &&
      typeof result.output === "string" &&
      primitiveOutput(item.operation as ScoreMatchAuditCall["operation"], result.output, admitted.request)
    );
  return failure(result) || (result?.state === "interrupted" && exact(result, ["state"]) !== undefined);
}

function exactKeys(value: unknown, keys: readonly string[]): Readonly<Record<string, unknown>> | undefined {
  return exact(value, keys);
}

function validUsage(value: unknown): boolean {
  const usage = exactKeys(value, ["input_tokens", "output_tokens"]);
  return usage !== undefined && Schema.is(typeSafeUsageSchema)(usage);
}

function normalizedProbabilities(
  value: unknown,
  labels: readonly string[],
): Readonly<Record<string, number>> | undefined {
  const input = exactKeys(value, labels);
  if (input === undefined) return undefined;
  try {
    return typeSafeProbabilities(input, labels);
  } catch {
    return undefined;
  }
}

function typeSafeResponse(
  value: unknown,
  questionIds: readonly string[],
): Readonly<Record<string, unknown>> | undefined {
  const response = exactKeys(value, ["model", "answers", "usage"]);
  if (
    response === undefined ||
    !text(response.model) ||
    !validUsage(response.usage) ||
    exactKeys(response.answers, questionIds) === undefined
  )
    return undefined;
  return response;
}

function mappingRequestAndOutput(
  mappingValue: unknown,
  response: string,
  requestModel: unknown,
): { readonly request: string; readonly output: string } | undefined {
  const mapping = exactKeys(mappingValue, ["operation", "input"]);
  if (
    mapping === undefined ||
    !["score", "classify", "batchClassify"].includes(String(mapping.operation)) ||
    !text(requestModel)
  )
    return undefined;
  const operation = mapping.operation as TypeSafeMapping["operation"];
  function mappingInputKeys(): string[] {
    if (operation === "score") return ["rubric", "anchors", "material"];
    if (operation === "classify") return ["rubric", "choices", "material"];
    return ["rubric", "choices", "items", "material"];
  }
  const inputKeys = mappingInputKeys();
  const evidenceIds = operation === "classify" ? record(mapping.input)?.evidenceIds : undefined;
  if (evidenceIds !== undefined && !validEvidenceIds(evidenceIds)) return undefined;
  const input = exactKeys(mapping.input, [...inputKeys, ...(evidenceIds === undefined ? [] : ["evidenceIds"])]);
  if (input === undefined || !text(input.rubric)) return undefined;
  const rubric = input.rubric;
  let parsedResponse: unknown;
  try {
    parsedResponse = JSON.parse(response);
  } catch {
    return undefined;
  }
  if (operation === "score") {
    if (!Array.isArray(input.anchors) || input.anchors.length < 2 || input.anchors.length > 10) return undefined;
    const anchors: Array<{ readonly measurement: number; readonly description: string }> = [];
    let previous = -1;
    for (const raw of input.anchors) {
      const anchor = exactKeys(raw, ["measurement", "description"]);
      if (
        anchor === undefined ||
        !unit(anchor.measurement) ||
        anchor.measurement <= previous ||
        !text(anchor.description)
      )
        return undefined;
      previous = anchor.measurement;
      anchors.push({ measurement: anchor.measurement, description: anchor.description });
    }
    if (anchors[0]?.measurement !== 0 || anchors.at(-1)?.measurement !== 1) return undefined;
    const expectedRequest = (model: unknown): string =>
      canonicalScoreMatchAuditJson({
        model,
        state: { material: input.material },
        questions: {
          q0: {
            type: "score",
            instructions: typesafeMaterialInstructions(rubric),
            criteria: anchors.map((anchor) => anchor.description),
          },
        },
      });
    const parsed = typeSafeResponse(parsedResponse, ["q0"]);
    if (parsed === undefined) return undefined;
    const answers = record(parsed.answers);
    if (answers === undefined) return undefined;
    const answer = exactKeys(answers.q0, ["type", "score", "legend", "probabilities", "confidence"]);
    const labels = anchors.map((_anchor, index) => String(index));
    const legend = exactKeys(answer?.legend, labels);
    const distribution = normalizedProbabilities(answer?.probabilities, labels);
    if (
      answer?.type !== "score" ||
      !unit(answer.confidence) ||
      typeof answer.score !== "number" ||
      !Number.isFinite(answer.score) ||
      legend === undefined ||
      distribution === undefined
    )
      return undefined;
    if (labels.some((label, index) => legend[label] !== anchors[index]?.description)) return undefined;
    const expectedIndex = labels.reduce((sum, label, index) => sum + index * distribution[label]!, 0);
    if (Math.abs(answer.score - expectedIndex) > probabilityTolerance) return undefined;
    return {
      request: expectedRequest(requestModel),
      output: canonicalScoreMatchAuditJson(typeSafeScoreProjection(anchors, labels, distribution)),
    };
  }
  if (
    !Array.isArray(input.choices) ||
    input.choices.length < 2 ||
    input.choices.length > 32 ||
    input.choices.some((choice) => !text(choice)) ||
    new Set(input.choices).size !== input.choices.length
  )
    return undefined;
  const choices = input.choices as string[];
  const criteria = Object.fromEntries(choices.map((choice) => [choice, choice]));
  const items = operation === "batchClassify" ? input.items : undefined;
  if (operation === "batchClassify") {
    if (!Array.isArray(items) || items.length < 1 || items.length > 32) return undefined;
    const itemIds = new Set<string>();
    for (const raw of items) {
      const item = exactKeys(raw, ["id", "text"]);
      if (item === undefined || !text(item.id) || !text(item.text) || itemIds.has(item.id)) return undefined;
      itemIds.add(item.id);
    }
  }
  const typedItems = items as readonly { readonly id: string; readonly text: string }[] | undefined;
  const questionIds = operation === "batchClassify" ? typedItems!.map((_item, index) => `q${index}`) : ["q0"];
  const parsed = typeSafeResponse(parsedResponse, questionIds);
  if (parsed === undefined) return undefined;
  const answers = record(parsed.answers);
  if (answers === undefined) return undefined;
  const decodeChoice = (id: string): { readonly choice: string; readonly rationale: string } | undefined => {
    const answer = exactKeys(answers[id], ["type", "choice", "probabilities", "confidence"]);
    const distribution = normalizedProbabilities(answer?.probabilities, choices);
    if (
      answer?.type !== "choice" ||
      !text(answer.choice) ||
      !choices.includes(answer.choice) ||
      !unit(answer.confidence) ||
      distribution === undefined
    )
      return undefined;
    const maximum = Math.max(...choices.map((choice) => distribution[choice]!));
    if (distribution[answer.choice] !== maximum) return undefined;
    return typeSafeChoiceProjection(answer.choice);
  };
  const state = operation === "batchClassify" ? { material: input.material, items } : { material: input.material };
  const questions =
    operation === "batchClassify"
      ? Object.fromEntries(
          typedItems!.map((_item, index) => [
            `q${index}`,
            {
              type: "choice",
              instructions: typesafeItemInstructions(rubric, index),
              criteria,
            },
          ]),
        )
      : {
          q0: {
            type: "choice",
            instructions: typesafeMaterialInstructions(rubric),
            criteria,
          },
        };
  if (operation === "classify") {
    const output = decodeChoice("q0");
    return output === undefined
      ? undefined
      : {
          request: canonicalScoreMatchAuditJson({ model: requestModel, state, questions }),
          output: canonicalScoreMatchAuditJson(output),
        };
  }
  const outputItems: Array<{ readonly id: string; readonly choice: string; readonly rationale: string }> = [];
  for (let index = 0; index < typedItems!.length; index += 1) {
    const output = decodeChoice(`q${index}`);
    if (output === undefined) return undefined;
    outputItems.push({ id: typedItems![index]!.id, ...output });
  }
  return {
    request: canonicalScoreMatchAuditJson({ model: requestModel, state, questions }),
    output: canonicalScoreMatchAuditJson({ items: outputItems }),
  };
}

function syntheticTypeSafeResponse(mappingValue: unknown): string | undefined {
  const mapping = exactKeys(mappingValue, ["operation", "input"]);
  const input = record(mapping?.input);
  if (mapping === undefined || input === undefined) return undefined;
  if (mapping.operation === "score") {
    if (!Array.isArray(input.anchors) || input.anchors.length < 2) return undefined;
    const legend: Record<string, unknown> = {};
    const probabilities: Record<string, number> = {};
    for (let index = 0; index < input.anchors.length; index += 1) {
      const anchor = record(input.anchors[index]);
      if (anchor === undefined || typeof anchor.description !== "string") return undefined;
      legend[String(index)] = anchor.description;
      probabilities[String(index)] = index === 0 ? 1 : 0;
    }
    return JSON.stringify({
      model: "audit-validator",
      answers: { q0: { type: "score", score: 0, legend, probabilities, confidence: 1 } },
      usage: { input_tokens: 0, output_tokens: 0 },
    });
  }
  if (
    (mapping.operation !== "classify" && mapping.operation !== "batchClassify") ||
    !Array.isArray(input.choices) ||
    input.choices.length < 2 ||
    typeof input.choices[0] !== "string"
  )
    return undefined;
  const probabilities = Object.fromEntries(input.choices.map((choice, index) => [choice, index === 0 ? 1 : 0]));
  const answer = { type: "choice", choice: input.choices[0], probabilities, confidence: 1 };
  if (mapping.operation === "classify")
    return JSON.stringify({
      model: "audit-validator",
      answers: { q0: answer },
      usage: { input_tokens: 0, output_tokens: 0 },
    });
  if (!Array.isArray(input.items) || input.items.length < 1) return undefined;
  return JSON.stringify({
    model: "audit-validator",
    answers: Object.fromEntries(input.items.map((_item, index) => [`q${index}`, answer])),
    usage: { input_tokens: 0, output_tokens: 0 },
  });
}

function validTypeSafeCall(value: unknown, ordinal: number): value is TypeSafeAuditCall {
  const item = record(value);
  if (
    item === undefined ||
    item.ordinal !== ordinal ||
    !["score", "classify", "extract", "batchClassify"].includes(String(item.operation))
  )
    return false;
  if (item.state === "rejected") {
    return (
      exact(item, ["ordinal", "operation", "state", "transport", "failure"]) !== undefined &&
      item.transport === "not-sent" &&
      failure(item.failure)
    );
  }
  const admitted = exact(item, ["ordinal", "operation", "state", "request", "attempts", "result", "mapping"]);
  if (
    admitted === undefined ||
    admitted.state !== "admitted" ||
    item.operation === "extract" ||
    typeof admitted.request !== "string" ||
    !Array.isArray(admitted.attempts) ||
    admitted.attempts.length > 3 ||
    admitted.attempts.some(
      (attempt, index) => !validAttempt(attempt, index + 1) || attempt.promptCacheKeyOmitted === true,
    )
  )
    return false;
  let requestValue: unknown;
  try {
    requestValue = JSON.parse(admitted.request);
  } catch {
    return false;
  }
  if (canonicalScoreMatchAuditJson(requestValue) !== admitted.request) return false;
  const mapping = record(admitted.mapping);
  if (mapping?.operation !== item.operation) return false;
  const syntheticResponse = syntheticTypeSafeResponse(admitted.mapping);
  const reconstructedRequest =
    syntheticResponse === undefined
      ? undefined
      : mappingRequestAndOutput(admitted.mapping, syntheticResponse, record(requestValue)?.model)?.request;
  if (reconstructedRequest !== admitted.request) return false;
  const result = record(admitted.result);
  if (result?.state === "completed") {
    if (exact(result, ["state", "output"]) === undefined || typeof result.output !== "string") return false;
    const last = admitted.attempts.at(-1) as ScoreMatchAuditAttempt | undefined;
    if (last?.result.state !== "returned") return false;
    const reconstructed = mappingRequestAndOutput(admitted.mapping, last.result.response, record(requestValue)?.model);
    return (
      reconstructed !== undefined &&
      reconstructed.request === admitted.request &&
      reconstructed.output === result.output
    );
  }
  return failure(result) || (result?.state === "interrupted" && exact(result, ["state"]) !== undefined);
}

/** Undefined when the pointer names nothing; a JSON document itself holds no undefined. */
export function jsonPointerValue(document: unknown, pointer: string): unknown {
  let value = document;
  for (const segment of jsonPointerSegments(pointer)) {
    if (typeof value !== "object" || value === null || !Object.hasOwn(value, segment)) return undefined;
    value = (value as Record<string, unknown>)[segment];
  }
  return value;
}

export function jsonPointerSegments(pointer: string): readonly string[] {
  return (pointer === "" ? [] : pointer.slice(1).split("/")).map((part) =>
    part.replace(/~1/gu, "/").replace(/~0/gu, "~"),
  );
}

function validConversations(value: unknown, input: string): boolean {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    new Set(value).size === value.length &&
    value.every(
      (path) =>
        typeof path === "string" &&
        (path === "" || path.startsWith("/")) &&
        record(jsonPointerValue(JSON.parse(input), path))?.kind === "conversation-material",
    )
  );
}

function validImages(
  value: unknown,
  input: string,
  contents: readonly ScoreMatchAuditImageContent[] | undefined,
): Map<string, { readonly descriptor: ScoreMatchAuditImage; readonly bytes: Uint8Array }> | undefined {
  if (
    !Array.isArray(value) ||
    value.length < 1 ||
    value.length > 4 ||
    contents === undefined ||
    contents.length !== value.length
  )
    return undefined;
  const result = new Map<string, { readonly descriptor: ScoreMatchAuditImage; readonly bytes: Uint8Array }>();
  const inputValue: unknown = JSON.parse(input);
  let totalBytes = 0;
  let referenceCount = 0;
  const paths = new Set<string>();
  for (let index = 0; index < value.length; index++) {
    const decoded = decodeAuditImage(value[index]);
    if (decoded._tag === "Failure") return undefined;
    const item = decoded.success;
    const content = contents[index];
    if (
      item.imageId !== `image-${index}` ||
      item.evidenceIndex !== index ||
      result.has(item.imageId) ||
      !positiveInteger(item.byteLength, 4 * 1024 * 1024) ||
      !/^[a-f0-9]{64}$/u.test(item.sha256) ||
      item.paths.length < 1 ||
      (item.label !== undefined && item.label.trim().length === 0) ||
      content?.evidenceIndex !== index ||
      content.mediaType !== item.mediaType ||
      content.bytes.byteLength !== item.byteLength ||
      new InspectionSha256().update(content.bytes).digestHex() !== item.sha256
    )
      return undefined;
    const bytes = content.bytes;
    const signature =
      item.mediaType === "image/png"
        ? bytes.length >= 24 &&
          [137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82].every((byte, offset) => bytes[offset] === byte)
        : bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8;
    if (!signature) return undefined;
    for (const path of item.paths) {
      if ((path !== "" && !path.startsWith("/")) || paths.has(path)) return undefined;
      paths.add(path);
      referenceCount += 1;
      totalBytes += bytes.length;
      if (referenceCount > 4 || totalBytes > 8 * 1024 * 1024) return undefined;
      if (jsonPointerValue(inputValue, path) !== `niceeval-image:${item.imageId}`) return undefined;
    }
    result.set(item.imageId, { descriptor: item, bytes });
  }
  return result;
}

function validImageCall(
  value: unknown,
  ordinal: number,
  images: Map<string, { readonly descriptor: ScoreMatchAuditImage; readonly bytes: Uint8Array }>,
): boolean {
  const item = record(value);
  if (item?.state === "rejected") return validCall(value, ordinal);
  const verification = item?.wireBodyVerification;
  const call = exact(value, [
    "ordinal",
    "operation",
    "state",
    "requestTemplate",
    "wireBody",
    "attempts",
    "result",
    ...(verification === "unavailable-redacted-template" ? ["wireBodyVerification"] : []),
  ]);
  const wireBody = exact(call?.wireBody, ["byteLength", "sha256"]);
  if (
    call === undefined ||
    call.ordinal !== ordinal ||
    call.state !== "admitted" ||
    typeof call.requestTemplate !== "string" ||
    wireBody === undefined ||
    !positiveInteger(wireBody.byteLength, 12 * 1024 * 1024) ||
    typeof wireBody.sha256 !== "string" ||
    !/^[a-f0-9]{64}$/u.test(wireBody.sha256)
  )
    return false;
  const request: unknown = JSON.parse(call.requestTemplate);
  if (canonicalScoreMatchAuditJson(request) !== call.requestTemplate) return false;
  const body = record(request);
  if (body === undefined || !Array.isArray(body.messages)) return false;
  const user = exact(body.messages[1], ["role", "content"]);
  if (user?.role !== "user" || !Array.isArray(user.content) || user.content.length < 1) return false;
  const first = exact(user.content[0], ["type", "text"]);
  if (first?.type !== "text" || typeof first.text !== "string") return false;
  const parts: unknown[] = [{ type: "text", text: first.text }];
  let imageBytes = 0;
  if (user.content.length > 5) return false;
  for (const raw of user.content.slice(1)) {
    const part = exact(raw, ["type", "image_url"]);
    const imageUrl = exact(part?.image_url, ["url"]);
    if (part?.type !== "image_url" || typeof imageUrl?.url !== "string" || !imageUrl.url.startsWith("niceeval-image:"))
      return false;
    const image = images.get(imageUrl.url.slice("niceeval-image:".length));
    if (image === undefined) return false;
    imageBytes += image.bytes.byteLength;
    if (imageBytes > 8 * 1024 * 1024) return false;
    parts.push({
      type: "image_url",
      image_url: { url: `data:${image.descriptor.mediaType};base64,${base64Bytes(image.bytes)}` },
    });
  }
  const virtual = canonicalScoreMatchAuditJson({
    ...body,
    messages: body.messages.map((message, index) => (index === 1 ? { role: "user", content: first.text } : message)),
  });
  const normalized = { ...call, request: virtual } as Record<string, unknown>;
  delete normalized.requestTemplate;
  delete normalized.wireBody;
  delete normalized.wireBodyVerification;
  if (!validCall(normalized, ordinal)) return false;
  if (verification === "unavailable-redacted-template") return true;
  const actual = canonicalScoreMatchAuditJson({
    ...body,
    messages: body.messages.map((message, index) => (index === 1 ? { role: "user", content: parts } : message)),
  });
  return utf8ByteLength(actual) === wireBody.byteLength && sha256(actual) === wireBody.sha256;
}

function base64Bytes(bytes: Uint8Array): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let result = "";
  for (let index = 0; index < bytes.length; index += 3) {
    const block = (bytes[index]! << 16) | ((bytes[index + 1] ?? 0) << 8) | (bytes[index + 2] ?? 0);
    result +=
      alphabet[(block >>> 18) & 63] +
      alphabet[(block >>> 12) & 63] +
      (index + 1 < bytes.length ? alphabet[(block >>> 6) & 63] : "=") +
      (index + 2 < bytes.length ? alphabet[block & 63] : "=");
  }
  return result;
}

/** Browser- and Node-neutral strict decoder for the complete managed ScoreMatch audit. */
export function readScoreMatchAudit(
  value: unknown,
  expectedMeasurement?: number,
  imageContent?: readonly ScoreMatchAuditImageContent[],
): ScoreMatchAuditReadResult {
  try {
    const outer = exact(value, ["manifest", "content"]);
    const manifest = exact(outer?.manifest, ["byteLength", "digest", "chunkByteLengths"]);
    if (
      outer === undefined ||
      manifest === undefined ||
      !Array.isArray(outer.content) ||
      outer.content.length === 0 ||
      !Array.isArray(manifest.chunkByteLengths) ||
      manifest.chunkByteLengths.length !== outer.content.length ||
      !positiveInteger(manifest.byteLength, Number.MAX_SAFE_INTEGER) ||
      typeof manifest.digest !== "string" ||
      !/^[a-f0-9]{64}$/u.test(manifest.digest)
    )
      return { state: "invalid" };
    const chunks: string[] = [];
    for (let index = 0; index < outer.content.length; index += 1) {
      const chunk = outer.content[index];
      const bytes = manifest.chunkByteLengths[index];
      if (
        typeof chunk !== "string" ||
        typeof bytes !== "number" ||
        !Number.isSafeInteger(bytes) ||
        bytes <= 0 ||
        bytes > 4 * 1024 ||
        utf8ByteLength(chunk) !== bytes
      )
        return { state: "invalid" };
      chunks.push(chunk);
    }
    const content = chunks.join("");
    if (utf8ByteLength(content) !== manifest.byteLength || sha256(content) !== manifest.digest)
      return { state: "invalid" };
    const parsed = JSON.parse(content) as unknown;
    if (canonicalScoreMatchAuditJson(parsed) !== content) return { state: "invalid" };
    const audit = exact(parsed, [
      ...["kind", "definition", "input", "calls", "result"],
      ...(record(parsed)?.kind === "images" ? ["images"] : []),
      ...["redacted", "conversations"].filter((key) => Object.hasOwn(record(parsed) ?? {}, key)),
    ]);
    const definition = exact(audit?.definition, ["version", "config", "digest", "limits"]);
    const decodedLimits = decodeAuditLimits(definition?.limits);
    if (decodedLimits._tag === "Failure") return { state: "invalid" };
    const limits = decodedLimits.success;
    if (
      audit === undefined ||
      !["chat", "typed", "images"].includes(String(audit.kind)) ||
      definition === undefined ||
      !text(definition.version) ||
      typeof definition.config !== "string" ||
      typeof definition.digest !== "string" ||
      (limits.maxCalls !== undefined && !positiveInteger(limits.maxCalls, Number.MAX_SAFE_INTEGER)) ||
      (limits.maxMaterialBytes !== undefined && !positiveInteger(limits.maxMaterialBytes, Number.MAX_SAFE_INTEGER)) ||
      (limits.contextWindow !== undefined && !positiveInteger(limits.contextWindow, Number.MAX_SAFE_INTEGER))
    )
      return { state: "invalid" };
    const configValue = JSON.parse(definition.config);
    if (
      canonicalScoreMatchAuditJson(configValue) !== definition.config ||
      definition.digest !==
        scoreMatchDefinitionDigest({
          version: definition.version,
          config: definition.config,
          limits,
        })
    )
      return { state: "invalid" };
    const images =
      record(parsed)?.kind === "images" ? validImages(audit.images, audit.input as string, imageContent) : undefined;
    const initialMaterialRejected =
      record(audit.result)?.state === "unavailable" &&
      record(audit.result)?.code === "score-match-material-budget" &&
      Array.isArray(audit.calls) &&
      audit.calls.length === 0;
    if (
      typeof audit.input !== "string" ||
      (audit.redacted !== undefined && audit.redacted !== true) ||
      (audit.conversations !== undefined && !validConversations(audit.conversations, audit.input)) ||
      (limits.maxMaterialBytes !== undefined &&
        utf8ByteLength(audit.input) > limits.maxMaterialBytes &&
        !initialMaterialRejected) ||
      canonicalScoreMatchAuditJson(JSON.parse(audit.input)) !== audit.input ||
      !Array.isArray(audit.calls) ||
      (limits.maxCalls !== undefined &&
        (audit.calls.length > limits.maxCalls + 1 ||
          (audit.calls.length > limits.maxCalls && record(audit.calls.at(-1))?.state !== "rejected"))) ||
      audit.calls.some((call, index) =>
        audit.kind === "chat"
          ? !validCall(call, index + 1)
          : audit.kind === "typed"
            ? !validTypeSafeCall(call, index + 1)
            : !validImageCall(call, index + 1, images!),
      )
    )
      return { state: "invalid" };
    const result = record(audit.result);
    const validResult =
      result?.state === "measured"
        ? exact(result, ["state", "value"]) !== undefined &&
          unit(result.value) &&
          (expectedMeasurement === undefined || Object.is(result.value, expectedMeasurement))
        : failure(result) || (result?.state === "interrupted" && exact(result, ["state"]) !== undefined);
    if (
      !validResult ||
      (result?.state === "measured" &&
        audit.calls.some(
          (call) => record(call)?.state !== "admitted" || record(record(call)?.result)?.state !== "completed",
        ))
    )
      return { state: "invalid" };
    return { state: "available", audit: parsed as ScoreMatchAuditAny };
  } catch {
    return { state: "invalid" };
  }
}

function validEvidenceIds(value: unknown, empty = false): boolean {
  return (
    Array.isArray(value) &&
    (empty || value.length > 0) &&
    value.every((id) => text(id) && id.trim() !== "" && !/[\u0000-\u001f\u007f]/u.test(id)) &&
    new Set(value).size === value.length
  );
}
