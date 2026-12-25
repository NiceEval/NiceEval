// @concord-file
// @concord-implements docs/feature/insight/README.md
/** The only spelling of an Attempt address in View: `/attempt/<attempt>` or `/attempt/<attempt>/<grading>`. */
export function attemptRoute(locator: string): string {
  return `/attempt/${locator.replace(/^@/u, "").split("/").map(encodeURIComponent).join("/")}`;
}

export function attemptHref(locator: string, evidence?: { readonly aspect: string; readonly id: string }): string {
  const query = evidence === undefined ? "" : `?${new URLSearchParams({ ...evidence }).toString()}`;
  return `#${attemptRoute(locator)}${query}`;
}
