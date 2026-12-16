import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { simpleParser } from "mailparser";
import { convert } from "html-to-text";
import { bgPool, pool } from "./db.ts";
import { READABLE_SQL } from "./acl.ts";
import { loadAccount } from "./accounts.ts";
import { withImap } from "./mail.ts";
import { isSealed, seal, unseal } from "./crypto.ts";
import { previewOf } from "./preview.ts";

/**
 * Optional local index of message text, so search can look inside bodies without asking the server.
 *  - Off by default; enabled per account (it downloads every message once).
 *  - Read-only: messages are fetched with BODY.PEEK semantics, so nothing is marked as read.
 *  - Newest first, folder by folder, small throttled batches. Junk and Trash are skipped.
 *  - Stores a Postgres tsvector ('simple' config: no stemming, works for any language).
 */

type Log = { error: (...a: any[]) => void; info: (...a: any[]) => void };
let log: Log = { error: console.error, info: () => {} };

const BATCH = 50;
const MAX_FETCH_BYTES = 15 * 1024 * 1024; // bigger messages are not downloaded for indexing
const MAX_TEXT_CHARS = 200_000;
const SLICE_MS = 5 * 60_000;              // yield after a while; the next tick continues
const PAUSE_MS = 150;                     // be gentle with the server

const running = new Set<string>();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const SCOPE = `f.selectable and (f.special_use is null or f.special_use not in ('\\Trash', '\\Junk')) and ${READABLE_SQL}`;

/**
 * How much of an account is indexed. Counting reads every message of the account, and searches and the 30-second indexer
 * tick ask for it, so the answer is kept for a while: until the indexer stores more, new mail arrives, or 30 s pass.
 */
const COUNTS_TTL_MS = 30_000;
const counted = new Map<string, { at: number; v: { total: number; indexed: number } }>();
const countsGen = new Map<string, number>(); // bumped on every change, so a count that raced with one is not kept
export function forgetIndexCounts(accountId: string) {
  counted.delete(accountId);
  countsGen.set(accountId, (countsGen.get(accountId) ?? 0) + 1);
}
export async function indexCounts(accountId: string) {
  const hit = counted.get(accountId);
  if (hit && Date.now() - hit.at < COUNTS_TTL_MS) return { ...hit.v };
  const gen = countsGen.get(accountId);
  const { rows: [r] } = await pool.query(
    `select count(*)::int as total, count(t.message_id)::int as indexed
     from messages m join folders f on f.id = m.folder_id left join message_text t on t.message_id = m.id
     where f.account_id = $1 and ${SCOPE}`, [accountId]);
  if (countsGen.get(accountId) === gen) counted.set(accountId, { at: Date.now(), v: { total: r.total, indexed: r.indexed } });
  return r as { total: number; indexed: number };
}

/**
 * Stores one message's text, but only while its account still has the index on. The account row is share-locked while
 * doing so: turning the index off (an update of that row) waits for a write in progress, and every write after it sees the
 * index is off. Without this, a batch already running when the index was turned off kept writing after its rows were
 * deleted, leaving part of an index that should be gone.
 */
async function put(messageId: string, text: string, preview = "") {
  const clipped = text.slice(0, MAX_TEXT_CHARS);
  await bgPool.query(
    `insert into message_text (message_id, tsv, preview_sealed)
     select m.id, to_tsvector('simple', $2), $3 from messages m join folders f on f.id = m.folder_id join accounts a on a.id = f.account_id
      where m.id = $1 and a.index_bodies for share of a
     on conflict (message_id) do update set tsv = excluded.tsv, preview_sealed = excluded.preview_sealed`,
    [messageId, clipped.replace(/\u0000/g, ""), sealPreview(messageId, preview)]);
}

/** A list preview as stored: sealed like the cached bodies, bound to its message (null when there is no text). */
const sealPreview = (messageId: string, preview: string) => (preview ? seal("preview", preview, String(messageId)) : null);

/**
 * The list previews of these messages (preview.ts), from the text index: only messages it has text for are in the map.
 * A database read and a small decryption each; nothing is asked of the mail server.
 */
export async function previewsOf(ids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!ids.length) return out;
  const { rows } = await pool.query("select message_id, preview_sealed from message_text where message_id = any($1::bigint[]) and preview_sealed is not null", [ids]);
  for (const r of rows) {
    if (!isSealed(r.preview_sealed)) continue;
    try { out.set(String(r.message_id), unseal("preview", r.preview_sealed, String(r.message_id)).toString("utf8")); } catch { /* under a key that is gone: no preview */ }
  }
  return out;
}

/**
 * Keeps the preview of a message that was opened, when the text index has the message but no preview for it yet (it was
 * indexed before the previews were kept). Signed or encrypted mail is never passed here.
 */
export async function notePreview(messageId: string, text: string) {
  const preview = previewOf(text ?? "");
  if (!preview) return;
  await pool.query("update message_text set preview_sealed = $2 where message_id = $1 and preview_sealed is null", [messageId, sealPreview(messageId, preview)]);
}

/** The text of a parsed message: its plain text, or its HTML turned into text. */
const textOf = (p: { text?: string; html?: string | false }) =>
  p.text?.trim() || (typeof p.html === "string" ? convert(p.html, { wordwrap: false, selectors: [{ selector: "img", format: "skip" }, { selector: "a", options: { ignoreHref: true } }] }) : "");

async function indexOne(messageId: string, source: Buffer) {
  try {
    const p = await simpleParser(source);
    const body = textOf(p);
    const names = p.attachments.map((a) => a.filename).filter(Boolean).join(" ");
    // (inline PGP: the armoured text says nothing; the reader shows it once decrypted, which is never kept)
    await put(messageId, `${body} ${names}`, /-----BEGIN PGP MESSAGE-----/.test(body) ? "" : previewOf(body));
  } catch {
    await put(messageId, ""); // unparseable: mark as done so we do not retry forever
  }
}

async function runIndex(accountId: string) {
  const enabled = async () => !!(await bgPool.query("select 1 from accounts where id = $1 and index_bodies", [accountId])).rowCount;
  if (!(await enabled())) return;
  const cfg = await loadAccount(accountId);
  const { rows: folders } = await bgPool.query(
    `select f.id, f.path from folders f where f.account_id = $1 and ${SCOPE}
     order by (f.special_use = '\\Inbox') desc nulls last, f.name`, [accountId]);

  await withImap(cfg.imap, async (client) => {
    const started = Date.now();
    for (const f of folders) {
      let cursor: { date: string; id: string } | null = null;
      for (;;) {
        if (Date.now() - started > SLICE_MS || !(await enabled())) return;
        const params: unknown[] = [f.id];
        let after = "";
        if (cursor) { params.push(cursor.date, cursor.id); after = "and (m.date, m.id) < ($2::timestamptz, $3::bigint)"; }
        const { rows } = await bgPool.query(
          `select m.id, m.uid, m.size, m.date from messages m
           where m.folder_id = $1 ${after} and not exists (select 1 from message_text t where t.message_id = m.id)
           order by m.date desc, m.id desc limit ${BATCH}`, params);
        if (!rows.length) break;
        cursor = { date: rows[rows.length - 1].date.toISOString(), id: String(rows[rows.length - 1].id) };

        const small = rows.filter((r) => r.size <= MAX_FETCH_BYTES);
        for (const r of rows.filter((r) => r.size > MAX_FETCH_BYTES)) await put(String(r.id), "");
        if (small.length) {
          const lock = await client.getMailboxLock(f.path, { readOnly: true });
          try {
            const byUid = new Map(small.map((r) => [Number(r.uid), r]));
            const seen = new Set<number>();
            // at most MAX_FETCH_BYTES per message, whatever size the server reported; longer text is cut off for the index
            for await (const msg of client.fetch([...byUid.keys()].join(","), { uid: true, source: { maxLength: MAX_FETCH_BYTES } }, { uid: true })) {
              seen.add(msg.uid);
              if (msg.source && msg.source.length <= MAX_FETCH_BYTES) await indexOne(String(byUid.get(msg.uid)!.id), msg.source);
              else await put(String(byUid.get(msg.uid)!.id), "");
            }
            for (const [uid, r] of byUid) if (!seen.has(uid)) await put(String(r.id), ""); // gone from the server since the last sync
          } finally { lock.release(); }
        }
        forgetIndexCounts(accountId);
        await sleep(PAUSE_MS);
      }
    }
  });
}

/** Start indexing an account if it is enabled and has work left. Safe to call often. */
export function kickIndexer(accountId: string) {
  if (running.has(accountId)) return;
  running.add(accountId);
  (async () => {
    try {
      const { rows } = await bgPool.query("select index_bodies from accounts where id = $1", [accountId]);
      if (!rows[0]?.index_bodies) return;
      const c = await indexCounts(accountId);
      if (c.indexed >= c.total) return;
      await runIndex(accountId);
    } catch (e) { log.error(e, "body indexing failed"); }
    finally { running.delete(accountId); }
  })();
}

export function startBodyIndexer(l: Log) {
  log = l;
  const tick = async () => {
    const { rows } = await bgPool.query("select id from accounts where index_bodies");
    for (const r of rows) kickIndexer(r.id);
  };
  tick().catch(() => {});
  setInterval(() => tick().catch(() => {}), 30_000).unref();
}

export async function indexRoutes(app: FastifyInstance) {
  app.get<{ Params: { id: string } }>("/api/accounts/:id/index", async (req) => {
    const { rows } = await pool.query("select index_bodies from accounts where id = $1", [req.params.id]);
    if (!rows[0]) throw Object.assign(new Error("Account not found"), { statusCode: 404 });
    const c = await indexCounts(req.params.id);
    return { enabled: !!rows[0].index_bodies, ...c, running: running.has(req.params.id) };
  });

  // Turning it off also deletes the stored index (it can be rebuilt by turning it on again).
  app.patch<{ Params: { id: string } }>("/api/accounts/:id/index", async (req) => {
    const { enabled } = z.object({ enabled: z.boolean() }).parse(req.body);
    const { rowCount } = await pool.query("update accounts set index_bodies = $2 where id = $1", [req.params.id, enabled]);
    if (!rowCount) throw Object.assign(new Error("Account not found"), { statusCode: 404 });
    if (enabled) kickIndexer(req.params.id);
    else await bgPool.query( // can be a large delete
      `delete from message_text where message_id in (select m.id from messages m join folders f on f.id = m.folder_id where f.account_id = $1)`, [req.params.id]);
    forgetIndexCounts(req.params.id);
    const c = await indexCounts(req.params.id);
    return { enabled, ...c, running: running.has(req.params.id) };
  });
}
