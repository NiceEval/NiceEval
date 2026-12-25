import { createHash } from "node:crypto";

const MAXIMUM_IDENTITY_CODE_UNITS = 16_384;
const encoder = new TextEncoder();

function lengthPrefix(length: number): Uint8Array {
  if (!Number.isSafeInteger(length) || length < 0 || length > 0xffff_ffff) {
    throw new RangeError("canonical tuple component length is outside the supported range");
  }
  const prefix = new Uint8Array(4);
  new DataView(prefix.buffer).setUint32(0, length, false);
  return prefix;
}

function hasUnpairedSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      if (index + 1 >= value.length) return true;
      const next = value.charCodeAt(index + 1);
      if (next < 0xdc00 || next > 0xdfff) return true;
      index += 1;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) return true;
  }
  return false;
}

/** Rejects identities whose UTF-8 encoding would be lossy or unreasonably large. */
export function assertCanonicalIdentity(value: string, field: string): void {
  if (value.length === 0) throw new TypeError(`${field} is empty`);
  if (value.length > MAXIMUM_IDENTITY_CODE_UNITS) throw new TypeError(`${field} exceeds the identity ceiling`);
  if (hasUnpairedSurrogate(value)) throw new TypeError(`${field} contains an unpaired UTF-16 surrogate`);
}

export function compareCanonicalCodeUnits(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

export type TuplePart = string | number | Uint8Array | null;

function updatePart(hash: ReturnType<typeof createHash>, part: TuplePart): void {
  let tag: number;
  let payload: Uint8Array;
  if (typeof part === "string") {
    assertCanonicalIdentity(part, "canonical tuple string");
    tag = 1;
    payload = encoder.encode(part);
  } else if (typeof part === "number") {
    if (!Number.isSafeInteger(part)) throw new TypeError("canonical tuple number is not a safe integer");
    tag = 2;
    payload = encoder.encode(String(part));
  } else if (part === null) {
    tag = 3;
    payload = new Uint8Array(0);
  } else {
    tag = 4;
    payload = part;
  }
  hash.update(Uint8Array.of(tag));
  hash.update(lengthPrefix(payload.byteLength));
  hash.update(payload);
}

/** Domain-separated, type-tagged, length-prefixed tuple hash, fed without materializing its parts. */
export class CanonicalTupleHash {
  readonly #hash = createHash("sha256");

  constructor(domain: string) {
    updatePart(this.#hash, domain);
  }

  add(...parts: readonly TuplePart[]): this {
    for (const part of parts) updatePart(this.#hash, part);
    return this;
  }

  digest(): string {
    return this.#hash.digest("hex");
  }
}

export function hashCanonicalTuple(domain: string, parts: readonly TuplePart[]): string {
  return new CanonicalTupleHash(domain).add(...parts).digest();
}

/** Durable Record identities keep both their domain and canonical tuple order here. */
export function attachmentId(input: {
  readonly runId: string;
  readonly owner: import("../model/core.ts").RecordAttachmentOwner;
  readonly attemptId: string | undefined;
  readonly gradingId: string | undefined;
  readonly family: string;
}): string {
  return hashCanonicalTuple("niceeval.record.attachment-id", [
    input.runId,
    input.owner,
    input.owner === "run" ? null : (input.attemptId ?? null),
    input.owner === "grading" ? (input.gradingId ?? null) : null,
    input.family,
  ]);
}

export function contentId(attachment: string, logicalHandle: string): string {
  return hashCanonicalTuple("niceeval.record.content-id", [attachment, logicalHandle]);
}

export function attachmentLogicalIdentity(
  attachment: string,
  canonicalDigest: string,
  inventoryDigest: string,
): string {
  return hashCanonicalTuple("niceeval.record.attachment-logical-identity", [
    attachment,
    canonicalDigest,
    inventoryDigest,
  ]);
}

export function collectionItemLogicalIdentity(ordinal: number, canonicalDigest: string): string {
  return hashCanonicalTuple("niceeval.record.collection-item-logical-identity", [ordinal, canonicalDigest]);
}
