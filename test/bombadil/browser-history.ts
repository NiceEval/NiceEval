function isStaleTraversalError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const name = Reflect.get(error, "name");
  return name === "InvalidStateError" || name === "AbortError";
}

export async function traverseViewHistory(navigation: Navigation, direction: "back" | "forward"): Promise<void> {
  const canTraverse = direction === "back" ? navigation.canGoBack : navigation.canGoForward;
  if (!canTraverse) return;
  const result = navigation[direction]();
  // Navigation API rejects both `committed` and `finished` when a concurrent
  // history replacement invalidates the target entry key.
  result.committed?.catch(() => {});
  try {
    await result.finished;
  } catch (error) {
    if (!isStaleTraversalError(error)) throw error;
  }
}
