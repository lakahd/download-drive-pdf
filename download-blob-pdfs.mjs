#!/usr/bin/env node
/**
 * Visits one or more URLs in Playwright, injects jsPDF logic to collect
 * <img src="blob:..."> into a PDF, and saves each download under ./downloads.
 *
 * Usage:
 *   node download-blob-pdfs.mjs "https://example.com/page1" "https://example.com/page2"
 *   node download-blob-pdfs.mjs --file urls.txt
 */

import { chromium } from "playwright";
import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const OUT_DIR = join(__dirname, "downloads");

/** Navigation: full load + (best-effort) network quiet before scrolling. */
const GOTO_TIMEOUT_MS = 120_000;
const NETWORKIDLE_TIMEOUT_MS = 35_000;
/** Scroll: step size as fraction of viewport height, pause between steps (lazy images). */
const SCROLL_VIEWPORT_FRACTION = 0.88;
const SCROLL_STEP_PAUSE_MS = 450;
/** Stop when bottom reached and document height unchanged this many checks. */
const SCROLL_STABLE_PASSES = 4;
/** After scrolling, wait for <img> complete; 0 disables. */
const IMAGES_IDLE_TIMEOUT_MS = 60_000;
/** Extra settle time before PDF (animations, late blob URLs). */
const PRE_DOWNLOAD_SETTLE_MS = 1200;

function parseArgs() {
  const argv = process.argv.slice(2);
  const urls = [];
  let file = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--file" && argv[i + 1]) {
      file = argv[++i];
      continue;
    }
    if (argv[i].startsWith("-")) continue;
    urls.push(argv[i]);
  }
  return { file, urls };
}

async function loadUrls() {
  const { file, urls } = parseArgs();
  if (file) {
    const text = await readFile(file, "utf8");
    const fromFile = text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#"));
    return [...urls, ...fromFile];
  }
  return urls;
}

/** Page script: load jsPDF, rasterize blob: images, trigger save (download). */
function injectPdfFromBlobImages() {
  return new Promise((resolve, reject) => {
    const cdn =
      "https://cdnjs.cloudflare.com/ajax/libs/jspdf/1.3.2/jspdf.min.js";

    let policy;
    try {
      if (window.trustedTypes && window.trustedTypes.createPolicy) {
        policy = window.trustedTypes.createPolicy("cursorBlobPdf", {
          createScriptURL: (url) => url,
        });
      }
    } catch {
      /* policy name may already exist */
    }

    const script = document.createElement("script");
    script.onerror = () =>
      reject(new Error("Failed to load jsPDF from CDN"));

    script.onload = function () {
      try {
        const pdf = new jsPDF();
        const elements = document.getElementsByTagName("img");
        const blobImgs = [];
        for (let i = 0; i < elements.length; i++) {
          const img = elements[i];
          if (!/^blob:/.test(img.src)) continue;
          blobImgs.push(img);
        }
        let added = 0;
        for (let i = 0; i < blobImgs.length; i++) {
          const img = blobImgs[i];
          const canvas = document.createElement("canvas");
          const ctx = canvas.getContext("2d");
          canvas.width = img.naturalWidth || img.width;
          canvas.height = img.naturalHeight || img.height;
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          const imgData = canvas.toDataURL("image/jpeg", 1.0);
          pdf.addImage(imgData, "JPEG", 0, 0);
          if (i < blobImgs.length - 1) pdf.addPage();
          added++;
        }
        if (added === 0) {
          pdf.setFontSize(12);
          pdf.text("No blob: images found on this page.", 10, 10);
        }
        let fileName = document.title
          .toLowerCase()
          .replace(/[^a-z0-9\s]/gi, "")
          .trim()
          .replace(/\s+/g, "-");
        if (!fileName) fileName = "document";
        pdf.save(fileName + ".pdf");
        resolve({ fileName: fileName + ".pdf", blobImages: added });
      } catch (e) {
        reject(e);
      }
    };

    script.src = policy ? policy.createScriptURL(cdn) : cdn;
    document.body.appendChild(script);
  });
}

function safeBasename(name) {
  return name.replace(/[/\\?%*:|"<>]/g, "-").slice(0, 200);
}

async function waitAfterGoto(page) {
  await page
    .waitForLoadState("networkidle", { timeout: NETWORKIDLE_TIMEOUT_MS })
    .catch(() => {});
}

/**
 * One step: pick the element with the largest vertical overflow (often an app shell
 * div, not the window), bump scrollTop, and fire a synthetic wheel for listeners.
 */
async function scrollOneStepDom(page, fraction) {
  return page.evaluate((fr) => {
    function collectScrollableElements() {
      const out = [];
      const walk = (node) => {
        if (!node || node.nodeType !== 1) return;
        const tag = node.tagName;
        if (tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT") return;
        let cs;
        try {
          cs = getComputedStyle(node);
        } catch {
          return;
        }
        if (!/(auto|scroll|overlay)/.test(cs.overflowY)) {
          for (const c of node.children) walk(c);
          return;
        }
        if (node.scrollHeight > node.clientHeight + 2) out.push(node);
        for (const c of node.children) walk(c);
      };
      if (document.body) walk(document.body);
      const se = document.scrollingElement || document.documentElement;
      if (se.scrollHeight > se.clientHeight + 2) out.push(se);
      out.sort(
        (a, b) =>
          b.scrollHeight -
          b.clientHeight -
          (a.scrollHeight - a.clientHeight)
      );
      const seen = new Set();
      return out.filter((n) => (seen.has(n) ? false : (seen.add(n), true)));
    }
    function primaryScroller() {
      const list = collectScrollableElements();
      return list[0] || document.documentElement;
    }
    const el = primaryScroller();
    const delta = Math.max(160, Math.floor(window.innerHeight * fr));
    const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
    const beforeTop = el.scrollTop;
    el.scrollTop = Math.min(maxTop, el.scrollTop + delta);
    try {
      el.dispatchEvent(
        new WheelEvent("wheel", {
          deltaY: delta,
          bubbles: true,
          clientX: Math.floor(window.innerWidth / 2),
          clientY: Math.floor(window.innerHeight / 2),
        })
      );
    } catch {
      /* ignore */
    }
    const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
    const atBottom = el.scrollTop >= maxScroll - 24;
    return {
      scrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      atBottom,
      moved: el.scrollTop > beforeTop + 0.5,
    };
  }, fraction);
}

async function scrollAllContainersToEnd(page) {
  await page.evaluate(() => {
    const visit = (node) => {
      if (!node || node.nodeType !== 1) return;
      let cs;
      try {
        cs = getComputedStyle(node);
      } catch {
        return;
      }
      if (
        /(auto|scroll|overlay)/.test(cs.overflowY) &&
        node.scrollHeight > node.clientHeight
      ) {
        node.scrollTop = node.scrollHeight;
      }
      for (const c of node.children) visit(c);
    };
    if (document.body) visit(document.body);
    const se = document.scrollingElement || document.documentElement;
    se.scrollTop = se.scrollHeight;
    window.scrollTo({
      top: Math.max(
        document.body?.scrollHeight ?? 0,
        document.documentElement?.scrollHeight ?? 0
      ),
      left: 0,
      behavior: "auto",
    });
  });
}

/**
 * Alternates DOM scrollTop on the real scroll container + Playwright wheel at the
 * viewport center so you see movement and wheel-only lazy loaders still run.
 */
async function scrollPageUntilFullyLoaded(page) {
  const vp = page.viewportSize() || { width: 1280, height: 720 };
  const cx = Math.floor(vp.width / 2);
  const cy = Math.floor(vp.height / 2);
  const wheelDelta = Math.max(
    200,
    Math.floor(vp.height * SCROLL_VIEWPORT_FRACTION)
  );
  await page.mouse.move(cx, cy);

  let stable = 0;
  let lastHeight = -1;

  for (let i = 0; i < 180; i++) {
    const m = await scrollOneStepDom(page, SCROLL_VIEWPORT_FRACTION);
    await page.mouse.wheel(0, wheelDelta);
    await new Promise((r) => setTimeout(r, SCROLL_STEP_PAUSE_MS));

    if (m.atBottom && m.scrollHeight === lastHeight) {
      stable += 1;
      if (stable >= SCROLL_STABLE_PASSES) break;
    } else {
      stable = 0;
    }
    lastHeight = m.scrollHeight;

    if (!m.atBottom && !m.moved) {
      await page.keyboard.press("PageDown");
      await new Promise((r) => setTimeout(r, 200));
    }
  }

  await scrollAllContainersToEnd(page);
  await new Promise((r) => setTimeout(r, SCROLL_STEP_PAUSE_MS));
}

async function waitForImagesSettled(page) {
  if (IMAGES_IDLE_TIMEOUT_MS <= 0) return;
  await page
    .waitForFunction(
      () => {
        const imgs = Array.from(document.images);
        if (imgs.length === 0) return true;
        return imgs.every((img) => img.complete);
      },
      { timeout: IMAGES_IDLE_TIMEOUT_MS }
    )
    .catch(() => {});
}

async function preparePageBeforePdf(page) {
  await waitAfterGoto(page);
  await scrollPageUntilFullyLoaded(page);
  await waitForImagesSettled(page);
  await new Promise((r) => setTimeout(r, PRE_DOWNLOAD_SETTLE_MS));
}

async function main() {
  const urls = await loadUrls();
  if (!urls.length) {
    console.error(
      "No URLs. Pass them as arguments or use --file urls.txt (one URL per line)."
    );
    process.exit(1);
  }

  await mkdir(OUT_DIR, { recursive: true });

  const browser = await chromium.launch({ headless: false });
  const context = await browser.newContext({
    acceptDownloads: true,
  });

  for (let i = 0; i < urls.length; i++) {
    const url = urls[i];
    const page = await context.newPage();
    console.log(`[${i + 1}/${urls.length}] ${url}`);

    try {
      await page.goto(url, {
        waitUntil: "load",
        timeout: GOTO_TIMEOUT_MS,
      });
      await preparePageBeforePdf(page);

      const downloadPromise = page.waitForEvent("download", {
        timeout: 120000,
      });

      const meta = await page.evaluate(injectPdfFromBlobImages);

      const download = await downloadPromise;
      const suggested = download.suggestedFilename() || meta.fileName;
      const path = join(OUT_DIR, safeBasename(suggested));
      await download.saveAs(path);
      console.log(`  saved: ${path} (${meta.blobImages} blob image(s))`);
    } catch (err) {
      console.error(`  error: ${err.message}`);
    } finally {
      await page.close();
    }
  }

  await browser.close();
  console.log(`Done. Files in: ${OUT_DIR}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
