import { chromium } from "playwright";

// ─────────────────────────────────────────────────────────────────────────
// Independent research pipeline: DuckDuckGo search → parallel crawl.
// Deliberately does NOT touch services/browserSession.js — this runs its
// own throwaway browser instance so it can execute in the background even
// while a user has a manual/agent "live" session open.
// ─────────────────────────────────────────────────────────────────────────

const CONCURRENCY = 4;
const MAX_SOURCES = 8;
const PER_PAGE_TIMEOUT_MS = 15000;
const MAX_TEXT_CHARS = 6000; // per-source cap so the Claude call stays cheap

/**
 * Searches DuckDuckGo's HTML endpoint (no API key / no JS needed) and
 * returns up to `max` distinct-domain result URLs with titles.
 */
async function searchDuckDuckGo(query, max = MAX_SOURCES) {
  const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
  const res = await fetch(url, {
    headers: {
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
    },
  });
  if (!res.ok) throw new Error(`DuckDuckGo search failed (${res.status})`);
  const html = await res.text();

  const results = [];
  const seenDomains = new Set();

  // DuckDuckGo's html.duckduckgo.com markup wraps each result link in
  // <a class="result__a" href="...">Title</a>. Links are redirect URLs
  // of the form /l/?uddg=<encoded real url>&...
  const linkRegex = /<a[^>]*class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
  let match;
  while ((match = linkRegex.exec(html)) && results.length < max * 2) {
    const rawHref = match[1];
    const rawTitle = match[2].replace(/<[^>]+>/g, "").trim();
    let realUrl = rawHref;
    try {
      if (rawHref.startsWith("//")) realUrl = "https:" + rawHref;
      const u = new URL(realUrl, "https://duckduckgo.com");
      const uddg = u.searchParams.get("uddg");
      if (uddg) realUrl = decodeURIComponent(uddg);
    } catch {
      continue;
    }

    let domain;
    try {
      domain = new URL(realUrl).hostname.replace(/^www\./, "");
    } catch {
      continue;
    }
    if (seenDomains.has(domain)) continue; // keep sources distinct-domain
    seenDomains.add(domain);

    results.push({
      url: realUrl,
      domain,
      title: decodeHtmlEntities(rawTitle),
    });
    if (results.length >= max) break;
  }

  return results;
}

function decodeHtmlEntities(str) {
  return str
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function faviconFor(domain) {
  return `https://www.google.com/s2/favicons?domain=${domain}&sz=64`;
}

/**
 * Crawls a single source with Playwright: loads the page, grabs the
 * <title> and the visible text of <body>.
 */
async function crawlSource(browser, source) {
  const context = await browser.newContext({
    userAgent:
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
    viewport: { width: 1280, height: 800 },
  });
  const page = await context.newPage();
  try {
    await page.goto(source.url, {
      waitUntil: "domcontentloaded",
      timeout: PER_PAGE_TIMEOUT_MS,
    });
    // Give lazy-loaded content a brief moment without blocking too long.
    await page.waitForTimeout(800);

    const title = (await page.title()) || source.title || source.domain;
    const text = await page.evaluate(() => {
      const clone = document.body ? document.body.cloneNode(true) : null;
      if (!clone) return "";
      clone.querySelectorAll("script, style, noscript, svg").forEach((el) => el.remove());
      return (clone.innerText || "").replace(/\s+\n/g, "\n").replace(/[ \t]+/g, " ").trim();
    });

    return {
      source: {
        domain: source.domain,
        favicon: faviconFor(source.domain),
        url: source.url,
      },
      title,
      text: text.slice(0, MAX_TEXT_CHARS),
      ok: true,
    };
  } catch (err) {
    return {
      source: {
        domain: source.domain,
        favicon: faviconFor(source.domain),
        url: source.url,
      },
      title: source.title || source.domain,
      text: "",
      ok: false,
      error: err.message,
    };
  } finally {
    await context.close().catch(() => {});
  }
}

/**
 * Runs `items` through `worker` with a bounded concurrency pool.
 */
async function runPool(items, worker, concurrency) {
  const results = new Array(items.length);
  let next = 0;

  async function runner() {
    while (next < items.length) {
      const i = next++;
      results[i] = await worker(items[i], i);
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, runner));
  return results;
}

/**
 * Full research run: search → parallel crawl → return raw per-source data.
 * The caller (main backend) is responsible for feeding this into Claude
 * to produce the structured research report.
 */
export async function runResearch(query) {
  if (!query || !query.trim()) throw new Error("query is required");

  const sources = await searchDuckDuckGo(query, MAX_SOURCES);
  if (sources.length === 0) {
    return { query, sources: [], results: [] };
  }

  const browser = await chromium.launch({ headless: true });
  try {
    const results = await runPool(sources, (s) => crawlSource(browser, s), CONCURRENCY);
    return {
      query,
      sourcesRequested: sources.length,
      results, // [{ source: {domain, favicon, url}, title, text, ok, error? }]
    };
  } finally {
    await browser.close().catch(() => {});
  }
}