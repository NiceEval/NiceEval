// Attempt locator 的纯领域契约：编码只依赖持久化 Run 身份，索引忠实保留同一 locator 的
// 全部候选；读取与写入分别在自己的边界解释多候选和碰撞。

export const ATTEMPT_LOCATOR_PREFIX = "@";
const BODY_LENGTH = 12;
const CROCKFORD_BODY_PATTERN = /^[0-9A-HJKMNP-TV-Z]{12}$/;

export type LocatorDecodeResult = { valid: true; scheme: number } | { valid: false; reason: string };

/** 只校验 locator 语法，不查记录索引，也不尝试从单向摘要还原身份。 */
export function decodeAttemptLocator(locator: string): LocatorDecodeResult {
  if (locator.length === 0) return { valid: false, reason: "Locator is empty." };
  if (!locator.startsWith(ATTEMPT_LOCATOR_PREFIX)) {
    return { valid: false, reason: `Locator must start with "${ATTEMPT_LOCATOR_PREFIX}" (got "${locator}").` };
  }
  if (locator.length !== 2 + BODY_LENGTH) {
    return {
      valid: false,
      reason: `Locator "${locator}" must contain one scheme character and a ${BODY_LENGTH}-character body (${2 + BODY_LENGTH} characters total).`,
    };
  }
  const schemeChar = locator[1]!;
  if (!/^[0-9]$/.test(schemeChar)) {
    return { valid: false, reason: `Locator "${locator}" has an invalid scheme character "${schemeChar}".` };
  }
  const body = locator.slice(2);
  if (!CROCKFORD_BODY_PATTERN.test(body)) {
    return {
      valid: false,
      reason: `Locator "${locator}" body must use canonical uppercase Crockford base32 characters (0-9, A-H, J-K, M-N, P-T, V-Z).`,
    };
  }
  return { valid: true, scheme: Number(schemeChar) };
}
