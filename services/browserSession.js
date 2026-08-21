import { chromium } from "playwright";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DOWNLOAD_DIR = path.join(__dirname, "..", "downloads");

// Only one session at a time (as planned). New /session/start requests
// while one is active get queued (simple FIFO) instead of erroring out.
let currentSession = null; // { id, browser, context, pages: [Page], activeIndex, wsClients: Set, idleTimer, createdAt, locked, cdp, onFrame }
const queue = [];

const MAX_SESSION_IDLE_MS = Number(process.env.MAX_SESSION_IDLE_MS || 120000);
const DEFAULT_START_URL = process.env.BROWSER_DEFAULT_URL || "https://www.google.com";

function makeSessionId() {
  return crypto.randomBytes(8).toString("hex");
}

function resetIdleTimer(session) {
  if (session.idleTimer) clearTimeout(session.idleTimer);
  session.idleTimer = setTimeout(() => {
    closeSession(session.id).catch(() => {});
  }, MAX_SESSION_IDLE_MS);
}

async function startNextInQueue() {
  if (currentSession || queue.length === 0) return;
  const { resolve, reject } = queue.shift();
  try {
    const session = await launchSession();
    resolve(session);
  } catch (err) {
    reject(err);
  }
}

// Returns the currently active tab (Page) for a session.
function getActivePage(session) {
  return session.pages[session.activeIndex];
}

function tabsSummary(session) {
  return session.pages.map((p, i) => ({
    index: i,
    url: p.url(),
    title: p._eloriaTitle || "",
    active: i === session.activeIndex,
  }));
}

async function refreshTabTitles(session) {
  await Promise.all(
    session.pages.map(async (p) => {
      try {
        p._eloriaTitle = await p.title();
      } catch {
        p._eloriaTitle = p._eloriaTitle || "";
      }
    })
  );
}

async function launchSession() {
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();

  const id = makeSessionId();
  const session = {
    id,
    browser,
    context,
    pages: [page],
    activeIndex: 0,
    wsClients: new Set(),
    createdAt: Date.now(),
    idleTimer: null,
    locked: false, // true while an AI agent instruction is actively running
    cdp: null,
    onFrame: null,
  };

  currentSession = session;
  resetIdleTimer(session);

  // Land on a real page instead of a blank tab.
  try {
    await page.goto(DEFAULT_START_URL, { waitUntil: "domcontentloaded", timeout: 20000 });
  } catch {
    // non-fatal — session still usable even if default nav fails
  }
  await refreshTabTitles(session);

  return session;
}

// Called by /session/start. If a session is already active, this queues
// the caller until it's free (or times out after 30s).
export function startSession() {
  if (!currentSession) {
    return launchSession();
  }
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      const idx = queue.findIndex((q) => q.resolve === resolve);
      if (idx !== -1) queue.splice(idx, 1);
      reject(new Error("Timed out waiting for browser session to free up"));
    }, 30000);

    queue.push({
      resolve: (s) => {
        clearTimeout(timeout);
        resolve(s);
      },
      reject: (e) => {
        clearTimeout(timeout);
        reject(e);
      },
    });
  });
}

export function getSession(id) {
  if (!currentSession || currentSession.id !== id) return null;
  return currentSession;
}

export function setLocked(id, locked) {
  const session = getSession(id);
  if (!session) throw new Error("Session not found or expired");
  session.locked = !!locked;
  return { locked: session.locked };
}

// Scans the page for visible interactive elements and tags them with a
// stable data-eloria-id so the agent (or manual clicks) can target them
// without needing pixel-perfect CSS selectors.
async function getPageState(session) {
  const page = getActivePage(session);
  const data = await page.evaluate(() => {
    function visible(el) {
      const r = el.getBoundingClientRect();
      const s = window.getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none";
    }
    const sel = 'a[href], button, input, textarea, select, [role="button"], [onclick]';
    const els = Array.from(document.querySelectorAll(sel)).filter(visible).slice(0, 100);
    els.forEach((el, i) => el.setAttribute("data-eloria-id", String(i)));
    const elements = els.map((el, i) => ({
      id: String(i),
      tag: el.tagName.toLowerCase(),
      text: (el.innerText || el.value || el.placeholder || el.getAttribute("aria-label") || "").trim().slice(0, 140),
      href: el.getAttribute("href") || undefined,
      type: el.getAttribute("type") || undefined,
    }));
    const text = document.body.innerText.slice(0, 6000);
    return { title: document.title, url: location.href, elements, text };
  });
  await refreshTabTitles(session);
  return { ...data, tabs: tabsSummary(session), activeTab: session.activeIndex };
}

// Detaches the live CDP screencast (if any) from its current target tab.
async function detachScreencast(session) {
  if (!session.cdp) return;
  try {
    await session.cdp.send("Page.stopScreencast");
  } catch {}
  try {
    await session.cdp.detach();
  } catch {}
  session.cdp = null;
}

// Attaches a live CDP screencast to whichever tab is currently active.
async function attachScreencast(session) {
  const page = getActivePage(session);
  const cdpClient = await session.context.newCDPSession(page);
  session.cdp = cdpClient;

  await cdpClient.send("Page.startScreencast", {
    format: "jpeg",
    quality: 60,
    maxWidth: 1280,
    maxHeight: 800,
    everyNthFrame: 1,
  });

  cdpClient.on("Page.screencastFrame", async (payload) => {
    if (session.onFrame) session.onFrame(payload.data); // base64 jpeg
    try {
      await cdpClient.send("Page.screencastFrameAck", { sessionId: payload.sessionId });
    } catch {}
  });
}

// Re-points the live screencast at the (new) active tab. No-op if nobody
// is watching (no WS viewer attached yet).
async function switchScreencastTarget(session) {
  if (!session.onFrame) return;
  await detachScreencast(session);
  await attachScreencast(session);
}

export async function runAction(id, action, params = {}) {
  const session = getSession(id);
  if (!session) throw new Error("Session not found or expired");

  const manualActions = ["mouse_move", "mouse_down", "mouse_up", "mouse_click", "mouse_wheel", "key"];
  if (session.locked && !params.agentCall && manualActions.includes(action)) {
    throw new Error("Browser is busy running an instruction — please wait for it to finish.");
  }

  resetIdleTimer(session);
  const page = getActivePage(session);

  switch (action) {
    case "navigate":
      await page.goto(params.url, { waitUntil: "domcontentloaded", timeout: 30000 });
      return getPageState(session);

    case "get_page_state":
      return getPageState(session);

    case "click": {
      const selector = params.elementId != null
        ? `[data-eloria-id="${params.elementId}"]`
        : params.selector;
      await page.click(selector, { timeout: 10000 });
      await page.waitForTimeout(400);
      return getPageState(session);
    }

    case "type": {
      const selector = params.elementId != null
        ? `[data-eloria-id="${params.elementId}"]`
        : params.selector;
      await page.fill(selector, params.text ?? "", { timeout: 10000 });
      if (params.pressEnter) await page.keyboard.press("Enter");
      await page.waitForTimeout(400);
      return getPageState(session);
    }

    case "scroll": {
      const deltaY = params.direction === "up" ? -(params.amount || 800) : (params.amount || 800);
      await page.mouse.wheel(0, deltaY);
      await page.waitForTimeout(200);
      return getPageState(session);
    }

    case "extract": {
      const text = await page.evaluate(() => document.body.innerText.slice(0, 20000));
      return { url: page.url(), title: await page.title(), text };
    }

    case "wait": {
      await page.waitForTimeout(Math.min(params.ms || 1000, 10000));
      return getPageState(session);
    }

    case "download": {
      const selector = params.elementId != null
        ? `[data-eloria-id="${params.elementId}"]`
        : params.selector;
      const [download] = await Promise.all([
        page.waitForEvent("download", { timeout: 20000 }),
        page.click(selector, { timeout: 10000 }),
      ]);
      const filename = download.suggestedFilename();
      const savePath = path.join(DOWNLOAD_DIR, session.id, filename);
      await fs.promises.mkdir(path.dirname(savePath), { recursive: true });
      await download.saveAs(savePath);
      return {
        filename,
        downloadUrl: `/downloads/${session.id}/${encodeURIComponent(filename)}`,
      };
    }

    // ── Tabs ──────────────────────────────────────────────────────
    case "list_tabs": {
      await refreshTabTitles(session);
      return { tabs: tabsSummary(session), activeTab: session.activeIndex };
    }

    case "open_tab": {
      const newPage = await session.context.newPage();
      try {
        await newPage.goto(params.url || DEFAULT_START_URL, { waitUntil: "domcontentloaded", timeout: 20000 });
      } catch {}
      session.pages.push(newPage);
      session.activeIndex = session.pages.length - 1;
      await switchScreencastTarget(session);
      return getPageState(session);
    }

    case "switch_tab": {
      const idx = Number(params.index);
      if (!Number.isInteger(idx) || idx < 0 || idx >= session.pages.length) {
        throw new Error("Invalid tab index");
      }
      session.activeIndex = idx;
      await switchScreencastTarget(session);
      return getPageState(session);
    }

    case "close_tab": {
      const idx = params.index != null ? Number(params.index) : session.activeIndex;
      if (!Number.isInteger(idx) || idx < 0 || idx >= session.pages.length) {
        throw new Error("Invalid tab index");
      }
      const [closed] = session.pages.splice(idx, 1);
      try {
        await closed.close();
      } catch {}
      if (session.pages.length === 0) {
        const fresh = await session.context.newPage();
        try {
          await fresh.goto(DEFAULT_START_URL, { waitUntil: "domcontentloaded", timeout: 20000 });
        } catch {}
        session.pages.push(fresh);
        session.activeIndex = 0;
      } else if (session.activeIndex >= session.pages.length) {
        session.activeIndex = session.pages.length - 1;
      } else if (idx <= session.activeIndex) {
        session.activeIndex = Math.max(0, session.activeIndex - 1 >= idx ? session.activeIndex : session.activeIndex);
        session.activeIndex = Math.min(session.activeIndex, session.pages.length - 1);
      }
      await switchScreencastTarget(session);
      return getPageState(session);
    }

    // ── Manual control (used when no AI instruction is running) ──
    case "mouse_move":
      await page.mouse.move(params.x, params.y);
      return {};

    case "mouse_down":
      await page.mouse.move(params.x, params.y);
      await page.mouse.down();
      return {};

    case "mouse_up":
      await page.mouse.up();
      return {};

    case "mouse_click":
      await page.mouse.move(params.x, params.y);
      await page.mouse.click(params.x, params.y);
      return {};

    case "mouse_wheel":
      await page.mouse.wheel(0, params.deltaY ?? 100);
      return {};

    case "key":
      if (params.text) await page.keyboard.type(params.text);
      if (params.press) await page.keyboard.press(params.press);
      return {};

    default:
      throw new Error(`Unknown action: ${action}`);
  }
}

export async function closeSession(id) {
  const session = getSession(id);
  if (!session) return;

  if (session.idleTimer) clearTimeout(session.idleTimer);
  await detachScreencast(session);
  for (const ws of session.wsClients) {
    try {
      ws.close();
    } catch {}
  }

  try {
    await session.browser.close();
  } catch {}

  try {
    await fs.promises.rm(path.join(DOWNLOAD_DIR, id), { recursive: true, force: true });
  } catch {}

  if (currentSession && currentSession.id === id) {
    currentSession = null;
  }

  await startNextInQueue();
}

// Starts CDP screencast for a session (following whichever tab is active)
// and pipes frames to a callback. Returns a stop() function.
export async function startScreencast(id, onFrame) {
  const session = getSession(id);
  if (!session) throw new Error("Session not found or expired");

  session.onFrame = onFrame;
  await attachScreencast(session);

  return async () => {
    session.onFrame = null;
    await detachScreencast(session);
  };
}
