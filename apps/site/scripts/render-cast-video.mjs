#!/usr/bin/env node
// Renders an asciicast v2 (.cast) file to crisp WebM, MP4, and poster PNG
// using the exact same `asciinema-player` bundle and NiceEval dark palette as `apps/site`.
//
// Usage:
//   node apps/site/scripts/render-cast-video.mjs

import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const __dirname = dirname(fileURLToPath(import.meta.url));
const siteDir = resolve(__dirname, "..");
const repoRoot = resolve(siteDir, "../..");

const castPath = join(siteDir, "public/casts/niceeval-cli.cast");
const mediaDir = join(repoRoot, "apps/docs-site/media");
mkdirSync(mediaDir, { recursive: true });

const mp4Path = join(mediaDir, "niceeval-demo.mp4");
const webmPath = join(mediaDir, "niceeval-demo.webm");
const posterPath = join(mediaDir, "niceeval-demo-poster.png");

const castText = readFileSync(castPath, "utf8");
const lines = castText.trim().split("\n");
const header = JSON.parse(lines[0]);
const lastEvent = JSON.parse(lines[lines.length - 1]);
const duration = Math.max(1, Number(lastEvent[0]));
const fps = 20;
const totalFrames = Math.ceil(duration * fps) + 1;

const playerJs = readFileSync(
  join(siteDir, "node_modules/asciinema-player/dist/bundle/asciinema-player.min.js"),
  "utf8",
);
const playerCss = readFileSync(join(siteDir, "node_modules/asciinema-player/dist/bundle/asciinema-player.css"), "utf8");

const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>${playerCss}</style>
<style>
  :root {
    --bg: #050505;
    --panel: #0b0b0b;
    --panel-2: #111111;
    --line: #262626;
    --line-strong: #343434;
    --text: #ededed;
    --muted: #a1a1aa;
    --soft: #808088;
    --good: #3ddc97;
    --bad: #ff6b6b;
    --warn: #e8b84a;
    --accent: #cbd6dc;
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    background: var(--bg);
    color: var(--text);
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace;
  }
  .frame {
    width: 960px;
    padding: 16px;
    background: var(--bg);
  }
  .win {
    border: 1px solid var(--line-strong);
    background: var(--panel);
  }
  .head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    height: 36px;
    padding: 0 14px;
    border-bottom: 1px solid var(--line);
    background: var(--panel-2);
    color: var(--soft);
    font-size: 12px;
    letter-spacing: 0.02em;
  }
  .head-right {
    color: var(--soft);
    font-size: 11px;
  }
  #player {
    padding: 10px 14px 12px;
    background: var(--panel);
  }
  .asciinema-player-theme-niceeval {
    --term-color-foreground: #ededed;
    --term-color-background: #0b0b0b;
    --term-color-0: #18181b;
    --term-color-1: #ff6b6b;
    --term-color-2: #3ddc97;
    --term-color-3: #e8b84a;
    --term-color-4: #60a5fa;
    --term-color-5: #c084fc;
    --term-color-6: #67e8f9;
    --term-color-7: #d4d4d8;
    --term-color-8: #808088;
    --term-color-9: #ff6b6b;
    --term-color-10: #3ddc97;
    --term-color-11: #e8b84a;
    --term-color-12: #93c5fd;
    --term-color-13: #d8b4fe;
    --term-color-14: #a5f3fc;
    --term-color-15: #ffffff;
  }
  .ap-wrapper {
    background: var(--panel) !important;
  }
  .ap-player {
    background: var(--panel) !important;
  }
  .ap-overlay,
  .ap-overlay-start,
  .ap-overlay-loader,
  .ap-control-bar {
    display: none !important;
  }
  .ap-term {
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace !important;
    line-height: 1.45 !important;
  }
</style>
</head>
<body>
  <div class="frame" id="capture">
    <div class="win">
      <div class="head">
        <span>niceeval</span>
        <span class="head-right">exp compare · show</span>
      </div>
      <div id="player"></div>
    </div>
  </div>
  <script>${playerJs}</script>
  <script>
    window.__mountPlayer = async (castText, cols, rows) => {
      const el = document.getElementById("player");
      window.__player = AsciinemaPlayer.create(
        { data: castText },
        el,
        {
          cols,
          rows,
          fit: "width",
          controls: false,
          autoPlay: false,
          preload: true,
          theme: "niceeval",
          terminalLineHeight: 1.45,
          terminalFontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace',
        },
      );
      await new Promise((r) => setTimeout(r, 250));
      await window.__player.seek(0);
    };
  </script>
</body>
</html>`;

function spawnFfmpeg(args) {
  return spawn("ffmpeg", args, { stdio: ["pipe", "ignore", "pipe"] });
}

const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || "/run/current-system/sw/bin/chromium",
});

try {
  const page = await browser.newPage({
    viewport: { width: 1020, height: 760 },
    deviceScaleFactor: 2,
  });
  await page.setContent(html, { waitUntil: "load" });
  await page.evaluate(({ text, cols, rows }) => window.__mountPlayer(text, cols, rows), {
    text: castText,
    cols: header.width,
    rows: header.height,
  });

  const capture = page.locator("#capture");
  const box = await capture.boundingBox();
  if (!box) throw new Error("Failed to measure capture box");
  console.log(
    `Rendering ${totalFrames} frames (${duration.toFixed(2)}s @ ${fps}fps), box=${Math.round(box.width)}x${Math.round(box.height)} (2x retina)`,
  );

  // Ensure even pixel dimensions for H.264/VP9 (pad/scale filter handles exact parity).
  const ffMp4 = spawnFfmpeg([
    "-y",
    "-f",
    "image2pipe",
    "-vcodec",
    "png",
    "-r",
    String(fps),
    "-i",
    "-",
    "-vf",
    "scale=trunc(iw/2)*2:trunc(ih/2)*2",
    "-c:v",
    "libx264",
    "-preset",
    "slow",
    "-crf",
    "22",
    "-pix_fmt",
    "yuv420p",
    "-movflags",
    "+faststart",
    mp4Path,
  ]);
  const ffWebm = spawnFfmpeg([
    "-y",
    "-f",
    "image2pipe",
    "-vcodec",
    "png",
    "-r",
    String(fps),
    "-i",
    "-",
    "-vf",
    "scale=trunc(iw/2)*2:trunc(ih/2)*2",
    "-c:v",
    "libvpx-vp9",
    "-crf",
    "30",
    "-b:v",
    "0",
    "-deadline",
    "good",
    "-cpu-used",
    "2",
    "-pix_fmt",
    "yuv420p",
    webmPath,
  ]);

  let mp4Err = "";
  let webmErr = "";
  ffMp4.stderr.on("data", (d) => (mp4Err += d.toString()));
  ffWebm.stderr.on("data", (d) => (webmErr += d.toString()));

  const writeFrame = (proc, buf) =>
    new Promise((resolveWrite, rejectWrite) => {
      if (proc.stdin.write(buf)) return resolveWrite();
      proc.stdin.once("drain", resolveWrite);
      proc.stdin.once("error", rejectWrite);
    });

  let lastBuf = null;
  for (let i = 0; i < totalFrames; i++) {
    const t = Math.min(duration, i / fps);
    await page.evaluate((timeSec) => window.__player.seek(timeSec), t);
    // Let solid-js flush DOM paint cleanly
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    const buf = await capture.screenshot({ type: "png" });
    lastBuf = buf;
    await Promise.all([writeFrame(ffMp4, buf), writeFrame(ffWebm, buf)]);
  }

  if (lastBuf) {
    writeFileSync(posterPath, lastBuf);
  }

  ffMp4.stdin.end();
  ffWebm.stdin.end();

  const waitExit = (proc, name, getErr) =>
    new Promise((res, rej) => {
      proc.on("close", (code) => {
        if (code === 0) res();
        else rej(new Error(`${name} failed (${code}):\n${getErr()}`));
      });
    });

  await Promise.all([waitExit(ffMp4, "ffmpeg mp4", () => mp4Err), waitExit(ffWebm, "ffmpeg webm", () => webmErr)]);

  console.log(`Rendered:\n  ${mp4Path}\n  ${webmPath}\n  ${posterPath}`);
} finally {
  await browser.close();
}
