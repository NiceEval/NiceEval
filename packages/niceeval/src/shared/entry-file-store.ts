import { createHash } from "node:crypto";

/** 纯哈希 entry id:parts 用 ":" 拼接后 sha256,取十六进制前缀。不带可读前缀,只须无碰撞。 */
export function hashEntryId(parts: readonly string[], length = 12): string {
  return createHash("sha256").update(parts.join(":")).digest("hex").slice(0, length);
}
