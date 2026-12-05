import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { IMAP_HOST, IMAP_PORT, SMTP_PORT, TEST_PASSWORD, user } from "./env.ts";
import { deliver, resetMailbox, waitFor } from "./helpers.ts";
import { startApi } from "./server.ts";

/** Contacts and Files through a mock Nextcloud (login flow, CardDAV, WebDAV). */
const U = user(35);
const NC = { user: "tester", app: "app-password-1" };
const files = new Map<string, Buffer>([["/Documents/report.pdf", Buffer.from("PDF-DATA")], ["/Documents/notes.txt", Buffer.from("notes")], ["/Readme.md", Buffer.from("hi")]]);
const folders = new Set(["/", "/Documents", "/Archive"]);
const cards = new Map<string, string>([
  ["/remote.php/dav/addressbooks/users/tester/contacts/anna.vcf", "BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Anna Nextcloud\r\nORG:Acme;\r\nEMAIL;TYPE=WORK:Anna.NC@example.org\r\nEND:VCARD\r\n"],
  ["/remote.php/dav/addressbooks/users/tester/contacts/bo.vcf", "BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Bo Builder\r\nEMAIL:bo@example.org\r\nEMAIL:bo2@example.org\r\nEND:VCARD\r\n"],
]);
let nc: Server, api: { url: string; stop: () => Promise<void> }, polls = 0;
let acctId = "", msgId = "";

const call = async (path: string, o: { method?: string; body?: unknown } = {}) => {
  const r = await fetch(`${api.url}/api${path}`, { method: o.method ?? (o.body !== undefined ? "POST" : "GET"), headers: o.body !== undefined ? { "content-type": "application/json" } : undefined, body: o.body !== undefined ? JSON.stringify(o.body) : undefined });
  const t = await r.text();
  return { status: r.status, data: t ? JSON.parse(t) : undefined };
};
let revoked = false; // the app password was taken back in Nextcloud
const authOk = (h?: string) => !revoked && h === `Basic ${Buffer.from(`${NC.user}:${NC.app}`).toString("base64")}`;
const multistatus = (inner: string) => `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:card="urn:ietf:params:xml:ns:carddav" xmlns:cal="urn:ietf:params:xml:ns:caldav">${inner.replace(/<\/d:propstat>/g, "<d:status>HTTP/1.1 200 OK</d:status></d:propstat>")}</d:multistatus>`;
const NC_EMAIL = "tester.nc@example.org"; // the user's email address in Nextcloud (not one of the mail account's)
// the user's calendars: a colleague's shared calendar that sorts first by name, then the user's own default one
const CALS = "/remote.php/dav/calendars/tester/";
const calendars: Record<string, { name: string; objects: Map<string, string> }> = {
  [`${CALS}alpha_shared_by_alice/`]: { name: "Alice's team", objects: new Map() },
  [`${CALS}personal/`]: { name: "Personal", objects: new Map([[`${CALS}personal/standup.ics`, ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "BEGIN:VEVENT", "UID:standup-1", "DTSTAMP:20261201T080000Z", "DTSTART:20261210T090000Z", "DTEND:20261210T093000Z", "SUMMARY:Standup", "ORGANIZER:mailto:boss@example.org", `ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:${NC_EMAIL}`, "END:VEVENT", "END:VCALENDAR", ""].join("\r\n")]]) },
};
const prop = (href: string, p: string) => `<d:response><d:href>${href}</d:href><d:propstat><d:prop>${p}</d:prop></d:propstat></d:response>`;

beforeAll(async () => {
  nc = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks); const url = decodeURIComponent(req.url!);
      const send = (code: number, b: string | Buffer = "", h: Record<string, string> = {}) => res.writeHead(code, h).end(b);
      if (req.method === "POST" && url === "/index.php/login/v2") return send(200, JSON.stringify({ poll: { token: "tok", endpoint: `http://${req.headers.host}/index.php/login/v2/poll` }, login: `http://${req.headers.host}/login/v2/flow/tok` }), { "content-type": "application/json" });
      if (req.method === "POST" && url === "/index.php/login/v2/poll") return ++polls < 2 ? send(404) : send(200, JSON.stringify({ server: "x", loginName: NC.user, appPassword: NC.app }), { "content-type": "application/json" });
      if (url.startsWith("/ocs/v2.php/cloud/user")) return authOk(req.headers.authorization) ? send(200, JSON.stringify({ ocs: { data: { id: NC.user, email: NC_EMAIL } } })) : send(401);
      if (!authOk(req.headers.authorization)) return send(401);
      // CalDAV and CardDAV discovery, as Nextcloud answers it
      if (url === "/remote.php/dav/" && req.method === "PROPFIND") return send(207, multistatus(prop("/remote.php/dav/", "<d:current-user-principal><d:href>/remote.php/dav/principals/users/tester/</d:href></d:current-user-principal>")));
      if (url === "/remote.php/dav/principals/users/tester/" && req.method === "PROPFIND")
        return send(207, multistatus(prop(url, `<cal:calendar-home-set><d:href>${CALS}</d:href></cal:calendar-home-set><card:addressbook-home-set><d:href>/remote.php/dav/addressbooks/users/tester/</d:href></card:addressbook-home-set>`)));
      if (url === CALS && req.method === "PROPFIND")
        return send(207, multistatus(prop(CALS, "<d:resourcetype><d:collection/></d:resourcetype>") + Object.entries(calendars).map(([h, c]) => prop(h, `<d:resourcetype><d:collection/><cal:calendar/></d:resourcetype><d:displayname>${c.name}</d:displayname>`)).join("")));
      const cal = calendars[url];
      if (cal && req.method === "PROPFIND") return send(207, multistatus(prop(url, "<d:resourcetype><d:collection/><cal:calendar/></d:resourcetype>") + [...cal.objects.keys()].map((h) => prop(h, `<d:getetag>"${h.length}"</d:getetag><d:resourcetype/>`)).join("")));
      const obj = Object.values(calendars).find((c) => c.objects.has(url));
      if (obj && req.method === "GET") return send(200, obj.objects.get(url)!, { etag: `"${url.length}"`, "content-type": "text/calendar" });
      if (url === "/remote.php/dav/addressbooks/users/tester/" && req.method === "PROPFIND")
        return send(207, multistatus(`<d:response><d:href>/remote.php/dav/addressbooks/users/tester/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat></d:response><d:response><d:href>/remote.php/dav/addressbooks/users/tester/contacts/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/><card:addressbook/></d:resourcetype></d:prop></d:propstat></d:response>`));
      // the cards with their ETags, then the cards asked for (addressbook-multiget names them; addressbook-query wants them all)
      if (url === "/remote.php/dav/addressbooks/users/tester/contacts/" && req.method === "PROPFIND")
        return send(207, multistatus(prop(url, "<d:resourcetype><d:collection/><card:addressbook/></d:resourcetype>") + [...cards].map(([h, v]) => prop(h, `<d:getetag>"${v.length}"</d:getetag><d:resourcetype/>`)).join("")));
      if (url === "/remote.php/dav/addressbooks/users/tester/contacts/" && req.method === "REPORT") {
        const asked = [...body.toString().matchAll(/<d:href>([^<]+)<\/d:href>/g)].map((x) => decodeURIComponent(x[1]!));
        return send(207, multistatus([...cards].filter(([h]) => !asked.length || asked.includes(h)).map(([h, v]) => `<d:response><d:href>${h}</d:href><d:propstat><d:prop><d:getetag>"${v.length}"</d:getetag><card:address-data>${v.replace(/&/g, "&amp;").replace(/\r\n/g, "&#13;\n")}</card:address-data></d:prop></d:propstat></d:response>`).join("")));
      }
      if (url.startsWith("/remote.php/dav/addressbooks/users/tester/contacts/") && req.method === "PUT") { if (req.headers["if-none-match"] === "*" && cards.has(url)) return send(412); cards.set(url, body.toString()); return send(201); }
      const m = url.match(/^\/remote\.php\/dav\/files\/tester(\/.*)?$/);
      if (m) {
        const p = (m[1] ?? "/").replace(/\/+$/, "") || "/";
        if (req.method === "PROPFIND") {
          if (!folders.has(p)) return send(404);
          const entry = (href: string, dir: boolean, size = 0) => `<d:response><d:href>/remote.php/dav/files/tester${href}</d:href><d:propstat><d:prop><d:resourcetype>${dir ? "<d:collection/>" : ""}</d:resourcetype><d:getcontentlength>${size}</d:getcontentlength><d:getlastmodified>Mon, 01 Dec 2026 10:00:00 GMT</d:getlastmodified><d:getcontenttype>${dir ? "httpd/unix-directory" : "text/plain"}</d:getcontenttype></d:prop></d:propstat></d:response>`;
          const prefix = p === "/" ? "/" : p + "/";
          const kids = [...folders].filter((f) => f !== p && f.startsWith(prefix) && !f.slice(prefix.length).includes("/")).map((f) => entry(f, true));
          const fl = [...files].filter(([f]) => f.startsWith(prefix) && !f.slice(prefix.length).includes("/")).map(([f, v]) => entry(f, false, v.length));
          return send(207, multistatus(entry(p === "/" ? "/" : p, true) + kids.join("") + fl.join("")));
        }
        if (req.method === "GET") return files.has(p) ? send(200, files.get(p)!, { "content-type": "application/pdf" }) : send(404);
        if (req.method === "PUT") { if (!folders.has(p.slice(0, p.lastIndexOf("/")) || "/")) return send(409); if (req.headers["if-none-match"] === "*" && files.has(p)) return send(412); files.set(p, body); return send(201); }
      }
      send(404);
    });
  });
  await new Promise<void>((r) => nc.listen(0, "127.0.0.1", r));
  api = await startApi(4113, { NEXTCLOUD_URL: `http://127.0.0.1:${(nc.address() as any).port}` }, "ncmail_nc_test");
  await resetMailbox(U);
  await deliver(U, "INBOX", { subject: "With attachment", text: "see attached", from: "Carla Sender <carla@example.org>", attachments: [{ filename: "report.pdf", content: "ATTACHED-PDF", contentType: "application/pdf" }, { filename: "data.csv", content: "a,b", contentType: "text/csv" }] });
  acctId = (await call("/accounts", { body: { name: "NC test", email: U, imap: { host: IMAP_HOST, port: IMAP_PORT, security: "none", username: U, password: TEST_PASSWORD }, smtp: { host: IMAP_HOST, port: SMTP_PORT, security: "none", username: U, password: TEST_PASSWORD } } })).data.id;
  await call(`/accounts/${acctId}/sync`, { method: "POST" });
  const inbox = await waitFor(async () => (await call(`/accounts/${acctId}/folders`)).data?.find((f: any) => f.specialUse === "\\Inbox")?.id, { what: "folders" });
  await call(`/folders/${inbox}/sync`, { method: "POST" });
  msgId = await waitFor(async () => (await call(`/folders/${inbox}/messages`)).data.items[0]?.id, { what: "the message" });
}, 90_000);
afterAll(async () => { await call(`/accounts/${acctId}`, { method: "DELETE" }).catch(() => {}); await api?.stop(); nc?.close(); });

describe("connecting to Nextcloud", () => {
  it("is not connected at first, and refuses to browse", async () => {
    expect((await call("/nextcloud")).data).toMatchObject({ available: true, connected: false });
    expect((await call("/nextcloud/files")).status).toBe(400);
  });
  it("connects with the login flow: waits for approval, then keeps an app password", async () => {
    const start = (await call("/nextcloud/connect", { method: "POST" })).data;
    expect(start.loginUrl).toContain("/login/v2/flow/");
    expect((await call("/nextcloud/connect/poll", { body: { id: start.id } })).data.connected).toBe(false);
    const done = (await call("/nextcloud/connect/poll", { body: { id: start.id } })).data;
    expect(done).toMatchObject({ connected: true, user: "tester" });
    const st = (await call("/nextcloud")).data;
    expect(st).toMatchObject({ connected: true, user: "tester" });
    expect(JSON.stringify(st)).not.toContain(NC.app);
  });
  it("rejects a wrong password when connecting by password, and an unknown sign-in id", async () => {
    expect((await call("/nextcloud/connect-password", { body: { username: "tester", password: "bad" } })).status).toBe(400);
    expect((await call("/nextcloud/connect/poll", { body: { id: "nope" } })).status).toBe(404);
  });
});

describe("Nextcloud Contacts", () => {
  it("connects the calendars and address books of Nextcloud by itself, through its own connection", async () => {
    // the configured Nextcloud is on a private address (127.0.0.1), which calendars and contacts may still reach
    const nc = await waitFor(async () => (await call("/dav/accounts")).data.find((a: any) => a.useNextcloud && a.addressBooks[0]?.contacts === 2), { what: "the Nextcloud calendars and contacts" });
    expect(nc.calendars.map((c: any) => c.name).sort()).toEqual(["Alice's team", "Personal"]);
    expect((await call("/dav/accounts", { body: { useNextcloud: true } })).status).toBe(409); // once only
  });

  it("puts invitations into the user's own default calendar, not one shared with them", async () => {
    const s = (await call(`/accounts/${acctId}/calendar`)).data;
    expect(s).toMatchObject({ linked: true, isDefault: true, calendarName: "Personal" });
  });

  it("knows the user's Nextcloud email address as theirs when showing invitations", async () => {
    const r = (await call("/calendar/events?from=2026-12-01T00:00:00Z&to=2026-12-31T00:00:00Z&refresh=1")).data;
    expect(r.events.find((e: any) => e.title === "Standup")?.myStatus).toBe("NEEDS-ACTION");
  });

  it("suggests contacts from Nextcloud while typing, ahead of mail history", async () => {
    const r = (await call("/contacts?q=anna")).data;
    expect(r[0]).toMatchObject({ email: "anna.nc@example.org", name: "Anna Nextcloud", source: "nextcloud" });
    expect((await call("/contacts?q=builder")).data.map((c: any) => c.email).sort()).toEqual(["bo2@example.org", "bo@example.org"]);
    expect((await call("/contacts?q=acme")).data[0].email).toBe("anna.nc@example.org"); // matches the organisation too
  });
  it("knows who is already a contact, and saves a new one without duplicating", async () => {
    expect((await call("/nextcloud/contacts/known?email=bo@example.org")).data.known).toBe(true);
    expect((await call("/nextcloud/contacts/known?email=carla@example.org")).data.known).toBe(false);
    expect((await call("/nextcloud/contacts", { body: { name: "Carla Sender", email: "carla@example.org" } })).data.added).toBe(true);
    expect([...cards.values()].some((v) => v.includes("FN:Carla Sender") && v.includes("EMAIL;TYPE=INTERNET:carla@example.org"))).toBe(true);
    expect((await call("/nextcloud/contacts/known?email=carla@example.org")).data.known).toBe(true);
    expect((await call("/nextcloud/contacts", { body: { name: "Carla", email: "CARLA@example.org" } })).data.added).toBe(false);
    expect((await call("/contacts?q=carla")).data[0].source).toBe("nextcloud");
  });
});

describe("Nextcloud Files", () => {
  it("browses folders, folders first", async () => {
    const root = (await call("/nextcloud/files")).data;
    expect(root.items.map((i: any) => `${i.dir ? "d" : "f"}:${i.name}`)).toEqual(["d:Archive", "d:Documents", "f:Readme.md"]);
    const docs = (await call("/nextcloud/files?path=/Documents")).data;
    expect(docs.items.map((i: any) => i.path)).toEqual(["/Documents/notes.txt", "/Documents/report.pdf"]);
    expect((await call("/nextcloud/files?path=/Nope")).status).toBe(404);
  });
  it("refuses paths that climb out of the user's files", async () => {
    expect((await call("/nextcloud/files?path=/Documents/../../x")).status).toBe(400);
  });
  it("brings files into a message as ordinary uploads", async () => {
    const r = (await call("/nextcloud/files/attach", { body: { paths: ["/Documents/report.pdf", "/Readme.md"] } })).data;
    expect(r.map((u: any) => u.filename)).toEqual(["report.pdf", "Readme.md"]);
    const dl = await fetch(`${api.url}/api/uploads/${r[0].id}`);
    expect(await dl.text()).toBe("PDF-DATA");
    expect((await call("/nextcloud/files/attach", { body: { paths: ["/missing.txt"] } })).status).toBe(404);
  });
  it("saves an attachment to a folder, and never overwrites", async () => {
    const m = (await call(`/messages/${msgId}`)).data;
    expect(m.attachments.map((a: any) => a.filename)).toEqual(["report.pdf", "data.csv"]);
    const r1 = (await call(`/messages/${msgId}/attachments/0/save-to-nextcloud`, { body: { folder: "/Archive" } })).data;
    expect(r1.saved).toEqual(["/Archive/report.pdf"]);
    expect(files.get("/Archive/report.pdf")!.toString()).toBe("ATTACHED-PDF");
    const r2 = (await call(`/messages/${msgId}/attachments/0/save-to-nextcloud`, { body: { folder: "/Archive" } })).data;
    expect(r2.saved).toEqual(["/Archive/report (1).pdf"]);
  });
  it("saves all attachments at once", async () => {
    const r = (await call(`/messages/${msgId}/attachments/all/save-to-nextcloud`, { body: { folder: "/Documents" } })).data;
    expect(r.saved).toEqual(["/Documents/report (1).pdf", "/Documents/data.csv"]);
  });
  it("reports a folder that does not exist", async () => {
    expect((await call(`/messages/${msgId}/attachments/1/save-to-nextcloud`, { body: { folder: "/Gone" } })).status).toBe(404);
  });
});

describe("a connection revoked in Nextcloud", () => {
  it("is reported, so Settings can offer to connect again", async () => {
    expect((await call("/nextcloud")).data).toMatchObject({ connected: true, valid: true });
    revoked = true;
    try {
      expect((await call("/nextcloud/files")).status).toBe(400);
      expect((await call("/nextcloud")).data).toMatchObject({ connected: true, valid: false });
    } finally { revoked = false; }
  });
});

describe("disconnecting", () => {
  it("forgets the connection and the cached contacts", async () => {
    expect((await call("/nextcloud", { method: "DELETE" })).status).toBe(204);
    expect((await call("/dav/accounts")).data.some((a: any) => a.useNextcloud)).toBe(false); // its calendars and contacts went with it
    expect((await call("/nextcloud")).data.connected).toBe(false);
    expect((await call("/contacts?q=anna")).data.every((c: any) => c.source !== "nextcloud")).toBe(true);
    expect((await call("/nextcloud/files")).status).toBe(400);
  });
});
