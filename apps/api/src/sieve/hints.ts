import type { FastifyInstance } from "fastify";
import { pool } from "../db.ts";
import { loadAccount } from "../accounts.ts";
import { withImap } from "../mail.ts";
import { loadMessage } from "../routes.ts";

/** "Make a filter from this message": what a rule made from a message can test (the dialog offers each to tick). */

/** A List-Id header's identifier: "Rust users <rust-users.lists.example.org>" is "rust-users.lists.example.org". */
export function listIdOf(v: string | null | undefined): string | null {
  if (!v) return null;
  const a = v.lastIndexOf("<"), b = v.lastIndexOf(">");
  const id = (a >= 0 && a < b ? v.slice(a + 1, b) : v).trim();
  return id && id.length <= 200 ? id : null;
}

/** The named headers of a header block (unfolded; the first of each), by their lower-case names. */
export function headerValues(block: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of block.replace(/\r?\n[ \t]+/g, " ").split(/\r?\n/)) {
    const i = line.indexOf(":");
    if (i <= 0) continue;
    const name = line.slice(0, i).trim().toLowerCase();
    if (!out.has(name)) out.set(name, line.slice(i + 1).trim());
  }
  return out;
}

type Addr = { name?: string; address?: string };
/**
 * Which of your addresses the message came to: one of yours in To or Cc, else the first To address (or Cc, for mail sent
 * to a list that put you there). Null when it has neither.
 */
export function cameTo(to: Addr[] | null, cc: Addr[] | null, own: string[]): string | null {
  const mine = new Set(own.map((a) => a.toLowerCase()));
  const all = [...(to ?? []), ...(cc ?? [])].map((a) => a.address ?? "").filter(Boolean);
  return all.find((a) => mine.has(a.toLowerCase())) ?? all[0] ?? null;
}

export interface FilterHints { accountId: string; from: string; fromName: string; to: string | null; subject: string; listId: string | null }

export async function filterHintRoutes(app: FastifyInstance) {
  app.get<{ Params: { id: string } }>("/api/messages/:id/filter", async (req): Promise<FilterHints> => {
    const m = await loadMessage(req.params.id, req.owner);
    // the mailing list comes from the message's own headers; when the mail server cannot be asked it is left out
    let listId: string | null = null;
    try {
      const cfg = await loadAccount(m.account_id);
      const block = await withImap(cfg.imap, async (c) => {
        const lock = await c.getMailboxLock(m.folder_path, { readOnly: true });
        try { const f = await c.fetchOne(String(m.uid), { uid: true, headers: ["list-id"] }, { uid: true }); return f ? f.headers?.toString("utf8") ?? "" : ""; }
        finally { lock.release(); }
      });
      listId = listIdOf(headerValues(block).get("list-id"));
    } catch { /* without the list */ }
    const own = (await pool.query("select email from identities where account_id = $1", [m.account_id])).rows.map((r) => String(r.email));
    return { accountId: m.account_id, from: m.from_addr ?? "", fromName: m.from_name ?? "", to: cameTo(m.to_addrs, m.cc_addrs, own), subject: m.subject ?? "", listId };
  });
}
