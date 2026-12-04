import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { pool } from "../db.ts";
import { arr, davFetch, escText, getNcLink, httpError, requireNcLink, xml, type NcLink } from "./link.ts";

/** Saving people to Nextcloud Contacts (reading the address books is done under Calendars and contacts: dav/routes.ts). */

const home = (l: NcLink) => `${l.baseUrl}/remote.php/dav/addressbooks/users/${encodeURIComponent(l.username)}/`;
// Nextcloud writes line ends in the XML as character references (&#13;), which the parser leaves alone
const decodeRefs = (t: string) => t.replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n))).replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
const unfold = (t: string) => decodeRefs(t).replace(/\r?\n[ \t]/g, "");
const unesc = (s: string) => s.replace(/\\n/gi, " ").replace(/\\([,;\\])/g, "$1");
const esc = escText;

export function parseVcard(text: string): { name: string; emails: string[]; org: string } {
  let name = "", org = "";
  const emails: string[] = [];
  for (const l of unfold(text).split(/\r?\n/)) {
    const i = l.indexOf(":"); if (i < 0) continue;
    const key = l.slice(0, i).split(";")[0]!.toUpperCase(), value = l.slice(i + 1);
    if (key === "FN") name = unesc(value).trim();
    else if (key === "EMAIL" && value.includes("@")) emails.push(value.trim().toLowerCase());
    else if (key === "ORG") org = unesc(value.split(";")[0] ?? "").trim();
  }
  return { name, emails, org };
}

async function addressBooks(l: NcLink): Promise<string[]> {
  const r = await davFetch(l, home(l), { method: "PROPFIND", headers: { depth: "1", "content-type": "application/xml" },
    body: `<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/></d:prop></d:propfind>` });
  if (r.status >= 300) throw httpError(502, `Nextcloud answered ${r.status} for the address books`);
  const out: string[] = [];
  for (const resp of arr<any>(xml.parse(await r.text())?.multistatus?.response))
    for (const ps of arr<any>(resp.propstat)) if (ps.prop?.resourcetype && "addressbook" in ps.prop.resourcetype) out.push(new URL(String(resp.href), l.baseUrl).toString());
  return out;
}

/** Whether the address is in one of the owner's address books (as copied under Calendars and contacts). */
async function isContact(owner: string, email: string): Promise<boolean> {
  const { rowCount } = await pool.query(
    `select 1 from dav_contacts k join dav_collections c on c.id = k.collection_id join dav_accounts a on a.id = c.dav_account_id
     where a.owner = $1 and $2 = any(k.emails) limit 1`, [owner, email]);
  return !!rowCount;
}

export async function contactRoutesNc(app: FastifyInstance) {
  app.get<{ Querystring: { email?: string } }>("/api/nextcloud/contacts/known", async (req) => {
    if (!(await getNcLink(req.owner)) || !req.query.email) return { connected: false, known: false };
    return { connected: true, known: await isContact(req.owner, req.query.email.toLowerCase()) };
  });

  // Save a sender (or anyone) to the user's address book.
  app.post("/api/nextcloud/contacts", async (req) => {
    const b = z.object({ name: z.string().default(""), email: z.string().email() }).parse(req.body);
    const l = await requireNcLink(req.owner);
    const email = b.email.toLowerCase();
    if (await isContact(req.owner, email)) return { added: false, reason: "already a contact" };
    const books = await addressBooks(l);
    const book = books.find((x) => /\/contacts\/?$/.test(x)) ?? books[0];
    if (!book) throw httpError(502, "You have no address book in Nextcloud Contacts.");
    const uid = randomUUID(), name = b.name.trim() || email.split("@")[0]!;
    const parts = name.split(/\s+/);
    const vcf = ["BEGIN:VCARD", "VERSION:3.0", `UID:${uid}`, `FN:${esc(name)}`, `N:${esc(parts.length > 1 ? parts.slice(-1)[0]! : name)};${esc(parts.length > 1 ? parts.slice(0, -1).join(" ") : "")};;;`, `EMAIL;TYPE=INTERNET:${email}`, `PRODID:-//Mail//EN`, "END:VCARD", ""].join("\r\n");
    const r = await davFetch(l, new URL(`${uid}.vcf`, book.endsWith("/") ? book : book + "/").toString(), { method: "PUT", headers: { "content-type": "text/vcard; charset=utf-8", "if-none-match": "*" }, body: vcf });
    if (!r.ok) throw httpError(502, `Nextcloud refused the contact (${r.status})`);
    // shown in suggestions at once (the next copy of the address book replaces it with what Nextcloud has)
    await pool.query(
      `insert into dav_contacts (collection_id, href, name, emails, org)
       select c.id, $3, $4, $5, '' from dav_collections c join dav_accounts a on a.id = c.dav_account_id
       where a.owner = $1 and a.use_nextcloud and c.kind = 'addressbook' and rtrim(c.url, '/') = rtrim($2, '/') on conflict do nothing`,
      [req.owner, book, new URL(`${uid}.vcf`, book.endsWith("/") ? book : book + "/").toString(), name, [email]]);
    return { added: true };
  });
}
