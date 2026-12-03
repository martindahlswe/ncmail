import { afterAll, beforeAll, describe, expect, it } from "vitest";
import net from "node:net";
import { IMAP_PORT, SMTP_PORT, TEST_PASSWORD, user } from "./env.ts";
import { deliver, imap, resetMailbox, waitFor } from "./helpers.ts";
import { startApi } from "./server.ts";

/**
 * Changes made while the servers cannot be reached (NCMAIL_OFFLINE_CHANGES=1, as in the desktop app): applied here at once,
 * made on the servers when they are back, in order, and a calendar change that collides with one made elsewhere is reported.
 * The service reaches the test servers through relays that this test cuts and restores, as a network would.
 */
const U = user(46);
const DAV = "http://127.0.0.1:15232", DAV_USER = "dav2";
const davAuth = { authorization: `Basic ${Buffer.from(`${DAV_USER}:test`).toString("base64")}` };
const dav = (path: string, method: string, body?: string, type = "application/xml; charset=utf-8", extra: Record<string, string> = {}) =>
  fetch(`${DAV}${path}`, { method, headers: { ...davAuth, "content-type": type, ...extra }, body });

/** A TCP relay to a test server that can be cut (connections refused, open ones dropped) and restored on the same port. */
function relay(targetPort: number) {
  let server: net.Server | null = null, port = 0;
  const open = new Set<net.Socket>();
  const listen = () => new Promise<void>((ok) => {
    server = net.createServer((s) => {
      const t = net.connect(targetPort, "127.0.0.1");
      open.add(s); open.add(t);
      s.pipe(t); t.pipe(s);
      const end = () => { s.destroy(); t.destroy(); open.delete(s); open.delete(t); };
      s.on("error", end); t.on("error", end); s.on("close", end); t.on("close", end);
    });
    server.listen(port, "127.0.0.1", () => { port = (server!.address() as net.AddressInfo).port; ok(); });
  });
  return {
    get port() { return port; },
    listen,
    cut: () => new Promise<void>((ok) => { for (const s of open) s.destroy(); open.clear(); server?.close(() => ok()); }),
    restore: listen,
  };
}

const imapRelay = relay(IMAP_PORT), davRelay = relay(15232);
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

let acct = "", inbox = "", archive = "", trash = "";
const list = async (folderId: string) => (await call(`/folders/${folderId}/messages?limit=100`)).data.items as any[];
const bySubject = async (folderId: string, s: string) => (await list(folderId)).find((m) => m.subject === s);

beforeAll(async () => {
  await imapRelay.listen(); await davRelay.listen();
  api = await startApi(4163, { NCMAIL_OFFLINE_CHANGES: "1" }, "ncmail_offline");
  for (const a of (await call("/accounts")).data ?? []) await call(`/accounts/${a.id}`, { method: "DELETE" });
  for (const a of (await call("/dav/accounts")).data ?? []) await call(`/dav/accounts/${a.id}`, { method: "DELETE" });
  await resetMailbox(U);
  await imap(U, async (c) => { for (const box of ["Archive", "Trash"]) await c.mailboxCreate(box).catch(() => {}); });
  await deliver(U, "INBOX", [{ subject: "Read me offline" }, { subject: "Archive me offline" }, { subject: "Delete me offline" }]);
  const a = (await call("/accounts", { body: {
    name: "Offline", email: U,
    imap: { host: "127.0.0.1", port: imapRelay.port, security: "none", username: U, password: TEST_PASSWORD },
    smtp: { host: "127.0.0.1", port: SMTP_PORT, security: "none", username: U, password: TEST_PASSWORD },
  } })).data;
  acct = a.id;
  await call(`/accounts/${acct}/sync`, { method: "POST" });
  const folders = await waitFor(async () => { const l = (await call(`/accounts/${acct}/folders`)).data; return l?.some((f: any) => f.name === "Trash") && l.every((f: any) => !f.syncing) ? l : null; }, { what: "folders" });
  inbox = folders.find((f: any) => f.specialUse === "\\Inbox").id;
  archive = folders.find((f: any) => f.name === "Archive").id;
  trash = folders.find((f: any) => f.name === "Trash").id;
  await waitFor(async () => (await list(inbox)).length === 3 || (await call(`/folders/${inbox}/sync`, { method: "POST" }), false), { what: "the inbox" });
  await call(`/folders/${archive}/sync`, { method: "POST" }); await call(`/folders/${trash}/sync`, { method: "POST" });
});
afterAll(async () => { await api?.stop(); await imapRelay.cut().catch(() => {}); await davRelay.cut().catch(() => {}); });

describe("mail changed while the server cannot be reached", () => {
  it("is changed here at once and waits", async () => {
    await imapRelay.cut();
    const read = await bySubject(inbox, "Read me offline"), arch = await bySubject(inbox, "Archive me offline"), del = await bySubject(inbox, "Delete me offline");
    expect((await call("/messages/bulk", { body: { action: "read", messageIds: [read.id] } })).data).toMatchObject({ queued: true });
    expect((await call("/messages/bulk", { body: { action: "move", messageIds: [arch.id], targetFolderId: archive } })).data).toMatchObject({ queued: true });
    expect((await call("/messages/bulk", { body: { action: "delete", messageIds: [del.id] } })).data).toMatchObject({ queued: true });
    // moved while offline, then starred: the star waits for the move
    const moved = await bySubject(archive, "Archive me offline");
    expect(moved).toBeTruthy();
    expect((await call(`/messages/${moved.id}`, { method: "PATCH", body: { flagged: true } })).data).toMatchObject({ queued: true });
    // copying needs the server: said plainly
    expect((await call("/messages/bulk", { body: { action: "copy", messageIds: [read.id], targetFolderId: archive } })).status).toBe(503);

    expect((await list(inbox)).map((m) => [m.subject, m.seen])).toEqual([["Read me offline", true]]);
    expect((await list(archive)).map((m) => [m.subject, m.flagged])).toEqual([["Archive me offline", true]]);
    expect((await list(trash)).map((m) => m.subject)).toEqual(["Delete me offline"]);
    expect((await call("/pending")).data).toMatchObject({ enabled: true, mail: 4 });
    // a sync that cannot reach the server changes nothing here
    await call(`/folders/${inbox}/sync`, { method: "POST" }).catch(() => {});
    expect((await list(inbox)).map((m) => [m.subject, m.seen])).toEqual([["Read me offline", true]]);
  });

  it("is made on the server when it is back, in order, and nothing is doubled", async () => {
    await imapRelay.restore();
    await waitFor(async () => { await call(`/folders/${inbox}/sync`, { method: "POST" }); return (await call("/pending")).data.mail === 0; }, { what: "the queue to empty", timeout: 30_000 });
    const onServer = await imap(U, async (c) => {
      const out: Record<string, { subject: string; flags: string[] }[]> = {};
      for (const box of ["INBOX", "Archive", "Trash"]) {
        const lock = await c.getMailboxLock(box);
        try { out[box] = []; for await (const m of c.fetch("1:*", { envelope: true, flags: true })) out[box]!.push({ subject: m.envelope?.subject ?? "", flags: [...(m.flags ?? [])] }); }
        catch { /* empty */ } finally { lock.release(); }
      }
      return out;
    });
    expect(onServer.INBOX!.map((m) => [m.subject, m.flags.includes("\\Seen")])).toEqual([["Read me offline", true]]);
    expect(onServer.Archive!.map((m) => [m.subject, m.flags.includes("\\Flagged")])).toEqual([["Archive me offline", true]]);
    expect(onServer.Trash!.map((m) => m.subject)).toEqual(["Delete me offline"]);
    // and here, after syncing every folder: one copy each, as before
    for (const f of [inbox, archive, trash]) await call(`/folders/${f}/sync`, { method: "POST" });
    await waitFor(async () => (await list(archive)).length === 1, { what: "the archive" });
    expect((await list(archive)).map((m) => [m.subject, m.flagged])).toEqual([["Archive me offline", true]]);
    expect((await list(trash)).map((m) => m.subject)).toEqual(["Delete me offline"]);
  });
});

describe("calendar changed while its server cannot be reached", () => {
  const range = "from=2026-12-01T00:00:00Z&to=2026-12-31T00:00:00Z";
  const events = async (refresh = false) => (await call(`/calendar/events?${range}${refresh ? "&refresh=1" : ""}`)).data;
  let calendarId = "";
  const ics = (uid: string, title: string) => `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//test//EN\r\nBEGIN:VEVENT\r\nUID:${uid}\r\nDTSTAMP:20261101T000000Z\r\nDTSTART:20261210T100000Z\r\nDTEND:20261210T110000Z\r\nSUMMARY:${title}\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`;

  it("keeps edits, new events and removals here until the server is back", async () => {
    await dav(`/${DAV_USER}/home/`, "DELETE");
    expect((await dav(`/${DAV_USER}/home/`, "MKCALENDAR", `<?xml version="1.0"?><c:mkcalendar xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:set><d:prop><d:displayname>Home</d:displayname></d:prop></d:set></c:mkcalendar>`)).status).toBe(201);
    for (const [uid, title] of [["keep", "Dentist"], ["gone", "Old meeting"], ["clash", "Book club"]]) await dav(`/${DAV_USER}/home/${uid}.ics`, "PUT", ics(uid!, title!), "text/calendar");
    const a = (await call("/dav/accounts", { body: { url: `http://127.0.0.1:${davRelay.port}`, username: DAV_USER, password: "test" } })).data;
    calendarId = a.calendars[0].id;
    const before = (await events(true)).events;
    expect(before.map((e: any) => e.title).sort()).toEqual(["Book club", "Dentist", "Old meeting"]);

    await davRelay.cut();
    const id = (t: string) => before.find((e: any) => e.title === t).id;
    expect((await call(`/calendar/event?id=${encodeURIComponent(id("Dentist"))}`, { method: "PATCH", body: { title: "Dentist (moved)", start: "2026-12-11T10:00:00Z", end: "2026-12-11T11:00:00Z" } })).data).toMatchObject({ queued: true });
    expect((await call(`/calendar/event?id=${encodeURIComponent(id("Old meeting"))}`, { method: "DELETE" })).status).toBe(204);
    expect((await call(`/calendar/event?id=${encodeURIComponent(id("Book club"))}`, { method: "PATCH", body: { title: "Book club (mine)" } })).data).toMatchObject({ queued: true });
    expect((await call("/calendar/events", { body: { calendarId, title: "Made offline", start: "2026-12-12T09:00:00Z", end: "2026-12-12T10:00:00Z" } })).data).toMatchObject({ queued: true });
    const offline = await events(true);
    expect(offline.events.map((e: any) => e.title).sort()).toEqual(["Book club (mine)", "Dentist (moved)", "Made offline"]);
    expect(offline.pending).toBe(4);
    expect(offline.errors).toEqual([expect.objectContaining({ calendarId })]);
    // meanwhile someone changes the book club on the server itself
    const etag = (await dav(`/${DAV_USER}/home/clash.ics`, "GET")).headers.get("etag")!;
    expect((await dav(`/${DAV_USER}/home/clash.ics`, "PUT", ics("clash", "Book club (theirs)"), "text/calendar", { "if-match": etag })).status).toBeLessThan(300);
  });

  it("sends them when it is back; a change that collides is reported and the server's version kept", async () => {
    await davRelay.restore();
    const back = await events(true);
    expect(back.pending).toBe(0);
    expect(back.errors).toEqual([]);
    expect(back.failed).toEqual([expect.stringMatching(/changed somewhere else/)]);
    expect(back.events.map((e: any) => e.title).sort()).toEqual(["Book club (theirs)", "Dentist (moved)", "Made offline"]);
    expect(await (await dav(`/${DAV_USER}/home/gone.ics`, "GET")).status).toBe(404);
    expect(await (await dav(`/${DAV_USER}/home/keep.ics`, "GET")).text()).toMatch(/SUMMARY:Dentist \(moved\)/);
  });
});
