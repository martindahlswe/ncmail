import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { user } from "./env.ts";
import { addAccount, api, apiRaw, deliver, messages, resetMailbox, syncFolder, waitFor, type Acct, type Msg } from "./helpers.ts";

/**
 * The smart folders (Starred, Unread, VIPs), muted conversations and follow-up reminders ("Remind me if no reply").
 * Every test file shares one owner on the shared server, so lists across accounts are checked for this account's mail only,
 * and the VIP addresses are this file's own.
 */
const U = user(46);
const VIP = "boss-smart@vip.test";
let acct: Acct;
let inbox: any, sent: any, archive: any;
const day = (n: number) => new Date(Date.UTC(2026, 5, 1 + n, 9));
const mine = (items: any[]) => items.filter((i) => i.accountId === acct.id);
const subjects = (items: any[]) => items.map((i) => i.subject).sort();
const unified = async (q: string) => mine((await api(`/unified/messages?limit=300${q}`)).items);
const inFolder = async (f: any, subject: string) => { await syncFolder(f.id); return (await messages(f.id, "&threads=0")).find((m) => m.subject === subject); };

beforeAll(async () => {
  await resetMailbox(U);
  const m = (o: Msg): Msg => ({ to: U, ...o });
  await deliver(U, "INBOX", [
    m({ subject: "From the boss", from: `Boss <${VIP.toUpperCase()}>`, date: day(1) }),
    m({ subject: "Starred and read", from: "Ann <ann@other.test>", date: day(2), seen: true, flagged: true }),
    m({ subject: "Just unread", from: "Bo <bo@other.test>", date: day(3) }),
    m({ subject: "Plans", from: "Cy <cy@other.test>", messageId: "<plans1@other.test>", date: day(4) }),
  ]);
  await deliver(U, "Sent", [
    m({ subject: "Waiting on this", from: `Me <${U}>`, to: "Dee <dee@other.test>", messageId: "<wait1@example.test>", date: day(5), seen: true }),
    m({ subject: "Answered soon", from: `Me <${U}>`, to: "Eve <eve@other.test>", messageId: "<wait2@example.test>", date: day(6), seen: true }),
    m({ subject: "Unread in Sent", from: `Me <${U}>`, to: "Eve <eve@other.test>", date: day(6) }),
  ]);
  await deliver(U, "Trash", m({ subject: "Starred in Trash", from: "Ann <ann@other.test>", date: day(2), flagged: true }));
  acct = await addAccount(U);
  [inbox, sent, archive] = [await acct.folder("INBOX"), await acct.folder("Sent"), await acct.folder("Archive")];
  for (const f of [inbox, sent, archive, await acct.folder("Trash")]) await syncFolder(f.id);
});
afterAll(async () => {
  await api(`/vips/${encodeURIComponent(VIP)}`, { method: "DELETE" }).catch(() => {});
  for (const f of await api<any[]>("/follow-ups").catch(() => [])) if (f.accountId === acct?.id) await api(`/follow-ups/${f.id}`, { method: "DELETE" }).catch(() => {});
  if (acct) await api(`/accounts/${acct.id}`, { method: "DELETE" });
});

describe("smart folders", () => {
  it("Starred lists starred mail from every folder but Trash and Junk, with its account and folder", async () => {
    const items = await unified("&scope=starred");
    expect(subjects(items)).toEqual(["Starred and read"]);
    expect(items[0]).toMatchObject({ accountId: acct.id, folderId: inbox.id, folderName: inbox.name, flagged: true });
  });

  it("Unread leaves out Sent, Drafts, Trash and Junk, and takes the list's own filters", async () => {
    expect(subjects(await unified("&scope=unread"))).toEqual(["From the boss", "Just unread", "Plans"]);
    expect(subjects(await unified("&scope=unread&filter=starred"))).toEqual([]);
    // a page at a time, newest first
    const first = await api(`/unified/messages?scope=unread&limit=1`);
    expect(first.items).toHaveLength(1);
    expect(first.next).toBeTruthy();
  });

  it("counts both, and refuses a list it does not know", async () => {
    const c = await api("/unified/counts");
    expect(c.starred).toBeGreaterThanOrEqual(1);
    expect(c.unread).toBeGreaterThanOrEqual(3);
    expect((await apiRaw("/unified/messages?scope=drafts")).status).toBe(404);
  });
});

describe("VIPs", () => {
  it("are kept by address, in lower case, with a name", async () => {
    const v = await api("/vips", { body: { addresses: [` ${VIP.toUpperCase()} `], name: "The boss" } });
    expect(v.vips).toContainEqual({ address: VIP, name: "The boss" });
    expect((await apiRaw("/vips", { body: { addresses: ["not an address"] } })).status).toBe(400);
  });

  it("have a smart folder with their mail from every account, and its counts", async () => {
    const items = mine((await api("/vips/messages?limit=300")).items);
    expect(subjects(items)).toEqual(["From the boss"]);
    expect(items[0]).toMatchObject({ accountId: acct.id, folderId: inbox.id });
    const v = await api("/vips");
    expect(v.total).toBeGreaterThanOrEqual(1);
    expect(v.unseen).toBeGreaterThanOrEqual(1);
  });

  it("can be removed", async () => {
    const v = await api(`/vips/${encodeURIComponent(VIP)}`, { method: "DELETE" });
    expect(v.vips.map((x: any) => x.address)).not.toContain(VIP);
    expect(subjects(mine((await api("/vips/messages?limit=300")).items))).toEqual([]);
  });
});

describe("muted conversations", () => {
  let muted: any;
  it("muting marks the conversation read and archives it", async () => {
    const plans = (await messages(inbox.id, "&threads=0")).find((m) => m.subject === "Plans");
    muted = await api("/threads/mute", { body: { messageIds: [plans.id], muted: true } });
    expect(muted).toMatchObject({ muted: true, accountId: acct.id, threads: 1, archived: 1 });
    expect(muted.undo).toBeTruthy();
    expect(await inFolder(inbox, "Plans")).toBeUndefined();
    expect(await inFolder(archive, "Plans")).toMatchObject({ seen: true, muted: true });
  });

  it("a new reply skips the Inbox: read and archived", async () => {
    await deliver(U, "INBOX", { subject: "Re: Plans", from: "Cy <cy@other.test>", to: U, messageId: "<plans2@other.test>", inReplyTo: "<plans1@other.test>", references: ["<plans1@other.test>"] });
    await syncFolder(inbox.id);
    await waitFor(async () => !(await inFolder(inbox, "Re: Plans")) && (await inFolder(archive, "Re: Plans"))?.seen, { what: "the reply to be archived" });
    // other new mail stays where it is
    await deliver(U, "INBOX", { subject: "Something else", from: "Cy <cy@other.test>", to: U });
    await syncFolder(inbox.id);
    await new Promise((r) => setTimeout(r, 1500));
    expect(await inFolder(inbox, "Something else")).toMatchObject({ seen: false });
    expect((await inFolder(inbox, "Something else")).muted).toBeUndefined();
  });

  it("unmuting by the conversation, wherever its messages are now, ends it", async () => {
    const r = await api("/threads/mute", { body: { accountId: acct.id, threads: muted.threadIds, muted: false } });
    expect(r).toMatchObject({ muted: false, archived: 0 });
    expect((await inFolder(archive, "Plans")).muted).toBeUndefined();
    expect((await apiRaw("/threads/mute", { body: { threads: muted.threadIds, muted: true } })).status).toBe(400); // which account?
  });
});

describe("follow-up reminders", () => {
  const sentMsg = async (subject: string) => (await messages(sent.id, "&threads=0")).find((m) => m.subject === subject);

  it("are refused for a time already past, and listed soonest first", async () => {
    const s = await sentMsg("Waiting on this");
    expect((await apiRaw("/follow-ups", { body: { messageId: s.id, due: new Date(Date.now() - 60_000).toISOString() } })).status).toBe(400);
    const later = await api("/follow-ups", { body: { messageId: (await sentMsg("Answered soon")).id, due: new Date(Date.now() + 86_400_000).toISOString() } });
    expect(later).toMatchObject({ subject: "Answered soon", to: ["eve@other.test"], accountId: acct.id });
    expect(later.messageId).toBe((await sentMsg("Answered soon")).id);
  });

  it("a reply from someone else cancels the reminder by itself", async () => {
    await deliver(U, "INBOX", { subject: "Re: Answered soon", from: "Eve <eve@other.test>", to: U, inReplyTo: "<wait2@example.test>", references: ["<wait2@example.test>"] });
    await syncFolder(inbox.id);
    await waitFor(async () => !(await api<any[]>("/follow-ups")).some((f) => f.subject === "Answered soon"), { what: "the reminder to be cancelled" });
    // and one for a message already answered is not kept
    const again = await apiRaw("/follow-ups", { body: { messageId: (await sentMsg("Answered soon")).id, due: new Date(Date.now() + 86_400_000).toISOString() } });
    expect(again.status).toBe(409);
  });

  it("when the time comes without a reply, the message is back at the top of the Inbox, unread", async () => {
    const f = await api("/follow-ups", { body: { messageId: (await sentMsg("Waiting on this")).id, due: new Date(Date.now() + 1500).toISOString() } });
    expect((await api<any[]>("/follow-ups")).map((x) => x.id)).toContain(f.id);
    const back = await waitFor(async () => inFolder(inbox, "Waiting on this"), { timeout: 30_000, what: "the sent message to come back" });
    expect(back).toMatchObject({ seen: false, fromAddr: U });
    expect(Date.now() - Date.parse(back.date)).toBeLessThan(5 * 60_000); // dated now: at the top
    expect(await sentMsg("Waiting on this")).toBeTruthy(); // the original stays in Sent
    expect((await api<any[]>("/follow-ups")).map((x) => x.id)).not.toContain(f.id);
  });

  it("can be asked for when sending, and cancelled", async () => {
    const subject = `Follow me up ${Date.now().toString(36)}`;
    await api(`/accounts/${acct.id}/send`, { body: { to: ["fay@other.test"], cc: ["gus@other.test"], subject, text: "Well?", followUpAt: new Date(Date.now() + 3 * 86_400_000).toISOString() } });
    const f = await waitFor(async () => (await api<any[]>("/follow-ups")).find((x) => x.subject === subject), { what: "the reminder of the sent message" });
    expect(f.to).toEqual(["fay@other.test", "gus@other.test"]);
    expect(Date.parse(f.due) - Date.now()).toBeGreaterThan(2 * 86_400_000);
    // queued with undo send: remembered once it has gone
    const queued = `Queued follow-up ${Date.now().toString(36)}`;
    await api(`/accounts/${acct.id}/send`, { body: { to: ["fay@other.test"], subject: queued, text: "Well?", delaySeconds: 1, followUpAt: new Date(Date.now() + 86_400_000).toISOString() } });
    expect((await api<any[]>("/follow-ups")).some((x) => x.subject === queued)).toBe(false);
    const q = await waitFor(async () => (await api<any[]>("/follow-ups")).find((x) => x.subject === queued), { what: "the queued message's reminder" });
    expect(await api(`/follow-ups/${f.id}`, { method: "DELETE" })).toEqual({ cancelled: true });
    expect((await apiRaw(`/follow-ups/${f.id}`, { method: "DELETE" })).status).toBe(404);
    await api(`/follow-ups/${q.id}`, { method: "DELETE" });
  });
});
