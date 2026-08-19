import { chromium } from "playwright";
import crypto from "crypto";

// Only one session at a time (as planned). New /session/start requests
// while one is active get queued (simple FIFO) instead of erroring out.
let currentSession = null; // { id, browser, context, page, cdpClient, wsClients: Set, idleTimer, createdAt }
const queue = [];

const MAX_SESSION_IDLE_MS = Number(process.env.MAX_SESSION_IDLE_MS || 120000);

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

async function launchSession() {
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();

  const id = makeSessionId();
  const session = {
    id,
    browser,
    context,
    page,
    wsClients: new Set(),
    createdAt: Date.now(),
    idleTimer: null,
  };

  currentSession = session;
  resetIdleTimer(session);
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

export async function runAction(id, action, params = {}) {
  const session = getSession(id);
  if (!session) throw new Error("Session not found or expired");
  resetIdleTimer(session);

  const { page } = session;

  switch (action) {
    case "navigate":
      await page.goto(params.url, { waitUntil: "domcontentloaded", timeout: 30000 });
      return { url: page.url(), title: await page.title() };

    case "click":
      await page.click(params.selector, { timeout: 10000 });
      return { url: page.url() };

    case "type":
      await page.fill(params.selector, params.text, { timeout: 10000 });
      return { url: page.url() };

    case "scroll":
      await page.mouse.wheel(0, params.deltaY ?? 800);
      return { url: page.url() };

    case "extract": {
      const text = await page.evaluate(() => document.body.innerText.slice(0, 20000));
      return { url: page.url(), title: await page.title(), text };
    }

    default:
      throw new Error(`Unknown action: ${action}`);
  }
}

export async function closeSession(id) {
  const session = getSession(id);
  if (!session) return;

  if (session.idleTimer) clearTimeout(session.idleTimer);
  for (const ws of session.wsClients) {
    try {
      ws.close();
    } catch {}
  }

  try {
    await session.browser.close();
  } catch {}

  if (currentSession && currentSession.id === id) {
    currentSession = null;
  }

  await startNextInQueue();
}

// Starts CDP screencast for a session and pipes frames to a callback.
// Returns a stop() function.
export async function startScreencast(id, onFrame) {
  const session = getSession(id);
  if (!session) throw new Error("Session not found or expired");

  const cdpClient = await session.context.newCDPSession(session.page);
  await cdpClient.send("Page.startScreencast", {
    format: "jpeg",
    quality: 60,
    maxWidth: 1280,
    maxHeight: 800,
    everyNthFrame: 1,
  });

  cdpClient.on("Page.screencastFrame", async (payload) => {
    onFrame(payload.data); // base64 jpeg
    try {
      await cdpClient.send("Page.screencastFrameAck", { sessionId: payload.sessionId });
    } catch {}
  });

  return async () => {
    try {
      await cdpClient.send("Page.stopScreencast");
    } catch {}
    try {
      await cdpClient.detach();
    } catch {}
  };
}