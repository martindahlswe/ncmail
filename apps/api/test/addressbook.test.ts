import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dbQuery, startApi } from "./server.ts";

/**
 * The Contacts view's API (dav/addressbook.ts) against a CardDAV server (Radicale from testing/docker-compose.yml): listing
 * the cards of an address book, reading one, adding, changing (keeping what this app does not edit) and deleting, and
 * refusing a change to a card that was changed meanwhile in another app. Its own service and database, and its own
 * address book on the dav2 user, so the other DAV tests are not disturbed.
 */
const DAV = "http://127.0.0.1:15232";
const USER = "dav2", BOOK = `/${USER}/contacts-view/`;
const auth = { authorization: `Basic ${Buffer.from(`${USER}:test`).toString("base64")}` };
const dav = (path: string, method: string, body?: string, type = "application/xml; charset=utf-8") =>
  fetch(`${DAV}${path}`, { method, headers: { ...auth, "content-type": type }, body });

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
const cards = async () => (await call("/addressbook/cards?refresh=1")).data.cards as any[];
const byName = async (name: string) => (await cards()).find((c) => c.name === name);
const card = async (id: string) => (await call(`/addressbook/card?id=${encodeURIComponent(id)}`)).data;

// Apple writes custom labels as grouped properties, and a photo inline: both must survive an edit made here
const ANNA = [
  "BEGIN:VCARD", "VERSION:3.0", "UID:anna-1", "FN:Anna Berg", "N:Berg;Anna;;;", "ORG:Atlas AB;Sales", "TITLE:Sales lead",
  "EMAIL;TYPE=INTERNET,WORK:anna.berg@example.org", "item1.EMAIL;TYPE=INTERNET:anna@home.example", "item1.X-ABLabel:Summer house",
  "TEL;TYPE=CELL:+46 70 111 22 33", "ADR;TYPE=HOME:;;Storgatan 1;Uppsala;;753 20;Sweden", "BDAY:1990-04-12",
  "NOTE:Met at the fair\\, 2025.\\nLikes tea.", "PHOTO;ENCODING=b;TYPE=PNG:iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "X-CUSTOM-FIELD:keep me", "END:VCARD", "",
].join("\r\n");

let bookId = "";
beforeAll(async () => {
  api = await startApi(4181, {}, "ncmail_addressbook");
  for (const a of (await call("/dav/accounts")).data ?? []) await call(`/dav/accounts/${a.id}`, { method: "DELETE" });
  await dav(BOOK, "DELETE");
  expect((await dav(BOOK, "MKCOL", `<?xml version="1.0"?><d:mkcol xmlns:d="DAV:" xmlns:card="urn:ietf:params:xml:ns:carddav"><d:set><d:prop><d:resourcetype><d:collection/><card:addressbook/></d:resourcetype><d:displayname>Contacts view</d:displayname></d:prop></d:set></d:mkcol>`)).status).toBe(201);
  await dav(`${BOOK}anna.vcf`, "PUT", ANNA, "text/vcard");
  // someone with no email address: shown in Contacts, never in recipient suggestions
  await dav(`${BOOK}plumber.vcf`, "PUT", "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:plumber\r\nFN:Rörmokare Pelle\r\nTEL:+46 8 123 456\r\nEND:VCARD\r\n", "text/vcard");
  const r = await call("/dav/accounts", { body: { url: DAV, username: USER, password: "test", name: "Radicale" } });
  expect(r.status, JSON.stringify(r.data)).toBe(201);
  bookId = r.data.addressBooks.find((b: any) => b.name === "Contacts view").id;
});
afterAll(async () => { await dav(BOOK, "DELETE"); await api?.stop(); });

describe("the Contacts view", () => {
  it("lists the address books and every card, with or without an email address", async () => {
    const books = (await call("/addressbook/books")).data;
    expect(books.find((b: any) => b.id === bookId)).toMatchObject({ name: "Contacts view", account: "Radicale", enabled: true, readOnly: false, count: 2 });
    const list = (await cards()).filter((c) => c.bookId === bookId);
    expect(list.map((c) => c.name)).toEqual(["Anna Berg", "Rörmokare Pelle"]);
    expect(list[0]).toMatchObject({ emails: ["anna.berg@example.org", "anna@home.example"], phones: ["+46 70 111 22 33"], org: "Atlas AB, Sales" });
    // suggestions only use cards with an address
    expect((await call("/contacts?q=pelle")).data).toEqual([]);
    expect((await call("/contacts?q=anna")).data[0]).toMatchObject({ email: "anna.berg@example.org", name: "Anna Berg" });
  });

  it("reads a whole card: labels, address, birthday, notes and the photo", async () => {
    const c = await card((await byName("Anna Berg")).id);
    expect(c).toMatchObject({
      name: "Anna Berg", given: "Anna", family: "Berg", org: "Atlas AB, Sales", title: "Sales lead", readOnly: false, birthday: "1990-04-12",
      emails: [{ type: "work", value: "anna.berg@example.org" }, { type: "Summer house", value: "anna@home.example" }],
      phones: [{ type: "mobile", value: "+46 70 111 22 33" }],
      addresses: [{ type: "home", street: "Storgatan 1", city: "Uppsala", region: "", postcode: "753 20", country: "Sweden" }],
      note: "Met at the fair, 2025.\nLikes tea.",
    });
    expect(c.photo).toMatch(/^data:image\/png;base64,iVBOR/);
    expect(c.etag).toBeTruthy();
  });

  it("adds a contact to the address book on the server", async () => {
    const r = await call("/addressbook/cards", { body: { bookId, given: "Björn", family: "Ek", emails: [{ type: "work", value: "bjorn.ek@example.org" }], phones: [{ type: "mobile", value: "+46 73 000 00 00" }], note: "Line one\nLine, two; three" } });
    expect(r.status, JSON.stringify(r.data)).toBe(201);
    const c = await card(r.data.id);
    expect(c).toMatchObject({ name: "Björn Ek", emails: [{ type: "work", value: "bjorn.ek@example.org" }], phones: [{ type: "mobile", value: "+46 73 000 00 00" }], note: "Line one\nLine, two; three" });
    // it is really on the server, as vCard 3.0
    const name = JSON.parse(Buffer.from(r.data.id, "base64url").toString())[1];
    const raw = await (await dav(`${BOOK}${name}`, "GET")).text();
    expect(raw).toMatch(/^BEGIN:VCARD\r\nVERSION:3\.0\r\n/);
    expect(raw).toContain("EMAIL;TYPE=INTERNET,WORK:bjorn.ek@example.org");
    expect(raw).toContain("NOTE:Line one\\nLine\\, two\\; three");
  });

  it("changes a contact and keeps the photo, labels and fields this app does not edit", async () => {
    const before = await card((await byName("Anna Berg")).id);
    const r = await call(`/addressbook/card?id=${encodeURIComponent(before.id)}`, { method: "PUT", body: {
      ...before, family: "Berg-Holm", name: "Anna Berg-Holm", title: "Head of sales",
      phones: [...before.phones, { type: "work", value: "+46 18 000 000" }],
    } });
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    const raw = await (await dav(`${BOOK}anna.vcf`, "GET")).text();
    const flat = raw.replace(/\r\n[ \t]/g, "");
    expect(flat).toContain("UID:anna-1");
    expect(flat).toContain("X-CUSTOM-FIELD:keep me");
    expect(flat).toContain("PHOTO;ENCODING=b;TYPE=PNG:iVBOR");
    // (Radicale writes the lines back in its own order and case)
    expect(flat).toMatch(/^item1\.EMAIL;TYPE=INTERNET:anna@home\.example\r$/m);
    expect(flat).toMatch(/^item1\.X-ABLabel:Summer house\r$/im);
    expect(flat).toContain("ORG:Atlas AB;Sales"); // unchanged, so kept with its department
    expect(flat).toContain("FN:Anna Berg-Holm");
    expect(flat).toContain("TITLE:Head of sales");
    expect(flat.match(/^FN:/gm)).toHaveLength(1);
    const after = await card(before.id);
    expect(after.phones).toEqual([{ type: "mobile", value: "+46 70 111 22 33" }, { type: "work", value: "+46 18 000 000" }]);
    expect(after.photo).toBe(before.photo);
    expect((await cards()).some((c) => c.name === "Anna Berg-Holm")).toBe(true);
  });

  it("does not overwrite a change made meanwhile in another app", async () => {
    const opened = await card((await byName("Rörmokare Pelle")).id);
    await dav(`${BOOK}plumber.vcf`, "PUT", "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:plumber\r\nFN:Pelle Rörmokare AB\r\nTEL:+46 8 123 456\r\nEND:VCARD\r\n", "text/vcard");
    const r = await call(`/addressbook/card?id=${encodeURIComponent(opened.id)}`, { method: "PUT", body: { ...opened, note: "Mine" } });
    expect(r.status).toBe(409);
    expect(r.data.error).toMatch(/changed in another app/);
    expect((await card(opened.id)).name).toBe("Pelle Rörmokare AB"); // the copy now shows the other app's change
  });

  it("deletes a contact on the server", async () => {
    const c = await byName("Björn Ek");
    expect((await call(`/addressbook/card?id=${encodeURIComponent(c.id)}`, { method: "DELETE" })).status).toBe(204);
    expect(await byName("Björn Ek")).toBeUndefined();
    const name = JSON.parse(Buffer.from(c.id, "base64url").toString())[1];
    expect((await dav(`${BOOK}${name}`, "GET")).status).toBe(404);
  });

  it("refuses an empty contact, and a card outside its address book", async () => {
    expect((await call("/addressbook/cards", { body: { bookId } })).status).toBe(400);
    const evil = Buffer.from(JSON.stringify([bookId, "../../dav1/contacts/zoe.vcf"])).toString("base64url");
    expect((await call(`/addressbook/card?id=${evil}`)).status).toBe(404);
    const other = Buffer.from(JSON.stringify(["00000000-0000-0000-0000-000000000000", "x.vcf"])).toString("base64url");
    expect((await call(`/addressbook/card?id=${other}`)).status).toBe(404);
  });

  it("hides the cards of an address book that is switched off", async () => {
    await call(`/dav/collections/${bookId}`, { method: "PATCH", body: { enabled: false } });
    expect((await cards()).filter((c) => c.bookId === bookId)).toEqual([]);
    await call(`/dav/collections/${bookId}`, { method: "PATCH", body: { enabled: true } });
    expect((await cards()).filter((c) => c.bookId === bookId).length).toBe(2);
  });
});

describe("copying address books", () => {
  const BIG = `/${USER}/contacts-sync/`;
  const vcard = (n: number, name = `Person ${String(n).padStart(2, "0")}`) =>
    `BEGIN:VCARD\r\nVERSION:3.0\r\nUID:p${n}\r\nFN:${name}\r\nEMAIL:p${n}@example.org\r\nEND:VCARD\r\n`;
  let accountId = "", bigId = "";
  const big = async () => (await call("/addressbook/books")).data.find((b: any) => b.id === bigId);
  const refresh = () => call(`/dav/accounts/${accountId}/refresh`, { method: "POST" });

  beforeAll(async () => {
    await dav(BIG, "DELETE");
    expect((await dav(BIG, "MKCOL", `<?xml version="1.0"?><d:mkcol xmlns:d="DAV:" xmlns:card="urn:ietf:params:xml:ns:carddav"><d:set><d:prop><d:resourcetype><d:collection/><card:addressbook/></d:resourcetype><d:displayname>Big book</d:displayname></d:prop></d:set></d:mkcol>`)).status).toBe(201);
    // more cards than one batch holds
    for (let n = 1; n <= 60; n++) expect((await dav(`${BIG}p${n}.vcf`, "PUT", vcard(n), "text/vcard")).status).toBe(201);
    accountId = (await call("/dav/accounts")).data[0].id;
    const r = await refresh();
    expect(r.status).toBe(200);
    bigId = r.data.addressBooks.find((b: any) => b.name === "Big book").id;
    await call(`/dav/collections/${bigId}`, { method: "PATCH", body: { enabled: true } });
  });
  afterAll(async () => { await dav(BIG, "DELETE"); });

  it("reads a book larger than one batch", async () => {
    expect((await big()).count).toBe(60);
    const names = (await cards()).filter((c) => c.bookId === bigId).map((c) => c.name);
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
    const names = (await cards()).filter((c) => c.bookId === bigId).map((c) => c.name);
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
    const r = await call("/addressbook/cards?refresh=1");
    expect(r.data.errors).toEqual([expect.objectContaining({ account: "Radicale", error: expect.stringMatching(/Big book: .*404/) })]);
    expect(r.data.cards.map((c: any) => c.name)).toContain("Late Arrival"); // the book after it was still read
    expect(r.data.cards.filter((c: any) => c.bookId === bigId)).toHaveLength(60); // its last copy is kept
    const listed = (await call("/dav/accounts")).data[0].addressBooks;
    expect(listed.find((b: any) => b.id === bigId).error).toMatch(/404/);
    expect(listed.find((b: any) => b.id === bookId).error).toBeNull();
  });
});


describe("contact groups", () => {
  const GB = `/${USER}/contacts-groups/`;
  const person = (uid: string, name: string, extra = "") =>
    `BEGIN:VCARD\r\nVERSION:3.0\r\nUID:${uid}\r\nFN:${name}\r\nEMAIL:${uid}@example.com\r\n${extra}X-KEEP:yes\r\nEND:VCARD\r\n`;
  let groupsBook = "";
  const inBook = async () => (await call("/addressbook/cards?refresh=1")).data as { cards: any[]; groups: any[] };
  const named = async (name: string) => (await inBook()).cards.find((c) => c.bookId === groupsBook && c.name === name);
  const server = async (file: string) => (await (await dav(`${GB}${file}`, "GET")).text());
  const join = (id: string, body: { add?: string[]; remove?: string[] }) => call(`/addressbook/card/groups?id=${encodeURIComponent(id)}`, { method: "PATCH", body });

  beforeAll(async () => {
    await dav(GB, "DELETE");
    expect((await dav(GB, "MKCOL", `<?xml version="1.0"?><d:mkcol xmlns:d="DAV:" xmlns:card="urn:ietf:params:xml:ns:carddav"><d:set><d:prop><d:resourcetype><d:collection/><card:addressbook/></d:resourcetype><d:displayname>Groups book</d:displayname></d:prop></d:set></d:mkcol>`)).status).toBe(201);
    await dav(`${GB}alex.vcf`, "PUT", person("alex", "Alex Example", "CATEGORIES:Family,Board\\, Inc\r\n"), "text/vcard");
    await dav(`${GB}blair.vcf`, "PUT", person("blair", "Blair Example", "CATEGORIES:Family\r\n"), "text/vcard");
    await dav(`${GB}casey.vcf`, "PUT", "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:casey\r\nFN:Casey Example\r\nTEL:+1 555 0100\r\nCATEGORIES:Family\r\nEND:VCARD\r\n", "text/vcard");
    // group cards as macOS and iOS make them, in vCard 3.0 and 4.0
    await dav(`${GB}mac.vcf`, "PUT", "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:mac-group\r\nFN:Neighbours\r\nN:Neighbours;;;;\r\nX-ADDRESSBOOKSERVER-KIND:group\r\nX-ADDRESSBOOKSERVER-MEMBER:urn:uuid:alex\r\nX-ADDRESSBOOKSERVER-MEMBER:urn:uuid:gone\r\nEND:VCARD\r\n", "text/vcard");
    await dav(`${GB}v4.vcf`, "PUT", "BEGIN:VCARD\r\nVERSION:4.0\r\nUID:v4-group\r\nFN:Choir\r\nKIND:group\r\nMEMBER:urn:uuid:blair\r\nEND:VCARD\r\n", "text/vcard");
    // someone in the other address book of the same server, for groups that reach across books
    await dav(`${BOOK}rowan.vcf`, "PUT", person("rowan", "Rowan Other"), "text/vcard");
    const accountId = (await call("/dav/accounts")).data[0].id;
    const r = await call(`/dav/accounts/${accountId}/refresh`, { method: "POST" });
    groupsBook = r.data.addressBooks.find((b: any) => b.name === "Groups book").id;
    await call(`/dav/collections/${groupsBook}`, { method: "PATCH", body: { enabled: true } });
  });
  afterAll(async () => { await dav(GB, "DELETE"); });

  it("lists each card's groups, and Apple's group cards as groups with their members, not as people", async () => {
    const { cards: all, groups } = await inBook();
    const mine = all.filter((c) => c.bookId === groupsBook);
    expect(mine.map((c) => c.name)).toEqual(["Alex Example", "Blair Example", "Casey Example"]);
    expect(mine[0].categories).toEqual(["Family", "Board, Inc"]);
    const byName = Object.fromEntries(groups.filter((g) => g.bookId === groupsBook).map((g) => [g.name, g]));
    expect(byName.Neighbours).toMatchObject({ members: [mine[0].id], missing: 1 }); // "gone" is not in the book
    expect(byName.Choir).toMatchObject({ members: [mine[1].id], missing: 0 });
    const c = await card(byName.Neighbours.id);
    expect(c).toMatchObject({ kind: "group", members: ["alex", "gone"] });
    expect((await card(mine[0].id)).categories).toEqual(["Family", "Board, Inc"]);
  });

  it("joins and leaves a group on that one card, keeping the rest of it", async () => {
    const blair = await named("Blair Example");
    const r = await join(blair.id, { add: ["Board, Inc"] });
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    expect(r.data.categories).toEqual(["Family", "Board, Inc"]);
    const text = await server("blair.vcf");
    expect(text).toContain("CATEGORIES:Family,Board\\, Inc");
    expect(text).toContain("X-KEEP:yes");
    expect((await named("Blair Example")).categories).toEqual(["Family", "Board, Inc"]);
    expect((await join(blair.id, { remove: ["Family"] })).data.categories).toEqual(["Board, Inc"]);
    expect((await join(blair.id, {})).status).toBe(400);
  });

  it("applies a group change to the card as it is now, so a change made meanwhile in another app stays", async () => {
    const casey = await named("Casey Example");
    // another app adds a phone number and a group after the list was read
    await dav(`${GB}casey.vcf`, "PUT", "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:casey\r\nFN:Casey Example\r\nTEL:+1 555 0199\r\nCATEGORIES:Family,Running\r\nEND:VCARD\r\n", "text/vcard");
    expect((await join(casey.id, { add: ["Book club"] })).data.categories).toEqual(["Family", "Running", "Book club"]);
    const text = await server("casey.vcf");
    expect(text).toContain("TEL:+1 555 0199");
    expect(text).toContain("CATEGORIES:Family,Running,Book club");
    // the editor still refuses to overwrite: it sends the version it opened
    const opened = await card(casey.id);
    await dav(`${GB}casey.vcf`, "PUT", text.replace("Book club", "Chess"), "text/vcard");
    const put = await call(`/addressbook/card?id=${encodeURIComponent(casey.id)}`, { method: "PUT", body: { ...opened, categories: ["Family"] } });
    expect(put.status).toBe(409);
    expect(await server("casey.vcf")).toContain("Chess");
  });

  it("saves the groups chosen in the editor, and a new contact's", async () => {
    const alex = await card((await named("Alex Example")).id);
    const r = await call(`/addressbook/card?id=${encodeURIComponent(alex.id)}`, { method: "PUT", body: { ...alex, categories: ["Board, Inc", "Running"] } });
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    expect((await card(alex.id)).categories).toEqual(["Board, Inc", "Running"]);
    // an edit that leaves the groups out keeps them
    const again = await card(alex.id);
    const { categories: _drop, ...noGroups } = again;
    expect((await call(`/addressbook/card?id=${encodeURIComponent(alex.id)}`, { method: "PUT", body: { ...noGroups, title: "Treasurer" } })).status).toBe(200);
    expect((await card(alex.id)).categories).toEqual(["Board, Inc", "Running"]);
    const made = await call("/addressbook/cards", { body: { bookId: groupsBook, given: "Drew", family: "Example", categories: ["Running"] } });
    expect(made.status).toBe(201);
    expect((await card(made.data.id)).categories).toEqual(["Running"]);
  });

  it("renames and deletes a group across many cards, one card at a time", async () => {
    for (let n = 1; n <= 30; n++) await dav(`${GB}m${n}.vcf`, "PUT", person(`m${n}`, `Member ${String(n).padStart(2, "0")}`, "CATEGORIES:Orchestra,Family\r\n"), "text/vcard");
    const members = (await inBook()).cards.filter((c) => c.bookId === groupsBook && c.categories.includes("Orchestra"));
    expect(members).toHaveLength(30);
    const each = async (body: { add?: string[]; remove?: string[] }) => {
      for (let i = 0; i < members.length; i += 4) {
        const r = await Promise.all(members.slice(i, i + 4).map((m) => join(m.id, body)));
        for (const x of r) expect(x.status, JSON.stringify(x.data)).toBe(200);
      }
    };
    await each({ remove: ["Orchestra"], add: ["Ensemble"] });
    let now = (await inBook()).cards.filter((c) => c.bookId === groupsBook);
    expect(now.filter((c) => c.categories.includes("Orchestra"))).toHaveLength(0);
    expect(now.filter((c) => c.categories.includes("Ensemble"))).toHaveLength(30);
    expect(await server("m7.vcf")).toContain("CATEGORIES:Family,Ensemble");
    // deleting the group takes the name off; the contacts and their other groups stay
    await each({ remove: ["Ensemble"] });
    now = (await inBook()).cards.filter((c) => c.bookId === groupsBook && c.name.startsWith("Member"));
    expect(now).toHaveLength(30);
    expect(now.every((c) => c.categories.join() === "Family")).toBe(true);
  });

  it("changes the members and the name of Apple's group cards", async () => {
    const { cards: all, groups } = await inBook();
    const id = (n: string) => all.find((c) => c.bookId === groupsBook && c.name === n)!.id;
    const mac = groups.find((g) => g.name === "Neighbours"), v4 = groups.find((g) => g.name === "Choir");
    let r = await call(`/addressbook/group?id=${encodeURIComponent(mac.id)}`, { method: "PATCH", body: { add: [id("Blair Example")], remove: [id("Alex Example")], name: "Street party" } });
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    const text = await server("mac.vcf");
    expect(text).toContain("X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:blair");
    expect(text).toContain("X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:gone"); // a member this view cannot see stays
    expect(text).not.toContain("urn:uuid:alex");
    expect(text).toContain("FN:Street party");
    r = await call(`/addressbook/group?id=${encodeURIComponent(v4.id)}`, { method: "PATCH", body: { add: [id("Casey Example")] } });
    expect(r.status).toBe(200);
    expect(await server("v4.vcf")).toMatch(/MEMBER:urn:uuid:casey/);
    const after = (await inBook()).groups.filter((g) => g.bookId === groupsBook);
    expect(after.find((g) => g.name === "Street party").members).toEqual([id("Blair Example")]);
    expect(after.find((g) => g.name === "Choir").members.sort()).toEqual([id("Blair Example"), id("Casey Example")].sort());
    // a contact is not a group card, and a group card is not a contact
    expect((await call(`/addressbook/group?id=${encodeURIComponent(id("Alex Example"))}`, { method: "PATCH", body: { name: "X" } })).status).toBe(400);
    expect((await join(mac.id, { add: ["Family"] })).status).toBe(400);
    // a member may come from another address book on the same server: it is named by UID
    const other = (await inBook()).cards.find((c) => c.bookId === bookId && c.name === "Rowan Other")!;
    expect((await call(`/addressbook/group?id=${encodeURIComponent(v4.id)}`, { method: "PATCH", body: { add: [other.id] } })).status).toBe(200);
    expect(await server("v4.vcf")).toMatch(/MEMBER:urn:uuid:rowan/);
    expect((await inBook()).groups.find((g) => g.name === "Choir").members).toContain(other.id);
    expect((await call(`/addressbook/group?id=${encodeURIComponent(v4.id)}`, { method: "PATCH", body: { add: ["no-such-card"] } })).status).toBe(404);
    // deleting a group card leaves its members
    expect((await call(`/addressbook/card?id=${encodeURIComponent(v4.id)}`, { method: "DELETE" })).status).toBe(204);
    expect((await inBook()).cards.filter((c) => c.bookId === groupsBook && c.name.endsWith("Example")).length).toBeGreaterThanOrEqual(3);
  });

  it("offers a group to the composer with its members' preferred addresses", async () => {
    await dav(`${GB}pref.vcf`, "PUT", "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:pref\r\nFN:Emery Example\r\nEMAIL:emery.home@example.com\r\nEMAIL;TYPE=INTERNET,pref:emery@example.com\r\nCATEGORIES:Family\r\nEND:VCARD\r\n", "text/vcard");
    await inBook();
    const g = (await call("/addressbook/groups?q=fam")).data.find((x: any) => x.name === "Family");
    expect(g.members).toContainEqual({ name: "Emery Example", email: "emery@example.com" });
    expect(g.skipped).toBe(1); // Casey has no address
    expect((await call("/addressbook/groups?q=")).data).toEqual([]);
  });

  it("makes a new group as a group card, kept while empty, with members from any of the server's address books", async () => {
    const empty = await call("/addressbook/groups", { body: { bookId: groupsBook, name: "Hikers" } });
    expect(empty.status, JSON.stringify(empty.data)).toBe(201);
    // it is on the server at once, so it is still there after a reload
    let g = (await inBook()).groups.find((x) => x.id === empty.data.id);
    expect(g).toMatchObject({ bookId: groupsBook, name: "Hikers", members: [], missing: 0 });
    expect(await card(empty.data.id)).toMatchObject({ kind: "group", members: [] });

    // members from a read-only address book of the same server
    await dbQuery("ncmail_addressbook", "update dav_collections set read_only = true where id = $1", [bookId]);
    try {
      const rowan = (await inBook()).cards.find((c) => c.bookId === bookId && c.name === "Rowan Other")!;
      const blair = await named("Blair Example");
      const made = await call("/addressbook/groups", { body: { bookId: groupsBook, name: "Lunch, Friday", members: [rowan.id, blair.id] } });
      expect(made.status, JSON.stringify(made.data)).toBe(201);
      g = (await inBook()).groups.find((x) => x.id === made.data.id);
      expect(g).toMatchObject({ name: "Lunch, Friday", missing: 0 });
      expect(g.members.sort()).toEqual([rowan.id, blair.id].sort());
      expect((await card(made.data.id)).members.sort()).toEqual(["blair", "rowan"]);
      // the composer gets each person once, also someone in two of the groups it matches
      expect((await call(`/addressbook/group?id=${encodeURIComponent(empty.data.id)}`, { method: "PATCH", body: { add: [rowan.id] } })).status).toBe(200);
      const hit = (await call("/addressbook/groups?q=lunch")).data.find((x: any) => x.name === "Lunch, Friday");
      expect(hit.members).toEqual(expect.arrayContaining([{ name: "Rowan Other", email: "rowan@example.com" }]));
      expect(new Set(hit.members.map((m: any) => m.email)).size).toBe(hit.members.length);
      // a group cannot be kept in a read-only address book
      expect((await call("/addressbook/groups", { body: { bookId, name: "Nope" } })).status).toBe(403);
    } finally { await dbQuery("ncmail_addressbook", "update dav_collections set read_only = false where id = $1", [bookId]); }
    expect((await call("/addressbook/groups", { body: { bookId: groupsBook, name: "  " } })).status).toBe(400);
  });

  it("refuses group changes in a read-only address book", async () => {
    const blair = await named("Blair Example");
    await dbQuery("ncmail_addressbook", "update dav_collections set read_only = true where id = $1", [groupsBook]);
    try {
      expect((await join(blair.id, { add: ["Family"] })).status).toBe(403);
      expect((await inBook()).cards.find((c) => c.id === blair.id).categories).toEqual(["Board, Inc"]); // still listed with its groups
    } finally { await dbQuery("ncmail_addressbook", "update dav_collections set read_only = false where id = $1", [groupsBook]); }
  });

  it("says Teams are not there without a Nextcloud connection", async () => {
    expect((await call("/addressbook/teams")).data).toEqual({ available: false, teams: [] });
  });
});
