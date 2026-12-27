import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import { loadAccount } from "./accounts.ts";
import { withImap } from "./mail.ts";
import { inKeptFolder, moveUids, Renumbered } from "./uids.ts";
import { syncFolder } from "./sync.ts";
import { ownerOf } from "./auth.ts";
import { pool } from "./db.ts";

/**
 * Undo for moves (including delete-to-Trash, archive and spam). The server remembers where the moved copies landed
 * (from the COPYUID response), so "undo" is just moving exactly those messages back. Entries expire after 5 minutes.
 */

export interface UndoEntry { srcFolderId: string; srcPath: string; destFolderId: string; destPath: string; destUids: number[]; destUidvalidity?: string | null; unflag?: string[]; unsnooze?: boolean }
interface Pending { accountId: string; entries: UndoEntry[]; created: number }
const pending = new Map<string, Pending>();
const TTL_MS = 5 * 60_000;

export function rememberUndo(accountId: string, entries: UndoEntry[]): string | null {
  const usable = entries.filter((e) => e.destUids.length);
  if (!usable.length) return null; // server did not say where the copies went (no UIDPLUS): cannot undo reliably
  const token = randomUUID();
  pending.set(token, { accountId, entries: usable, created: Date.now() });
  for (const [t, p] of pending) if (Date.now() - p.created > TTL_MS) pending.delete(t);
  return token;
}

export async function undoRoutes(app: FastifyInstance) {
  app.post<{ Params: { token: string } }>("/api/undo/:token", async (req) => {
    const p = pending.get(req.params.token);
    if (!p || Date.now() - p.created > TTL_MS) throw Object.assign(new Error("This can no longer be undone"), { statusCode: 410 });
    if ((await ownerOf(p.accountId)) !== req.owner) throw Object.assign(new Error("This can no longer be undone"), { statusCode: 410 });
    pending.delete(req.params.token);
    const cfg = await loadAccount(p.accountId);
    let restored = 0;
    const left = [...p.entries];
    try {
      await withImap(cfg.imap, async (c) => {
        for (const e of p.entries) {
          await inKeptFolder(c, { id: e.destFolderId, path: e.destPath, uidvalidity: e.destUidvalidity ?? null }, e.destUids, async () => {
            const uids = e.destUids.join(",");
            if (e.unflag?.length) await c.messageFlagsRemove(uids, e.unflag, { uid: true });
            await moveUids(c, uids, e.srcPath);
            if (e.unsnooze) await pool.query("delete from snoozes where account_id = $1 and dest_folder_id = $3 and dest_uid = any($2::bigint[])", [p.accountId, e.destUids, e.destFolderId]);
            restored += e.destUids.length;
          });
          left.shift();
        }
      });
    } catch (err) {
      // refused, or the server was out of reach: what was not brought back can be tried again
      if (!(err instanceof Renumbered)) pending.set(req.params.token, { ...p, entries: left });
      throw err;
    }
    for (const e of p.entries) { syncFolder(e.srcFolderId).catch(() => {}); syncFolder(e.destFolderId).catch(() => {}); }
    return { restored };
  });
}
