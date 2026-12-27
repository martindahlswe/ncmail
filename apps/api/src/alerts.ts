import type { FastifyInstance } from "fastify";
import { pool } from "./db.ts";
import { publish } from "./events.ts";

/**
 * Notices a mail server wants its user to see (the ALERT response code, RFC 9051 section 7.1: "Your mailbox is almost full",
 * "Maintenance tonight"). Servers repeat them at every sign-in, and NCMail signs in often, so each text is told once per
 * account while the service runs. The browser shows them (web: alerts.ts).
 */
const KEEP = 50;
const said = new Map<string, string[]>(); // account -> texts, oldest first

export function noteAlert(accountId: string, raw: string) {
  const text = raw.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 300);
  if (!text) return;
  const list = said.get(accountId) ?? [];
  if (list.includes(text)) return;
  said.set(accountId, [...list, text].slice(-KEEP));
  publish({ type: "alert", accountId, text });
}
export const forgetAlerts = (accountId: string) => { said.delete(accountId); };

export async function alertRoutes(app: FastifyInstance) {
  /** What the mail servers of your accounts said, for a browser that opened after it was said. */
  app.get("/api/alerts", async (req) => {
    const { rows } = await pool.query("select id from accounts where owner = $1", [req.owner]);
    return rows.flatMap((r) => (said.get(r.id) ?? []).map((text) => ({ accountId: r.id as string, text })));
  });
}
