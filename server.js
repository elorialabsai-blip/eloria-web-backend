import "dotenv/config";
import express from "express";
import cors from "cors";
import http from "http";
import { WebSocketServer } from "ws";
import { requireSharedSecret } from "./middleware/auth.js";
import {
  startSession,
  runAction,
  closeSession,
  getSession,
  setLocked,
  startScreencast,
} from "./services/browserSession.js";
import { runResearch } from "./services/research.js";

const app = express();
app.use(cors());
app.use(express.json());

// All /session/* and /research/* routes require the shared secret from the main backend.
app.use("/session", requireSharedSecret);
app.use("/research", requireSharedSecret);

app.get("/health", (req, res) => res.json({ ok: true }));

/**
 * POST /research/run
 * Body: { query }
 * Independent of the live browsing session — runs its own throwaway
 * browser (parallel crawl, up to 8 distinct-domain sources) and returns
 * the raw per-source text. The main backend turns this into a structured
 * report via a single Claude call (see Eloria-Trial routes/browser.js).
 */
app.post("/research/run", async (req, res) => {
  const { query } = req.body || {};
  if (!query || !query.trim()) {
    return res.status(400).json({ error: "query is required" });
  }
  try {
    const data = await runResearch(query);
    res.json({ ok: true, ...data });
  } catch (err) {
    console.error("research/run error:", err);
    res.status(502).json({ error: err.message || "Research failed." });
  }
});

app.post("/session/start", async (req, res) => {
  try {
    const session = await startSession();
    res.json({ sessionId: session.id });
  } catch (err) {
    res.status(503).json({ error: err.message });
  }
});

app.post("/session/action", async (req, res) => {
  const { sessionId, action, params } = req.body || {};
  if (!sessionId || !action) {
    return res.status(400).json({ error: "sessionId and action are required" });
  }
  try {
    const result = await runAction(sessionId, action, params);
    res.json({ ok: true, result });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Marks the session as busy (AI agent running) or free (manual control
// allowed again). Used by the main backend around each agent turn.
app.post("/session/lock", async (req, res) => {
  const { sessionId, locked } = req.body || {};
  if (!sessionId) return res.status(400).json({ error: "sessionId is required" });
  try {
    const result = setLocked(sessionId, !!locked);
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post("/session/close", async (req, res) => {
  const { sessionId } = req.body || {};
  if (!sessionId) return res.status(400).json({ error: "sessionId is required" });
  await closeSession(sessionId);
  res.json({ ok: true });
});

const server = http.createServer(app);

// WebSocket endpoint for live screencast frames:
// ws://<host>/session/screencast?sessionId=...&secret=...
const wss = new WebSocketServer({ server, path: "/session/screencast" });

wss.on("connection", async (ws, req) => {
  const url = new URL(req.url, "http://localhost");
  const sessionId = url.searchParams.get("sessionId");
  const secret = url.searchParams.get("secret");

  if (secret !== process.env.SHARED_SECRET) {
    ws.close(4001, "Unauthorized");
    return;
  }

  const session = getSession(sessionId);
  if (!session) {
    ws.close(4004, "Session not found");
    return;
  }

  session.wsClients.add(ws);

  let stop;
  try {
    stop = await startScreencast(sessionId, (base64Jpeg) => {
      if (ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify({ type: "frame", data: base64Jpeg }));
      }
    });
  } catch (err) {
    ws.close(4000, "Failed to start screencast");
    return;
  }

  ws.on("close", async () => {
    session.wsClients.delete(ws);
    if (stop) await stop();
  });
});

const PORT = process.env.PORT || 4001;
server.listen(PORT, () => {
  console.log(`Eloria Web backend listening on port ${PORT}`);
});
