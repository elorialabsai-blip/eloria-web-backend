// Simple shared-secret auth. Main Eloria backend must send this header
// on every request: Authorization: Bearer <SHARED_SECRET>
export function requireSharedSecret(req, res, next) {
  const expected = process.env.SHARED_SECRET;
  if (!expected) {
    console.error("SHARED_SECRET is not set on this service.");
    return res.status(500).json({ error: "Server misconfigured" });
  }

  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : null;

  if (!token || token !== expected) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  next();
}