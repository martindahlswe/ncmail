import type { FastifyInstance } from "fastify";
import { bgPool, pool, runOnce } from "../db.ts";
import { unseal } from "../crypto.ts";
import { parseCard, summaryOf } from "./vcard.ts";

/**
 * Contact groups for the composer's recipient suggestions, read from the copy of the address books connected under
 * Settings > Calendars and contacts (dav_contacts). Two kinds count: Nextcloud Contacts' own, where a group is a name in the
 * CATEGORIES of each member's card, and group cards in the format Apple's Contacts uses (X-ADDRESSBOOKSERVER-KIND:group,
 * members by UID).
 */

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

/** Fill in the photo fingerprints of cards copied by a version from before senders' photos (once; sync keeps them since). */
export const backfillCardPhotos = (log: { info: (...a: any[]) => void }) => runOnce("dav-contacts-photos", async () => {
  let n = 0, after = ["", ""];
  for (;;) {
    const { rows } = await bgPool.query(
      `select collection_id, href, sealed from dav_contacts where sealed is not null and (collection_id::text, href) > ($1, $2)
        order by collection_id::text, href limit 200`, after);
    if (!rows.length) break;
    const out: { c: string; h: string; photo: string }[] = [];
    for (const r of rows) {
      try { const { photo } = summaryOf(unseal("card", r.sealed, r.href).toString("utf8")); if (photo) out.push({ c: r.collection_id, h: r.href, photo }); }
      catch { /* a card that cannot be read now is filled in when it changes */ }
    }
    if (out.length) await bgPool.query(
      `update dav_contacts k set photo = t.photo from jsonb_to_recordset($1::jsonb) as t(c uuid, h text, photo text) where k.collection_id = t.c and k.href = t.h`, [JSON.stringify(out)]);
    n += out.length;
    after = [String(rows.at(-1).collection_id), rows.at(-1).href];
  }
  if (n) log.info({ cards: n }, "read the photos of copied cards");
});

/** A card's id in the photo routes: says nothing about the address book it is in. */
const PHOTO_ID = "md5(k.collection_id::text || ' ' || k.href)";
const WITH_PHOTO = `from dav_contacts k join dav_collections c on c.id = k.collection_id join dav_accounts a on a.id = c.dav_account_id
                     where a.owner = $1 and c.enabled and c.kind = 'addressbook' and k.photo <> ''`;

export async function addressbookRoutes(app: FastifyInstance) {
  // Senders' photos: for each address of a contact with a photo, whose card it is on and the photo's fingerprint. The first
  // card with an address wins, Nextcloud's own address books first.
  app.get("/api/addressbook/photos", async (req) => {
    const { rows } = await pool.query(
      `select ${PHOTO_ID} as id, k.emails, k.photo ${WITH_PHOTO} order by a.use_nextcloud desc, a.created_at, lower(c.name), lower(k.name), k.href`, [req.owner]);
    const out = new Map<string, { id: string; v: string }>();
    for (const r of rows) for (const e of r.emails as string[]) if (!out.has(e)) out.set(e, { id: r.id, v: r.photo });
    return Object.fromEntries(out);
  });
  // `v` is the photo's fingerprint, so an unchanged photo comes from the browser's cache
  app.get<{ Querystring: { id?: string; v?: string } }>("/api/addressbook/photo", async (req, reply) => {
    const none = Object.assign(new Error("That contact has no photo."), { statusCode: 404 });
    const { rows: [r] } = await pool.query(`select k.href, k.sealed, k.photo ${WITH_PHOTO} and k.sealed is not null and ${PHOTO_ID} = $2`, [req.owner, String(req.query.id ?? "")]);
    const photo = r && parseCard(unseal("card", r.sealed, r.href).toString("utf8")).photo;
    const m = photo && /^data:(image\/(?:png|jpeg|gif|webp));base64,(.*)$/i.exec(photo);
    if (!m) throw none;
    return reply.type(m[1]!.toLowerCase()).header("x-content-type-options", "nosniff").header("content-security-policy", "default-src 'none'")
      .header("cache-control", req.query.v === r.photo ? "private, max-age=604800, immutable" : "private, no-cache").send(Buffer.from(m[2]!, "base64"));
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
}
