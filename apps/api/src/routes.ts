import { contentDisposition } from "./disposition.ts";
import { formatRecipient, parseRecipient } from "./recipients.ts";
import type { FastifyInstance } from "fastify";
import type { ImapFlow } from "imapflow";
import type { ParsedMail } from "mailparser";
import { publish } from "./events.ts";
import { z } from "zod";
import { pool } from "./db.ts";
import { READABLE_SQL } from "./acl.ts";
import { loadAccount } from "./accounts.ts";
import { downloadRaw, withImap } from "./mail.ts";
import { defaultSyncMonths, headerText, isQueued, isRetrying, isSyncing, loadOlder, syncAccount, syncFolder, syncStatus, withFolderFlags } from "./sync.ts";
import { isIdleHealthy } from "./idle.ts";
import { parseSource, sanitizeEmailHtml, type AttachmentMeta } from "./content.ts";
import { prepareMail, deliverPrepared } from "./send.ts";
import { MAX_HTML } from "./inlineImages.ts";
import { queueOutbox } from "./outbox.ts";
import { attachmentInput, MAX_ATTACHMENTS } from "./uploads.ts";
import { loadBody, safeHtmlOf, storeBody } from "./bodies.ts";
import { notePreview, previewsOf } from "./bodyindex.ts";
import { downloadAttachments, LARGE_MESSAGE_BYTES, lightBody } from "./parts.ts";
import { resolveIdentity } from "./identities.ts";
import { deleteDraft } from "./drafts.ts";
import { deleteUids, inKeptFolder, moveUids, storeFlags } from "./uids.ts";
import { inspectSecure } from "./secure/protect.ts";
import { awaitsConfirmation, noteAutocrypt, wksConfirm } from "./secure/encryption.ts";
import { parseSmime } from "./secure/smime.ts";
import { saveKey } from "./secure/store.ts";
import { putFile } from "./nextcloud/files.ts";
import { requireNcLink } from "./nextcloud/link.ts";
import { addrOf, type SecurityInfo } from "./secure/types.ts";
import { labelsOf } from "./labels.ts";
import { authWarnings, domainOf, senderAuthenticated, senderWarnings, unverifiedWarning } from "./phishing.ts";
import { authOf } from "./authserv.ts";
import { shownName, shownSubject } from "./shown.ts";
import { unsubscribeOffer } from "./listunsub.ts";
import { receiptFor } from "./receipts.ts";
import { imagesTrustable } from "./imagesenders.ts";
import { mayHoldInvite } from "./calendar/parts.ts";
import { markMuted } from "./mute.ts";
import { messageIdOf, rememberFollowUp } from "./followups.ts";
import { parseTab, tabSql } from "./screener.ts";

/** Opening a folder synced less than this long ago does not sync it again. */
const FRESH_SECONDS = Number(process.env.NCMAIL_FOLDER_FRESH_SECONDS) || 20;
const ORDER = ["\\Inbox","\\Drafts", "\\Sent", "\\Archive", "\\Junk", "\\Trash"];

/** A message of one of `owner`'s accounts; another user's message is "not found". */
export async function loadMessage(id: string, owner: string) {
  const { rows } = await pool.query(
    `select m.*, f.path as folder_path, f.uidvalidity as folder_uidvalidity, f.account_id, f.special_use as folder_special
     from messages m join folders f on f.id = m.folder_id join accounts a on a.id = f.account_id where m.id = $1 and a.owner = $2 and ${READABLE_SQL}`, [id, owner]);
  if (!rows[0]) throw Object.assign(new Error("Message not found"), { statusCode: 404 });
  return rows[0];
}

/** The folder of a message from loadMessage, as uids.ts takes it. */
export const keptFolder = (m: any) => ({ id: String(m.folder_id), path: m.folder_path as string, uidvalidity: m.folder_uidvalidity as string | null });

/** The columns listItem reads (and thread_id, for conversations): list queries select only these, not the whole row. */
export const LIST_COLS = "m.id, m.uid, m.subject, m.from_name, m.from_addr, m.date, m.flags, m.has_attachments, m.size, m.thread_id, m.unverified, m.can_unsubscribe, m.to_addrs, m.cc_addrs";
/** The most recipients a list row carries: enough for a row's width; the rest are counted. */
const LIST_TO_MAX = 5;
/** Who a message went to (To, then Cc): Sent and Drafts rows show it. */
export function sentTo(r: { to_addrs?: any; cc_addrs?: any }): { toList?: { name: string; address: string }[]; toMore?: number } {
  const all = [...(Array.isArray(r.to_addrs) ? r.to_addrs : []), ...(Array.isArray(r.cc_addrs) ? r.cc_addrs : [])]
    .map((a: any) => ({ name: String(a?.name ?? ""), address: String(a?.address ?? "") })).filter((a) => a.name || a.address);
  return { ...(all.length ? { toList: all.slice(0, LIST_TO_MAX) } : {}), ...(all.length > LIST_TO_MAX ? { toMore: all.length - LIST_TO_MAX } : {}) };
}
export const listItem = (r: any) => ({
  labels: labelsOf(r.flags),
  id: r.id, uid: r.uid, subject: r.subject, fromName: r.from_name, fromAddr: r.from_addr,
  date: r.date.toISOString(), seen: r.flags.includes("\\Seen"), flagged: r.flags.includes("\\Flagged"),
  answered: r.flags.includes("\\Answered"), hasAttachments: r.has_attachments, size: r.size, ...sentTo(r),
  // the receiving server could not confirm the sender (sync.ts: judgeSenders); only sent when true
  ...(r.unverified ? { unverified: true } : {}),
  // its conversation is muted (mute.ts: markMuted); only sent when true
  ...(r.muted ? { muted: true } : {}),
  // its List-Unsubscribe offers a way out (the split inbox's Newsletters tab offers Unsubscribe); only sent when true
  ...(r.can_unsubscribe ? { canUnsubscribe: true } : {}),
});

export async function mailRoutes(app: FastifyInstance) {
  // ---- sync triggers ----
  app.post<{ Params: { id: string } }>("/api/accounts/:id/sync", async (req, reply) => {
    syncAccount(req.params.id).catch((e) => app.log.error(e, "account sync failed"));
    reply.code(202);
    return { started: true };
  });

  // How far back the first sync goes (months; null = the server default, 0 = everything), and what is still on the server.
  app.get<{ Params: { id: string } }>("/api/accounts/:id/sync-window", async (req) => {
    const { rows: [a] } = await pool.query("select sync_months from accounts where id = $1", [req.params.id]);
    const { rows: [o] } = await pool.query("select coalesce(sum(unsynced_older), 0)::int as n from folders where account_id = $1", [req.params.id]);
    return { months: a?.sync_months ?? null, default: defaultSyncMonths(), olderOnServer: o.n };
  });
  app.put<{ Params: { id: string } }>("/api/accounts/:id/sync-window", async (req) => {
    const b = z.object({ months: z.number().int().min(0).max(600).nullable(), loadNow: z.boolean().optional() }).parse(req.body);
    await pool.query("update accounts set sync_months = $2 where id = $1", [req.params.id, b.months]);
    let started = 0;
    if (b.loadNow) { // bring in everything that is still on the server, one folder after another in the background
      const { rows } = await pool.query("select id from folders where account_id = $1 and window_start is not null", [req.params.id]);
      started = rows.length;
      void (async () => { for (const r of rows) await loadOlder(String(r.id), "all").catch(() => {}); })();
    }
    return { ok: true, started };
  });
  app.get("/api/sync/status", async () => syncStatus());

  // Bring in older mail that the first sync left on the server.
  app.post<{ Params: { id: string }; Body: { count?: number | "all" } }>("/api/folders/:id/sync-older", async (req) => {
    const n = (req.body as any)?.count;
    const added = await loadOlder(req.params.id, n === "all" ? "all" : Math.min(Math.max(Number(n) || 5000, 100), 50000));
    return { added };
  });

  // ?ifStale=1 (opening a folder): nothing to do when the folder was synced moments ago, or for an inbox the IDLE connection
  // keeps up to date. Without it (Refresh, Try again) the folder is always synced.
  app.post<{ Params: { id: string }; Querystring: { ifStale?: string } }>("/api/folders/:id/sync", async (req, reply) => {
    if (req.query.ifStale === "1") {
      const { rows: [f] } = await pool.query(
        `select account_id, special_use, sync_error is null and last_synced_at is not null as ok,
           last_synced_at > now() - make_interval(secs => $2) as recent from folders where id = $1`, [req.params.id, FRESH_SECONDS]);
      if (f?.ok && (f.recent || (f.special_use === "\\Inbox" && isIdleHealthy(String(f.account_id))))) return { started: false };
    }
    syncFolder(req.params.id).catch((e) => app.log.error(e, "folder sync failed"));
    reply.code(202);
    return { started: true };
  });

  // ---- folders ----
  const folderOut = (r: any) => ({
    id: r.id, accountId: r.account_id, path: r.path, delimiter: r.delimiter, name: r.name, specialUse: r.special_use,
    selectable: r.selectable, total: r.total, unseen: r.unseen, lastSyncedAt: r.last_synced_at,
    syncError: r.sync_error, syncing: isSyncing(`f:${r.id}`) || isSyncing(`a:${r.account_id}`) || isSyncing(`o:${r.id}`) || isRetrying(String(r.id)),
    queued: isQueued(String(r.id)), olderOnServer: r.unsynced_older ?? 0,
    namespace: r.namespace ?? "personal", sharedOwner: r.shared_owner ?? null, rights: r.rights ?? null,
    // your own folders kept under a prefix ("INBOX.Projects"): the list's top level is below it
    ...(r.folder_prefix && (r.namespace ?? "personal") === "personal" && r.path.length > r.folder_prefix.length && r.path.startsWith(r.folder_prefix) ? { prefix: r.folder_prefix } : {}),
  });

  app.get<{ Params: { id: string } }>("/api/accounts/:id/folders", async (req) => {
    // someone else's folder the server lists but will not open, and that holds nothing mirrored, is left out (see sync.ts)
    const { rows } = await pool.query(
      `select f.*, a.folder_prefix from folders f join accounts a on a.id = f.account_id where f.account_id = $1
         and not ((f.unavailable_at is not null or f.open_refused_at is not null) and f.namespace <> 'personal' and not exists (select 1 from messages m where m.folder_id = f.id))`,
      [req.params.id]);
    const rank = (r: any) => { const i = ORDER.indexOf(r.special_use); return i < 0 ? 99 : i; };
    return rows.sort((a, b) => rank(a) - rank(b) || a.path.localeCompare(b.path)).map(folderOut);
  });

  app.get<{ Params: { id: string } }>("/api/folders/:id", async (req, reply) => {
    const { rows } = await pool.query("select f.*, a.folder_prefix from folders f join accounts a on a.id = f.account_id where f.id = $1 and a.owner = $2", [req.params.id, req.owner]);
    if (!rows[0]) return reply.code(404).send({ error: "Folder not found" });
    return folderOut(rows[0]);
  });

  // ---- message list: keyset pagination in any of several orders; threads=1 collapses conversations to one row ----
  // Conversations leave out Trash, Junk and Drafts (unsent copies of your replies) unless you are looking at that folder
  const hiddenFolders = "(f.special_use is null or f.special_use not in ('\\Trash','\\Junk','\\Drafts') or f.id = $3)";
  const unseenOf = (alias: string) => `not ('\\Seen' = any(${alias}.flags))`;
  const SORTS: Record<string, { key: string; dir: "asc" | "desc"; type: string }> = {
    date_desc: { key: "m.date", dir: "desc", type: "timestamptz" },
    date_asc: { key: "m.date", dir: "asc", type: "timestamptz" },
    from: { key: "lower(coalesce(nullif(m.from_name, ''), m.from_addr))", dir: "asc", type: "text" },
    subject: { key: "lower(m.subject)", dir: "asc", type: "text" },
    size: { key: "m.size", dir: "desc", type: "int" },
  };
  const filterSql = (filter: string, alias: string) =>
    filter === "unread" ? unseenOf(alias) : filter === "starred" ? `'\\Flagged' = any(${alias}.flags)` : filter === "attachments" ? `${alias}.has_attachments` : "";

  app.get<{ Params: { id: string }; Querystring: { limit?: string; cursor?: string; beforeDate?: string; beforeId?: string; unread?: string; filter?: string; sort?: string; threads?: string; preview?: string; category?: string } }>(
    "/api/folders/:id/messages", async (req) => {
      const q = req.query;
      const limit = Math.min(Number(q.limit ?? 50), 300);
      const sortName = q.sort && SORTS[q.sort] ? q.sort : "date_desc";
      const sort = SORTS[sortName]!;
      const filter = q.filter ?? (q.unread === "1" ? "unread" : "all");
      const threaded = q.threads === "1" && sortName.startsWith("date"); // other orders list individual messages
      const args: any[] = [req.params.id];
      let where = `m.folder_id = $1 and exists (select 1 from folders f where f.id = $1 and ${READABLE_SQL})`;

      let cur: { v: unknown; id: string } | null = null;
      if (q.cursor) { try { cur = JSON.parse(q.cursor); } catch { /* ignore a bad cursor: start from the top */ } }
      else if (q.beforeDate && q.beforeId) cur = { v: q.beforeDate, id: q.beforeId };
      if (cur && (!/^\d{1,18}$/.test(String(cur.id)) || !["string", "number"].includes(typeof cur.v) || String(cur.v).length > 200)) throw Object.assign(new Error("Invalid cursor"), { statusCode: 400 });
      if (cur) {
        args.push(cur.v, cur.id);
        where += ` and (${sort.key}, m.id) ${sort.dir === "desc" ? "<" : ">"} ($${args.length - 1}::${sort.type}, $${args.length}::bigint)`;
      }
      const cond = filterSql(filter, "m");
      if (threaded) {
        // Show only the newest message of each conversation in this folder. The subqueries name the folder as $1, not as
        // m.folder_id: correlated on the column, the planner reads every message of every folder for them (about 250 ms).
        where += " and not exists (select 1 from messages n where n.folder_id = $1 and n.thread_id = m.thread_id and (n.date, n.id) > (m.date, m.id))";
        if (cond) where += ` and (${cond} or exists (select 1 from messages u where u.folder_id = $1 and u.thread_id = m.thread_id and ${filterSql(filter, "u")}))`;
      } else if (cond) where += ` and ${cond}`;
      // one tab of the split inbox (screener.ts)
      const tab = parseTab(q.category);
      if (tab) { args.push(req.owner); where += ` and ${tabSql("m", tab, `$${args.length}`)}`; }

      args.push(limit + 1);
      const dir = sort.dir;
      const { rows } = await pool.query(
        `select ${LIST_COLS}, ${sort.key} as sk from messages m where ${where} order by ${sort.key} ${dir}, m.id ${dir} limit $${args.length}`, args);
      const page = await markMuted(rows.slice(0, limit));
      let items: any[] = page.map(listItem);

      if (threaded && page.length) {
        // Conversation stats across the account (minus Trash/Junk unless we are looking at them).
        const threadIds = [...new Set(page.map((r) => r.thread_id).filter((t) => t != null))];
        const { rows: stats } = await pool.query(
          `select m.thread_id, count(*)::int as cnt,
                  count(*) filter (where ${unseenOf("m")})::int as unseen,
                  bool_or('\\Flagged' = any(m.flags)) as flagged, bool_or(m.has_attachments) as att,
                  array_agg(distinct coalesce(nullif(m.from_name, ''), m.from_addr)) as names
           from messages m join folders f on f.id = m.folder_id
           where f.account_id = (select account_id from folders where id = $1) and m.thread_id = any($2::bigint[]) and ${hiddenFolders} and ${READABLE_SQL}
           group by m.thread_id`, [req.params.id, threadIds, req.params.id]);
        const byThread = new Map(stats.map((st) => [String(st.thread_id), st]));
        items = page.map((r) => {
          const st = r.thread_id != null ? byThread.get(String(r.thread_id)) : undefined;
          const base = listItem(r);
          if (!st) return { ...base, threadId: null, count: 1, unseenCount: base.seen ? 0 : 1, names: [base.fromName || base.fromAddr] };
          return { ...base, threadId: String(r.thread_id), count: st.cnt, unseenCount: st.unseen, seen: st.unseen === 0,
            flagged: st.flagged, hasAttachments: st.att, names: st.names };
        });
      }
      // the With preview layout: the start of each message's text, where the account's text index has it ("" otherwise)
      if (q.preview === "1" && items.length) {
        const texts = await previewsOf(items.map((i) => String(i.id)));
        items = items.map((i) => ({ ...i, preview: texts.get(String(i.id)) ?? "" }));
      }
      const last = rows[limit - 1];
      const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : v);
      return { items, next: rows.length > limit ? { v: iso(last.sk), id: String(last.id), date: last.date.toISOString() } : null };
    });

  // ---- one conversation, oldest first (account-wide, so your own replies in Sent are part of it) ----
  app.get<{ Params: { threadId: string }; Querystring: { folderId: string } }>("/api/threads/:threadId", async (req) => {
    const { rows } = await pool.query(
      `select ${LIST_COLS}, f.id as fid, f.name as fname from messages m join folders f on f.id = m.folder_id
       where m.thread_id = $1 and f.account_id = (select account_id from folders where id = $2) and ${hiddenFolders} and ${READABLE_SQL}
       order by m.date asc, m.id asc`, [req.params.threadId, req.query.folderId, req.query.folderId]);
    await markMuted(rows);
    return rows.map((r) => ({ ...listItem(r), folderId: String(r.fid), folderName: r.fname }));
  });

  // ---- read one message ----
  /** The raw source of a message, straight from the mail server. */
  const fetchRaw = async (m: any): Promise<Buffer> => {
    const cfg = await loadAccount(m.account_id);
    return withImap(cfg.imap, async (c) => {
      const lock = await c.getMailboxLock(m.folder_path);
      try {
        return await downloadRaw(c, m.uid);
      } finally { lock.release(); }
    });
  };

  /** Run `fn` with the message's folder open on the mail server. */
  const inFolder = async <T>(m: any, fn: (c: ImapFlow) => Promise<T>): Promise<T> => {
    const cfg = await loadAccount(m.account_id);
    return withImap(cfg.imap, async (c) => {
      const lock = await c.getMailboxLock(m.folder_path);
      try { return await fn(c); } finally { lock.release(); }
    });
  };

  /**
   * The parsed body of a message: the cached copy; else, for a large message, one put together from its text parts only
   * (parts.ts); else the whole message, downloaded (`raw`) and parsed. Bodies of signed or encrypted mail are never cached.
   */
  const bodyOf = async (m: any): Promise<{ body: any; raw?: Buffer }> => {
    const cached = await loadBody(m.id);
    if (cached) return { body: cached };
    if (Number(m.size) > LARGE_MESSAGE_BYTES) {
      // a server that answers the part requests oddly is no reason to fail: the full download below still works
      const light = await inFolder(m, (c) => lightBody(c, m.uid)).catch(() => undefined);
      if (light) return { body: await storeBody(String(m.id), light) };
    }
    const raw = await fetchRaw(m);
    const { cache } = await parseSource(raw);
    return { body: (cache.headers as any).secure ? cache : await storeBody(String(m.id), cache), raw };
  };

  /**
   * Whom a forwarded message was forwarded from: only someone else's address. One of your own (an alias that forwards to
   * you, your own rule) or the sender's (mail passed on by whoever wrote it) says nothing new.
   */
  const forwardedFrom = async (m: any, h: any): Promise<{ forwardedFrom?: string }> => {
    const a = String(h?.forwardedFor ?? "");
    if (!a || a === String(m.from_addr ?? "").toLowerCase() || (h.deliveredTo ?? []).includes(a)) return {};
    const { rowCount } = await pool.query("select 1 from identities where account_id = $1 and lower(email) = $2 union all select 1 from accounts where id = $1 and lower(email) = $2", [m.account_id, a]);
    return rowCount ? {} : { forwardedFrom: a };
  };

  /**
   * The Subject, To, Cc and Date from inside a protected message are shown for it (outside they may be placeholders), and the
   * list shows the inner subject from now on. What is searched stays what was outside.
   */
  const showProtectedHeaders = async (m: any, parsed: ParsedMail, encrypted: boolean) => {
    const has = (n: string) => parsed.headers.has(n);
    const people = (v: ParsedMail["to"]) => [v ?? []].flat().flatMap((a) => a.value).flatMap((a) => (a.group ?? [a])).map((a) => ({ name: shownName(a.name ?? ""), address: shownName(a.address ?? "") }));
    if (has("to")) m.to_addrs = people(parsed.to);
    if (has("cc")) m.cc_addrs = people(parsed.cc);
    if (parsed.date && !Number.isNaN(parsed.date.getTime())) m.date = parsed.date;
    const subject = headerText(shownSubject(parsed.subject ?? ""));
    if (!subject || subject === m.subject) return;
    m.subject = subject;
    await pool.query("update messages set subject = $2, subject_inner = $3 where id = $1", [m.id, subject, encrypted]);
    publish({ type: "sync", accountId: m.account_id, folderId: String(m.folder_id) });
  };

  app.get<{ Params: { id: string } }>("/api/messages/:id", async (req) => {
    const m = await loadMessage(req.params.id, req.owner);
    let { body, raw } = await bodyOf(m);
    let security: SecurityInfo | undefined;
    const outer = body.headers; // the sender checks are about the message as it arrived, never about what was inside it
    let opened: Buffer | undefined; // the decrypted message, for a key directory's confirmation request
    if (body.headers?.secure) {
      // Signed or encrypted: never cached (what you see is the decrypted text, which must not be kept in the database)
      raw ??= await fetchRaw(m);
      const r = await inspectSecure(req.owner, raw, 0, m.from_addr ?? "");
      security = r.security;
      if (r.security.encryption?.status === "decrypted") opened = r.inner;
      const { parsed, cache } = await parseSource(r.inner);
      // header fields inside the protected part count when it was encrypted, or signed by the sender
      const believed = security.encryption?.status === "decrypted" || security.signature?.status === "valid";
      if (security.protectedHeaders && believed) await showProtectedHeaders(m, parsed, security.encryption?.status === "decrypted");
      if (security.protectedHeaders && !believed) cache.headers = { ...outer, listPost: null };
      body = { html: cache.html, text: cache.text, attachments: cache.attachments, headers: { ...body.headers, ...cache.headers, secure: body.headers.secure,
        // the outer message's headers say who it came through (Return-Path) and which list
        // ...and the list's posting address only comes from the inner part when the sender's signature vouches for it
        listPost: (r.security?.encryption?.status === "decrypted" && r.security.encryption.authenticated === false ? undefined : cache.headers.listPost) ?? body.headers.listPost,
        receipt: body.headers.receipt, forwardedFor: body.headers.forwardedFor } };
    }
    const auth = await authOf(m.account_id, outer);
    const fromDomain = domainOf(m.from_addr ?? "");
    const failedChecks = authWarnings(auth, fromDomain), confirmed = senderAuthenticated(auth, fromDomain);
    // judged unconfirmed when it arrived, but the server's name was set (or shown) since and its results do confirm the sender
    if (m.unverified && confirmed) { m.unverified = false; await pool.query("update messages set unverified = false where id = $1", [m.id]); }
    // the sender's key that came along (Autocrypt), kept by the account's choice; in the background, never in the way
    noteAutocrypt({ accountId: m.account_id, owner: req.owner, folderSpecial: m.folder_special, from: m.from_addr ?? "",
      fromCount: outer?.fromCount ?? 1, unverified: !!m.unverified || failedChecks.length > 0,
      date: outer?.date ? new Date(outer.date) : m.date, values: outer?.autocrypt ?? [] }).catch(() => {});
    // your provider asking to confirm a key you sent for publishing: answered by itself (only from its submission address)
    if (await awaitsConfirmation(m.account_id)) {
      const wks = opened ?? ((body.attachments as any[]).some((a) => /vnd\.gnupg\.wks/i.test(a.contentType ?? "")) ? (raw ??= await fetchRaw(m)) : undefined);
      if (wks) wksConfirm(m.account_id, m.from_addr ?? "", wks).catch(() => {});
    }
    // the list's preview, for a message the text index has without one yet (never from signed or encrypted mail)
    if (!security && body.text) notePreview(String(m.id), body.text).catch(() => {});
    // S/MIME encryption alone does not protect integrity: without the sender's valid signature, no remote content is loaded
    const unverified = security?.encryption?.status === "decrypted" && security.encryption.authenticated === false;
    // a cached body keeps its sanitised HTML (sanitising costs milliseconds per open); decrypted or signed content is never cached
    const safe = security ? (body.html ? sanitizeEmailHtml(body.html, { allowRemote: !unverified }) : null) : await safeHtmlOf(String(m.id), body);
    // known or not, a sender that could not be confirmed is said so (a failed check already says worse)
    const warnings = [...failedChecks, ...(await senderWarnings(req.owner, m.account_id, m.from_name ?? "", m.from_addr ?? "").catch(() => [])),
      ...(m.unverified && !failedChecks.length ? [unverifiedWarning(m.from_addr ?? "")] : [])];
    return {
      ...listItem(m),
      auth, warnings,
      folderId: m.folder_id, accountId: m.account_id,
      to: m.to_addrs, cc: m.cc_addrs,
      messageId: m.message_id, references: body.headers?.references ?? m.refs, replyTo: body.headers?.replyTo ?? [], deliveredTo: body.headers?.deliveredTo ?? [],
      ...(await forwardedFrom(m, body.headers)),
      unsubscribe: unsubscribeOffer(outer?.unsubscribe, auth, m.folder_special, m.from_addr ?? ""),
      listPost: body.headers?.listPost ?? null,
      // a request for a read receipt that may be answered (the reader asks first, unless that is switched off)
      receiptTo: await receiptFor(m, body.headers),
      // whether "always show images from this sender" may apply to this message
      imagesTrustable: imagesTrustable({ folderSpecial: m.folder_special, authWarnings: failedChecks.length, unverified, authenticated: confirmed }),
      html: safe?.html ?? null, hasRemoteImages: !unverified && (safe?.hasRemoteImages ?? false), remoteBlocked: unverified && (safe?.hasRemoteImages ?? false),
      text: body.text, attachments: (body.attachments as AttachmentMeta[]).filter((a) => !a.inline).map(({ part: _p, approx: _a, ...a }) => a),
      // the signer's certificate itself stays on the server; the client only needs to know it can be kept
      hasInvite: (body.attachments as any[]).some((a) => mayHoldInvite(a.contentType ?? "", a.filename ?? "")),
      security: security ? { ...security, protectedHeaders: undefined, signature: security.signature ? { ...security.signature, signerData: undefined, canSave: !!security.signature.signerData } : undefined } : null,
    };
  });

  // Keep the signer's certificate from a signed message (S/MIME certificates travel inside the signature).
  app.post<{ Params: { id: string } }>("/api/messages/:id/security/save-key", async (req) => {
    const m = await loadMessage(req.params.id, req.owner);
    const bad = (message: string) => Object.assign(new Error(message), { statusCode: 400 });
    const { security } = await inspectSecure(req.owner, await fetchRaw(m), 0, m.from_addr ?? "");
    const sig = security.signature;
    if (!sig?.signerData || sig.protocol !== "smime") throw bad("This message carries no certificate to keep");
    // the verdict is worked out again here: only a correct signature that nothing vouches for yet can be trusted this way
    if (sig.status !== "untrusted") throw bad("Only a correct signature from a certificate you do not trust yet can be kept here");
    const from = addrOf(m.from_addr ?? "");
    const r = parseSmime([{ name: "signature", data: Buffer.from(sig.signerData) }]);
    const key = r.keys[0];
    if (!key) throw bad(r.errors[0] ?? "Could not read the certificate");
    if (key.fingerprint !== sig.signer?.fingerprint || !from || !key.emails.includes(from)) throw bad("The certificate does not belong to the sender of this message");
    // trust is given for the sender's address only, not for every address the certificate lists
    key.emails = [from]; key.hasPrivate = false; delete key.privateData;
    return { id: (await saveKey(m.account_id, key, { fromMessage: true })).id, emails: key.emails };
  });

  // Raw message: its header block and source, for "View source" and "Download .eml".
  app.get<{ Params: { id: string }; Querystring: { download?: string } }>("/api/messages/:id/source", async (req, reply) => {
    const m = await loadMessage(req.params.id, req.owner);
    const raw = await fetchRaw(m);
    if (req.query.download) {
      const name = (m.subject || "message").replace(/[^\w .-]+/g, "_").slice(0, 60);
      return reply.type("message/rfc822").header("content-disposition", `attachment; filename="${name}.eml"`).header("x-content-type-options", "nosniff").send(raw);
    }
    const text = raw.toString("utf8");
    const at = text.search(/\r?\n\r?\n/);
    const head = at < 0 ? text : text.slice(0, at);
    const headers = head.replace(/\r?\n[ \t]+/g, " ").split(/\r?\n/).filter(Boolean).map((l) => { const i = l.indexOf(":"); return { name: l.slice(0, i), value: l.slice(i + 1).trim() }; });
    const LIMIT = 2_000_000;
    return { headers, source: text.length > LIMIT ? text.slice(0, LIMIT) : text, truncated: text.length > LIMIT, size: raw.length };
  });

  /**
   * Attachments of a message by idx, or "all" (every one that is not an inline picture). When the cached body says which MIME
   * part each is, only those parts are downloaded (parts.ts); otherwise, for signed or encrypted mail, and whenever a part does
   * not come back as the parse described it, the whole message is downloaded and parsed.
   */
  const attachmentsOf = async (m: any, owner: string, which: number | "all") => {
    const { body, raw } = await bodyOf(m);
    const metas = body.attachments as AttachmentMeta[];
    const want = which === "all" ? metas.filter((a) => !a.inline) : metas[which] ? [metas[which]] : [];
    if (!raw && !body.headers?.secure && want.length) {
      const contents = await inFolder(m, (c) => downloadAttachments(c, m.uid, want)).catch((e) => { if (e?.statusCode) throw e; return undefined; });
      if (contents) return want.map((a, i) => ({ idx: a.idx, filename: a.filename, contentType: a.contentType, content: contents[i]! }));
    }
    const source = raw ?? await fetchRaw(m);
    let { parsed, cache } = await parseSource(source);
    if ((cache.headers as any).secure) ({ parsed } = await parseSource((await inspectSecure(owner, source, 0, m.from_addr ?? "")).inner));
    const meta = cache.attachments;
    const idxs = which === "all" ? parsed.attachments.map((_, i) => i).filter((i) => !meta[i]?.inline) : [which];
    return idxs.map((i) => {
      const a = parsed.attachments[i];
      if (!a) throw Object.assign(new Error("No such attachment"), { statusCode: 404 });
      return { idx: i, filename: shownName(a.filename ?? "") || `attachment-${i + 1}`, contentType: a.contentType, content: a.content };
    });
  };

  app.get<{ Params: { id: string; idx: string } }>("/api/messages/:id/attachments/:idx", async (req, reply) => {
    const m = await loadMessage(req.params.id, req.owner);
    const [a] = await attachmentsOf(m, req.owner, Number(req.params.idx));
    if (!a) return reply.code(404).send({ error: "No such attachment" });
    const name = a.filename;
    // Preview: only kinds that cannot run script in this page are shown inline (no SVG, HTML ...); everything else downloads.
    const previewable = /^(image\/(png|jpe?g|gif|webp|bmp|avif)|application\/pdf|text\/(plain|csv|markdown)|audio\/(mpeg|mp4|ogg|wav|webm)|video\/(mp4|webm|ogg))$/i.test(a.contentType.split(";")[0]!.trim());
    if ((req.query as any).inline === "1" && previewable) {
      const type = /^text\//i.test(a.contentType) ? "text/plain; charset=utf-8" : a.contentType;
      return reply.type(type).header("content-disposition", contentDisposition("inline", name)).header("x-content-type-options", "nosniff")
        .header("content-security-policy", "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'self'").send(a.content);
    }
    // downloaded as plain bytes: the sender's type (text/javascript, say) never reaches the browser from this site
    return reply.type("application/octet-stream").header("content-disposition", contentDisposition("attachment", name))
      .header("x-content-type-options", "nosniff").send(a.content);
  });

  // Save an attachment (idx) or all of them (idx "all") into a Nextcloud folder, without replacing existing files.
  app.post<{ Params: { id: string; idx: string } }>("/api/messages/:id/attachments/:idx/save-to-nextcloud", async (req) => {
    const { folder } = z.object({ folder: z.string().default("/") }).parse(req.body);
    const l = await requireNcLink(req.owner);
    const m = await loadMessage(req.params.id, req.owner);
    const saved: string[] = [];
    for (const a of await attachmentsOf(m, req.owner, req.params.idx === "all" ? "all" : Number(req.params.idx))) {
      saved.push(await putFile(l, folder, a.filename, a.content, a.contentType));
    }
    return { saved };
  });

  // ---- flags / move / delete ----
  const flagsBody = z.object({ seen: z.boolean().optional(), flagged: z.boolean().optional() });
  app.patch<{ Params: { id: string } }>("/api/messages/:id", async (req) => {
    const body = flagsBody.parse(req.body);
    const m = await loadMessage(req.params.id, req.owner);
    const cfg = await loadAccount(m.account_id);
    const add: string[] = [], remove: string[] = [];
    if (body.seen !== undefined) (body.seen ? add : remove).push("\\Seen");
    if (body.flagged !== undefined) (body.flagged ? add : remove).push("\\Flagged");
    await withImap(cfg.imap, async (c) => {
      await inKeptFolder(c, keptFolder(m), [m.uid], () => withFolderFlags(m.folder_id, async () => { // see withFolderFlags in sync.ts
        if (add.length) await storeFlags(c, String(m.uid), "add", add);
        if (remove.length) await storeFlags(c, String(m.uid), "remove", remove);
        // only the flags changed here, on the current mirror row (not the copy read before the server answered)
        for (const f of add) await pool.query("update messages set flags = array_append(array_remove(flags, $2), $2) where id = $1", [m.id, f]);
        for (const f of remove) await pool.query("update messages set flags = array_remove(flags, $2) where id = $1", [m.id, f]);
      }));
    });
    if (body.seen !== undefined && body.seen !== m.flags.includes("\\Seen")) {
      await pool.query("update folders set unseen = greatest(unseen + $2, 0) where id = $1", [m.folder_id, body.seen ? -1 : 1]);
    }
    return { ok: true };
  });

  const moveBody = z.object({ folderId: z.string() });
  async function moveMessage(m: any, destPath: string) {
    const cfg = await loadAccount(m.account_id);
    await withImap(cfg.imap, async (c) => {
      await inKeptFolder(c, keptFolder(m), [m.uid], () => moveUids(c, String(m.uid), destPath)); // refused: the message stays, here too
    });
    await pool.query("delete from messages where id = $1", [m.id]);
    await pool.query("update folders set total = greatest(total - 1, 0), unseen = greatest(unseen - $2, 0) where id = $1",
      [m.folder_id, m.flags.includes("\\Seen") ? 0 : 1]);
  }

  app.post<{ Params: { id: string } }>("/api/messages/:id/move", async (req) => {
    const { folderId } = moveBody.parse(req.body);
    const m = await loadMessage(req.params.id, req.owner);
    const { rows: [dest] } = await pool.query("select path, account_id from folders where id = $1", [folderId]);
    if (!dest || dest.account_id !== m.account_id) throw Object.assign(new Error("Bad destination"), { statusCode: 400 });
    await moveMessage(m, dest.path);
    syncFolder(folderId).catch(() => {});
    return { ok: true };
  });

  // Delete = move to Trash; deleting from Trash (or with no Trash folder) expunges.
  app.delete<{ Params: { id: string } }>("/api/messages/:id", async (req) => {
    const m = await loadMessage(req.params.id, req.owner);
    const { rows: [trash] } = await pool.query(
      "select id, path from folders where account_id = $1 and special_use = '\\Trash'", [m.account_id]);
    if (trash && m.folder_special !== "\\Trash") {
      await moveMessage(m, trash.path);
      syncFolder(trash.id).catch(() => {});
    } else {
      const cfg = await loadAccount(m.account_id);
      await withImap(cfg.imap, async (c) => {
        await inKeptFolder(c, keptFolder(m), [m.uid], () => deleteUids(c, String(m.uid)));
      });
      await pool.query("delete from messages where id = $1", [m.id]);
    }
    return { ok: true };
  });

  // ---- send ----
  // exactly one address per recipient, in a canonical form (recipients.ts); anything else is refused, not guessed at
  const addr = z.string().min(3).max(998).transform((s, ctx) => {
    const r = parseRecipient(s);
    if (!r) { ctx.addIssue({ code: "custom", message: `"${s.slice(0, 80)}" is not a single email address` }); return z.NEVER; }
    return formatRecipient(r);
  });
  const sendSchema = z.object({
    identityId: z.string().uuid().optional(),
    draftUid: z.number().int().optional(),
    to: z.array(addr).min(1), cc: z.array(addr).default([]), bcc: z.array(addr).default([]),
    subject: z.string().default(""), text: z.string().default(""), html: z.string().max(MAX_HTML).optional(),
    inReplyTo: z.string().optional(), references: z.array(z.string()).default([]),
    attachments: z.array(attachmentInput).max(MAX_ATTACHMENTS).default([]),
    readReceipt: z.boolean().optional(),
    /** Hold the message in the outbox for this many seconds so it can be undone. 0 sends immediately. */
    delaySeconds: z.number().int().min(0).max(60).default(0),
    /** Send later: an exact time (up to a year ahead). Takes the place of delaySeconds. */
    sendAt: z.string().datetime().optional(),
    /** Sign and/or encrypt with a PGP key or S/MIME certificate. */
    security: z.object({ sign: z.boolean(), encrypt: z.boolean(), protocol: z.enum(["pgp", "smime"]) }).optional(),
    /** "Remind me if no reply": when the message comes back to the Inbox if nobody has answered (followups.ts). */
    followUpAt: z.string().datetime().optional(),
  });
  app.post<{ Params: { id: string } }>("/api/accounts/:id/send", async (req) => {
    const input = sendSchema.parse(req.body);
    const cfg = await loadAccount(req.params.id, req.owner);
    const from = await resolveIdentity(cfg.id, input.identityId);
    const prepared = await prepareMail(cfg, from, input);
    const followUp = input.followUpAt ? { at: new Date(input.followUpAt), messageId: messageIdOf(prepared.raw), to: [...input.to, ...input.cc] } : undefined;
    if (input.sendAt) {
      const at = new Date(input.sendAt);
      if (at.getTime() > Date.now() + 366 * 86400_000) throw Object.assign(new Error("Send later can be at most a year ahead"), { statusCode: 400 });
      const q = await queueOutbox({ accountId: cfg.id, prepared, subject: input.subject, delaySeconds: 0, sendAt: at.getTime() < Date.now() ? new Date() : at, draftUid: input.draftUid, followUp });
      return { ok: true, queued: true, outboxId: q.id, sendAt: q.sendAt, scheduled: at.getTime() > Date.now() + 120_000 };
    }
    if (input.delaySeconds > 0) {
      const q = await queueOutbox({ accountId: cfg.id, prepared, subject: input.subject, delaySeconds: input.delaySeconds, draftUid: input.draftUid, followUp });
      return { ok: true, queued: true, outboxId: q.id, sendAt: q.sendAt };
    }
    await deliverPrepared(cfg, prepared);
    if (followUp) await rememberFollowUp({ accountId: cfg.id, messageId: followUp.messageId, subject: input.subject, to: followUp.to, sentAt: new Date(), due: followUp.at }, app.log);
    if (input.draftUid) await deleteDraft(cfg.id, input.draftUid).catch((e) => app.log.warn(e, "could not remove sent draft"));
    return { ok: true };
  });
}
