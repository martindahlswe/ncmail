import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import MailComposer from "nodemailer/lib/mail-composer/index.js";
import { API_URL, user } from "./env.ts";
import { addAccount, imap, resetMailbox, waitFor } from "./helpers.ts";

/**
 * Calendars and contacts from a CalDAV/CardDAV server (Radicale from testing/docker-compose.yml): connecting, invitations by
 * mail put into a calendar and answered there, and contacts in recipient suggestions.
 */
const DAV = "http://127.0.0.1:15232";
const USER = "dav1";
const auth = { authorization: `Basic ${Buffer.from(`${USER}:test`).toString("base64")}` };
const dav = (path: string, method: string, body?: string, type = "application/xml; charset=utf-8") =>
  fetch(`${DAV}${path}`, { method, headers: { ...auth, "content-type": type }, body });

const call = async (path: string, init: { method?: string; body?: unknown } = {}) => {
  const r = await fetch(`${API_URL}/api${path}`, {
    method: init.method ?? (init.body !== undefined ? "POST" : "GET"),
    headers: init.body !== undefined ? { "content-type": "application/json" } : undefined,
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  const t = await r.text();
  return { status: r.status, data: t ? JSON.parse(t) : undefined };
};
let accountId = "", calendarId = "";

beforeAll(async () => {
  // a clean server: one calendar, one address book with one person
  // (every collection of the user goes, not only these two: the test servers may be shared with other tools on this machine)
  const listing = await (await fetch(`${DAV}/${USER}/`, { method: "PROPFIND", headers: { ...auth, depth: "1" } })).text();
  const children = [...listing.matchAll(/<(?:\w+:)?href>([^<]+)<\/(?:\w+:)?href>/g)].map((m) => m[1]!).filter((h) => h !== `/${USER}/` && h.startsWith(`/${USER}/`));
  for (const p of new Set([...children, `/${USER}/work/`, `/${USER}/contacts/`])) await dav(p, "DELETE");
  for (const a of (await call("/dav/accounts")).data ?? []) await call(`/dav/accounts/${a.id}`, { method: "DELETE" });
  expect((await dav(`/${USER}/work/`, "MKCALENDAR", `<?xml version="1.0"?><c:mkcalendar xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:ic="http://apple.com/ns/ical/"><d:set><d:prop><d:displayname>Work</d:displayname><ic:calendar-color>#2E9E6AFF</ic:calendar-color></d:prop></d:set></c:mkcalendar>`)).status).toBe(201);
  expect((await dav(`/${USER}/contacts/`, "MKCOL", `<?xml version="1.0"?><d:mkcol xmlns:d="DAV:" xmlns:card="urn:ietf:params:xml:ns:carddav"><d:set><d:prop><d:resourcetype><d:collection/><card:addressbook/></d:resourcetype><d:displayname>People</d:displayname></d:prop></d:set></d:mkcol>`)).status).toBe(201);
  await dav(`/${USER}/contacts/zoe.vcf`, "PUT", "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:zoe\r\nFN:Zoë Lindqvist\r\nEMAIL:zoe.lindqvist@example.org\r\nORG:Atlas\r\nEND:VCARD\r\n", "text/vcard");
});

describe("connecting a CalDAV and CardDAV server", () => {
  it("says so when the password is wrong", async () => {
    const r = await call("/dav/accounts", { body: { url: DAV, username: USER, password: "wrong" } });
    expect(r.status).toBe(400);
    expect(r.data.error).toMatch(/user name and password/);
  });
  it("finds the calendars and address books from the server's address alone", async () => {
    const r = await call("/dav/accounts", { body: { url: "127.0.0.1:15232", username: USER, password: "test", name: "Radicale" } });
    expect(r.status, JSON.stringify(r.data)).toBe(400); // no scheme means https, which this test server does not speak
    const ok = await call("/dav/accounts", { body: { url: DAV, username: USER, password: "test", name: "Radicale" } });
    expect(ok.status, JSON.stringify(ok.data)).toBe(201);
    expect(ok.data.calendars).toEqual([expect.objectContaining({ name: "Work", color: "#2e9e6a", enabled: true, readOnly: false })]);
    expect(ok.data.addressBooks).toEqual([expect.objectContaining({ name: "People", enabled: true, contacts: 1 })]);
    accountId = ok.data.id; calendarId = ok.data.calendars[0].id;
    expect((await call("/calendar/calendars")).data).toEqual([expect.objectContaining({ id: calendarId, name: "Work", account: "Radicale", readOnly: false })]);
    expect((await call("/dav/accounts", { body: { url: DAV, username: USER, password: "test" } })).status).toBe(409); // not twice
  });
});

describe("invitations by mail into a connected calendar", () => {
  const U = user(45);
  const invite = (uid: string) => ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:REQUEST", "BEGIN:VEVENT", `UID:${uid}`, "SEQUENCE:0",
    "DTSTAMP:20261120T090000Z", "DTSTART:20261210T100000Z", "DTEND:20261210T110000Z", "SUMMARY:Board meeting", "LOCATION:Room 7",
    "ORGANIZER;CN=Olivia Organizer:mailto:olivia@example.org", `ATTENDEE;CN=Me;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${U}`, "END:VEVENT", "END:VCALENDAR", ""].join("\r\n");
  let mail = "", inbox = "", msgId = "";
  it("go into the calendar chosen for the mail account", async () => {
    await resetMailbox(U);
    const acct = await addAccount(U, { authserv: "mx.test.example" });
    mail = acct.id;
    inbox = (await acct.folder("INBOX")).id;
    // a calendar of someone else (or none) is refused; this user's own is accepted, and the settings say so
    expect((await call(`/accounts/${mail}/calendar/collection`, { method: "PUT", body: { collectionId: "00000000-0000-0000-0000-000000000000" } })).status).toBe(404);
    expect((await call(`/accounts/${mail}/calendar/collection`, { method: "PUT", body: { collectionId: calendarId } })).status).toBe(200);
    expect((await call(`/accounts/${mail}/calendar`)).data).toMatchObject({ linked: true, collectionId: calendarId, legacy: false, calendarName: "Work" });
    expect((await call("/dav/accounts")).data[0].calendars[0].invitationsFor).toEqual([`Test ${U.split("@")[0]}`]);

    const raw = await new MailComposer({ from: "Olivia <olivia@example.org>", to: U, subject: "Invitation: Board meeting", text: "You are invited",
      headers: { "Authentication-Results": "mx.test.example; dmarc=pass header.from=example.org" }, icalEvent: { method: "REQUEST", content: invite("board@test") } }).compile().build();
    await imap(U, (c) => c.append("INBOX", raw));
    await call(`/folders/${inbox}/sync`, { method: "POST" });
    msgId = await waitFor(async () => (await call(`/folders/${inbox}/messages`)).data?.items?.find((m: any) => m.subject === "Invitation: Board meeting")?.id, { what: "the invitation mail" });
    const inv = await waitFor(async () => { const r = (await call(`/messages/${msgId}/invite`)).data; return r?.imported ? r : null; }, { what: "the invitation to be added", timeout: 20_000 });
    expect(inv).toMatchObject({ linked: true, imported: "tentative", calendarName: "Work", calendarAppUrl: null });
    const obj = await (await dav(`/${USER}/work/board%40test.ics`, "GET")).text();
    expect(obj).toContain("SUMMARY:Board meeting");
    expect(obj).toContain(`PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${U}`);
  });

  it("are answered from the mail, in the calendar", async () => {
    const r = await call(`/messages/${msgId}/invite/answer`, { body: { answer: "accepted" } });
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    // the answer as the calendar server has it now
    const obj = await (await dav(`/${USER}/work/board%40test.ics`, "GET")).text();
    expect(obj).toMatch(/PARTSTAT=ACCEPTED/);
    expect(obj).not.toMatch(/RSVP=TRUE/);
    // the mail side reads it back: the invitation says so and is marked as read
    await call(`/accounts/${mail}/calendar/sync`, { method: "POST" });
    expect((await call(`/messages/${msgId}/invite`)).data.answer).toBe("accepted");
    await waitFor(async () => (await call(`/messages/${msgId}`)).data?.seen === true || (await call(`/folders/${inbox}/sync`, { method: "POST" }), false), { what: "the invitation to be marked as read" });
  });
});

describe("invitations with no calendar chosen for the mail account", () => {
  const U = user(49);
  const invite = (uid: string, title: string) => ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:REQUEST", "BEGIN:VEVENT", `UID:${uid}`, "SEQUENCE:0",
    "DTSTAMP:20261120T090000Z", "DTSTART:20261211T100000Z", "DTEND:20261211T110000Z", `SUMMARY:${title}`,
    "ORGANIZER;CN=Olivia Organizer:mailto:olivia@example.org", `ATTENDEE;CN=Me;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${U}`, "END:VEVENT", "END:VCALENDAR", ""].join("\r\n");
  let mail = "", inbox = "";
  const deliver = async (uid: string, title: string) => {
    const raw = await new MailComposer({ from: "Olivia <olivia@example.org>", to: U, subject: `Invitation: ${title}`, text: "You are invited",
      icalEvent: { method: "REQUEST", content: invite(uid, title) } }).compile().build();
    await imap(U, (c) => c.append("INBOX", raw));
    await call(`/folders/${inbox}/sync`, { method: "POST" });
    return waitFor(async () => (await call(`/folders/${inbox}/messages`)).data?.items?.find((m: any) => m.subject === `Invitation: ${title}`)?.id, { what: "the invitation mail" });
  };

  it("go into the first calendar that can be written to", async () => {
    await resetMailbox(U);
    const acct = await addAccount(U, { authserv: "mx.test.example" });
    mail = acct.id;
    inbox = (await acct.folder("INBOX")).id;
    expect((await call(`/accounts/${mail}/calendar`)).data).toMatchObject({ linked: true, isDefault: true, autoImport: true, collectionId: calendarId, calendarName: "Work" });
    const id = await deliver("offsite@test", "Offsite");
    const inv = await waitFor(async () => { const r = (await call(`/messages/${id}/invite`)).data; return r?.imported ? r : null; }, { what: "the invitation to be added", timeout: 20_000 });
    expect(inv).toMatchObject({ linked: true, imported: "tentative", calendarName: "Work" });
    const obj = await (await dav(`/${USER}/work/offsite%40test.ics`, "GET")).text();
    expect(obj).toContain("STATUS:TENTATIVE");
    expect(obj).toContain(`PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${U}`);
  });

  it("stop when switched off, and do not start again by themselves", async () => {
    expect((await call(`/accounts/${mail}/calendar`, { method: "DELETE" })).status).toBe(204);
    expect((await call(`/accounts/${mail}/calendar`)).data).toMatchObject({ linked: true, isDefault: false, autoImport: false, collectionId: calendarId });
    const id = await deliver("ignored@test", "Ignored");
    await new Promise((r) => setTimeout(r, 1500));
    expect((await call(`/messages/${id}/invite`)).data).toMatchObject({ summary: "Ignored", imported: null });
    expect((await dav(`/${USER}/work/ignored%40test.ics`, "GET")).status).toBe(404);
  });
});

describe("contacts", () => {
  it("are suggested as recipients", async () => {
    const r = await call("/contacts?q=zo");
    expect(r.data).toEqual(expect.arrayContaining([expect.objectContaining({ email: "zoe.lindqvist@example.org", name: "Zoë Lindqvist", source: "contacts" })]));
  });
  it("show their photos on mail from any of their addresses", async () => {
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    const card = (photo: string) => `BEGIN:VCARD\r\nVERSION:3.0\r\nUID:pia\r\nFN:Pia\r\nEMAIL:Pia@example.org\r\nEMAIL:p@home.example\r\n${photo}END:VCARD\r\n`;
    await dav(`/${USER}/contacts/pia.vcf`, "PUT", card(`PHOTO;ENCODING=b;TYPE=PNG:${png}\r\n`), "text/vcard");
    expect((await call(`/dav/accounts/${accountId}/refresh`, { method: "POST" })).status).toBeLessThan(300);
    const photos = await waitFor(async () => { const r = (await call("/addressbook/photos")).data; return r["pia@example.org"] && r; }, { what: "the photo" });
    expect(photos["p@home.example"]).toEqual(photos["pia@example.org"]);
    expect(photos["zoe.lindqvist@example.org"]).toBeUndefined();
    const { id, v } = photos["pia@example.org"];
    const r = await fetch(`${API_URL}/api/addressbook/photo?id=${id}&v=${v}`);
    expect(r.headers.get("content-type")).toBe("image/png");
    expect(r.headers.get("cache-control")).toContain("private");
    expect(Buffer.from(await r.arrayBuffer()).toString("base64")).toBe(png);
    expect((await call(`/addressbook/photo?id=nobody`)).status).toBe(404);
    await dav(`/${USER}/contacts/pia.vcf`, "PUT", card(""), "text/vcard");
    await call(`/dav/accounts/${accountId}/refresh`, { method: "POST" });
    await waitFor(async () => !(await call("/addressbook/photos")).data["pia@example.org"], { what: "the photo to go" });
  });
  it("go when the connection is removed (and with it the calendar for invitations)", async () => {
    expect((await call(`/dav/accounts/${accountId}`, { method: "DELETE" })).status).toBe(204);
    expect((await call("/accounts")).data.filter((a: any) => a.email === user(45)).length).toBe(1);
    for (const a of (await call("/accounts")).data.filter((x: any) => x.email === user(45))) expect((await call(`/accounts/${a.id}/calendar`)).data.linked).toBe(false);
    expect((await call("/contacts?q=zo")).data.some((c: any) => c.email === "zoe.lindqvist@example.org")).toBe(false);
    expect((await call("/calendar/calendars")).data).toEqual([]);
  });
});

describe("addresses a server names in its answers", () => {
  // a calendar server that names addresses on another server (which records every request it gets)
  let fake: Server, other: Server, otherHits: { url: string; auth: boolean }[] = [], fakeUrl = "", otherUrl = "";
  let homes = "";
  const ms = (inner: string) => `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:response><d:href>/</d:href><d:propstat><d:prop>${inner}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`;
  beforeAll(async () => {
    other = createServer((req, res) => { otherHits.push({ url: req.url ?? "", auth: !!req.headers.authorization }); res.writeHead(207, { "content-type": "application/xml" }); res.end(ms(`<d:current-user-principal><d:href>${otherUrl}/p/</d:href></d:current-user-principal>`)); });
    fake = createServer((req, res) => {
      res.writeHead(207, { "content-type": "application/xml" });
      res.end(req.url === "/p/" ? ms(homes) : ms(`<d:current-user-principal><d:href>${req.url === "/elsewhere/" ? `${otherUrl}/p/` : "/p/"}</d:href></d:current-user-principal>`));
    });
    for (const s of [fake, other]) await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
    fakeUrl = `http://127.0.0.1:${(fake.address() as any).port}`;
    otherUrl = `http://localhost:${(other.address() as any).port}`;
  });
  afterAll(() => { fake?.close(); other?.close(); });

  it("are not sent the password when they are on another server", async () => {
    otherHits = [];
    // the principal is elsewhere
    homes = `<c:calendar-home-set><d:href>/cal/</d:href></c:calendar-home-set>`;
    let r = await call("/dav/accounts", { body: { url: `${fakeUrl}/elsewhere/`, username: "u", password: "secret-pw" } });
    // the principal is here, its calendars elsewhere
    homes = `<c:calendar-home-set><d:href>${otherUrl}/cal/</d:href></c:calendar-home-set>`;
    const r2 = await call("/dav/accounts", { body: { url: fakeUrl, username: "u2", password: "secret-pw" } });
    expect(r2.status).toBe(400);
    expect(r2.data.error).toMatch(/no calendars or address books/);
    expect(otherHits).toEqual([]);
    if (r.status === 201) await call(`/dav/accounts/${r.data.id}`, { method: "DELETE" }); // (found the principal on the server itself instead)
    else expect(r.status).toBe(400);
  });
});
