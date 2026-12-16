import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { READABLE_SQL } from "./acl.ts";
import { pool } from "./db.ts";
import { runBulk } from "./bulk.ts";
import { publish } from "./events.ts";

/**
 * Muted conversations. Muting one archives it now (read, and out of the Inbox), and a new message that arrives in it later
 * skips the Inbox the same way, whoever it is addressed to: simple and predictable. Kept on the server, so it holds in
 * every browser, and applied when new mail is mirrored (sync.ts).
 *  - a conversation is remembered by its thread keys (threads.ts: every Message-ID, In-Reply-To and References value), so
 *    it stays muted when it merges with another or its number changes
 *  - only mail dated after the mute skips the Inbox (to the second, as a Date header has it), so a message you move back to
 *    the Inbox by hand (or Undo) stays there
 *  - without an Archive folder, muting only marks the conversation read; new mail in it is marked read and left in place
 */

const httpError = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });
const norm = (s: string | null | undefined) => (s ?? "").trim().toLowerCase();

/** Of these conversations, the muted ones. */
export async function mutedThreads(threadIds: (string | number | null | undefined)[]): Promise<Set<string>> {
  const ids = [...new Set(threadIds.filter((t) => t != null).map(String))];
  if (!ids.length) return new Set();
  const { rows } = await pool.query(
    `select distinct k.thread_id from thread_keys k join muted_keys mu on mu.account_id = k.account_id and mu.msgid = k.msgid
     where k.thread_id = any($1::bigint[])`, [ids]);
  return new Set(rows.map((r) => String(r.thread_id)));
}

/** List rows (raw, with thread_id) of muted conversations get `muted: true`, as listItem reads it. */
export async function markMuted<T extends { thread_id?: unknown; muted?: boolean }>(rows: T[]): Promise<T[]> {
  const muted = await mutedThreads(rows.map((r) => r.thread_id as string | null));
  if (muted.size) for (const r of rows) if (r.thread_id != null && muted.has(String(r.thread_id))) r.muted = true;
  return rows;
}

/**
 * Marks the conversations `threads` (and the messages `ids`) of `accountId` read and moves their messages in the Inbox to
 * Archive. Returns how many moved and the Undo token of that move.
 */
async function archiveMuted(accountId: string, threads: string[], ids: string[]): Promise<{ archived: number; undo: string | null }> {
  const { rows } = await pool.query(
    `select m.id, not ('\\Seen' = any(m.flags)) as unread, coalesce(f.special_use, '') = '\\Inbox' as in_inbox
     from messages m join folders f on f.id = m.folder_id
     where f.account_id = $1 and (m.thread_id = any($2::bigint[]) or m.id = any($3::bigint[]))
       and coalesce(f.special_use, '') not in ('\\Trash', '\\Junk', '\\Drafts') and ${READABLE_SQL} limit 5000`, [accountId, threads, ids]);
  const unread = rows.filter((r) => r.unread).map((r) => String(r.id));
  if (unread.length) await runBulk({ action: "read", messageIds: unread });
  const { rows: [archive] } = await pool.query("select id from folders where account_id = $1 and special_use = '\\Archive'", [accountId]);
  const inbox = rows.filter((r) => r.in_inbox).map((r) => String(r.id));
  if (!archive || !inbox.length) return { archived: 0, undo: null };
  const moved = await runBulk({ action: "move", messageIds: inbox, targetFolderId: String(archive.id) });
  return { archived: moved.affected, undo: moved.undo ?? null };
}

/**
 * After new mail came into an Inbox (UIDs above `afterUid`): what arrived in a muted conversation after it was muted is
 * marked read and goes to Archive.
 */
export async function muteNewMail(folderId: string, afterUid: number): Promise<number> {
  const { rows } = await pool.query(
    `select m.id, f.account_id from messages m join folders f on f.id = m.folder_id
     where m.folder_id = $1 and m.uid > $2 and f.special_use = '\\Inbox'
       and exists (select 1 from thread_keys k join muted_keys mu on mu.account_id = k.account_id and mu.msgid = k.msgid
                   where k.account_id = f.account_id and k.thread_id = m.thread_id and m.date >= date_trunc('second', mu.muted_at))`, [folderId, afterUid]);
  if (!rows.length) return 0;
  const accountId = rows[0].account_id as string;
  await archiveMuted(accountId, [], rows.map((r) => String(r.id)));
  publish({ type: "sync", accountId });
  return rows.length;
}

const muteSchema = z.object({
  messageIds: z.array(z.string()).max(5000).default([]),
  threadIds: z.array(z.string()).max(5000).default([]),
  /** where `threadIds` are resolved */
  folderId: z.string().optional(),
  /** Or conversations of an account by number, wherever their messages are now (what a mute answered: for Undo). */
  accountId: z.string().optional(),
  threads: z.array(z.string().regex(/^\d{1,18}$/)).max(5000).default([]),
  muted: z.boolean().default(true),
});

export async function muteRoutes(app: FastifyInstance) {
  /**
   * Mutes (or unmutes) the conversations of these messages. Muting archives them: read, and their messages in the Inbox
   * moved to Archive (`undo` moves them back, as a bulk move's token).
   */
  app.post("/api/threads/mute", async (req) => {
    const b = muteSchema.parse(req.body);
    if (b.threadIds.length && !b.folderId) throw httpError(400, "folderId is required with threadIds");
    if (b.threads.length && !b.accountId) throw httpError(400, "accountId is required with threads");
    const { rows } = await pool.query(
      `select f.account_id, m.id, m.thread_id, m.message_id from messages m join folders f on f.id = m.folder_id
       where (m.id = any($1::bigint[]) or (m.folder_id = $2 and m.thread_id = any($3::bigint[])) or (f.account_id = $4 and m.thread_id = any($5::bigint[])))
         and ${READABLE_SQL}`,
      [b.messageIds, b.folderId ?? null, b.threadIds, b.accountId ?? null, b.threads]);
    const accountId = (b.threads.length ? b.accountId : rows[0]?.account_id) as string | undefined;
    if (!accountId) return { muted: b.muted, accountId: null, threadIds: [], threads: 0, archived: 0, undo: null };
    if (rows.some((r) => r.account_id !== accountId)) throw httpError(400, "All messages must belong to the same account");
    const threads = [...new Set([...b.threads, ...rows.filter((r) => r.thread_id != null).map((r) => String(r.thread_id))])];
    // a message not threaded yet is remembered by its own Message-ID
    const loose = [...new Set(rows.filter((r) => r.thread_id == null).map((r) => norm(r.message_id)).filter(Boolean))];
    if (b.muted) {
      await pool.query(
        `insert into muted_keys (account_id, msgid)
           select $1::uuid, msgid from thread_keys where account_id = $1 and thread_id = any($2::bigint[])
           union select $1::uuid, unnest($3::text[])
         on conflict do nothing`, [accountId, threads, loose]);
    } else {
      await pool.query(
        `delete from muted_keys where account_id = $1 and (msgid = any($3::text[])
           or msgid in (select msgid from thread_keys where account_id = $1 and thread_id = any($2::bigint[])))`, [accountId, threads, loose]);
    }
    const n = threads.length + rows.filter((r) => r.thread_id == null).length;
    // (accountId and threadIds: what to unmute again for Undo, as the archived messages get new ids)
    const done = { accountId, threadIds: threads, threads: n };
    if (!b.muted) { publish({ type: "sync", accountId }); return { muted: false, ...done, archived: 0, undo: null }; }
    const { archived, undo } = await archiveMuted(accountId, threads, rows.map((r) => String(r.id)));
    publish({ type: "sync", accountId });
    return { muted: true, ...done, archived, undo };
  });
}
