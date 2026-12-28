import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { pool, runOnce } from "../db.ts";
import { decrypt, encrypt, seal } from "../crypto.ts";
import { getNcLink, onNcLinked } from "../nextcloud/link.ts";
import { summaryOf, type Summary } from "./vcard.ts";
import { addressbookMultiget, addressbookQuery, davUrl, discover, httpError, listCollections, listEtags, type DavCreds } from "./client.ts";

/**
 * Calendars and contacts from CalDAV and CardDAV servers: the user's Nextcloud (through its existing connection) or any
 * other server they sign in to. A mail account can put its invitations into one of the calendars; contacts are copied into a
 * table so recipient suggestions stay instant. Everything here belongs to one owner: every query is limited to the caller's rows.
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
      `insert into dav_collections (dav_account_id, kind, url, name, color, read_only, shared) values ($1, $2, $3, $4, $5, $6, $7)
       on conflict (dav_account_id, url) do update set name = excluded.name, read_only = excluded.read_only, shared = excluded.shared`,
      [a.id, x.kind, x.url, x.name, x.kind === "calendar" ? (x.color || pick()) : "", x.readOnly, x.shared]);
  }
  // A collection missing from one listing may be a passing hiccup of the server: one that a mail account puts its invitations
  // into is kept (its sync says what is wrong) rather than losing that.
  await pool.query(
    `delete from dav_collections c where c.dav_account_id = $1 and not (c.url = any($2::text[]))
       and not exists (select 1 from calendar_links l where l.collection_id = c.id)`, [a.id, items.map((x) => x.url)]);
}

/** Asks who owns the address books connected before that was kept (dav_collections.shared). */
async function learnShared(a: AccountRow, c: DavCreds) {
  if (!(await pool.query("select 1 from dav_collections where dav_account_id = $1 and kind = 'addressbook' and shared is null limit 1", [a.id])).rowCount) return;
  for (const b of await listCollections(c, a.addressbook_home, "addressbook"))
    await pool.query("update dav_collections set shared = $3 where dav_account_id = $1 and url = $2", [a.id, b.url, b.shared]);
}
/** ...for everybody, once after an upgrade; a server out of reach now is asked with its next contacts sync. */
export async function learnSharedBooks(log: { warn: (...a: any[]) => void }) {
  const { rows } = await pool.query("select * from dav_accounts a where exists (select 1 from dav_collections c where c.dav_account_id = a.id and c.kind = 'addressbook' and c.shared is null)");
  for (const a of rows) await creds(a).then((c) => learnShared(a, c)).catch((e) => log.warn({ err: e?.message }, "could not ask who owns an address book"));
}

// ---- contacts ----
const syncing = new Map<string, Promise<number>>();
const queued = new Map<string, Promise<number>>();
/** Cards asked for in one request: small enough that a slow server (photos made on the fly) answers well within the time limit. */
const BATCH = 25;

type CardRow = { href: string; etag: string; sealed: string } & Summary;
const toRow = (x: { url: string; etag: string; data: string }): CardRow => ({ href: x.url, etag: x.etag, sealed: seal("card", x.data, x.url).toString("base64"), ...summaryOf(x.data) });
const insertCards = (db: { query: typeof pool.query }, bookId: string, rows: CardRow[]) => rows.length ? db.query(
  `insert into dav_contacts (collection_id, href, name, emails, org, phones, etag, sealed, uid, categories, kind, members, photo)
   select $1, t.href, t.name, array(select jsonb_array_elements_text(t.emails)), t.org, array(select jsonb_array_elements_text(t.phones)), t.etag, decode(t.sealed, 'base64'),
     t.uid, array(select jsonb_array_elements_text(t.categories)), t.kind, array(select jsonb_array_elements_text(t.members)), t.photo
   from jsonb_to_recordset($2::jsonb) as t(href text, name text, emails jsonb, org text, phones jsonb, etag text, sealed text, uid text, categories jsonb, kind text, members jsonb, photo text)
   where exists (select 1 from dav_collections where id = $1 and enabled) -- not into a book switched off meanwhile
   on conflict (collection_id, href) do update set name = excluded.name, emails = excluded.emails, org = excluded.org, phones = excluded.phones,
     etag = excluded.etag, sealed = excluded.sealed, uid = excluded.uid, categories = excluded.categories, kind = excluded.kind, members = excluded.members, photo = excluded.photo`, [bookId, JSON.stringify([...new Map(rows.map((r) => [r.href, r])).values()])]) : Promise.resolve(); // one row per card, even if an answer names it twice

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
 * Copies the cards of the account's enabled address books: the whole card (encrypted), so its groups can be read again, and its name,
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
    await learnShared(a, c).catch(() => {}); // (asked again next time)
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

  // the calendars to choose from, for a mail account's invitations
  app.get("/api/calendar/calendars", async (req) => {
    const { rows } = await pool.query(
      `select c.id, c.name, c.color, c.enabled, c.read_only, a.name as account from dav_collections c join dav_accounts a on a.id = c.dav_account_id
       where a.owner = $1 and c.kind = 'calendar' order by a.created_at, lower(c.name)`, [req.owner]);
    return rows.map((r) => ({ id: r.id, name: r.name, color: r.color, enabled: r.enabled, readOnly: r.read_only, account: r.account }));
  });
}
