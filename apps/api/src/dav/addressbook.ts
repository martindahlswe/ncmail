import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { pool } from "../db.ts";
import { seal, unseal } from "../crypto.ts";
import { deleteObject, getObject, httpError, putObject } from "./client.ts";
import { collection, creds, syncContacts, type AccountRow } from "./routes.ts";
import { buildCard, parseCard, summaryOf, type ContactFields } from "./vcard.ts";

/**
 * The Contacts view: the cards of the address books connected under Settings > Calendars and contacts (Nextcloud or any
 * CardDAV server). They are read from the copy kept in dav_contacts (so the view opens at once, also offline) and written
 * straight to the server, with the card's ETag so a change made meanwhile in another app is never overwritten.
 */

const STALE_MS = 10 * 60_000;
const slash = (u: string) => (u.endsWith("/") ? u : `${u}/`);
const cardId = (bookId: string, bookUrl: string, href: string) =>
  Buffer.from(JSON.stringify([bookId, href.startsWith(slash(bookUrl)) ? href.slice(slash(bookUrl).length) : href])).toString("base64url");
function parseCardId(id: string): { bookId: string; name: string } {
  try {
    const [bookId, name] = JSON.parse(Buffer.from(id, "base64url").toString("utf8"));
    if (typeof bookId === "string" && typeof name === "string" && name) return { bookId, name };
  } catch { /* below */ }
  throw httpError(404, "That contact was not found.");
}
/** Credentials only go to the address book they belong to: a card's address is always inside its book. */
function cardUrl(bookUrl: string, name: string): string {
  const base = new URL(slash(bookUrl));
  const u = new URL(name, base);
  if (u.origin !== base.origin || !u.pathname.startsWith(base.pathname) || u.pathname === base.pathname) throw httpError(404, "That contact was not found.");
  return u.toString();
}

const typed = z.array(z.object({ type: z.string().max(40).default(""), value: z.string().max(500) })).max(50).default([]);
const fieldsBody = z.object({
  name: z.string().max(500).default(""), given: z.string().max(200).default(""), family: z.string().max(200).default(""),
  nickname: z.string().max(200).default(""), org: z.string().max(500).default(""), title: z.string().max(500).default(""),
  emails: typed, phones: typed, urls: typed,
  addresses: z.array(z.object({ type: z.string().max(40).default(""), street: z.string().max(500).default(""), city: z.string().max(200).default(""),
    region: z.string().max(200).default(""), postcode: z.string().max(40).default(""), country: z.string().max(200).default("") })).max(20).default([]),
  birthday: z.string().max(20).default(""), note: z.string().max(20_000).default(""),
});
const isEmpty = (f: ContactFields) => !(f.name || f.given || f.family || f.org || f.emails.some((e) => e.value) || f.phones.some((p) => p.value));

async function book(id: string, owner: string, write = false) {
  const b = await collection(id, owner, "addressbook").catch(() => { throw httpError(404, "That address book was not found."); });
  if (!b.enabled) throw httpError(400, `The address book "${b.name}" is switched off under Settings > Calendars and contacts.`);
  if (write && b.read_only) throw httpError(403, `The address book "${b.name}" is read-only.`);
  return b;
}

/** Keep the copy as the server has the card now (the server may have tidied it up, and it gives the new ETag). */
async function storeCard(bookId: string, url: string, etag: string, data: string) {
  const s = summaryOf(data);
  await pool.query(
    `insert into dav_contacts (collection_id, href, name, emails, org, phones, etag, sealed) values ($1, $2, $3, $4, $5, $6, $7, $8)
     on conflict (collection_id, href) do update set name = excluded.name, emails = excluded.emails, org = excluded.org, phones = excluded.phones, etag = excluded.etag, sealed = excluded.sealed`,
    [bookId, url, s.name, s.emails, s.org, s.phones, etag, seal("card", data, url)]);
}
async function written(c: Awaited<ReturnType<typeof creds>>, bookId: string, url: string, sent: string, etag: string) {
  const back = await getObject(c, url).catch(() => null);
  await storeCard(bookId, url, back?.etag || etag, back?.data ?? sent);
}

export async function addressbookRoutes(app: FastifyInstance) {
  app.get("/api/addressbook/books", async (req) => {
    const { rows } = await pool.query(
      `select c.id, c.name, c.enabled, c.read_only, c.synced_at, a.name as account, a.use_nextcloud,
              (select count(*)::int from dav_contacts k where k.collection_id = c.id) as count
         from dav_collections c join dav_accounts a on a.id = c.dav_account_id
        where a.owner = $1 and c.kind = 'addressbook' order by a.created_at, lower(c.name)`, [req.owner]);
    return rows.map((r) => ({ id: r.id, name: r.name, account: r.account, nextcloud: r.use_nextcloud, enabled: r.enabled, readOnly: r.read_only, count: r.count, syncedAt: r.synced_at }));
  });

  // Every card of the switched-on address books. Copies older than a few minutes are brought up to date in the background
  // (refresh=1: now, and a server that cannot be reached is said in errors while its copy is shown).
  app.get<{ Querystring: { refresh?: string } }>("/api/addressbook/cards", async (req) => {
    const { rows: accounts } = await pool.query(
      `select distinct a.* from dav_accounts a join dav_collections c on c.dav_account_id = a.id
        where a.owner = $1 and c.kind = 'addressbook' and c.enabled ${req.query.refresh ? "" : `and (c.synced_at is null or c.synced_at < now() - interval '${STALE_MS / 1000} seconds')`}`, [req.owner]);
    const errors: { account: string; error: string }[] = [];
    if (req.query.refresh) {
      await Promise.all(accounts.map((a: AccountRow) => syncContacts(a).catch((e) => { errors.push({ account: a.name, error: e?.message ?? String(e) }); })));
    } else for (const a of accounts) syncContacts(a).catch(() => {});
    const { rows } = await pool.query(
      `select k.collection_id, c.url as book_url, k.href, k.name, k.emails, k.phones, k.org
         from dav_contacts k join dav_collections c on c.id = k.collection_id join dav_accounts a on a.id = c.dav_account_id
        where a.owner = $1 and c.enabled order by lower(k.name), k.href`, [req.owner]);
    return {
      cards: rows.map((r) => ({ id: cardId(r.collection_id, r.book_url, r.href), bookId: r.collection_id, name: r.name, emails: r.emails, phones: r.phones, org: r.org })),
      errors,
    };
  });

  app.get<{ Querystring: { id?: string } }>("/api/addressbook/card", async (req) => {
    const { bookId, name } = parseCardId(req.query.id ?? "");
    const b = await book(bookId, req.owner);
    const url = cardUrl(b.url, name);
    const { rows: [k] } = await pool.query("select etag, sealed from dav_contacts where collection_id = $1 and href = $2", [b.id, url]);
    let data = k?.sealed ? unseal("card", k.sealed, url).toString("utf8") : null, etag: string = k?.etag ?? "";
    if (!data) { // not copied yet (added here just now, or by an older version that kept only the addresses): ask the server
      const o = await getObject(await creds(b.account), url);
      if (!o) throw httpError(404, "That contact was not found. It may have been deleted in another app.");
      await storeCard(b.id, url, o.etag, o.data);
      data = o.data; etag = o.etag;
    }
    const c = parseCard(data);
    return { id: req.query.id, bookId: b.id, readOnly: b.read_only, etag, ...c };
  });

  app.post("/api/addressbook/cards", async (req, reply) => {
    const body = z.object({ bookId: z.string() }).and(fieldsBody).parse(req.body);
    if (isEmpty(body)) throw httpError(400, "Give the contact a name, an email address or a phone number.");
    const b = await book(body.bookId, req.owner, true);
    const c = await creds(b.account);
    const uid = randomUUID();
    const url = cardUrl(b.url, `${uid}.vcf`);
    const data = buildCard(body, { uid });
    const etag = await putObject(c, url, data, { create: true, type: "text/vcard; charset=utf-8" });
    await written(c, b.id, url, data, etag);
    reply.code(201);
    return { id: cardId(b.id, b.url, url) };
  });

  app.put<{ Querystring: { id?: string } }>("/api/addressbook/card", async (req) => {
    const body = z.object({ etag: z.string().max(500).optional() }).and(fieldsBody).parse(req.body);
    if (isEmpty(body)) throw httpError(400, "Give the contact a name, an email address or a phone number.");
    const { bookId, name } = parseCardId(req.query.id ?? "");
    const b = await book(bookId, req.owner, true);
    const url = cardUrl(b.url, name);
    const c = await creds(b.account);
    // the card as the server has it, so lines this view does not edit (photos, custom fields) are kept
    const o = await getObject(c, url);
    if (!o) throw httpError(404, "That contact was not found. It may have been deleted in another app.");
    // the version that was opened for editing: a change made since in another app is not overwritten
    if (body.etag && o.etag && body.etag !== o.etag) {
      await storeCard(b.id, url, o.etag, o.data);
      throw httpError(409, "This contact was changed in another app while you edited it. Open it again to see that change, then make yours.");
    }
    const data = buildCard(body, { existing: o.data });
    const etag = await putObject(c, url, data, { etag: o.etag || undefined, type: "text/vcard; charset=utf-8" });
    await written(c, b.id, url, data, etag);
    return { id: req.query.id };
  });

  app.delete<{ Querystring: { id?: string } }>("/api/addressbook/card", async (req, reply) => {
    const { bookId, name } = parseCardId(req.query.id ?? "");
    const b = await book(bookId, req.owner, true);
    const url = cardUrl(b.url, name);
    await deleteObject(await creds(b.account), url);
    await pool.query("delete from dav_contacts where collection_id = $1 and href = $2", [b.id, url]);
    reply.code(204);
  });
}
