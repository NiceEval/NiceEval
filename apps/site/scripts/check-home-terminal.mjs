// Browser regression for the two home demos. A translator can replace a text
// node between frames, even when the surrounding terminal is still mounted.
import assert from "node:assert/strict";
import { chromium, expect } from "@playwright/test";

const origin = new URL(process.argv[2]).origin;
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });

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
  for (const path of ["/", "/zh"]) {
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
    const flow = page.locator(".term-flow");
    for (const agents of [false, true]) {
      if (agents) await page.locator(".mode-switch button").last().click();
      const command = agents
        ? "READ https://niceeval.com/INIT.md and install niceeval for this repo."
        : "niceeval exp compare";
      const output = flow.locator(agents ? ".appear .cc-tool" : ".appear .pnl-title").first();
      // Wait for the actual animation to start, after hydration of its static last frame.
      await expect(flow.locator(".term-cursor").first()).toBeAttached();
      await expect(output).toBeAttached();
      await translate(flow, command);
      await page.locator(".term-replay").click();
      await expect(flow.locator(".term-cursor").first()).toBeAttached();
      await expect(flow).not.toContainText("translated");
      await expect(output).toBeAttached();
      await expect(flow).toContainText(command);
      assert.deepEqual(errors, [], `Replay failed on ${path} with ${command}`);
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
    console.log(`PASS ${path} terminal replay after text replacement`);
  }
} finally {
  await browser.close();
}
