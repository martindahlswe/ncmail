import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { IMAP_HOST, IMAP_PORT, SMTP_PORT, TEST_PASSWORD, user } from "./env.ts";
import { createMailbox, deliver, resetMailbox, waitFor, type Msg } from "./helpers.ts";
import { startApi } from "./server.ts";
import { testNextcloud } from "./handoff.ts";

/**
 * The rules for which new mail becomes a Nextcloud notification: per account, per folder, the split inbox and quiet hours.
 * Checked where the Nextcloud app's background job is told about new mail (/api/internal/notifications).
 */
const U = user(52);
const VIP = "boss@vip-nr.test", FRIEND = "friend@known-nr.test", STRANGER = "someone@new-nr.test";
let api: { url: string; stop: () => Promise<void> };
const ncs = testNextcloud();

const call = async (path: string, o: { method?: string; body?: unknown; cookie?: string } = {}) => {
  const r = await fetch(`${api.url}/api${path}`, {
    method: o.method ?? (o.body !== undefined ? "POST" : "GET"),
    headers: { ...(o.body !== undefined ? { "content-type": "application/json" } : {}), ...(o.cookie ? { cookie: o.cookie } : {}) },
    body: o.body !== undefined ? JSON.stringify(o.body) : undefined,
  });
  const text = await r.text();
  return { status: r.status, data: text ? JSON.parse(text) : undefined, setCookie: r.headers.get("set-cookie") ?? "" };
};
const login = async (u: string) => (await call("/auth/handoff", { body: { token: ncs.token(u) } })).setCookie.split(";")[0]!;
const poll = async (): Promise<{ new: any[]; done: any[] }> => {
  const s = ncs.signed("POST", "/api/internal/notifications", {}, new URL(api.url).host);
  const r = await fetch(`${api.url}/api/internal/notifications`, { method: "POST", headers: s.headers, body: s.body });
  expect(r.status).toBe(200);
  return r.json();
};

let nora = "", acctId = "", inbox = "", invoices = "";
const rules = (body: unknown) => call("/notify-rules", { method: "PATCH", cookie: nora, body });
/** Syncs the folder and waits until that sync is done (new mail is recorded for notifications within it). */
const sync = async (folder: string) => {
  await call(`/folders/${folder}/sync`, { method: "POST", cookie: nora });
  await waitFor(async () => { const f = (await call(`/folders/${folder}`, { cookie: nora })).data; return f && !f.syncing && f.lastSyncedAt; }, { what: "the sync" });
};
const idOf = (folder: string, subject: string) =>
  waitFor(async () => (await call(`/folders/${folder}/messages?threads=0`, { cookie: nora })).data.items.find((m: any) => m.subject === subject)?.id, { what: subject });
/** Delivers the mail, syncs it in and polls: the subjects announced. */
const arrive = async (box: string, folder: string, msgs: Msg[]) => {
  await deliver(U, box, msgs.map((m) => ({ text: "x", to: U, ...m })));
  await sync(folder);
  for (const m of msgs) await idOf(folder, m.subject!);
  await sync(folder);
  return (await poll()).new.map((n) => n.subject).sort();
};

beforeAll(async () => {
  api = await startApi(4211, { NCMAIL_AUTH: "nextcloud", NEXTCLOUD_URL: "http://127.0.0.1:9", NCMAIL_HANDOFF_PUBLIC_KEY: ncs.publicKey }, "ncmail_notifyrules_test");
  await resetMailbox(U);
  await createMailbox(U, "Invoices").catch(() => {});
  await deliver(U, "INBOX", [
    { subject: "Before", text: "old", to: U },
    // a starred message from FRIEND: a sender you know (Important in the split inbox)
    { subject: "Old note from a friend", from: `Friend <${FRIEND}>`, to: U, text: "x", seen: true, flagged: true },
  ]);
  await deliver(U, "Invoices", { subject: "Old invoice", text: "old", to: U });
  nora = await login("nora");
  acctId = (await call("/accounts", { cookie: nora, body: {
    name: "Nora", email: U, imap: { host: IMAP_HOST, port: IMAP_PORT, security: "none", username: U, password: TEST_PASSWORD },
    smtp: { host: IMAP_HOST, port: SMTP_PORT, security: "none", username: U, password: TEST_PASSWORD } } })).data.id;
  await call(`/accounts/${acctId}/sync`, { method: "POST", cookie: nora });
  const folders = await waitFor(async () => { const l = (await call(`/accounts/${acctId}/folders`, { cookie: nora })).data; return l?.some((f: any) => f.path === "Invoices") && l; }, { what: "folders" });
  inbox = folders.find((f: any) => f.specialUse === "\\Inbox").id;
  invoices = folders.find((f: any) => f.path === "Invoices").id;
  await sync(inbox);
  await sync(invoices);
  await idOf(invoices, "Old invoice");
  await call("/vips", { cookie: nora, body: { addresses: [VIP], name: "Boss" } });
  expect((await poll()).new).toEqual([]);
}, 90_000);
afterAll(async () => { await call(`/accounts/${acctId}`, { method: "DELETE", cookie: nora }).catch(() => {}); await api?.stop(); });

describe("notification rules: settings", () => {
  it("start as every account's new mail, the Inbox only, and no quiet hours", async () => {
    const r = await call("/notify-rules", { cookie: nora });
    expect(r.data).toEqual({
      accounts: { [acctId]: "all" }, folders: {},
      quiet: { on: false, from: "18:00", to: "08:00", days: [0, 1, 2, 3, 4, 5, 6], allDay: [0, 6], vipsThrough: true, timeZone: "UTC" },
    });
  });

  it("change only what is sent, and refuse what is not a rule", async () => {
    const r = await rules({ quiet: { from: "22:30", days: [5, 1, 1], timeZone: "Europe/Stockholm" } });
    expect(r.data.quiet).toMatchObject({ on: false, from: "22:30", to: "08:00", days: [1, 5], timeZone: "Europe/Stockholm" });
    expect((await rules({ quiet: { from: "25:00" } })).status).toBe(400);
    expect((await rules({ quiet: { days: [7] } })).status).toBe(400);
    expect((await rules({ quiet: { timeZone: "Nowhere/Town" } })).status).toBe(400);
    expect((await rules({ accounts: { [acctId]: "some" } })).status).toBe(400);
    expect((await rules({ quiet: { on: true, loud: true } })).status).toBe(400);
    await rules({ quiet: { from: "18:00", days: [0, 1, 2, 3, 4, 5, 6], timeZone: "UTC" } });
  });

  it("are each person's own: someone else's account and folder are left alone", async () => {
    const other = await login("otto");
    const r = await call("/notify-rules", { method: "PATCH", cookie: other, body: { accounts: { [acctId]: "none" }, folders: { [invoices]: true } } });
    expect(r.status).toBe(200);
    expect(r.data).toMatchObject({ accounts: {}, folders: {} });
    expect((await call("/notify-rules", { cookie: nora })).data).toMatchObject({ accounts: { [acctId]: "all" }, folders: {} });
    expect((await call("/notify-rules", { cookie: "" })).status).toBe(401);
  });
});

describe("notification rules: which new mail notifies", () => {
  it("an account set to None announces nothing", async () => {
    await rules({ accounts: { [acctId]: "none" } });
    expect(await arrive("INBOX", inbox, [{ subject: "None 1", from: `Boss <${VIP}>` }, { subject: "None 2" }])).toEqual([]);
    await rules({ accounts: { [acctId]: "all" } });
  });

  it("an account set to Only from VIPs announces only its VIPs' mail", async () => {
    await rules({ accounts: { [acctId]: "vips" } });
    expect(await arrive("INBOX", inbox, [{ subject: "From the boss", from: `Boss <${VIP}>` }, { subject: "From someone", from: `Someone <${STRANGER}>` }]))
      .toEqual(["From the boss"]);
    await rules({ accounts: { [acctId]: "all" } });
  });

  it("a folder switched on announces mail filed there; an Inbox switched off does not", async () => {
    expect(await arrive("Invoices", invoices, [{ subject: "Invoice while off" }])).toEqual([]);
    const r = await rules({ folders: { [invoices]: true, [inbox]: false } });
    expect(r.data.folders).toEqual({ [invoices]: true, [inbox]: false });
    expect(await arrive("Invoices", invoices, [{ subject: "Invoice 2" }])).toEqual(["Invoice 2"]);
    expect(await arrive("INBOX", inbox, [{ subject: "Inbox while off" }])).toEqual([]);
    // back to the default
    expect((await rules({ folders: { [invoices]: null, [inbox]: null } })).data.folders).toEqual({});
  });

  it("takes an announcement back when its account stops notifying", async () => {
    expect(await arrive("INBOX", inbox, [{ subject: "Soon taken back" }])).toEqual(["Soon taken back"]);
    const id = await idOf(inbox, "Soon taken back");
    await rules({ accounts: { [acctId]: "none" } });
    expect((await poll()).done).toEqual([{ uid: "nora", id }]);
    await rules({ accounts: { [acctId]: "all" } });
  });

  it("quiet hours hold new mail back, and let VIPs through unless that is switched off", async () => {
    await rules({ quiet: { on: true, allDay: [0, 1, 2, 3, 4, 5, 6] } });
    expect(await arrive("INBOX", inbox, [{ subject: "Quiet 1", from: `Someone <${STRANGER}>` }, { subject: "Quiet VIP", from: `Boss <${VIP}>` }]))
      .toEqual(["Quiet VIP"]);
    await rules({ quiet: { vipsThrough: false } });
    expect(await arrive("INBOX", inbox, [{ subject: "Quiet 2" }, { subject: "Quiet VIP 2", from: `Boss <${VIP}>` }])).toEqual([]);
    // hours that are not now (no days at all) hold nothing back
    await rules({ quiet: { allDay: [], days: [] } });
    expect(await arrive("INBOX", inbox, [{ subject: "Not quiet" }])).toEqual(["Not quiet"]);
    await rules({ quiet: { on: false, vipsThrough: true, allDay: [0, 6], days: [0, 1, 2, 3, 4, 5, 6] } });
  });

  it("with the split inbox on, only Important mail in the Inbox notifies, and a VIP's always", async () => {
    expect((await call("/screener", { method: "PATCH", cookie: nora, body: { splitInbox: true } })).data.splitInbox).toBe(true);
    try {
      expect(await arrive("INBOX", inbox, [
        { subject: "From a friend", from: `Friend <${FRIEND}>` },
        { subject: "First time", from: `Someone <${STRANGER}>` },
        { subject: "Shop news", from: "Shop <news@shop-nr.test>", headers: { "List-Id": "News <news.shop-nr.test>", "List-Unsubscribe": "<https://shop-nr.test/u>" } },
        { subject: "Your receipt", from: "Shop <noreply@shop-nr.test>" },
        { subject: "Boss's list post", from: `Boss <${VIP}>`, headers: { "List-Id": "Board <board.vip-nr.test>" } },
      ])).toEqual(["Boss's list post", "From a friend"]);
    } finally {
      await call("/screener", { method: "PATCH", cookie: nora, body: { splitInbox: false } });
    }
  });
});
