import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { pool, runOnce } from "../db.ts";
import { decrypt, encrypt, seal, unseal } from "../crypto.ts";
import { getNcLink, ncEmail, onNcLinked } from "../nextcloud/link.ts";
import { summaryOf, type Summary } from "./vcard.ts";
import { addressbookMultiget, addressbookQuery, davUrl, deleteObject, discover, getObject, httpError, listCollections, listEtags, multiget, putObject, type DavCreds } from "./client.ts";
import { isDown, markDown, markUp, offlineChanges, unreachable, withinWait } from "../offline.ts";
import { bounds, expand, hasMaster, newBudget, newObject, removeOccurrence, setAnswer, update, type EventFields } from "./events.ts";

/**
 * Calendars and contacts from CalDAV and CardDAV servers: the user's Nextcloud (through its existing connection) or any
 * other server they sign in to. The calendars are read live for the range on screen; contacts are copied into a table so
 * recipient suggestions stay instant. Everything here belongs to one owner: every query is limited to the caller's rows.
 */

const MAX_ACCOUNTS = 20;
const PALETTE = ["#1c58d9", "#2e9e6a", "#c8401f", "#8e44ad", "#d4a017", "#0e8a8a", "#c2185b", "#5f6b7a"];

export interface AccountRow { id: string; owner: string; name: string; base_url: string; username: string; password_enc: string | null; use_nextcloud: boolean; calendar_home: string; addressbook_home: string }

export async function creds(a: AccountRow): Promise<DavCreds> {
  if (a.use_nextcloud) {
    const l = await getNcLink(a.owner);
    if (!l) throw httpError(400, "This calendar uses your Nextcloud connection, which was removed. Connect Nextcloud again under Settings > Nextcloud.");
    return { username: l.username, password: l.password };
  }
  return { username: a.username, password: a.password_enc ? decrypt(a.password_enc) : "" };
}
async function account(id: string, owner: string): Promise<AccountRow> {
  if (!z.string().uuid().safeParse(id).success) throw httpError(404, "Not found");
  const { rows: [a] } = await pool.query("select * from dav_accounts where id = $1 and owner = $2", [id, owner]);
  if (!a) throw httpError(404, "That connection was not found.");
  return a;
}
export async function collection(id: string, owner: string, kind?: "calendar" | "addressbook") {
  if (!z.string().uuid().safeParse(id).success) throw httpError(404, "Not found");
  const { rows: [c] } = await pool.query(
    `select c.*, row_to_json(a.*) as account from dav_collections c join dav_accounts a on a.id = c.dav_account_id
     where c.id = $1 and a.owner = $2 ${kind ? "and c.kind = $3" : ""}`, kind ? [id, owner, kind] : [id, owner]);
  if (!c) throw httpError(404, kind === "calendar" ? "That calendar was not found." : "Not found");
  return c as { id: string; kind: string; url: string; name: string; color: string; enabled: boolean; read_only: boolean; account: AccountRow };
}

/** Puts what the server has now into the table: new collections added (on), gone ones removed (see below), names refreshed. */
async function storeCollections(a: AccountRow, c: DavCreds) {
  const [cals, books] = await Promise.all([listCollections(c, a.calendar_home, "calendar"), listCollections(c, a.addressbook_home, "addressbook")]);
  const { rows: had } = await pool.query("select url, color from dav_collections where dav_account_id = $1", [a.id]);
  const used = new Set(had.map((r) => r.color));
  let n = 0;
  const pick = () => { const free = PALETTE.find((p) => !used.has(p)); const color = free ?? PALETTE[n++ % PALETTE.length]!; used.add(color); return color; };
  const items = [...cals.map((x) => ({ ...x, kind: "calendar" })), ...books.map((x) => ({ ...x, kind: "addressbook" }))];
  for (const x of items) {
    await pool.query(
      `insert into dav_collections (dav_account_id, kind, url, name, color, read_only) values ($1, $2, $3, $4, $5, $6)
       on conflict (dav_account_id, url) do update set name = excluded.name, read_only = excluded.read_only`,
      [a.id, x.kind, x.url, x.name, x.kind === "calendar" ? (x.color || pick()) : "", x.readOnly]);
  }
  // A collection missing from one listing may be a passing hiccup of the server: one with changes made offline still waiting
  // to be sent, or that a mail account puts its invitations into, is kept (its sync says what is wrong) rather than losing those.
  await pool.query(
    `delete from dav_collections c where c.dav_account_id = $1 and not (c.url = any($2::text[]))
       and not exists (select 1 from pending_dav_changes p where p.collection_id = c.id)
       and not exists (select 1 from calendar_links l where l.collection_id = c.id)`, [a.id, items.map((x) => x.url)]);
}

// ---- the copy of each calendar ----
/**
 * Brings the copy of one calendar up to date: the server lists every object with its ETag, and only new or changed objects
 * are downloaded (in batches); objects gone from the server are dropped. A failure (offline, server down) leaves the copy
 * as it was and is remembered, so the calendar keeps showing what it last had and says when that was.
 */
const calSyncs = new Map<string, Promise<void>>();
export function syncCalendar(col: { id: string; url: string; account: AccountRow }): Promise<void> {
  const running = calSyncs.get(col.id);
  if (running) return running;
  const p = (async () => {
    try {
      const c = await creds(col.account);
      await replayDav(col.id, c); // what was changed here while offline goes first
      const remote = await listEtags(c, col.url);
      const { rows: local } = await pool.query("select url, etag from dav_objects where collection_id = $1", [col.id]);
      const have = new Map(local.map((r) => [r.url as string, r.etag as string]));
      const { rows: waiting } = await pool.query("select distinct url from pending_dav_changes where collection_id = $1", [col.id]);
      const pending = new Set(waiting.map((r) => r.url as string)); // changed here and not sent yet: left as they are here
      const want = remote.filter((x) => !pending.has(x.url) && (!x.etag || have.get(x.url) !== x.etag)).map((x) => x.url);
      for (let i = 0; i < want.length; i += 50) {
        const batch = want.slice(i, i + 50);
        let objs = await multiget(c, col.url, batch).catch(() => [] as Awaited<ReturnType<typeof multiget>>);
        if (objs.length < batch.length) { // a server without calendar-multiget (or that left some out): one at a time
          const got = new Set(objs.map((o) => o.url));
          for (const u of batch.filter((u) => !got.has(u))) { const o = await getObject(c, u); if (o) objs.push(o); }
        }
        for (const o of objs) await storeObject(col.id, o.url, o.etag, o.data);
      }
      const gone = [...have.keys()].filter((u) => !pending.has(u) && !remote.some((x) => x.url === u));
      if (gone.length) await pool.query("delete from dav_objects where collection_id = $1 and url = any($2::text[])", [col.id, gone]);
      await pool.query("update dav_collections set calendar_synced_at = now(), last_error = null where id = $1", [col.id]);
      markUp(`dav:${col.id}`);
    } catch (e: any) {
      if (unreachable(e)) markDown(`dav:${col.id}`);
      await pool.query("update dav_collections set last_error = $2 where id = $1", [col.id, String(e?.message ?? e).slice(0, 500)]).catch(() => {});
      throw e;
    }
  })().finally(() => calSyncs.delete(col.id));
  calSyncs.set(col.id, p);
  return p;
}
// ---- calendar changes made offline ----
/**
 * Queues a change to one calendar object (its new data, or its removal), on top of what is already queued for it: several
 * edits are one, an edit after creating it is still a creation, removing something created offline removes both.
 */
async function queueDav(collectionId: string, url: string, kind: "create" | "update" | "delete", data: string | null, baseEtag: string) {
  const { rows: [prior] } = await pool.query("select id, kind from pending_dav_changes where collection_id = $1 and url = $2 order by id desc limit 1", [collectionId, url]);
  if (prior && kind === "delete" && prior.kind === "create") await pool.query("delete from pending_dav_changes where id = $1", [prior.id]);
  else if (prior && kind !== "delete") await pool.query("update pending_dav_changes set sealed = $2 where id = $1", [prior.id, seal("davq", data!, url)]);
  else if (prior && kind === "delete") await pool.query("update pending_dav_changes set kind = 'delete', sealed = null where id = $1", [prior.id]);
  else await pool.query("insert into pending_dav_changes (collection_id, url, kind, sealed, base_etag) values ($1, $2, $3, $4, $5)",
    [collectionId, url, kind, data === null ? null : seal("davq", data, url), baseEtag]);
  if (kind === "delete") await pool.query("delete from dav_objects where collection_id = $1 and url = $2", [collectionId, url]);
  else await storeObject(collectionId, url, baseEtag, data!);
}
/** Writes an object now, or (the server cannot be reached) here now and on the server at the next sync. Returns whether it waits. */
async function writeObject(cal: { id: string }, c: DavCreds, url: string, data: string | null, opts: { create?: boolean; etag?: string }): Promise<boolean> {
  const key = `dav:${cal.id}`;
  if (offlineChanges() && isDown(key)) { await queueDav(cal.id, url, data === null ? "delete" : opts.create ? "create" : "update", data, opts.etag ?? ""); return true; }
  try {
    if (data === null) { await withinWait(deleteObject(c, url, opts.etag)); await pool.query("delete from dav_objects where collection_id = $1 and url = $2", [cal.id, url]); }
    else await storeObject(cal.id, url, await withinWait(putObject(c, url, data, opts)), data);
    markUp(key);
    return false;
  } catch (e) {
    if (!offlineChanges() || !unreachable(e)) throw e;
    markDown(key);
    await queueDav(cal.id, url, data === null ? "delete" : opts.create ? "create" : "update", data, opts.etag ?? "");
    return true;
  }
}
/** The server's copy is the one made here: it carries the same LAST-MODIFIED stamp (written with each change here). */
async function alreadyThere(c: DavCreds, url: string, ours: string): Promise<boolean> {
  const stamp = ours.match(/^LAST-MODIFIED:(\S+)/m)?.[1];
  if (!stamp) return false;
  const theirs = await getObject(c, url).catch(() => null);
  return !!theirs && theirs.data.includes(`LAST-MODIFIED:${stamp}`);
}

/**
 * Sends the queued changes of one calendar, oldest first, each only onto the version it was made on (If-Match): a change
 * made in another app meanwhile wins, and the one made here is reported instead of overwriting it.
 */
async function replayDav(collectionId: string, c: DavCreds) {
  const { rows } = await pool.query("select * from pending_dav_changes where collection_id = $1 order by id", [collectionId]);
  for (const ch of rows) {
    try {
      if (ch.kind === "delete") await deleteObject(c, ch.url, ch.base_etag || undefined);
      else {
        const data = unseal("davq", ch.sealed, ch.url).toString("utf8");
        await storeObject(collectionId, ch.url, await putObject(c, ch.url, data, ch.kind === "create" ? { create: true } : { etag: ch.base_etag || undefined }), data);
      }
    } catch (e: any) {
      if (unreachable(e)) throw e;
      if (e?.statusCode === 409 && ch.kind !== "delete" && await alreadyThere(c, ch.url, unseal("davq", ch.sealed, ch.url).toString("utf8"))) {
        // the first try, given up on while the server was slow, did arrive after all
        await pool.query("update dav_objects set etag = '' where collection_id = $1 and url = $2", [collectionId, ch.url]);
        await pool.query("delete from pending_dav_changes where id = $1", [ch.id]);
        continue;
      }
      const what = e?.statusCode === 409 ? "it was changed somewhere else meanwhile, so the calendar's version was kept" : String(e?.message ?? e);
      await pool.query("insert into pending_dav_failures (collection_id, error) values ($1, $2)", [collectionId, `A change made offline was not saved: ${what}`]);
      await pool.query("update dav_objects set etag = '' where collection_id = $1 and url = $2", [collectionId, ch.url]); // read again below
    }
    await pool.query("delete from pending_dav_changes where id = $1", [ch.id]);
  }
}

async function storeObject(collectionId: string, url: string, etag: string, data: string) {
  let b: { start: Date | null; end: Date | null } = { start: null, end: null };
  try { b = bounds(data); } catch { /* not readable here: kept, and shown in no range */ }
  await pool.query(
    `insert into dav_objects (collection_id, url, etag, sealed, starts_at, ends_at) values ($1, $2, $3, $4, $5, $6)
     on conflict (collection_id, url) do update set etag = excluded.etag, sealed = excluded.sealed, starts_at = excluded.starts_at, ends_at = excluded.ends_at`,
    [collectionId, url, etag, seal("dav", data, url), b.start, b.end]);
}
async function cachedObjects(collectionId: string, from: Date, to: Date): Promise<{ url: string; data: string }[]> {
  const { rows } = await pool.query(
    "select url, sealed from dav_objects where collection_id = $1 and (starts_at is null or starts_at < $3) and (ends_at is null or ends_at > $2 or ends_at = starts_at)", [collectionId, from, to]);
  const out: { url: string; data: string }[] = [];
  for (const r of rows) {
    try { out.push({ url: r.url, data: unseal("dav", r.sealed, r.url).toString("utf8") }); }
    catch { await pool.query("update dav_objects set etag = '' where collection_id = $1 and url = $2", [collectionId, r.url]).catch(() => {}); } // read again at the next sync
  }
  return out;
}
/** Every few minutes the shown calendars of everyone are brought up to date (and on demand, when the calendar is opened). */
export function startCalendarCopies(log: { warn: (...a: any[]) => void }) {
  const every = Number(process.env.NCMAIL_DAV_SYNC_MS ?? 5 * 60_000);
  if (!(every > 0)) return;
  // changes made offline: tried every half minute until they are on the server (each calendar once, however many it has waiting;
  // not "select distinct", which cannot compare the json of the account)
  setInterval(async () => {
    const { rows } = await pool.query(
      `select c.id, c.url, row_to_json(a.*) as account from dav_collections c join dav_accounts a on a.id = c.dav_account_id
       where exists (select 1 from pending_dav_changes p where p.collection_id = c.id)`).catch((e) => { log.warn(e, "calendar changes made offline"); return { rows: [] as any[] }; });
    for (const col of rows) await syncCalendar(col).catch(() => {});
  }, Number(process.env.NCMAIL_DAV_PENDING_MS ?? 30_000)).unref();
  setInterval(async () => {
    const { rows } = await pool.query(
      `select c.id, c.url, row_to_json(a.*) as account from dav_collections c join dav_accounts a on a.id = c.dav_account_id where c.kind = 'calendar' and c.enabled`).catch(() => ({ rows: [] as any[] }));
    for (const col of rows) await syncCalendar(col).catch(() => { /* remembered on the calendar; shown when it is opened */ });
    void log;
  }, every).unref();
}

// ---- contacts ----
const syncing = new Map<string, Promise<number>>();
const queued = new Map<string, Promise<number>>();
/** Cards asked for in one request: small enough that a slow server (photos made on the fly) answers well within the time limit. */
const BATCH = 25;

type CardRow = { href: string; etag: string; sealed: string } & Summary;
const toRow = (x: { url: string; etag: string; data: string }): CardRow => ({ href: x.url, etag: x.etag, sealed: seal("card", x.data, x.url).toString("base64"), ...summaryOf(x.data) });
const insertCards = (db: { query: typeof pool.query }, bookId: string, rows: CardRow[]) => rows.length ? db.query(
  `insert into dav_contacts (collection_id, href, name, emails, org, phones, etag, sealed, uid, categories, kind, members)
   select $1, t.href, t.name, array(select jsonb_array_elements_text(t.emails)), t.org, array(select jsonb_array_elements_text(t.phones)), t.etag, decode(t.sealed, 'base64'),
     t.uid, array(select jsonb_array_elements_text(t.categories)), t.kind, array(select jsonb_array_elements_text(t.members))
   from jsonb_to_recordset($2::jsonb) as t(href text, name text, emails jsonb, org text, phones jsonb, etag text, sealed text, uid text, categories jsonb, kind text, members jsonb)
   where exists (select 1 from dav_collections where id = $1 and enabled) -- not into a book switched off meanwhile
   on conflict (collection_id, href) do update set name = excluded.name, emails = excluded.emails, org = excluded.org, phones = excluded.phones,
     etag = excluded.etag, sealed = excluded.sealed, uid = excluded.uid, categories = excluded.categories, kind = excluded.kind, members = excluded.members`, [bookId, JSON.stringify([...new Map(rows.map((r) => [r.href, r])).values()])]) : Promise.resolve(); // one row per card, even if an answer names it twice

/**
 * Brings one address book's copy up to date: the server lists its cards with their ETags, cards that are gone are removed, and
 * new or changed ones are fetched a batch at a time (each batch kept as it comes, so a sync that is cut short resumes where it
 * stopped). A server without multiget is read in one request instead. Returns how many cards the book has.
 */
async function syncBook(c: DavCreds, b: { id: string; url: string }): Promise<number> {
  const remote = await listEtags(c, b.url, "contacts");
  const { rows: have } = await pool.query("select href, etag from dav_contacts where collection_id = $1", [b.id]);
  const known = new Map(have.map((r) => [r.href as string, r.etag as string]));
  const listed = new Map(remote.map((r) => [r.url, r.etag]));
  const gone = have.map((r) => r.href as string).filter((h) => !listed.has(h));
  if (gone.length) await pool.query("delete from dav_contacts where collection_id = $1 and href = any($2::text[])", [b.id, gone]);
  const changed = remote.filter((r) => !r.etag || known.get(r.url) !== r.etag).map((r) => r.url);
  for (let i = 0; i < changed.length; i += BATCH) {
    const cards = await addressbookMultiget(c, b.url, changed.slice(i, i + BATCH));
    if (cards === null) { // no multiget: the whole book in one answer, as before
      const rows = (await addressbookQuery(c, b.url)).map(toRow);
      const db = await pool.connect();
      try {
        await db.query("begin");
        await db.query("delete from dav_contacts where collection_id = $1", [b.id]);
        await insertCards(db, b.id, rows);
        await db.query("commit");
      } catch (e) { await db.query("rollback"); throw e; } finally { db.release(); }
      return rows.length;
    }
    await insertCards(pool, b.id, cards.map((x) => toRow({ ...x, etag: x.etag || listed.get(x.url) || "" })));
  }
  return remote.length;
}

/**
 * Copies the cards of the account's enabled address books: the whole card (encrypted) for the Contacts view, and its name,
 * addresses, phone numbers and organisation for searching and suggestions. Returns how many cards there are. A book that
 * cannot be read keeps its last copy and its error (shown in the settings); the others are still read, and the error is
 * thrown once they are done. `fresh`: which books are used changed, so a copy that is already running (with the old list)
 * is followed by another rather than joined.
 */
export function syncContacts(a: AccountRow, opts: { fresh?: boolean } = {}): Promise<number> {
  const running = syncing.get(a.id);
  if (running && !opts.fresh) return running;
  if (running) {
    const waiting = queued.get(a.id);
    if (waiting) return waiting;
    const next = running.catch(() => {}).then(() => { queued.delete(a.id); return syncContacts(a); });
    queued.set(a.id, next);
    return next;
  }
  const p = (async () => {
    const c = await creds(a);
    const { rows: books } = await pool.query("select id, name, url from dav_collections where dav_account_id = $1 and kind = 'addressbook' and enabled order by lower(name)", [a.id]);
    let total = 0;
    const failed: string[] = [];
    for (const b of books) {
      try {
        total += await syncBook(c, b);
        await pool.query("update dav_collections set synced_at = now(), last_error = null where id = $1", [b.id]);
      } catch (e: any) {
        const msg = String(e?.message ?? e).slice(0, 500);
        // synced_at marks the attempt too, so a book that keeps failing is tried again after the usual wait, not on every lookup
        await pool.query("update dav_collections set synced_at = now(), last_error = $2 where id = $1", [b.id, msg]).catch(() => {});
        failed.push(books.length > 1 ? `${b.name}: ${msg}` : msg);
      }
    }
    if (failed.length) throw httpError(502, failed.join(" "));
    return total;
  })().finally(() => syncing.delete(a.id));
  syncing.set(a.id, p);
  return p;
}

/** Contacts from the user's address books matching what was typed (for recipient suggestions). Stale books refresh in the background. */
export async function searchDavContacts(owner: string, q: string, limit: number): Promise<{ email: string; name: string; nextcloud: boolean }[]> {
  const { rows: stale } = await pool.query(
    `select distinct a.* from dav_accounts a join dav_collections c on c.dav_account_id = a.id
     where a.owner = $1 and c.kind = 'addressbook' and c.enabled and (c.synced_at is null or c.synced_at < now() - interval '10 minutes')`, [owner]);
  for (const a of stale) syncContacts(a).catch(() => {});
  const esc = q.replace(/[\\%_]/g, (ch) => `\\${ch}`);
  const { rows } = await pool.query(
    `select distinct on (e) e as email, k.name, a.use_nextcloud as nextcloud from dav_contacts k
       join dav_collections c on c.id = k.collection_id join dav_accounts a on a.id = c.dav_account_id
       cross join lateral unnest(k.emails) e
     where a.owner = $1 and c.enabled and lower(k.name || ' ' || e || ' ' || k.org) like $2
     order by e, a.use_nextcloud desc, k.name limit $3`, [owner, `%${esc}%`, limit * 2]);
  const pre = `${q}`;
  return rows.sort((x, y) => Number(y.email.startsWith(pre) || y.name.toLowerCase().startsWith(pre)) - Number(x.email.startsWith(pre) || x.name.toLowerCase().startsWith(pre)) || x.name.localeCompare(y.name)).slice(0, limit);
}

/** The addresses that are you: your mail accounts' sender addresses, your email address in Nextcloud, and a calendar login that is an address. */
export async function myAddresses(owner: string, extra: string[] = []): Promise<string[]> {
  const [{ rows }, nc] = await Promise.all([
    pool.query("select lower(i.email) as e from identities i join accounts a on a.id = i.account_id where a.owner = $1", [owner]),
    ncEmail(owner).catch(() => ""),
  ]);
  return [...new Set([...rows.map((r) => r.e as string), ...[nc, ...extra].filter((x) => x.includes("@")).map((x) => x.toLowerCase())])];
}

/**
 * Connect the calendars and address books of the user's Nextcloud through its saved connection. Done by itself when
 * Nextcloud is connected, so contacts and calendars work without a second step. Does nothing when there is no connection
 * or it is connected here already; returns the new account's id.
 */
export async function connectNextcloudDav(owner: string, log?: { warn: (...a: any[]) => void }): Promise<string | null> {
  const l = await getNcLink(owner);
  if (!l) return null;
  if ((await pool.query("select 1 from dav_accounts where owner = $1 and use_nextcloud", [owner])).rowCount) return null;
  const c = { username: l.username, password: l.password };
  const base = `${l.baseUrl.replace(/\/+$/, "")}/remote.php/dav/`;
  const found = await discover(c, base);
  const { rows: [a] } = await pool.query(
    `insert into dav_accounts (owner, name, base_url, username, password_enc, use_nextcloud, calendar_home, addressbook_home)
     select $1, 'Nextcloud', $2, $3, null, true, $4, $5
     where not exists (select 1 from dav_accounts where owner = $1 and use_nextcloud)
       and (select count(*) from dav_accounts where owner = $1) < ${MAX_ACCOUNTS}
     returning *`,
    [owner, base, c.username, found.calendarHome, found.addressbookHome]);
  if (!a) return null; // connected at the same moment by another request
  try { await storeCollections(a, c); }
  catch (e) { await pool.query("delete from dav_accounts where id = $1", [a.id]); throw e; }
  await syncContacts(a).catch((e) => log?.warn({ err: e?.message }, "copying contacts failed"));
  return a.id;
}
onNcLinked.push((owner) => connectNextcloudDav(owner));

/**
 * Users who connected Nextcloud before its calendars and contacts were connected by themselves (before 0.7): connect them
 * once. A user who cannot be connected now (Nextcloud out of reach) is tried again at the next start.
 */
export const connectLinkedNextclouds = (log: { info: (...a: any[]) => void; warn: (...a: any[]) => void }) => runOnce("nextcloud-dav-connect", async () => {
  const { rows } = await pool.query("select owner from nextcloud_links l where not exists (select 1 from dav_accounts a where a.owner = l.owner and a.use_nextcloud)");
  let failed = 0, done = 0;
  for (const r of rows) {
    try { if (await connectNextcloudDav(r.owner, log)) done++; }
    catch (e: any) { failed++; log.warn({ owner: r.owner, err: e?.message }, "could not connect Nextcloud calendars and contacts"); }
  }
  if (done) log.info({ users: done }, "connected Nextcloud calendars and contacts");
  if (failed) throw new Error(`${failed} not connected yet`);
});

// ---- event ids: which calendar, which object in it (its name), which occurrence ----
const slash = (u: string) => (u.endsWith("/") ? u : `${u}/`);
function eventId(calendarId: string, calendarUrl: string, url: string, rid: string) {
  const name = url.startsWith(slash(calendarUrl)) ? url.slice(slash(calendarUrl).length) : url;
  return Buffer.from(JSON.stringify([calendarId, name, rid])).toString("base64url");
}
function parseEventId(id: string): { calendarId: string; name: string; rid: string } {
  try {
    const [calendarId, name, rid] = JSON.parse(Buffer.from(id, "base64url").toString("utf8"));
    if (typeof calendarId === "string" && typeof name === "string" && typeof rid === "string") return { calendarId, name, rid };
  } catch { /* below */ }
  throw httpError(404, "That event was not found.");
}
/** Credentials only go to the calendar they belong to: an object's address is always inside its calendar. */
function objectUrl(calendarUrl: string, name: string): string {
  const base = new URL(slash(calendarUrl));
  const u = new URL(name, base);
  if (u.origin !== base.origin || !u.pathname.startsWith(base.pathname) || u.pathname === base.pathname) throw httpError(404, "That event was not found.");
  return u.toString();
}

const fields = z.object({
  title: z.string().max(500).optional(),
  start: z.string().max(40).optional(),
  end: z.string().max(40).optional(),
  allDay: z.boolean().optional(),
  location: z.string().max(1000).optional(),
  description: z.string().max(20_000).optional(),
  repeat: z.enum(["none", "daily", "weekly", "monthly", "yearly"]).optional(),
});
const toFields = (f: z.infer<typeof fields>): EventFields => f;

export async function davRoutes(app: FastifyInstance) {
  const out = async (owner: string) => {
    const { rows: accounts } = await pool.query("select * from dav_accounts where owner = $1 order by created_at", [owner]);
    const { rows: cols } = await pool.query(
      `select c.*, (select count(*)::int from dav_contacts k where k.collection_id = c.id) as contacts
       from dav_collections c join dav_accounts a on a.id = c.dav_account_id where a.owner = $1 order by c.kind, lower(c.name)`, [owner]);
    const { rows: links } = await pool.query("select l.collection_id, m.name from calendar_links l join accounts m on m.id = l.account_id where m.owner = $1 and l.collection_id is not null order by m.created_at", [owner]);
    return accounts.map((a) => ({
      id: a.id, name: a.name, url: a.base_url, username: a.username, useNextcloud: a.use_nextcloud,
      calendars: cols.filter((c) => c.dav_account_id === a.id && c.kind === "calendar").map((c) => ({ id: c.id, name: c.name, color: c.color, enabled: c.enabled, readOnly: c.read_only, invitationsFor: links.filter((l) => l.collection_id === c.id).map((l) => l.name as string) })),
      addressBooks: cols.filter((c) => c.dav_account_id === a.id && c.kind === "addressbook").map((c) => ({ id: c.id, name: c.name, enabled: c.enabled, contacts: c.contacts, error: c.enabled ? c.last_error ?? null : null })),
    }));
  };

  app.get("/api/dav/accounts", async (req) => out(req.owner));

  // Connect a server: discover the calendars and address books, keep them (all on), copy the contacts.
  app.post("/api/dav/accounts", async (req, reply) => {
    const b = z.object({ name: z.string().max(100).optional(), url: z.string().max(500).optional(), username: z.string().max(256).optional(), password: z.string().max(1024).optional(), useNextcloud: z.boolean().optional() }).parse(req.body);
    const { rows: [{ n }] } = await pool.query("select count(*)::int as n from dav_accounts where owner = $1", [req.owner]);
    if (n >= MAX_ACCOUNTS) throw httpError(409, `You can connect at most ${MAX_ACCOUNTS} calendar and contacts servers.`);
    if (b.useNextcloud) {
      if (!(await getNcLink(req.owner))) throw httpError(400, "Connect your Nextcloud first under Settings > Nextcloud.");
      const id = await connectNextcloudDav(req.owner, req.log);
      if (!id) throw httpError(409, "Your Nextcloud is already connected here.");
      if (b.name?.trim()) await pool.query("update dav_accounts set name = $2 where id = $1", [id, b.name.trim()]);
      reply.code(201);
      return (await out(req.owner)).find((x) => x.id === id);
    }
    if (!b.url || !b.username || !b.password) throw httpError(400, "Enter the server address, your user name and your password.");
    const base = davUrl(b.url);
    const c: DavCreds = { username: b.username, password: b.password };
    const { rowCount } = await pool.query("select 1 from dav_accounts where owner = $1 and username = $2 and base_url = $3", [req.owner, b.username, base]);
    if (rowCount) throw httpError(409, "That server and user are already connected.");
    const found = await discover(c, base);
    const name = b.name?.trim() || new URL(base).hostname;
    const { rows: [a] } = await pool.query(
      `insert into dav_accounts (owner, name, base_url, username, password_enc, use_nextcloud, calendar_home, addressbook_home)
       values ($1, $2, $3, $4, $5, false, $6, $7) returning *`,
      [req.owner, name, base, c.username, encrypt(c.password), found.calendarHome, found.addressbookHome]);
    try { await storeCollections(a, c); }
    catch (e) { await pool.query("delete from dav_accounts where id = $1", [a.id]); throw e; }
    await syncContacts(a).catch((e) => req.log.warn({ err: e?.message }, "copying contacts failed"));
    reply.code(201);
    return (await out(req.owner)).find((x) => x.id === a.id);
  });

  // Rename, or enter a new password (checked by asking the server for the calendars again).
  app.patch<{ Params: { id: string } }>("/api/dav/accounts/:id", async (req) => {
    const a = await account(req.params.id, req.owner);
    const b = z.object({ name: z.string().min(1).max(100).optional(), password: z.string().min(1).max(1024).optional() }).parse(req.body);
    if (b.password && !a.use_nextcloud) {
      await discover({ username: a.username, password: b.password }, a.base_url);
      await pool.query("update dav_accounts set password_enc = $2 where id = $1", [a.id, encrypt(b.password)]);
    }
    if (b.name) await pool.query("update dav_accounts set name = $2 where id = $1", [a.id, b.name.trim()]);
    return (await out(req.owner)).find((x) => x.id === a.id);
  });

  // Look for new or removed calendars and address books, and copy the contacts again.
  app.post<{ Params: { id: string } }>("/api/dav/accounts/:id/refresh", async (req) => {
    const a = await account(req.params.id, req.owner);
    const c = await creds(a);
    await storeCollections(a, c);
    const contacts = await syncContacts(a, { fresh: true }).catch(() => null); // what failed is shown on its address book
    return { ...(await out(req.owner)).find((x) => x.id === a.id), synced: contacts };
  });

  app.delete<{ Params: { id: string } }>("/api/dav/accounts/:id", async (req, reply) => {
    const a = await account(req.params.id, req.owner);
    await pool.query("delete from dav_accounts where id = $1", [a.id]); // calendars, address books and copied contacts cascade
    reply.code(204);
  });

  // Show or hide a calendar, use or ignore an address book, or change a calendar's colour (kept here, not on the server).
  app.patch<{ Params: { id: string } }>("/api/dav/collections/:id", async (req) => {
    const col = await collection(req.params.id, req.owner);
    const b = z.object({ enabled: z.boolean().optional(), color: z.string().regex(/^#[0-9a-f]{6}$/i).optional() }).parse(req.body);
    await pool.query("update dav_collections set enabled = coalesce($2, enabled), color = coalesce($3, color) where id = $1", [col.id, b.enabled ?? null, b.color?.toLowerCase() ?? null]);
    if (col.kind === "addressbook" && b.enabled === false) await pool.query("delete from dav_contacts where collection_id = $1", [col.id]);
    if (col.kind === "addressbook" && b.enabled !== undefined) {
      if (!b.enabled) await pool.query("update dav_collections set last_error = null where id = $1", [col.id]);
      // a copy that is running may still be reading this book (or not): the next one reads the books as they are now
      const sync = syncContacts(col.account, { fresh: true });
      if (b.enabled) await sync.catch(() => {}); else sync.catch(() => {});
    }
    return { ok: true };
  });

  // ---- the calendar view ----
  app.get("/api/calendar/calendars", async (req) => {
    const { rows } = await pool.query(
      `select c.id, c.name, c.color, c.enabled, c.read_only, a.name as account from dav_collections c join dav_accounts a on a.id = c.dav_account_id
       where a.owner = $1 and c.kind = 'calendar' order by a.created_at, lower(c.name)`, [req.owner]);
    return rows.map((r) => ({ id: r.id, name: r.name, color: r.color, enabled: r.enabled, readOnly: r.read_only, account: r.account }));
  });

  // Events of the shown calendars in a time range, from their copies. A copy older than a minute is brought up to date
  // first, waiting only briefly: when the server is slow or out of reach, the copy is shown as it is, with when it was made.
  app.get<{ Querystring: { from?: string; to?: string; refresh?: string } }>("/api/calendar/events", async (req) => {
    const from = new Date(String(req.query.from ?? "")), to = new Date(String(req.query.to ?? ""));
    if (Number.isNaN(+from) || Number.isNaN(+to) || to <= from) throw httpError(400, "Give a time range (from, to).");
    if (+to - +from > 400 * 86_400_000) throw httpError(400, "Ask for at most about a year at a time.");
    const { rows } = await pool.query(
      `select c.id, c.url, c.color, c.read_only, c.calendar_synced_at, row_to_json(a.*) as account from dav_collections c join dav_accounts a on a.id = c.dav_account_id
       where a.owner = $1 and c.kind = 'calendar' and c.enabled`, [req.owner]);
    const force = req.query.refresh === "1";
    const waiting = new Set<string>(); // still trying when we answer: the server is slow or not answering at all
    await Promise.all(rows.map(async (cal) => {
      const age = cal.calendar_synced_at ? Date.now() - new Date(cal.calendar_synced_at).getTime() : Infinity;
      if (!force && age < 60_000) return;
      let done = false;
      const sync = syncCalendar(cal).catch(() => {}).finally(() => { done = true; });
      // never copied: wait for it (there is nothing else to show); otherwise a few seconds at most
      await (cal.calendar_synced_at ? Promise.race([sync, new Promise((r) => setTimeout(r, 4000))]) : sync);
      if (!done) waiting.add(cal.id);
    }));
    const { rows: state } = await pool.query("select id, last_error, calendar_synced_at from dav_collections where id = any($1::uuid[])", [rows.map((r) => r.id)]);
    const me = new Set(await myAddresses(req.owner, rows.map((r) => r.account.username)));
    const myStatus = (e: { organizer: string; attendees: { email: string; status: string }[] }) =>
      me.has(e.organizer.toLowerCase()) ? null : e.attendees.find((a) => me.has(a.email.toLowerCase()))?.status ?? null;
    const budget = newBudget(); // for all of this request's repeating events together: a few odd series cannot keep the service busy
    const lists = await Promise.all(rows.map(async (cal) => (await cachedObjects(cal.id, from, to)).flatMap((o) => {
      try { return expand(o.data, from, to, budget).map((e) => ({ id: eventId(cal.id, cal.url, o.url, e.recurrenceId), calendarId: cal.id, color: cal.color, readOnly: cal.read_only, myStatus: myStatus(e), ...e })); }
      catch { return []; } // one object the parser cannot read does not hide the rest
    })));
    const events = lists.flat().sort((x, y) => x.start.localeCompare(y.start));
    // calendars that could not be brought up to date: shown from their copy, with when it was made
    const errors = state.filter((x) => x.last_error || waiting.has(x.id)).map((x) => ({
      calendarId: x.id, error: waiting.has(x.id) ? "The calendar server is not answering." : x.last_error as string,
      syncedAt: x.calendar_synced_at ? new Date(x.calendar_synced_at).toISOString() : null,
    }));
    const { rows: [{ n }] } = await pool.query("select count(*)::int as n from pending_dav_changes where collection_id = any($1::uuid[])", [rows.map((r) => r.id)]);
    const { rows: failed } = await pool.query("delete from pending_dav_failures where collection_id = any($1::uuid[]) returning error", [rows.map((r) => r.id)]);
    return { events, errors, pending: n as number, failed: failed.map((f) => f.error as string) };
  });

  app.post("/api/calendar/events", async (req, reply) => {
    const b = fields.extend({ calendarId: z.string() }).parse(req.body);
    const cal = await collection(b.calendarId, req.owner, "calendar");
    if (cal.read_only) throw httpError(403, `"${cal.name}" is read-only.`);
    const uid = randomUUID();
    const url = new URL(`${uid}.ics`, cal.url.endsWith("/") ? cal.url : `${cal.url}/`).toString();
    const queued = await writeObject(cal, await creds(cal.account), url, newObject(uid, toFields(b)), { create: true });
    reply.code(201);
    return { id: eventId(cal.id, cal.url, url, ""), queued };
  });

  // An event's id is long (calendar, object and occurrence), so it travels in the query string rather than the path.
  const target = async (id: string | undefined, owner: string) => {
    const e = parseEventId(String(id ?? ""));
    const cal = await collection(e.calendarId, owner, "calendar");
    const url = objectUrl(cal.url, e.name);
    if (cal.read_only) throw httpError(403, `"${cal.name}" is read-only.`);
    const c = await creds(cal.account);
    const fromCopy = async (err: unknown) => {
      if (!offlineChanges() || !unreachable(err)) throw err;
      markDown(`dav:${cal.id}`);
      // offline: change the copy (and what is queued for it), sent to the server at the next sync
      const { rows: [o] } = await pool.query("select etag, sealed from dav_objects where collection_id = $1 and url = $2", [cal.id, url]);
      if (!o) throw err;
      return { url, etag: o.etag as string, data: unseal("dav", o.sealed, url).toString("utf8") };
    };
    const obj = offlineChanges() && isDown(`dav:${cal.id}`)
      ? await fromCopy(Object.assign(new Error("Could not reach the calendar server."), { code: "ENETDOWN" }))
      : await withinWait(getObject(c, url)).catch(fromCopy);
    if (!obj) throw httpError(404, "That event was deleted in the meantime.");
    return { ...e, url, cal, c, obj };
  };

  app.patch<{ Querystring: { id?: string } }>("/api/calendar/event", async (req) => {
    const b = fields.extend({ scope: z.enum(["series", "occurrence"]).default("series"), occurrenceStart: z.string().max(40).optional() }).parse(req.body);
    const t = await target(req.query.id, req.owner);
    const queued = await writeObject(t.cal, t.c, t.url, update(t.obj.data, t.rid, b.scope, toFields(b), b.occurrenceStart), { etag: t.obj.etag || undefined });
    return { ok: true, queued };
  });

  // Your answer to an invitation in your calendar (all of its occurrences).
  app.post<{ Querystring: { id?: string } }>("/api/calendar/event/answer", async (req) => {
    const b = z.object({ answer: z.enum(["ACCEPTED", "TENTATIVE", "DECLINED"]) }).parse(req.body);
    const t = await target(req.query.id, req.owner);
    const queued = await writeObject(t.cal, t.c, t.url, setAnswer(t.obj.data, await myAddresses(req.owner, [t.cal.account.username]), b.answer), { etag: t.obj.etag || undefined });
    return { ok: true, queued };
  });

  app.delete<{ Querystring: { id?: string; scope?: string } }>("/api/calendar/event", async (req, reply) => {
    const t = await target(req.query.id, req.owner);
    // one occurrence of a series; or, when the object has only occurrences (invited to just those), that one of them
    if (t.rid && (req.query.scope === "occurrence" || !hasMaster(t.obj.data))) await writeObject(t.cal, t.c, t.url, removeOccurrence(t.obj.data, t.rid), { etag: t.obj.etag || undefined });
    else await writeObject(t.cal, t.c, t.url, null, { etag: t.obj.etag || undefined });
    reply.code(204);
  });
}
