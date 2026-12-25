import { randomBytes } from "node:crypto";
import type { FrozenProjectInput } from "../inspection/project-input.ts";
import type { ViewGenerationDescriptor } from "./http-protocol.ts";

export type ViewTarget =
  | { readonly kind: "current"; readonly input: FrozenProjectInput; readonly identity: string }
  | { readonly kind: "history" }
  | { readonly kind: "unavailable"; readonly reason: string };

export type ViewArchiveSource = NonNullable<ViewGenerationDescriptor["archive"]>;

/** One immutable app + pinned Record generation owned by the CLI process. */
export interface ViewGeneration {
  readonly generationId: string;
  readonly appRoot: string;
  readonly recordPath: string;
  readonly recordByteLength: number;
  readonly contentHash: string;
  readonly sourceCutoffIdentity: string;
  readonly target: ViewTarget;
  /** Set while archives stand in for the result store. */
  readonly archive: ViewArchiveSource | undefined;
  /** Idempotently releases the private imported Record generation. */
  readonly retire: () => Promise<void>;
}

export function makeViewGeneration(input: ViewGeneration): ViewGeneration {
  return Object.freeze({ ...input });
}

export function newViewGenerationId(): string {
  return randomBytes(24).toString("base64url");
}
