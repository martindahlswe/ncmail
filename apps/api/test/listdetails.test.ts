import net from "node:net";
import MailComposer from "nodemailer/lib/mail-composer/index.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { IMAP_HOST, IMAP_PORT, SMTP_PORT, TEST_PASSWORD, user } from "./env.ts";
import { startApi } from "./server.ts";
import { addAccount, api, createMailbox, deliver, imap, messages, resetMailbox, syncFolder, type Acct } from "./helpers.ts";

/** Who mail went to in list rows, who a rule forwarded it from, an invitation's people and times, and folders under a prefix. */
const U = user(62), PREFIXED = user(63);
let acct: Acct;
let inbox: any;
const at = (minute: number) => new Date(Date.UTC(2026, 10, 1, 9, minute));
const open = async (subject: string) => {
  const item = (await messages(inbox.id, "&threads=0")).find((m) => m.subject === subject);
  return api<any>(`/messages/${item.id}`);
};

beforeAll(async () => {
  await resetMailbox(U);
  const many = Array.from({ length: 7 }, (_, i) => `Person ${i + 1} <p${i + 1}@example.org>`);
  await deliver(U, "Sent", [
    { subject: "To two", from: U, to: "Anna Berg <anna@example.org>", cc: "bo@example.org", date: at(0), seen: true },
    { subject: "To many", from: U, to: many.slice(0, 4).join(", "), cc: many.slice(4).join(", "), date: at(1), seen: true },
  ]);
  const via = { "Resent-From": "Team Box <Team@example.org>" };
  await deliver(U, "INBOX", [
    { subject: "Redirected", from: "Carl <carl@example.net>", headers: via, date: at(2) },
    { subject: "By rule", from: "Carl <carl@example.net>", headers: { "X-MS-Exchange-Inbox-Rules-Loop": "boss@example.org" }, date: at(3) },
    { subject: "Gmail", from: "Carl <carl@example.net>", headers: { "X-Forwarded-For": "old@example.org me@example.org" }, date: at(4) },
    { subject: "A list", from: "Carl <carl@example.net>", headers: { ...via, "List-Id": "<users.example.org>" }, date: at(5) },
    { subject: "My own rule", from: "Carl <carl@example.net>", headers: { "Resent-From": U }, date: at(6) },
    { subject: "Its own sender", from: "Team <team@example.org>", headers: via, date: at(7) },
    { subject: "My alias", from: "Carl <carl@example.net>", headers: { ...via, "Delivered-To": "team@example.org" }, date: at(8) },
    { subject: "Exchange rule", from: "Carl <carl@example.net>", headers: { ...via, "Auto-Submitted": "auto-generated", "X-MS-Exchange-Generated-Message-Source": "Mailbox Rules Agent" }, date: at(9) },
  ]);
  const ics = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "METHOD:REQUEST", "BEGIN:VEVENT", "UID:details-1@test", "SEQUENCE:0", "DTSTAMP:20261120T090000Z",
    "DTSTART;TZID=America/New_York:20261210T100000", "DURATION:PT45M", "SUMMARY:Details", "ORGANIZER;CN=Olivia:mailto:olivia@example.org",
    "ATTENDEE;CN=Olivia;PARTSTAT=ACCEPTED:mailto:Olivia@example.org", "ATTENDEE;CN=Per;PARTSTAT=DECLINED:mailto:per@example.org", `ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:${U}`,
    "END:VEVENT", "END:VCALENDAR", ""].join("\r\n");
  const raw = await new MailComposer({ from: "Olivia <olivia@example.org>", to: U, subject: "Invite: Details", text: "See the invitation.", date: at(10), icalEvent: { method: "REQUEST", content: ics } }).compile().build();
  await imap(U, (c) => c.append("INBOX", raw, []));
  acct = await addAccount(U);
  inbox = await acct.folder("INBOX");
  await syncFolder(inbox.id);
});
afterAll(async () => { if (acct) await api(`/accounts/${acct.id}`, { method: "DELETE" }); });

describe("who mail went to", () => {
  it("is on list rows, To first, at most five and the rest counted", async () => {
    const sent = await acct.folder("Sent");
    await syncFolder(sent.id);
    for (const q of ["&threads=0", "&threads=1"]) {
      const rows = Object.fromEntries((await messages(sent.id, q)).map((m) => [m.subject, m]));
      expect(rows["To two"].toList).toEqual([{ name: "Anna Berg", address: "anna@example.org" }, { name: "", address: "bo@example.org" }]);
      expect(rows["To two"].toMore).toBeUndefined();
      expect(rows["To many"].toList.map((r: any) => r.address)).toEqual(["p1@example.org", "p2@example.org", "p3@example.org", "p4@example.org", "p5@example.org"]);
      expect(rows["To many"].toMore).toBe(2);
    }
    const found = (await api<any>(`/accounts/${acct.id}/search?q=${encodeURIComponent("subject:many")}`)).items;
    expect(found[0].toMore).toBe(2);
  });
});

describe("who a message was forwarded from", () => {
  it("comes from the headers the forwarding server wrote", async () => {
    expect((await open("Redirected")).forwardedFrom).toBe("team@example.org");
    expect((await open("By rule")).forwardedFrom).toBe("boss@example.org");
    expect((await open("Gmail")).forwardedFrom).toBe("old@example.org");
  });
  it("is not said of mailing lists, your own addresses or the sender", async () => {
    for (const s of ["A list", "My own rule", "Its own sender", "My alias"]) expect((await open(s)).forwardedFrom, s).toBeUndefined();
  });
  it("does not make mail an Exchange rule forwarded a notification", async () => {
    const people = (await messages(inbox.id, "&threads=0&category=notifications")).map((m) => m.subject);
    expect(people).not.toContain("Exchange rule");
  });
});

describe("an invitation in the reader", () => {
  it("names everyone once with their answers, and when it is as moments", async () => {
    const item = (await messages(inbox.id, "&threads=0")).find((m) => m.subject === "Invite: Details");
    const inv = await api<any>(`/messages/${item.id}/invite`);
    expect(inv.invited).toEqual([
      { email: "olivia@example.org", name: "Olivia", answer: "", organizer: true },
      { email: "per@example.org", name: "Per", answer: "declined", organizer: false },
      { email: U, name: "", answer: "needs-action", organizer: false },
    ]);
    expect(new Date(inv.startAt).toISOString()).toBe("2026-12-10T15:00:00.000Z");
    expect(inv.endAt - inv.startAt).toBe(45 * 60_000);
    expect(inv.newer).toBe(false);
  });
});

/** A server that keeps your own folders under a prefix: a proxy in front of the test server changes its NAMESPACE answer. */
describe("folders under a prefix", () => {
  let proxy: net.Server;
  let server: Awaited<ReturnType<typeof startApi>>;
  let id = "";
  const call = async (path: string, method = "GET", body?: unknown) => {
    const r = await fetch(`${server.url}/api${path}`, { method, headers: body !== undefined ? { "content-type": "application/json" } : undefined, body: body !== undefined ? JSON.stringify(body) : undefined });
    const t = await r.text();
    return t ? JSON.parse(t) : undefined;
  };
  beforeAll(async () => {
    await resetMailbox(PREFIXED);
    for (const b of ["Mine", "Mine/Projects", "Mine/Projects/Old"]) await createMailbox(PREFIXED, b);
    proxy = net.createServer((client) => {
      const upstream = net.connect(IMAP_PORT, IMAP_HOST);
      client.on("data", (d) => upstream.write(d));
      upstream.on("data", (d) => {
        const s = d.toString("latin1");
        client.write(s.includes("* NAMESPACE ") ? Buffer.from(s.replace(/\* NAMESPACE \(\(""/, '* NAMESPACE (("Mine/"'), "latin1") : d);
      });
      const end = () => { client.destroy(); upstream.destroy(); };
      client.on("error", end); upstream.on("error", end); client.on("close", end); upstream.on("close", end);
    });
    await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", () => r()));
    server = await startApi(4262, {}, "ncmail_prefix");
    const srv = (port: number) => ({ host: IMAP_HOST, port, security: "none", username: PREFIXED, password: TEST_PASSWORD });
    id = (await call("/accounts", "POST", { name: "Prefixed", email: PREFIXED, imap: srv((proxy.address() as net.AddressInfo).port), smtp: srv(SMTP_PORT) })).id;
  }, 90_000);
  afterAll(async () => { if (id) await call(`/accounts/${id}`, "DELETE"); await server?.stop(); proxy?.close(); });

  const folders = async (): Promise<any[]> => {
    for (let i = 0; i < 80; i++) {
      const l: any[] = await call(`/accounts/${id}/folders`);
      if (l.length && !l.some((f) => f.syncing)) return l;
      await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error("the folders did not sync");
  };

  it("say which prefix they are under; the Inbox and folders outside it do not", async () => {
    const by = Object.fromEntries((await folders()).map((f) => [f.path, f.prefix]));
    expect(by["Mine/Projects"]).toBe("Mine/");
    expect(by["Mine/Projects/Old"]).toBe("Mine/");
    expect(by["INBOX"]).toBeUndefined();
    expect(by["Mine"]).toBeUndefined();
    const one = (await folders()).find((f) => f.path === "Mine/Projects");
    expect((await call(`/folders/${one.id}`)).prefix).toBe("Mine/");
  });
  it("move to the top level, which is under the prefix, and back", async () => {
    const list = await folders();
    const old = list.find((f) => f.path === "Mine/Projects/Old"), projects = list.find((f) => f.path === "Mine/Projects");
    expect((await call(`/folders/${old.id}`, "PATCH", { parentId: null })).path).toBe("Mine/Old");
    expect((await call(`/folders/${old.id}`, "PATCH", { parentId: projects.id })).path).toBe("Mine/Projects/Old");
  });
});
