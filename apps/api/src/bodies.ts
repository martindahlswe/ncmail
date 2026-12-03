import { pool } from "./db.ts";
import { loadAccount } from "./accounts.ts";
import { withImap } from "./mail.ts";
import { parseSource, safeHtml, SANITIZE_VERSION, type SafeHtml } from "./content.ts";
import { isSealed, seal, unseal } from "./crypto.ts";

/** A parsed body, with its HTML already sanitised for the reader (`safe`, see safeHtml; sanitising takes milliseconds per open). */
type Body = Awaited<ReturnType<typeof parseSource>>["cache"] & { safe?: SafeHtml };

/**
 * Cache a parsed message body (what the reader shows), so opening the message later is a database read.
 * The body is stored encrypted, bound to its message (see crypto.ts); only the parser version stays readable, so outdated
 * caches can be dropped in SQL. The sanitised HTML is kept with it, sealed the same way.
 */
export async function storeBody(messageId: string, cache: Body) {
  const body: Body = { ...cache, ...(cache.html ? { safe: cache.safe?.v === SANITIZE_VERSION ? cache.safe : safeHtml(cache.html) } : {}) };
  const sealed = seal("body", JSON.stringify(body), String(messageId));
  await pool.query(
    `insert into message_bodies (message_id, headers, sealed) values ($1, $2, $3) on conflict (message_id) do nothing`,
    [messageId, JSON.stringify({ v: (cache.headers as any).v }), sealed]);
  return body;
}

/**
 * The sanitised HTML of a cached body. Made again (and stored again) when the copy is missing or from an older sanitiser.
 * Mutates `body` so the caller sees the new copy.
 */
export async function safeHtmlOf(messageId: string, body: Body): Promise<SafeHtml | null> {
  if (!body.html) return null;
  if (body.safe?.v === SANITIZE_VERSION) return body.safe;
  body.safe = safeHtml(body.html);
  await pool.query("update message_bodies set sealed = $2 where message_id = $1", [messageId, seal("body", JSON.stringify(body), String(messageId))]).catch(() => {});
  return body.safe;
}

/** A cached body, or undefined when there is none (or it cannot be read, for example after SECRET_KEY was lost). */
export async function loadBody(messageId: string | number): Promise<Body | undefined> {
  const { rows: [r] } = await pool.query("select sealed from message_bodies where message_id = $1", [messageId]);
  if (!isSealed(r?.sealed)) return undefined;
  try { return JSON.parse(unseal("body", r.sealed, String(messageId)).toString("utf8")); }
  catch { await pool.query("delete from message_bodies where message_id = $1", [messageId]).catch(() => {}); return undefined; }
}

const MAX_BYTES = 3 * 1024 * 1024;
const running = new Set<string>();

/** Days of mail in every folder whose bodies are kept for reading offline (NCMAIL_OFFLINE_DAYS; the desktop app sets it). */
const offlineDays = () => { const n = Number(process.env.NCMAIL_OFFLINE_DAYS); return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0; };

/**
 * Keep bodies cached ahead of opening: the newest inbox messages, so the mail you are most likely to open next opens instantly,
 * and with NCMAIL_OFFLINE_DAYS every message of that many days in every folder (Trash and Junk aside), so they can be read
 * without a connection. A few hundred per run, folder by folder; each sync continues where the last one stopped.
 * One IMAP command per folder; read-only (does not mark anything as read).
 */
export function prefetchRecentBodies(accountId: string, limit = 30) {
  if (running.has(accountId)) return;
  running.add(accountId);
  (async () => {
    try {
      const days = offlineDays();
      const { rows } = days
        ? await pool.query(
          `select m.id, m.uid, f.path from messages m join folders f on f.id = m.folder_id
           where f.account_id = $1 and m.size < $3 and coalesce(f.special_use, '') not in ('\\Trash', '\\Junk')
             and m.date > now() - make_interval(days => $4)
             and not exists (select 1 from message_bodies b where b.message_id = m.id)
           order by (f.special_use = '\\Inbox') desc nulls last, m.date desc, m.id desc limit $2`, [accountId, Math.max(limit, 300), MAX_BYTES, days])
        : await pool.query(
          `select m.id, m.uid, f.path from messages m join folders f on f.id = m.folder_id
           where f.account_id = $1 and f.special_use = '\\Inbox' and m.size < $3
             and not exists (select 1 from message_bodies b where b.message_id = m.id)
           order by m.date desc, m.id desc limit $2`, [accountId, limit, MAX_BYTES]);
      if (!rows.length) return;
      const byFolder = new Map<string, { id: string; uid: number }[]>();
      for (const r of rows) byFolder.set(r.path, [...(byFolder.get(r.path) ?? []), { id: String(r.id), uid: Number(r.uid) }]);
      const cfg = await loadAccount(accountId);
      await withImap(cfg.imap, async (c) => {
        for (const [path, list] of byFolder) {
          const lock = await c.getMailboxLock(path, { readOnly: true });
          try {
            const byUid = new Map(list.map((r) => [r.uid, r.id]));
            // at most MAX_BYTES + 1 per message: a message that reaches it was bigger than the server said and is not cached
            // (a cut-off copy must never be shown as the whole message); it is fetched in full when opened
            for await (const msg of c.fetch([...byUid.keys()].join(","), { uid: true, source: { maxLength: MAX_BYTES + 1 } }, { uid: true })) {
              if (!msg.source || msg.source.length > MAX_BYTES) continue;
              try { await storeBody(byUid.get(msg.uid)!, (await parseSource(msg.source)).cache); } catch { /* unparseable: it will be fetched on demand */ }
            }
          } finally { lock.release(); }
        }
      });
    } catch { /* best effort */ }
    finally { running.delete(accountId); }
  })();
}
