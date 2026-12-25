import { createHash } from "node:crypto";
import type { SQLOutputValue } from "node:sqlite";
import { recordStatement, type RecordDatabase } from "./database.ts";
import { sqliteError } from "./errors.ts";
import { assertCanonicalIdentity } from "./seal.ts";

export type Row = Record<string, SQLOutputValue>;
const DIGEST = /^[0-9a-f]{64}$/u;

export function text(row: Row, field: string): string {
  const value = row[field];
  if (typeof value !== "string") throw sqliteError("record-database-invalid", "decode-row", `${field} is not text`);
  return value;
}

export function integer(row: Row, field: string): number {
  const value = row[field];
  const numeric = typeof value === "bigint" ? Number(value) : value;
  if (typeof numeric !== "number" || !Number.isSafeInteger(numeric)) {
    throw sqliteError("record-database-invalid", "decode-row", `${field} is not a safe integer`);
  }
  return numeric;
}

export function optionalText(row: Row, field: string): string | undefined {
  return row[field] === null || row[field] === undefined ? undefined : text(row, field);
}

export function optionalInteger(row: Row, field: string): number | undefined {
  return row[field] === null || row[field] === undefined ? undefined : integer(row, field);
}

export function bytes(row: Row, field: string): Uint8Array {
  const value = row[field];
  if (!(value instanceof Uint8Array))
    throw sqliteError("record-database-invalid", "decode-row", `${field} is not bytes`);
  return value;
}

export function oneOf<const Values extends readonly string[]>(
  row: Row,
  field: string,
  values: Values,
): Values[number] {
  const value = text(row, field);
  if (!values.includes(value))
    throw sqliteError("record-database-invalid", "decode-row", `${field} has an unsupported value`);
  return value;
}

export function selectRows(
  connection: RecordDatabase,
  sql: string,
  ...parameters: readonly (string | number)[]
): readonly Row[] {
  return recordStatement(connection, sql).all(...parameters);
}

export function digestBytes(value: Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

export function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  for (let index = 0; index < left.byteLength; index += 1) if (left[index] !== right[index]) return false;
  return true;
}

export function transferableBytes(value: Uint8Array): Uint8Array {
  return value.buffer instanceof ArrayBuffer && value.byteOffset === 0 && value.byteLength === value.buffer.byteLength
    ? value
    : Uint8Array.from(value);
}

export function requireDigest(value: string, field: string): void {
  if (!DIGEST.test(value))
    throw sqliteError("record-content-invalid", "persist-record", `${field} is not a lowercase sha256 digest`);
}

export function requireBytesDigest(value: Uint8Array, digest: string, field: string): void {
  requireDigest(digest, `${field}.digest`);
  if (digestBytes(value) !== digest)
    throw sqliteError("record-content-invalid", "persist-record", `${field} bytes do not match their digest`);
}

export function requireIdentity(value: string, field: string): void {
  try {
    assertCanonicalIdentity(value, field);
  } catch (cause) {
    throw sqliteError(
      "record-content-invalid",
      "persist-record",
      cause instanceof Error ? cause.message : `${field} is invalid`,
    );
  }
}

export function requireOrdinal(value: number, field: string): void {
  if (!Number.isSafeInteger(value) || value < 0)
    throw sqliteError("record-content-invalid", "persist-record", `${field} is not a non-negative safe integer`);
}
