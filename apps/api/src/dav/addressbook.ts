import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { bgPool, pool, runOnce } from "../db.ts";
import { seal, unseal } from "../crypto.ts";
import { deleteObject, getObject, httpError, putObject } from "./client.ts";
import { collection, creds, syncContacts, type AccountRow } from "./routes.ts";
import { buildCard, cleanGroups, newGroupCard, parseCard, patchGroupCard, patchGroups, summaryOf, type ContactFields } from "./vcard.ts";
import { davFetch, getNcLink, type NcLink } from "../nextcloud/link.ts";

/**
 * The Contacts view: the cards of the address books connected under Settings > Calendars and contacts (Nextcloud or any
 * CardDAV server). They are read from the copy kept in dav_contacts (so the view opens at once, also offline) and written
 * straight to the server, with the card's ETag so a change made meanwhile in another app is never overwritten.
 *
 * Contact groups come in three kinds. The main one is Nextcloud Contacts' own: a group is a name in the CATEGORIES of each
 * member's card, so joining or leaving a group changes that one card, and a group with no members does not exist on the
 * server. The copy keeps each card's categories, and the view filters on them (servers do not search on CATEGORIES with
 * addressbook-query; Nextcloud indexes them only for its own search). A group like that can only hold people whose card can be
 * written, so groups made here are group cards instead, in the format Apple's Contacts uses (X-ADDRESSBOOKSERVER-KIND:group,
 * members by UID), kept in an address book that can be written: they exist on the server while empty, and may hold anyone in
 * that server's address books, read-only ones (Nextcloud's "Accounts") too. Group cards made by Apple's Contacts are read and
 * changed the same way. Last, the user's Nextcloud Teams, read-only.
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
  categories: z.array(z.string().max(500)).max(200).optional(),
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
    `insert into dav_contacts (collection_id, href, name, emails, org, phones, etag, sealed, uid, categories, kind, members) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
     on conflict (collection_id, href) do update set name = excluded.name, emails = excluded.emails, org = excluded.org, phones = excluded.phones, etag = excluded.etag,
       sealed = excluded.sealed, uid = excluded.uid, categories = excluded.categories, kind = excluded.kind, members = excluded.members`,
    [bookId, url, s.name, s.emails, s.org, s.phones, etag, seal("card", data, url), s.uid, s.categories, s.kind, s.members]);
}
async function written(c: Awaited<ReturnType<typeof creds>>, bookId: string, url: string, sent: string, etag: string) {
  const back = await getObject(c, url).catch(() => null);
  await storeCard(bookId, url, back?.etag || etag, back?.data ?? sent);
}

/**
 * A change made to the card as the server has it now, written with that version's ETag (If-Match). Changes that add to or take
 * from what is there (a group joined or left) are safe to apply again to a newer version, so when another app changed the card
 * in between (412) it is read again and the change made once more; only a second clash is an error.
 */
async function patchObject(c: Awaited<ReturnType<typeof creds>>, bookId: string, url: string, change: (data: string) => { text: string; changed: boolean }) {
  for (let attempt = 0; ; attempt++) {
    const o = await getObject(c, url);
    if (!o) throw httpError(404, "That contact was not found. It may have been deleted in another app.");
    const r = change(o.data);
    if (!r.changed) { await storeCard(bookId, url, o.etag, o.data); return r; }
    try {
      const etag = await putObject(c, url, r.text, { etag: o.etag || undefined, type: "text/vcard; charset=utf-8" });
      await written(c, bookId, url, r.text, etag);
      return r;
    } catch (e: any) {
      if (e?.statusCode !== 409 || attempt > 0) throw e?.statusCode === 409 ? httpError(409, "The contact was changed in another app at the same moment. Try again.") : e;
    }
  }
}

/** Fill in the group columns for cards copied by a version from before contact groups (once; sync keeps them since). */
export const backfillCardGroups = (log: { info: (...a: any[]) => void }) => runOnce("dav-contacts-groups", async () => {
  let n = 0, after = ["", ""];
  for (;;) {
    const { rows } = await bgPool.query(
      `select collection_id, href, sealed from dav_contacts where sealed is not null and (collection_id::text, href) > ($1, $2)
        order by collection_id::text, href limit 500`, after);
    if (!rows.length) break;
    const out: { c: string; h: string; uid: string; categories: string[]; kind: string; members: string[] }[] = [];
    for (const r of rows) {
      try { const s = summaryOf(unseal("card", r.sealed, r.href).toString("utf8")); out.push({ c: r.collection_id, h: r.href, uid: s.uid, categories: s.categories, kind: s.kind, members: s.members }); }
      catch { /* a card that cannot be read now is filled in by the next sync */ }
    }
    if (out.length) await bgPool.query(
      `update dav_contacts k set uid = t.uid, categories = array(select jsonb_array_elements_text(t.categories)), kind = t.kind, members = array(select jsonb_array_elements_text(t.members))
         from jsonb_to_recordset($1::jsonb) as t(c uuid, h text, uid text, categories jsonb, kind text, members jsonb) where k.collection_id = t.c and k.href = t.h`, [JSON.stringify(out)]);
    n += out.length;
    after = [String(rows.at(-1).collection_id), rows.at(-1).href];
  }
  if (n) log.info({ cards: n }, "read the contact groups of copied cards");
});

// ---- Nextcloud Teams (the Circles app): read-only ----
const TEAMS_MS = 60_000;
const teamsCache = new Map<string, { at: number; value: TeamsAnswer }>();
interface TeamMember { name: string; email: string; kind: "user" | "email" | "contact" | "group" | "team" | "other" }
interface TeamsAnswer { available: boolean; teams: { id: string; name: string; description: string; members: TeamMember[] }[] }
const MEMBER_KIND: Record<number, TeamMember["kind"]> = { 1: "user", 2: "group", 4: "email", 8: "contact", 16: "team" };
async function teamsOcs(l: NcLink, path: string): Promise<any[] | null> {
  const r = await davFetch(l, `${l.baseUrl.replace(/\/+$/, "")}/ocs/v2.php/apps/circles${path}${path.includes("?") ? "&" : "?"}format=json`, { method: "GET", headers: { "OCS-APIRequest": "true", accept: "application/json" } });
  if (!r.ok) return null; // 404 and the like: Teams is not installed or not enabled
  const j: any = await r.json().catch(() => null);
  return Array.isArray(j?.ocs?.data) ? j.ocs.data : null;
}
async function loadTeams(owner: string): Promise<TeamsAnswer> {
  const l = await getNcLink(owner);
  if (!l) return { available: false, teams: [] };
  const hit = teamsCache.get(owner);
  if (hit && Date.now() - hit.at < TEAMS_MS) return hit.value;
  const list = await teamsOcs(l, "/circles?limit=200");
  if (!list) { const value = { available: false, teams: [] }; teamsCache.set(owner, { at: Date.now(), value }); return value; }
  // the teams one is a member of (not the hidden ones Nextcloud makes for each user and group)
  const visible = list.filter((t) => t && typeof t.id === "string" && !(Number(t.config) & (1 | 2 | 4 | 1024 | 2048)) && (t.initiator?.status ?? "Member") === "Member").slice(0, 100);
  const raw: any[][] = [];
  for (let i = 0; i < visible.length; i += 4)
    raw.push(...await Promise.all(visible.slice(i, i + 4).map((t) => teamsOcs(l, `/circles/${encodeURIComponent(t.id)}/members`).then((m) => m ?? []))));
  // an account's address comes from Nextcloud's own address book of its users (the server's "Accounts" book), as far as
  // that user lets others see it
  const userIds = [...new Set(raw.flat().filter((m) => m?.userType === 1).map((m) => String(m.userId)))];
  const { rows } = userIds.length ? await pool.query(
    `select distinct on (k.uid) k.uid, k.emails[1] as email from dav_contacts k join dav_collections c on c.id = k.collection_id join dav_accounts a on a.id = c.dav_account_id
      where a.owner = $1 and a.use_nextcloud and k.uid = any($2::text[]) and cardinality(k.emails) > 0 order by k.uid, c.read_only desc`, [owner, userIds]) : { rows: [] };
  const emailOf = new Map(rows.map((r) => [r.uid as string, r.email as string]));
  const value: TeamsAnswer = {
    available: true,
    teams: visible.map((t, i) => ({
      id: String(t.id), name: String(t.displayName || t.name || "Team"), description: typeof t.description === "string" ? t.description : "",
      members: (raw[i] ?? []).filter((m) => m && (m.status ?? "Member") === "Member").map((m): TeamMember => {
        // a Nextcloud group in a team comes as a team of its own (type 16) made from that group (source 2)
        const kind = Number(m.userType) === 16 && Number(m.basedOn?.source) === 2 ? "group" : MEMBER_KIND[Number(m.userType)] ?? "other", id = String(m.userId ?? "");
        const email = kind === "user" ? emailOf.get(id) ?? "" : (kind === "email" || kind === "contact") && id.includes("@") ? id.toLowerCase() : "";
        return { name: String(m.displayName || id), email, kind };
      }).sort((a, b) => a.name.localeCompare(b.name)),
    })).sort((a, b) => a.name.localeCompare(b.name)),
  };
  teamsCache.set(owner, { at: Date.now(), value });
  return value;
}

/**
 * The UIDs a group card names its members by. A member may be in any of the user's address books on the same server as the
 * group (Nextcloud's read-only "Accounts" book among them): a UID only means something on its own server.
 */
async function memberUids(b: Awaited<ReturnType<typeof book>>, owner: string, ids: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const id of ids) {
    const m = parseCardId(id);
    const mb = await collection(m.bookId, owner, "addressbook").catch(() => { throw httpError(404, "That contact was not found."); });
    if (mb.account.id !== b.account.id) throw httpError(400, "A group can only hold contacts from the address books of its own server.");
    const { rows: [k] } = await pool.query("select uid from dav_contacts where collection_id = $1 and href = $2", [mb.id, cardUrl(mb.url, m.name)]);
    if (!k) throw httpError(404, "That contact was not found. It may have been deleted in another app.");
    if (!k.uid) throw httpError(400, "That contact has no UID, so a group card cannot name it.");
    out.push(k.uid);
  }
  return out;
}

export async function addressbookRoutes(app: FastifyInstance) {
  app.get("/api/addressbook/books", async (req) => {
    const { rows } = await pool.query(
      `select c.id, c.name, c.enabled, c.read_only, c.synced_at, a.id as account_id, a.name as account, a.use_nextcloud,
              (select count(*)::int from dav_contacts k where k.collection_id = c.id) as count
         from dav_collections c join dav_accounts a on a.id = c.dav_account_id
        where a.owner = $1 and c.kind = 'addressbook' order by a.created_at, lower(c.name)`, [req.owner]);
    return rows.map((r) => ({ id: r.id, name: r.name, accountId: r.account_id, account: r.account, nextcloud: r.use_nextcloud, enabled: r.enabled, readOnly: r.read_only, count: r.count, syncedAt: r.synced_at }));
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
      `select k.collection_id, c.dav_account_id, c.url as book_url, k.href, k.name, k.emails, k.phones, k.org, k.uid, k.categories, k.kind, k.members
         from dav_contacts k join dav_collections c on c.id = k.collection_id join dav_accounts a on a.id = c.dav_account_id
        where a.owner = $1 and c.enabled order by lower(k.name), k.href`, [req.owner]);
    const people = rows.filter((r) => r.kind !== "group");
    // group cards are groups, not people: their members are found by UID, in the group's own address book first, then in the
    // other address books of the same server (each card once, however many books have it)
    const inBook = new Map<string, string>(), onServer = new Map<string, string>();
    for (const r of people) if (r.uid) {
      const id = cardId(r.collection_id, r.book_url, r.href);
      if (!inBook.has(`${r.collection_id}\n${r.uid}`)) inBook.set(`${r.collection_id}\n${r.uid}`, id);
      if (!onServer.has(`${r.dav_account_id}\n${r.uid}`)) onServer.set(`${r.dav_account_id}\n${r.uid}`, id);
    }
    return {
      cards: people.map((r) => ({ id: cardId(r.collection_id, r.book_url, r.href), bookId: r.collection_id, name: r.name, emails: r.emails, phones: r.phones, org: r.org, categories: r.categories })),
      groups: rows.filter((r) => r.kind === "group").map((r) => {
        const ids = (r.members as string[]).map((m) => inBook.get(`${r.collection_id}\n${m}`) ?? onServer.get(`${r.dav_account_id}\n${m}`));
        return { id: cardId(r.collection_id, r.book_url, r.href), bookId: r.collection_id, name: r.name || "Group", members: [...new Set(ids.filter((x): x is string => !!x))], missing: ids.filter((x) => !x).length };
      }),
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

  // Join or leave groups: only the card's CATEGORIES change, applied to the card as the server has it now
  app.patch<{ Querystring: { id?: string } }>("/api/addressbook/card/groups", async (req) => {
    const body = z.object({ add: z.array(z.string().max(500)).max(100).default([]), remove: z.array(z.string().max(500)).max(100).default([]) }).parse(req.body);
    const { bookId, name } = parseCardId(req.query.id ?? "");
    const b = await book(bookId, req.owner, true);
    const url = cardUrl(b.url, name);
    if (cleanGroups(body.add).length === 0 && cleanGroups(body.remove).length === 0) throw httpError(400, "Name a group.");
    const r = await patchObject(await creds(b.account), b.id, url, (data) => {
      if (parseCard(data).kind === "group") throw httpError(400, "That card is a group, not a contact.");
      return patchGroups(data, body);
    });
    return { id: req.query.id, categories: (r as any).categories as string[] };
  });

  // A new group: a group card in an address book that can be written, empty or with its first members (from any address book
  // of the same server, read-only ones too)
  app.post("/api/addressbook/groups", async (req, reply) => {
    const body = z.object({ bookId: z.string(), name: z.string().max(500), members: z.array(z.string().max(2000)).max(500).default([]) }).parse(req.body);
    const name = cleanGroups([body.name])[0];
    if (!name) throw httpError(400, "Give the group a name.");
    const b = await book(body.bookId, req.owner, true);
    const members = await memberUids(b, req.owner, body.members);
    const uid = randomUUID();
    const url = cardUrl(b.url, `${uid}.vcf`);
    const data = newGroupCard(uid, name, members);
    const c = await creds(b.account);
    const etag = await putObject(c, url, data, { create: true, type: "text/vcard; charset=utf-8" });
    await written(c, b.id, url, data, etag);
    reply.code(201);
    return { id: cardId(b.id, b.url, url) };
  });

  // A group card: members added or taken out (contacts of any address book of the same server), or the group renamed
  app.patch<{ Querystring: { id?: string } }>("/api/addressbook/group", async (req) => {
    const body = z.object({ add: z.array(z.string().max(2000)).max(500).default([]), remove: z.array(z.string().max(2000)).max(500).default([]), name: z.string().max(500).optional() }).parse(req.body);
    const { bookId, name } = parseCardId(req.query.id ?? "");
    const b = await book(bookId, req.owner, true);
    const url = cardUrl(b.url, name);
    const [add, remove] = [await memberUids(b, req.owner, body.add), await memberUids(b, req.owner, body.remove)];
    if (body.name !== undefined && !body.name.trim()) throw httpError(400, "Give the group a name.");
    await patchObject(await creds(b.account), b.id, url, (data) => patchGroupCard(data, { add, remove, name: body.name }));
    return { id: req.query.id };
  });

  // Groups whose name matches what was typed, with their members' addresses: the composer's suggestions offer the whole group
  app.get<{ Querystring: { q?: string } }>("/api/addressbook/groups", async (req) => {
    const q = (req.query.q ?? "").trim().toLowerCase();
    if (!q) return [];
    const like = `%${q.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
    const mine = `from dav_contacts k join dav_collections c on c.id = k.collection_id join dav_accounts a on a.id = c.dav_account_id
                   where a.owner = $1 and c.enabled and c.kind = 'addressbook'`;
    const { rows: hits } = await pool.query(
      `select distinct on (k.collection_id, g, k.kind = 'group') k.collection_id, c.dav_account_id, c.name as book, g as name, case when k.kind = 'group' then k.members end as uids
         ${mine.replace("where", "cross join lateral unnest(case when k.kind = 'group' then array[k.name] else k.categories end) g where")} and lower(g) like $2
        order by k.collection_id, g, k.kind = 'group', lower(g) limit 8`, [req.owner, like]);
    if (!hits.length) return [];
    const { rows: people } = await pool.query(
      `select k.collection_id, c.dav_account_id, k.href, k.uid, k.name, k.emails, k.categories ${mine} and k.kind <> 'group' and c.dav_account_id = any($2::uuid[])`,
      [req.owner, [...new Set(hits.map((h) => h.dav_account_id))]]);
    const groups = hits.map((h) => {
      // each person once: a member's UID is looked up in the group's book first, then on the same server
      const found = h.uids
        ? (h.uids as string[]).map((u) => people.find((p) => p.collection_id === h.collection_id && p.uid === u) ?? people.find((p) => p.dav_account_id === h.dav_account_id && p.uid === u)).filter(Boolean)
        : people.filter((p) => p.collection_id === h.collection_id && (p.categories as string[]).includes(h.name));
      const unique = [...new Map(found.map((p: any) => [`${p.collection_id}\n${p.href}`, p])).values()];
      const withMail = unique.filter((p: any) => p.emails.length).sort((x: any, y: any) => x.name.localeCompare(y.name));
      return { name: h.name as string, bookName: h.book as string, people: unique.length,
        members: [...new Map(withMail.map((p: any) => [p.emails[0], { name: p.name as string, email: p.emails[0] as string }])).values()], skipped: unique.length - withMail.length };
    }).filter((g) => g.people > 0).sort((x, y) => x.name.localeCompare(y.name));
    const same = new Map<string, number>();
    for (const g of groups) same.set(g.name.toLowerCase(), (same.get(g.name.toLowerCase()) ?? 0) + 1);
    return groups.map((g) => ({ name: g.name, book: same.get(g.name.toLowerCase())! > 1 ? g.bookName : "", members: g.members, skipped: g.skipped }));
  });

  // Nextcloud Teams the user is in, with their members (read-only: teams are managed in Nextcloud). available: false when
  // there is no Nextcloud connection or its Teams app is off.
  app.get("/api/addressbook/teams", async (req) => loadTeams(req.owner).catch(() => ({ available: false, teams: [] })));

  app.delete<{ Querystring: { id?: string } }>("/api/addressbook/card", async (req, reply) => {
    const { bookId, name } = parseCardId(req.query.id ?? "");
    const b = await book(bookId, req.owner, true);
    const url = cardUrl(b.url, name);
    await deleteObject(await creds(b.account), url);
    await pool.query("delete from dav_contacts where collection_id = $1 and href = $2", [b.id, url]);
    reply.code(204);
  });
}
