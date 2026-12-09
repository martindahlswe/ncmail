import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import MailComposer from "nodemailer/lib/mail-composer/index.js";
import { API_URL, user } from "./env.ts";
import { addAccount, imap, resetMailbox, waitFor } from "./helpers.ts";
import { dbQuery } from "./server.ts";

/**
 * Calendars and contacts from a CalDAV/CardDAV server (Radicale from testing/docker-compose.yml): connecting, the events of a
 * time range with repeating events expanded and time zones applied, changing a series or one occurrence, and contacts in
 * recipient suggestions.
 */
const DAV = "http://127.0.0.1:15232";
const USER = "dav1";
const auth = { authorization: `Basic ${Buffer.from(`${USER}:test`).toString("base64")}` };
const dav = (path: string, method: string, body?: string, type = "application/xml; charset=utf-8") =>
  fetch(`${DAV}${path}`, { method, headers: { ...auth, "content-type": type }, body });

const TZ = `BEGIN:VTIMEZONE\r\nTZID:Europe/Stockholm\r\nBEGIN:STANDARD\r\nDTSTART:19701025T030000\r\nRRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU\r\nTZOFFSETFROM:+0200\r\nTZOFFSETTO:+0100\r\nEND:STANDARD\r\nBEGIN:DAYLIGHT\r\nDTSTART:19700329T020000\r\nRRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU\r\nTZOFFSETFROM:+0100\r\nTZOFFSETTO:+0200\r\nEND:DAYLIGHT\r\nEND:VTIMEZONE\r\n`;
const cal = (body: string) => `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//test//EN\r\n${TZ}${body}END:VCALENDAR\r\n`;

const call = async (path: string, init: { method?: string; body?: unknown } = {}) => {
  const r = await fetch(`${API_URL}/api${path}`, {
    method: init.method ?? (init.body !== undefined ? "POST" : "GET"),
    headers: init.body !== undefined ? { "content-type": "application/json" } : undefined,
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  const t = await r.text();
  return { status: r.status, data: t ? JSON.parse(t) : undefined };
};
// Tuesdays 1, 8 and 15 December 2026 (winter: Stockholm is UTC+1)
const range = "from=2026-11-30T00:00:00Z&to=2026-12-21T00:00:00Z";
const events = async () => (await call(`/calendar/events?${range}`)).data.events as any[];

let accountId = "", calendarId = "";

beforeAll(async () => {
  // a clean server: one calendar with a weekly standup and a one-off review, one address book with one person
  for (const p of [`/${USER}/work/`, `/${USER}/contacts/`]) await dav(p, "DELETE");
  for (const a of (await call("/dav/accounts")).data ?? []) await call(`/dav/accounts/${a.id}`, { method: "DELETE" });
  expect((await dav(`/${USER}/work/`, "MKCALENDAR", `<?xml version="1.0"?><c:mkcalendar xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:ic="http://apple.com/ns/ical/"><d:set><d:prop><d:displayname>Work</d:displayname><ic:calendar-color>#2E9E6AFF</ic:calendar-color></d:prop></d:set></c:mkcalendar>`)).status).toBe(201);
  expect((await dav(`/${USER}/contacts/`, "MKCOL", `<?xml version="1.0"?><d:mkcol xmlns:d="DAV:" xmlns:card="urn:ietf:params:xml:ns:carddav"><d:set><d:prop><d:resourcetype><d:collection/><card:addressbook/></d:resourcetype><d:displayname>People</d:displayname></d:prop></d:set></d:mkcol>`)).status).toBe(201);
  await dav(`/${USER}/work/standup.ics`, "PUT", cal(`BEGIN:VEVENT\r\nUID:standup\r\nDTSTAMP:20261101T000000Z\r\nDTSTART;TZID=Europe/Stockholm:20261201T090000\r\nDTEND;TZID=Europe/Stockholm:20261201T091500\r\nRRULE:FREQ=WEEKLY\r\nSUMMARY:Standup\r\nEND:VEVENT\r\n`), "text/calendar");
  await dav(`/${USER}/work/review.ics`, "PUT", cal(`BEGIN:VEVENT\r\nUID:review\r\nDTSTAMP:20261101T000000Z\r\nDTSTART;TZID=Europe/Stockholm:20261202T140000\r\nDTEND;TZID=Europe/Stockholm:20261202T150000\r\nSUMMARY:Launch review\r\nLOCATION:Room 4\r\nEND:VEVENT\r\n`), "text/calendar");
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
    expect((await call("/dav/accounts", { body: { url: DAV, username: USER, password: "test" } })).status).toBe(409); // not twice
  });
});

describe("the calendar", () => {
  it("lists the events of a range, repeating ones expanded, in UTC", async () => {
    const list = await events();
    const standups = list.filter((e) => e.title === "Standup");
    expect(standups.map((e) => e.start)).toEqual(["2026-12-01T08:00:00.000Z", "2026-12-08T08:00:00.000Z", "2026-12-15T08:00:00.000Z"]);
    expect(standups.every((e) => e.recurring && e.repeat === "weekly" && e.end.endsWith("08:15:00.000Z"))).toBe(true);
    expect(list.find((e) => e.title === "Launch review")).toMatchObject({ start: "2026-12-02T13:00:00.000Z", location: "Room 4", recurring: false, calendarId });
  });

  it("creates, changes and deletes an event", async () => {
    const c = await call("/calendar/events", { body: { calendarId, title: "Planning", start: "2026-12-03T10:00:00Z", end: "2026-12-03T11:00:00Z", location: "Online" } });
    expect(c.status).toBe(201);
    expect((await events()).find((e) => e.id === c.data.id)).toMatchObject({ title: "Planning", location: "Online" });
    expect((await call(`/calendar/event?id=${c.data.id}`, { method: "PATCH", body: { title: "Planning (moved)", start: "2026-12-04T10:00:00Z", end: "2026-12-04T12:00:00Z" } })).status).toBe(200);
    expect((await events()).find((e) => e.id === c.data.id)).toMatchObject({ title: "Planning (moved)", start: "2026-12-04T10:00:00.000Z", end: "2026-12-04T12:00:00.000Z", location: "Online" });
    expect((await call(`/calendar/event?id=${c.data.id}`, { method: "DELETE" })).status).toBe(204);
    expect((await events()).some((e) => e.title.startsWith("Planning"))).toBe(false);
  });

  it("creates an all-day event that repeats", async () => {
    const c = await call("/calendar/events", { body: { calendarId, title: "Release day", allDay: true, start: "2026-12-07", end: "2026-12-08", repeat: "weekly" } });
    const days = (await events()).filter((e) => e.title === "Release day");
    expect(days.map((e) => [e.start, e.end, e.allDay])).toEqual([["2026-12-07", "2026-12-08", true], ["2026-12-14", "2026-12-15", true]]);
    await call(`/calendar/event?id=${c.data.id}`, { method: "DELETE" });
  });

  it("changes one occurrence of a repeating event, or the whole series", async () => {
    const second = (await events()).filter((e) => e.title === "Standup")[1];
    // only the second standup moves an hour later and gets another title
    expect((await call(`/calendar/event?id=${second.id}`, { method: "PATCH", body: { scope: "occurrence", title: "Standup (late)", start: "2026-12-08T09:00:00Z", end: "2026-12-08T09:15:00Z" } })).status).toBe(200);
    let list = (await events()).filter((e) => e.title.startsWith("Standup"));
    expect(list.map((e) => [e.title, e.start])).toEqual([["Standup", "2026-12-01T08:00:00.000Z"], ["Standup (late)", "2026-12-08T09:00:00.000Z"], ["Standup", "2026-12-15T08:00:00.000Z"]]);
    // the series is renamed and every occurrence starts half an hour later (the one changed by itself keeps its own title)
    const first = list[0]!;
    expect((await call(`/calendar/event?id=${first.id}`, { method: "PATCH", body: { scope: "series", title: "Daily sync", start: "2026-12-01T08:30:00Z", end: "2026-12-01T08:45:00Z", occurrenceStart: first.start } })).status).toBe(200);
    list = (await events()).filter((e) => e.recurring);
    expect(list.map((e) => e.start)).toEqual(["2026-12-01T08:30:00.000Z", "2026-12-08T09:00:00.000Z", "2026-12-15T08:30:00.000Z"]);
    expect(list[0].title).toBe("Daily sync");
    // one occurrence deleted: the others stay
    expect((await call(`/calendar/event?id=${list[2].id}&scope=occurrence`, { method: "DELETE" })).status).toBe(204);
    expect((await events()).filter((e) => e.recurring).map((e) => e.start)).toEqual(["2026-12-01T08:30:00.000Z", "2026-12-08T09:00:00.000Z"]);
  });

  it("renaming a series leaves its time zone alone, and moving it keeps the zone", async () => {
    // weekly since June (summer time): written as UTC, a December occurrence would move an hour
    await dav(`/${USER}/work/weekly.ics`, "PUT", cal(`BEGIN:VEVENT\r\nUID:weekly\r\nDTSTAMP:20261101T000000Z\r\nDTSTART;TZID=Europe/Stockholm:20260602T090000\r\nDTEND;TZID=Europe/Stockholm:20260602T100000\r\nRRULE:FREQ=WEEKLY\r\nSUMMARY:Team weekly\r\nEND:VEVENT\r\n`), "text/calendar");
    const raw = async () => (await dav(`/${USER}/work/weekly.ics`, "GET")).text();
    const weekly = async () => (await call(`/calendar/events?${range}&refresh=1`)).data.events.filter((e: any) => e.uid === "weekly");
    const first = (await weekly())[0];
    expect(first.start).toBe("2026-12-01T08:00:00.000Z");
    // what the app sends for a new title: the times as they are
    expect((await call(`/calendar/event?id=${first.id}`, { method: "PATCH", body: { scope: "series", title: "Weekly sync", allDay: false, start: first.start, end: first.end, location: "", description: "", occurrenceStart: first.start } })).status).toBe(200);
    const renamed = await raw();
    expect(renamed).toContain("DTSTART;TZID=Europe/Stockholm:20260602T090000");
    expect(renamed).toContain("DTEND;TZID=Europe/Stockholm:20260602T100000");
    expect((await weekly()).map((e: any) => [e.title, e.start])).toEqual([["Weekly sync", "2026-12-01T08:00:00.000Z"], ["Weekly sync", "2026-12-08T08:00:00.000Z"], ["Weekly sync", "2026-12-15T08:00:00.000Z"]]);
    const again = (await weekly())[0];
    expect((await call(`/calendar/event?id=${again.id}`, { method: "PATCH", body: { scope: "series", title: "Weekly sync", allDay: false, start: "2026-12-01T09:00:00.000Z", end: "2026-12-01T10:00:00.000Z", occurrenceStart: again.start } })).status).toBe(200);
    expect(await raw()).toContain("DTSTART;TZID=Europe/Stockholm:20260602T100000");
    expect((await weekly()).map((e: any) => e.start)).toEqual(["2026-12-01T09:00:00.000Z", "2026-12-08T09:00:00.000Z", "2026-12-15T09:00:00.000Z"]);
    await dav(`/${USER}/work/weekly.ics`, "DELETE");
  });

  it("does not let an event that repeats every second hold up the calendar", async () => {
    await dav(`/${USER}/work/spam.ics`, "PUT", cal(`BEGIN:VEVENT\r\nUID:spam\r\nDTSTAMP:20261101T000000Z\r\nDTSTART:20261201T060000Z\r\nDTEND:20261201T060001Z\r\nRRULE:FREQ=SECONDLY\r\nSUMMARY:Every second\r\nEND:VEVENT\r\n`), "text/calendar");
    const t0 = Date.now();
    const list = (await call(`/calendar/events?${range}&refresh=1`)).data.events.filter((e: any) => e.title === "Every second");
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(list).toEqual([expect.objectContaining({ start: "2026-12-01T06:00:00.000Z", recurring: false })]);
    await dav(`/${USER}/work/spam.ics`, "DELETE");
  });

  it("changes and deletes an occurrence it has without its series (invited to just that one)", async () => {
    await dav(`/${USER}/work/lone.ics`, "PUT", cal(`BEGIN:VEVENT\r\nUID:lone\r\nDTSTAMP:20261101T000000Z\r\nRECURRENCE-ID;TZID=Europe/Stockholm:20261210T130000\r\nDTSTART;TZID=Europe/Stockholm:20261210T130000\r\nDTEND;TZID=Europe/Stockholm:20261210T140000\r\nSUMMARY:Guest talk\r\nEND:VEVENT\r\n`), "text/calendar");
    const find = async () => (await call(`/calendar/events?${range}&refresh=1`)).data.events.find((e: any) => e.uid === "lone");
    const e = await find();
    expect(e).toMatchObject({ title: "Guest talk", start: "2026-12-10T12:00:00.000Z", recurring: false });
    expect((await call(`/calendar/event?id=${e.id}`, { method: "PATCH", body: { scope: "occurrence", title: "Guest talk (room 2)", allDay: false, start: e.start, end: e.end } })).status).toBe(200);
    expect((await find()).title).toBe("Guest talk (room 2)");
    expect((await call(`/calendar/event?id=${e.id}&scope=occurrence`, { method: "DELETE" })).status).toBe(204);
    expect(await find()).toBeUndefined();
  });

  it("keeps showing its copy when the server cannot be reached", async () => {
    const before = (await call(`/calendar/events?${range}&refresh=1`)).data;
    expect(before.errors).toEqual([]);
    // the calendar's server goes away (nothing answers on port 9)
    const [{ url }] = await dbQuery("ncmail_test", "select url from dav_collections where id = $1", [calendarId]);
    await dbQuery("ncmail_test", "update dav_collections set url = $2 where id = $1", [calendarId, url.replace(":15232", ":9")]);
    try {
      const after = (await call(`/calendar/events?${range}&refresh=1`)).data;
      expect(after.events.map((e: any) => [e.title, e.start])).toEqual(before.events.map((e: any) => [e.title, e.start]));
      expect(after.errors).toEqual([expect.objectContaining({ calendarId, syncedAt: expect.any(String) })]);
    } finally {
      await dbQuery("ncmail_test", "update dav_collections set url = $2 where id = $1", [calendarId, url]);
    }
    expect((await call(`/calendar/events?${range}&refresh=1`)).data.errors).toEqual([]); // and recovers when it is back
  });

  it("picks up changes made in other apps", async () => {
    await dav(`/${USER}/work/elsewhere.ics`, "PUT", cal(`BEGIN:VEVENT\r\nUID:elsewhere\r\nDTSTAMP:20261101T000000Z\r\nDTSTART:20261209T120000Z\r\nDTEND:20261209T130000Z\r\nSUMMARY:Added on the phone\r\nEND:VEVENT\r\n`), "text/calendar");
    expect((await call(`/calendar/events?${range}&refresh=1`)).data.events.some((e: any) => e.title === "Added on the phone")).toBe(true);
    await dav(`/${USER}/work/elsewhere.ics`, "DELETE");
    expect((await call(`/calendar/events?${range}&refresh=1`)).data.events.some((e: any) => e.title === "Added on the phone")).toBe(false);
  });

  it("sends changes made offline by itself, without the calendar being opened", async () => {
    // two removals waiting in the queue of one calendar (as if made while its server could not be reached); the background
    // round sends them without anyone asking for the calendar (its query once failed in Postgres: "distinct" on json)
    for (const n of ["queued1", "queued2"]) await dav(`/${USER}/work/${n}.ics`, "PUT", cal(`BEGIN:VEVENT\r\nUID:${n}\r\nDTSTAMP:20261101T000000Z\r\nDTSTART:20261210T120000Z\r\nDTEND:20261210T130000Z\r\nSUMMARY:${n}\r\nEND:VEVENT\r\n`), "text/calendar");
    const [{ url }] = await dbQuery("ncmail_test", "select url from dav_collections where id = $1", [calendarId]);
    for (const n of ["queued1", "queued2"]) await dbQuery("ncmail_test", "insert into pending_dav_changes (collection_id, url, kind) values ($1, $2, 'delete')", [calendarId, new URL(`${n}.ics`, url).href]);
    await waitFor(async () => (await dav(`/${USER}/work/queued1.ics`, "GET")).status === 404 && (await dav(`/${USER}/work/queued2.ics`, "GET")).status === 404, { what: "the queued removals on the server" });
    await waitFor(async () => (await dbQuery("ncmail_test", "select 1 from pending_dav_changes where collection_id = $1", [calendarId])).length === 0, { what: "an empty queue" });
  });

  it("can hide a calendar, and refuses an event id from somewhere else", async () => {
    expect((await call(`/dav/collections/${calendarId}`, { method: "PATCH", body: { enabled: false } })).status).toBe(200);
    expect(await events()).toEqual([]);
    expect((await call(`/dav/collections/${calendarId}`, { method: "PATCH", body: { enabled: true, color: "#c8401f" } })).status).toBe(200);
    expect((await events())[0].color).toBe("#c8401f");
    // an id naming an object outside its calendar (credentials would go there) is not found
    for (const name of ["http://127.0.0.1:15232/dav2/other/x.ics", "../../dav2/other/x.ics", "//evil.example/x.ics", ""]) {
      const forged = Buffer.from(JSON.stringify([calendarId, name, ""])).toString("base64url");
      expect((await call(`/calendar/event?id=${forged}`, { method: "DELETE" })).status, name).toBe(404);
    }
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
    const acct = await addAccount(U);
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
    expect(inv).toMatchObject({ linked: true, imported: "tentative", calendarName: "Work", inApp: false, calendarAppUrl: null });
    const ev = (await events()).find((e) => e.title === "Board meeting");
    expect(ev).toMatchObject({ start: "2026-12-10T10:00:00.000Z", location: "Room 7", organizer: "olivia@example.org", myStatus: "NEEDS-ACTION" });
  });

  it("are answered in the calendar, and the mail follows", async () => {
    const ev = (await events()).find((e) => e.title === "Board meeting")!;
    expect((await call(`/calendar/event/answer?id=${encodeURIComponent(ev.id)}`, { body: { answer: "ACCEPTED" } })).status).toBe(200);
    expect((await events()).find((e) => e.title === "Board meeting")!.myStatus).toBe("ACCEPTED");
    // the answer as the calendar server has it now
    const obj = await (await dav(`/${USER}/work/board%40test.ics`, "GET")).text();
    expect(obj).toMatch(/PARTSTAT=ACCEPTED/);
    expect(obj).not.toMatch(/RSVP=TRUE/);
    // the mail side reads it back: the invitation says so and is marked as read
    await call(`/accounts/${mail}/calendar/sync`, { method: "POST" });
    expect((await call(`/messages/${msgId}/invite`)).data.answer).toBe("accepted");
    await waitFor(async () => (await call(`/messages/${msgId}`)).data?.seen === true || (await call(`/folders/${inbox}/sync`, { method: "POST" }), false), { what: "the invitation to be marked as read" });
    // an event you were not invited to has nothing to answer
    const own = (await events()).find((e) => e.title.startsWith("Daily sync"))!;
    expect((await call(`/calendar/event/answer?id=${encodeURIComponent(own.id)}`, { body: { answer: "DECLINED" } })).status).toBe(400);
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
    const acct = await addAccount(U);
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
