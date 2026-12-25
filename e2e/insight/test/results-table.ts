import { expect, type Page } from "@playwright/test";

/** Opens the Results table down to the Attempt links, one level per summary; levels already open stay open. */
export async function openAttemptHierarchy(page: Page, levels: readonly RegExp[]): Promise<void> {
  let scope = page.locator("body");
  for (const hasText of levels) {
    const summary = scope.locator("summary.niceeval-table-hierarchy-summary").filter({ hasText });
    await expect(summary).toHaveCount(1);
    const details = summary.locator("xpath=..");
    if ((await details.getAttribute("open")) === null) await summary.click();
    await expect(details).toHaveAttribute("open", "");
    scope = details;
  }
}
