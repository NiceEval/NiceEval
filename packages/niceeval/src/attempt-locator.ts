import * as Schema from "effect/Schema";

import type { AttemptId } from "./record/index.ts";
import type { GradingDocument } from "./record/model/core.ts";

/** Canonical, human-facing alias for one exact durable AttemptId. */
export type AttemptLocator = string & { readonly __brand: "AttemptLocator" };

export const ATTEMPT_LOCATOR_PATTERN = /^@1[0-9A-HJKMNP-TV-Z]{12}$/;

export const AttemptLocatorSchema: Schema.Codec<AttemptLocator, string> = Schema.String.pipe(
  Schema.refine((value): value is AttemptLocator => ATTEMPT_LOCATOR_PATTERN.test(value), {
    identifier: "AttemptLocator",
    description: "a canonical @-prefixed Attempt locator",
  }),
);

/** An Attempt locator, optionally followed by `/` and the ID of one of its gradings. */
export const GRADED_LOCATOR_PATTERN = /^(@1[0-9A-HJKMNP-TV-Z]{12})(?:\/([0-9A-HJKMNP-TV-Z]{6}))?$/;

export interface GradedLocator {
  readonly attempt: AttemptLocator;
  /** Absent for the grading made during the execution. */
  readonly gradingId: string | undefined;
}

export function parseGradedLocator(input: string): GradedLocator | undefined {
  const match = GRADED_LOCATOR_PATTERN.exec(input);
  return match === null ? undefined : { attempt: match[1] as AttemptLocator, gradingId: match[2] };
}

/** The locator that opens exactly this grading. The short form always means the grading made during the execution. */
export function encodeGradedLocator(grading: Pick<GradingDocument, "attemptId" | "gradingId" | "cause">): string {
  const attempt = encodeAttemptLocator(grading.attemptId);
  return grading.cause === "executed" ? attempt : `${attempt}/${grading.gradingId}`;
}

const CROCKFORD_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const SHA256_INITIAL = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);
const SHA256_ROUND = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98,
  0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8,
  0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819,
  0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
  0xc67178f2,
]);

export interface AttemptLocatorMalformed {
  readonly code: "attempt-locator-malformed";
  readonly input: string;
}

export type AttemptLocatorParseResult =
  | { readonly valid: true; readonly locator: AttemptLocator }
  | { readonly valid: false; readonly error: AttemptLocatorMalformed };

/** Strict parser: no trimming, case folding, fuzzy Crockford characters, or legacy @UUID. */
export function parseAttemptLocator(input: string): AttemptLocatorParseResult {
  return ATTEMPT_LOCATOR_PATTERN.test(input)
    ? { valid: true as const, locator: input as AttemptLocator }
    : {
        valid: false as const,
        error: { code: "attempt-locator-malformed" as const, input },
      };
}

/**
 * SHA-256(exact AttemptId UTF-8), first 60 bits, big-endian Crockford base32.
 * The implementation is runtime-neutral so Node CLI and browser Reports share
 * one encoder without depending on Node crypto or asynchronous Web Crypto.
 */
export function encodeAttemptLocator(attemptId: AttemptId): AttemptLocator {
  const digest = sha256(new TextEncoder().encode(attemptId));
  let prefix = 0n;
  for (let index = 0; index < 8; index += 1) {
    prefix = (prefix << 8n) | BigInt(digest[index]!);
  }
  prefix >>= 4n;
  let body = "";
  for (let index = 0; index < 12; index += 1) {
    body = CROCKFORD_ALPHABET[Number(prefix & 31n)]! + body;
    prefix >>= 5n;
  }
  return `@1${body}` as AttemptLocator;
}

function rotateRight(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits));
}

/** Small synchronous SHA-256 used only for bounded AttemptId strings. */
function sha256(input: Uint8Array): Uint8Array {
  const paddedLength = Math.ceil((input.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLength);
  padded.set(input);
  padded[input.length] = 0x80;
  const paddedView = new DataView(padded.buffer);
  const bitLength = input.length * 8;
  paddedView.setUint32(paddedLength - 8, Math.floor(bitLength / 0x1_0000_0000));
  paddedView.setUint32(paddedLength - 4, bitLength >>> 0);

  const state = new Uint32Array(SHA256_INITIAL);
  const words = new Uint32Array(64);
  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let index = 0; index < 16; index += 1) {
      words[index] = paddedView.getUint32(offset + index * 4);
    }
    for (let index = 16; index < 64; index += 1) {
      const prior15 = words[index - 15]!;
      const prior2 = words[index - 2]!;
      const sigma0 = rotateRight(prior15, 7) ^ rotateRight(prior15, 18) ^ (prior15 >>> 3);
      const sigma1 = rotateRight(prior2, 17) ^ rotateRight(prior2, 19) ^ (prior2 >>> 10);
      words[index] = (words[index - 16]! + sigma0 + words[index - 7]! + sigma1) >>> 0;
    }

    let a = state[0]!;
    let b = state[1]!;
    let c = state[2]!;
    let d = state[3]!;
    let e = state[4]!;
    let f = state[5]!;
    let g = state[6]!;
    let h = state[7]!;
    for (let index = 0; index < 64; index += 1) {
      const sum1 = rotateRight(e, 6) ^ rotateRight(e, 11) ^ rotateRight(e, 25);
      const choose = (e & f) ^ (~e & g);
      const temp1 = (h + sum1 + choose + SHA256_ROUND[index]! + words[index]!) >>> 0;
      const sum0 = rotateRight(a, 2) ^ rotateRight(a, 13) ^ rotateRight(a, 22);
      const majority = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (sum0 + majority) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    state[0] = (state[0]! + a) >>> 0;
    state[1] = (state[1]! + b) >>> 0;
    state[2] = (state[2]! + c) >>> 0;
    state[3] = (state[3]! + d) >>> 0;
    state[4] = (state[4]! + e) >>> 0;
    state[5] = (state[5]! + f) >>> 0;
    state[6] = (state[6]! + g) >>> 0;
    state[7] = (state[7]! + h) >>> 0;
  }

  const digest = new Uint8Array(32);
  const digestView = new DataView(digest.buffer);
  state.forEach((word, index) => digestView.setUint32(index * 4, word));
  return digest;
}

/** An Attempt locator, optionally followed by `/` and the ID of one of its gradings. */
export const GRADED_LOCATOR_PATTERN = /^(@1[0-9A-HJKMNP-TV-Z]{12})(?:\/([0-9A-HJKMNP-TV-Z]{6}))?$/;

export interface GradedLocator {
  readonly attempt: AttemptLocator;
  /** Absent for the grading made during the execution. */
  readonly gradingId: string | undefined;
}

export function parseGradedLocator(input: string): GradedLocator | undefined {
  const match = GRADED_LOCATOR_PATTERN.exec(input);
  return match === null ? undefined : { attempt: match[1] as AttemptLocator, gradingId: match[2] };
}

/** The locator that opens exactly this grading. The short form always means the grading made during the execution. */
export function encodeGradedLocator(grading: Pick<GradingDocument, "attemptId" | "gradingId" | "cause">): string {
  const attempt = encodeAttemptLocator(grading.attemptId);
  return grading.cause === "executed" ? attempt : `${attempt}/${grading.gradingId}`;
}
