import {
  decodeInspectionDocument,
  narrowInspectionSuccess,
  type InspectionSuccessDocumentFor,
} from "../../../../../../inspection/public.ts";

type AssertionDocument = InspectionSuccessDocumentFor<"attempt.assertion.detail">;
type PagedAssertion = Extract<AssertionDocument["assertion"], { readonly fields: unknown }>;

export function pagedAssertion(document: AssertionDocument): PagedAssertion | undefined {
  return "fields" in document.assertion ? document.assertion : undefined;
}

/** Reads every page of one Assertion and returns the same document an unpaged read would have produced. */
export async function readPagedAssertion(
  first: AssertionDocument,
  readNext: (continuation: string) => Promise<AssertionDocument>,
): Promise<AssertionDocument> {
  const assertion: Record<string, unknown> = {};
  let open: { readonly path: string; readonly chunks: string[]; nextOffset: number } | undefined;
  let document = first;
  for (;;) {
    const page = pagedAssertion(document);
    if (page === undefined) throw new Error("Assertion page is not a continuation of the same detail.");
    for (const part of page.fields) {
      open ??= { path: part.path, chunks: [], nextOffset: 0 };
      if (open.path !== part.path || open.nextOffset !== part.offset)
        throw new Error(`Assertion page range is not contiguous for ${part.path}.`);
      open.chunks.push(atob(part.base64));
      if (part.nextOffset !== null) {
        open.nextOffset = part.nextOffset;
        continue;
      }
      const bytes = open.chunks.join("");
      if (bytes.length !== part.byteLength) throw new Error(`Assertion page bytes are incomplete for ${part.path}.`);
      restoreField(assertion, part.path, part.encoding === "json" ? parseJson(bytes) : btoa(bytes));
      open = undefined;
    }
    if (page.continuation === undefined) break;
    document = await readNext(page.continuation);
  }
  if (open !== undefined) throw new Error(`Assertion pages ended inside ${open.path}.`);
  const decoded = decodeInspectionDocument({ ...first, assertion });
  if (!decoded.success) throw new Error(decoded.reason);
  const narrowed = narrowInspectionSuccess(decoded.value, "attempt.assertion.detail");
  if (!narrowed.success) throw new Error(narrowed.reason);
  return narrowed.value;
}

function parseJson(binary: string): unknown {
  return JSON.parse(new TextDecoder().decode(Uint8Array.from(binary, (character) => character.charCodeAt(0))));
}

function restoreField(root: Record<string, unknown>, path: string, value: unknown): void {
  const keys = path
    .split("/")
    .slice(1)
    .map((key) => key.replaceAll("~1", "/").replaceAll("~0", "~"));
  let parent: object = root;
  for (const [index, key] of keys.entries()) {
    const next = keys[index + 1];
    if (next === undefined) {
      Object.defineProperty(parent, key, { value, enumerable: true });
      return;
    }
    // Only derived arrays are split into numbered rows.
    if (!Object.hasOwn(parent, key))
      Object.defineProperty(parent, key, { value: /^\d+$/u.test(next) ? [] : {}, enumerable: true });
    parent = Reflect.get(parent, key);
  }
}
