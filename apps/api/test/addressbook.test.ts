import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dbQuery, startApi } from "./server.ts";

/**
 * Address books copied from a CardDAV server (Radicale from testing/docker-compose.yml) for recipient suggestions: the copy
 * of every card, kept up to date card by card, and contact groups offered to the composer (dav/addressbook.ts). Its own
 * service and database, and its own address books on the dav2 user, so the other DAV tests are not disturbed.
 */
const DAV = "http://127.0.0.1:15232";
const USER = "dav2", BOOK = `/${USER}/contacts-view/`;
const auth = { authorization: `Basic ${Buffer.from(`${USER}:test`).toString("base64")}` };
const dav = (path: string, method: string, body?: string, type = "application/xml; charset=utf-8") =>
  fetch(`${DAV}${path}`, { method, headers: { ...auth, "content-type": type }, body });
const mkbook = (path: string, name: string) => dav(path, "MKCOL", `<?xml version="1.0"?><d:mkcol xmlns:d="DAV:" xmlns:card="urn:ietf:params:xml:ns:carddav"><d:set><d:prop><d:resourcetype><d:collection/><card:addressbook/></d:resourcetype><d:displayname>${name}</d:displayname></d:prop></d:set></d:mkcol>`);

let api: { url: string; stop: () => Promise<void> };
const call = async (path: string, init: { method?: string; body?: unknown } = {}) => {
  const r = await fetch(`${api.url}/api${path}`, {
    method: init.method ?? (init.body !== undefined ? "POST" : "GET"),
    headers: init.body !== undefined ? { "content-type": "application/json" } : undefined,
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  const t = await r.text();
  return { status: r.status, data: t ? JSON.parse(t) : undefined };
};
const books = async () => (await call("/dav/accounts")).data[0].addressBooks as any[];
const namesIn = async (bookId: string) => (await dbQuery("ncmail_addressbook", "select name from dav_contacts where collection_id = $1 order by name", [bookId])).map((r: any) => r.name as string);

let accountId = "", bookId = "";
beforeAll(async () => {
  api = await startApi(4181, {}, "ncmail_addressbook");
  for (const a of (await call("/dav/accounts")).data ?? []) await call(`/dav/accounts/${a.id}`, { method: "DELETE" });
  await dav(BOOK, "DELETE");
  expect((await mkbook(BOOK, "People")).status).toBe(201);
  await dav(`${BOOK}anna.vcf`, "PUT", "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:anna-1\r\nFN:Anna Berg\r\nORG:Atlas AB;Sales\r\nEMAIL;TYPE=INTERNET,WORK:anna.berg@example.org\r\nEND:VCARD\r\n", "text/vcard");
  // someone with no email address: copied, never in recipient suggestions
  await dav(`${BOOK}plumber.vcf`, "PUT", "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:plumber\r\nFN:Rörmokare Pelle\r\nTEL:+46 8 123 456\r\nEND:VCARD\r\n", "text/vcard");
  const r = await call("/dav/accounts", { body: { url: DAV, username: USER, password: "test", name: "Radicale" } });
  expect(r.status, JSON.stringify(r.data)).toBe(201);
  accountId = r.data.id;
  bookId = r.data.addressBooks.find((b: any) => b.name === "People").id;
});
afterAll(async () => { await dav(BOOK, "DELETE"); await api?.stop(); });

describe("the copy of an address book", () => {
  it("holds every card, and suggestions use the ones with an address", async () => {
    expect((await books()).find((b) => b.id === bookId)).toMatchObject({ name: "People", enabled: true, contacts: 2, error: null });
    expect((await call("/contacts?q=pelle")).data).toEqual([]);
    expect((await call("/contacts?q=anna")).data[0]).toMatchObject({ email: "anna.berg@example.org", name: "Anna Berg" });
  });

  it("is dropped while the address book is switched off", async () => {
    await call(`/dav/collections/${bookId}`, { method: "PATCH", body: { enabled: false } });
    expect(await namesIn(bookId)).toEqual([]);
    expect((await call("/contacts?q=anna")).data).toEqual([]);
    await call(`/dav/collections/${bookId}`, { method: "PATCH", body: { enabled: true } });
    expect(await namesIn(bookId)).toEqual(["Anna Berg", "Rörmokare Pelle"]);
  });
});

describe("copying address books", () => {
  const BIG = `/${USER}/contacts-sync/`;
  const vcard = (n: number, name = `Person ${String(n).padStart(2, "0")}`) =>
    `BEGIN:VCARD\r\nVERSION:3.0\r\nUID:p${n}\r\nFN:${name}\r\nEMAIL:p${n}@example.org\r\nEND:VCARD\r\n`;
  let bigId = "";
  const refresh = () => call(`/dav/accounts/${accountId}/refresh`, { method: "POST" });

  beforeAll(async () => {
    await dav(BIG, "DELETE");
    expect((await mkbook(BIG, "Big book")).status).toBe(201);
    // more cards than one batch holds
    for (let n = 1; n <= 60; n++) expect((await dav(`${BIG}p${n}.vcf`, "PUT", vcard(n), "text/vcard")).status).toBe(201);
    const r = await refresh();
    expect(r.status).toBe(200);
    bigId = r.data.addressBooks.find((b: any) => b.name === "Big book").id;
    await call(`/dav/collections/${bigId}`, { method: "PATCH", body: { enabled: true } });
  });
  afterAll(async () => { await dav(BIG, "DELETE"); });

  it("reads a book larger than one batch", async () => {
    expect((await books()).find((b) => b.id === bigId).contacts).toBe(60);
    const names = await namesIn(bigId);
    expect(names[0]).toBe("Person 01");
    expect(names.at(-1)).toBe("Person 60");
  });

  it("later fetches only cards that are new or changed, and drops the ones deleted on the server", async () => {
    const href = (n: number) => new URL(`${BIG}p${n}.vcf`, DAV).toString();
    // an unchanged card is not fetched again (this mark on the copy stays), one copied without an ETag is
    await dbQuery("ncmail_addressbook", "update dav_contacts set name = 'Kept as copied' where href = $1", [href(1)]);
    await dbQuery("ncmail_addressbook", "update dav_contacts set name = 'No ETag', etag = '' where href = $1", [href(2)]);
    await dav(`${BIG}p5.vcf`, "PUT", vcard(5, "Person Five Renamed"), "text/vcard");
    await dav(`${BIG}p6.vcf`, "DELETE");
    await dav(`${BIG}p61.vcf`, "PUT", vcard(61), "text/vcard");
    const r = await refresh();
    expect(r.status).toBe(200);
    expect(r.data.synced).toBeGreaterThanOrEqual(60);
    const names = await namesIn(bigId);
    expect(names).toHaveLength(60);
    expect(names).toContain("Kept as copied");
    expect(names).toContain("Person 02");
    expect(names).toContain("Person Five Renamed");
    expect(names).toContain("Person 61");
    expect(names).not.toContain("Person 06");
    // a card that is fetched afresh is whole again
    const rows = await dbQuery("ncmail_addressbook", "select etag from dav_contacts where href = $1", [href(2)]);
    expect(rows[0].etag).toBeTruthy();
  });

  it("keeps reading the other books when one cannot be read, and says which one failed", async () => {
    await dbQuery("ncmail_addressbook", "update dav_collections set url = $2 where id = $1", [bigId, new URL(`/${USER}/no-such-book/`, DAV).toString()]);
    await dav(`${BOOK}late.vcf`, "PUT", "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:late\r\nFN:Late Arrival\r\nEMAIL:late@example.org\r\nEND:VCARD\r\n", "text/vcard");
    // (read again through a settings change: a refresh would also look for books that moved, and drop this one)
    await call(`/dav/collections/${bookId}`, { method: "PATCH", body: { enabled: true } });
    expect(await namesIn(bookId)).toContain("Late Arrival"); // the book after it was still read
    expect(await namesIn(bigId)).toHaveLength(60); // its last copy is kept
    const listed = await books();
    expect(listed.find((b) => b.id === bigId).error).toMatch(/404/);
    expect(listed.find((b) => b.id === bookId).error).toBeNull();
    await call(`/dav/collections/${bigId}`, { method: "PATCH", body: { enabled: false } }); // out of the way of the groups below
  });
});

describe("contact groups for the composer", () => {
  const GB = `/${USER}/contacts-groups/`;
  const person = (uid: string, name: string, extra = "") =>
    `BEGIN:VCARD\r\nVERSION:3.0\r\nUID:${uid}\r\nFN:${name}\r\nEMAIL:${uid}@example.com\r\n${extra}END:VCARD\r\n`;
  const groups = async (q: string) => (await call(`/addressbook/groups?q=${encodeURIComponent(q)}`)).data as { name: string; book: string; members: { name: string; email: string }[]; skipped: number }[];

  beforeAll(async () => {
    await dav(GB, "DELETE");
    expect((await mkbook(GB, "Groups book")).status).toBe(201);
    await dav(`${GB}alex.vcf`, "PUT", person("alex", "Alex Example", "CATEGORIES:Family,Board\\, Inc\r\n"), "text/vcard");
    await dav(`${GB}blair.vcf`, "PUT", person("blair", "Blair Example", "CATEGORIES:Family\r\n"), "text/vcard");
    await dav(`${GB}casey.vcf`, "PUT", "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:casey\r\nFN:Casey Example\r\nTEL:+1 555 0100\r\nCATEGORIES:Family\r\nEND:VCARD\r\n", "text/vcard");
    await dav(`${GB}pref.vcf`, "PUT", "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:pref\r\nFN:Emery Example\r\nEMAIL:emery.home@example.com\r\nEMAIL;TYPE=INTERNET,pref:emery@example.com\r\nCATEGORIES:Family\r\nEND:VCARD\r\n", "text/vcard");
    // group cards as macOS and iOS make them, in vCard 3.0 and 4.0; one names someone in the other address book
    await dav(`${GB}mac.vcf`, "PUT", "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:mac-group\r\nFN:Neighbours\r\nN:Neighbours;;;;\r\nX-ADDRESSBOOKSERVER-KIND:group\r\nX-ADDRESSBOOKSERVER-MEMBER:urn:uuid:alex\r\nX-ADDRESSBOOKSERVER-MEMBER:urn:uuid:rowan\r\nX-ADDRESSBOOKSERVER-MEMBER:urn:uuid:gone\r\nEND:VCARD\r\n", "text/vcard");
    await dav(`${GB}v4.vcf`, "PUT", "BEGIN:VCARD\r\nVERSION:4.0\r\nUID:v4-group\r\nFN:Choir\r\nKIND:group\r\nMEMBER:urn:uuid:blair\r\nEND:VCARD\r\n", "text/vcard");
    await dav(`${BOOK}rowan.vcf`, "PUT", person("rowan", "Rowan Other"), "text/vcard");
    const r = await call(`/dav/accounts/${accountId}/refresh`, { method: "POST" });
    const groupsBook = r.data.addressBooks.find((b: any) => b.name === "Groups book").id;
    await call(`/dav/collections/${groupsBook}`, { method: "PATCH", body: { enabled: true } });
  });
  afterAll(async () => { await dav(GB, "DELETE"); });

  it("offers a group with its members' preferred addresses, and says who has none", async () => {
    const family = (await groups("fam")).find((g) => g.name === "Family")!;
    expect(family.members.map((m) => m.email).sort()).toEqual(["alex@example.com", "blair@example.com", "emery@example.com"]);
    expect(family.skipped).toBe(1); // Casey has no address
    expect((await groups("board")).map((g) => g.name)).toEqual(["Board, Inc"]);
    expect(await groups("")).toEqual([]);
  });

  it("offers Apple's group cards with their members, also from the server's other address books", async () => {
    expect((await groups("neigh"))[0]).toMatchObject({ name: "Neighbours", members: [{ name: "Alex Example", email: "alex@example.com" }, { name: "Rowan Other", email: "rowan@example.com" }] });
    expect((await groups("choir"))[0]).toMatchObject({ name: "Choir", members: [{ name: "Blair Example", email: "blair@example.com" }] });
  });
});
