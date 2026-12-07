#!/usr/bin/env node
/**
 * Renders the og:video variants of our social share images (H.264 MP4, silent, seamless loop):
 *   public/thumbnail.png       → public/thumbnail.mp4   (thumbnail.html: full animated rebuild)
 *   every blog `coverImage`    → same path, .mp4        (cover.html: motion treatment of the still)
 *
 * Usage (from packages/nextjs). Needs ffmpeg, Google Fonts network access, and the `playwright` package
 * resolvable from here with its Chromium installed; it is not a project dependency, so link it in locally
 * (e.g. `npm i --no-save playwright && npx playwright install chromium`):
 *   node scripts/og-video/render.mjs              # everything
 *   node scripts/og-video/render.mjs thumbnail    # only jobs whose output path contains "thumbnail"
 *
 * After re-rendering, bump the ?v= on the matching URL (defaultOgVideoPath, or the post's
 * `coverVideo`) so social sites refetch, and add `coverVideo` to any new post's frontmatter.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium } from "playwright";

const FPS = 30;
const here = path.dirname(fileURLToPath(import.meta.url));
const nextRoot = path.resolve(here, "../..");
const publicDir = path.join(nextRoot, "public");
const postsDir = path.join(nextRoot, "app/blog/posts");

const even = n => Math.round(n / 2) * 2;

// Pixel size of a PNG/JPEG without extra dependencies.
function imageSize(file) {
  const b = fs.readFileSync(file);
  if (b.readUInt32BE(0) === 0x89504e47) return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) };
  for (let i = 2; i < b.length; ) {
    const marker = b[i + 1];
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { w: b.readUInt16BE(i + 7), h: b.readUInt16BE(i + 5) };
    }
    i += 2 + b.readUInt16BE(i + 2);
  }
  throw new Error(`Unreadable image: ${file}`);
}

function jobs() {
  const list = [{ page: "thumbnail.html", w: 1200, h: 630, out: path.join(publicDir, "thumbnail.mp4") }];
  const covers = new Set();
  for (const file of fs.readdirSync(postsDir).filter(f => f.endsWith(".md"))) {
    const m = fs.readFileSync(path.join(postsDir, file), "utf8").match(/^coverImage:\s*(\S+)\s*$/m);
    if (m) covers.add(m[1]);
  }
  for (const cover of covers) {
    const src = path.join(publicDir, cover);
    const { w, h } = imageSize(src);
    // Normalise to 1200px wide (the OG standard) to keep files small.
    const W = 1200;
    const H = even((h * W) / w);
    const query = new URLSearchParams({ src: pathToFileURL(src).href, w: String(W), h: String(H) });
    list.push({ page: `cover.html?${query}`, w: W, h: H, out: src.replace(/\.(png|jpe?g)$/i, ".mp4") });
  }
  return list;
}

async function render(browser, { page: pageRef, w, h, out }) {
  const page = await browser.newPage({ viewport: { width: w, height: h } });
  await page.goto(`${pathToFileURL(path.join(here, pageRef.split("?")[0])).href}?${pageRef.split("?")[1] ?? ""}`);
  await page.evaluate(async () => {
    await document.fonts.ready;
    await Promise.all([...document.images].map(img => img.decode().catch(() => undefined)));
  });
  const loop = await page.evaluate(() => window.LOOP);
  const frames = Math.round(loop * FPS);

  const ffmpeg = spawn(
    "ffmpeg",
    [
      ...["-y", "-loglevel", "error", "-f", "image2pipe", "-framerate", String(FPS), "-i", "-"],
      ...["-c:v", "libx264", "-preset", "slow", "-crf", "20", "-pix_fmt", "yuv420p"],
      ...["-movflags", "+faststart", "-an", out],
    ],
    { stdio: ["pipe", "inherit", "inherit"] },
  );
  const done = new Promise((resolve, reject) =>
    ffmpeg.on("close", code => (code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code} for ${out}`)))),
  );

  for (let i = 0; i < frames; i++) {
    await page.evaluate(t => window.renderFrame(t), i / FPS);
    const png = await page.screenshot({ type: "png" });
    if (!ffmpeg.stdin.write(png)) await new Promise(r => ffmpeg.stdin.once("drain", r));
  }
  ffmpeg.stdin.end();
  await done;
  await page.close();
  const kb = Math.round(fs.statSync(out).size / 1024);
  console.log(`✔ ${path.relative(nextRoot, out)}  ${w}x${h}  ${loop}s  ${kb} KB`);
}

const filter = process.argv[2];
const browser = await chromium.launch({ args: ["--allow-file-access-from-files"] });
try {
  for (const job of jobs().filter(j => !filter || j.out.includes(filter))) await render(browser, job);
} finally {
  await browser.close();
}
