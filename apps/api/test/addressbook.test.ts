import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startApi } from "./server.ts";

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
