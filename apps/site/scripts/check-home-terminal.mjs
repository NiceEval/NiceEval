// Browser regression for the two home asciinema-player demos, copy feedback,
// and AgentLoop keyboard navigation.
import assert from "node:assert/strict";
import { chromium, expect } from "@playwright/test";

const origin = new URL(process.argv[2]).origin;
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || "/run/current-system/sw/bin/chromium",
});

async function translate(locator, text) {
  await locator.evaluate((element, target) => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node.textContent.trimEnd() !== target) continue;
      const replacement = document.createElement("font");
      replacement.textContent = "translated";
      node.replaceWith(replacement);
      return;
    }
    throw new Error(`Missing text: ${target}`);
  }, text);
}

try {
  for (const { path, missingReferrer } of [{ path: "/" }, { path: "/zh" }, { path: "/", missingReferrer: true }]) {
    const page = await browser.newPage({ reducedMotion: "no-preference" });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => {
      if (message.type() === "error") errors.push(message.text());
    });
    await page.route("**/*", (route) => {
      const url = new URL(route.request().url());
      return url.origin === origin && !url.pathname.startsWith("/_vercel/")
        ? route.continue()
        : route.fulfill({ status: 200, body: "" });
    });
    if (missingReferrer) {
      await page.addInitScript(() => Object.defineProperty(document, "referrer", { value: undefined }));
    }
    await page.addInitScript(() => {
      let copied = false;
      Object.defineProperty(navigator, "clipboard", {
        value: {
          async writeText() {
            if (copied) throw new DOMException("Copy denied", "NotAllowedError");
            copied = true;
          },
        },
      });
    });
    await page.goto(origin + path);

    for (const agents of [false, true]) {
      if (agents) await page.locator(".mode-switch button").last().click();
      const term = page.locator(".term-cast-screen .ap-term");
      await expect(term).toBeVisible({ timeout: 10_000 });
      const expectedText = agents ? "Claude Code" : "niceeval";
      await expect(term).toContainText(expectedText, { timeout: 10_000 });
      await page.locator(".term-replay").click();
      await expect(term).toContainText(expectedText, { timeout: 10_000 });
      assert.deepEqual(errors, [], `Terminal cast playback failed on ${path} (agents=${agents})`);
    }

    const copy = page.locator(".copy-row button");
    await copy.click();
    const status = page.getByRole("status");
    await expect(status).toHaveAttribute("data-state", "success");
    await translate(status, await status.innerText());
    await copy.click();
    await expect(status).toHaveAttribute("data-state", "error");
    await expect(status).not.toContainText("translated");

    // A populated transcript row becomes a blank line in the next step.
    await page.locator("#loop-tab-0").focus();
    const row = page.locator("#loop-panel .term-line").nth(5);
    await translate(row, (await row.textContent()).trimEnd());
    await page.keyboard.press("ArrowRight");
    await expect(page.locator("#loop-tab-1")).toHaveAttribute("aria-selected", "true");
    await expect(row).toHaveText("");
    assert.deepEqual(errors, []);
    await page.close();
    console.log(
      `PASS ${path} asciinema terminal playback & copy feedback${missingReferrer ? " without referrer" : ""}`,
    );
  }
} finally {
  await browser.close();
}
