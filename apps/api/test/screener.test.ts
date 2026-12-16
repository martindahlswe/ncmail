import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { IMAP_HOST, TEST_PASSWORD, user } from "./env.ts";
import { addAccount, api, apiRaw, deliver, messages, resetMailbox, syncFolder, waitFor, type Acct, type Msg } from "./helpers.ts";
import { withSieve, type SieveConn } from "../src/sieve/managesieve.ts";
import { SCRIPT_NAME, readConfig } from "../src/sieve/script.ts";

/**
 * The split inbox and the Screener. Every test file shares one owner on the shared server, so the senders here are this
 * file's own, and the split inbox is switched off again at the end.
 */
const U = user(50);
const STRANGER = "stranger@first-scr.test", NEWS = "news@shop-scr.test", NOTE = "noreply@shop-scr.test", FRIEND = "friend@known-scr.test";
const SPAM = "spam@junk-scr.test", VIP = "boss@vip-scr.test";
const direct: SieveConn = { host: IMAP_HOST, port: 14190, security: "none", username: U, password: TEST_PASSWORD };
let acct: Acct;
let inbox: any, junk: any;
const day = (n: number) => new Date(Date.UTC(2026, 5, 1 + n, 9));
const tab = async (category: string) => (await messages(inbox.id, `&threads=0&category=${category}`)).map((m) => m.subject).sort();
const screener = () => api(`/screener?accountId=${acct.id}`);
const script = () => withSieve(direct, async (s) => ((await s.list()).some((x) => x.name === SCRIPT_NAME) ? s.get(SCRIPT_NAME) : null));

beforeAll(async () => {
  await resetMailbox(U);
  await withSieve(direct, async (s) => { await s.setActive(""); for (const x of await s.list()) await s.delete(x.name); });
  const m = (o: Msg): Msg => ({ to: U, ...o });
  await deliver(U, "Sent", m({ subject: "Hi friend", from: `Me <${U}>`, to: `Friend <${FRIEND}>`, messageId: "<hi1@example.test>", date: day(0), seen: true }));
  await deliver(U, "INBOX", [
    m({ subject: "Hello there", from: `Stranger <${STRANGER}>`, date: day(1) }),
    m({ subject: "Hello again", from: `Stranger <${STRANGER.toUpperCase()}>`, date: day(2) }),
    m({ subject: "Weekly news", from: `Shop <${NEWS}>`, date: day(3), headers: { "List-Unsubscribe": "<https://shop-scr.test/u?id=1>", "List-Id": "Shop news <news.shop-scr.test>" } }),
    m({ subject: "Your receipt", from: `Shop <${NOTE}>`, date: day(4) }),
    m({ subject: "Re: Hi friend", from: `Friend <${FRIEND}>`, inReplyTo: "<hi1@example.test>", references: ["<hi1@example.test>"], date: day(5) }),
    m({ subject: "Buy now", from: `Spam <${SPAM}>`, date: day(6) }),
    m({ subject: "Buy more", from: `Spam <${SPAM}>`, date: day(7), seen: true }),
    m({ subject: "Boss's list", from: `Boss <${VIP}>`, date: day(8), headers: { "List-Id": "Board <board.vip-scr.test>" } }),
    // your own mail on a list is from a person (you), whatever its headers say
    m({ subject: "My own post", from: `Me <${U}>`, date: day(9), headers: { "List-Id": "Board <board.vip-scr.test>" } }),
  ]);
  acct = await addAccount(U);
  [inbox, junk] = [await acct.folder("INBOX"), await acct.folder("Junk")];
  for (const f of [await acct.folder("Sent"), inbox, junk]) await syncFolder(f.id);
  await api(`/accounts/${acct.id}/sieve/connection`, { method: "PUT", body: { host: "", port: 14190, security: "none", useImapLogin: true } });
  await api("/vips", { body: { addresses: [VIP], name: "Boss" } });
});
afterAll(async () => {
  await api("/screener", { method: "PATCH", body: { splitInbox: false } }).catch(() => {});
  for (const a of [STRANGER, NEWS, SPAM, FRIEND]) await api(`/screener/${encodeURIComponent(a)}`, { method: "DELETE" }).catch(() => {});
  await api(`/vips/${encodeURIComponent(VIP)}`, { method: "DELETE" }).catch(() => {});
  if (acct) await api(`/accounts/${acct.id}`, { method: "DELETE" });
});

describe("the split inbox", () => {
  it("is off until switched on, and then counts each tab", async () => {
    await api("/screener", { method: "PATCH", body: { splitInbox: false } });
    expect(await screener()).toEqual({ splitInbox: false, counts: { important: 0, newsletters: 0, notifications: 0, screener: 0 }, senders: [] });
    expect((await apiRaw("/screener", { method: "PATCH", body: {} })).status).toBe(400);
    expect((await api("/screener", { method: "PATCH", body: { splitInbox: true } })).splitInbox).toBe(true);
    const v = await screener();
    // unread in each tab; senders waiting in the Screener
    expect(v.counts).toEqual({ important: 3, newsletters: 1, notifications: 1, screener: 2 });
    expect(v.senders.map((s: any) => s.address)).toEqual([SPAM, STRANGER]);
    expect(v.senders[1]).toMatchObject({ address: STRANGER, name: "Stranger", subject: "Hello again", count: 2, unread: 2, accountId: acct.id, folderId: inbox.id });
    expect(v.senders[0]).toMatchObject({ count: 2, unread: 1 });
  });

  it("lists each tab: people you know, newsletters, notifications and the Screener; a VIP is always Important", async () => {
    expect(await tab("important")).toEqual(["Boss's list", "My own post", "Re: Hi friend"]);
    expect(await tab("newsletters")).toEqual(["Weekly news"]);
    expect(await tab("notifications")).toEqual(["Your receipt"]);
    expect(await tab("screener")).toEqual(["Buy more", "Buy now", "Hello again", "Hello there"]);
    // without a tab, the whole Inbox
    expect((await messages(inbox.id, "&threads=0")).length).toBe(9);
    // a newsletter row says whether it offers a way to unsubscribe
    const [news] = await messages(inbox.id, "&threads=0&category=newsletters");
    expect(news.canUnsubscribe).toBe(true);
    expect((await messages(inbox.id, "&threads=0&category=notifications"))[0].canUnsubscribe).toBeUndefined();
  });
});

describe("the Screener's decisions", () => {
  it("Yes lets a sender into Important, and can be undone", async () => {
    const d = await api("/screener", { body: { address: ` ${STRANGER.toUpperCase()} `, decision: "yes" } });
    expect(d).toEqual({ address: STRANGER, decision: "yes", moved: 0, undo: [] });
    expect(await tab("important")).toContain("Hello there");
    expect((await screener()).senders.map((s: any) => s.address)).toEqual([SPAM]);
    expect(await api(`/screener/${encodeURIComponent(STRANGER)}`, { method: "DELETE" })).toEqual({ address: STRANGER, removed: true });
    expect(await api(`/screener/${encodeURIComponent(STRANGER)}`, { method: "DELETE" })).toEqual({ address: STRANGER, removed: false });
    expect(await tab("screener")).toContain("Hello there");
  });

  it("Newsletter files a sender's mail as a newsletter from then on", async () => {
    await api("/screener", { body: { address: STRANGER, decision: "newsletter" } });
    expect(await tab("newsletters")).toEqual(["Hello again", "Hello there", "Weekly news"]);
    expect(await api("/screener/decisions")).toEqual(expect.arrayContaining([expect.objectContaining({ address: STRANGER, decision: "newsletter" })]));
    await api(`/screener/${encodeURIComponent(STRANGER)}`, { method: "DELETE" });
  });

  it("refuses what is not a decision about an address, and No for someone you know", async () => {
    expect((await apiRaw("/screener", { body: { address: "nobody", decision: "yes" } })).status).toBe(400);
    expect((await apiRaw("/screener", { body: { address: STRANGER, decision: "maybe" } })).status).toBe(400);
    for (const who of [FRIEND, VIP, U]) {
      const r = await apiRaw("/screener", { body: { address: who, decision: "no" } });
      expect(r.status, who).toBe(409);
      expect(r.data.error).toMatch(/You know this sender/);
    }
    // Yes and Newsletter are harmless for them
    expect((await api("/screener", { body: { address: FRIEND, decision: "newsletter" } })).decision).toBe("newsletter");
    await api(`/screener/${encodeURIComponent(FRIEND)}`, { method: "DELETE" });
  });

  it("No sends their mail to Junk, now by a move and later by a filter on the server or the sync; Undo brings it all back", async () => {
    const d = await api("/screener", { body: { address: SPAM, decision: "no" } });
    expect(d).toMatchObject({ address: SPAM, decision: "no", moved: 2 });
    // a slow mail server leaves the filter change "pending" after the answer's wait; it is added all the same
    expect(["added", "pending"]).toContain(d.filter);
    expect(d.undo).toHaveLength(1);
    expect(await tab("screener")).toEqual(["Hello again", "Hello there"]);
    // the mail server's filters now file their new mail into Junk: a rule that tests exactly that sender
    const text = await waitFor(async () => { const t = await script(); return t?.includes(`"${SPAM}"`) ? t : null; });
    expect(text).toContain(`if address :is :all "from" "${SPAM}" {`);
    expect(readConfig(text)!.rules[0]).toMatchObject({ name: `Screener: ${SPAM}`, actions: [{ type: "move", value: junk.path }, { type: "stop" }] });
    await syncFolder(junk.id);
    expect((await messages(junk.id, "&threads=0")).map((m) => m.subject).sort()).toEqual(["Buy more", "Buy now"]);

    // mail that reaches the Inbox anyway (put there without the filter) is moved by the sync
    await deliver(U, "INBOX", { to: U, subject: "Buy again", from: `Spam <${SPAM}>` });
    await syncFolder(inbox.id);
    await waitFor(async () => { await syncFolder(junk.id); return (await messages(junk.id, "&threads=0")).some((m) => m.subject === "Buy again"); }, { what: "new mail of a refused sender to go to Junk" });
    expect((await messages(inbox.id, "&threads=0")).some((m) => m.subject === "Buy again")).toBe(false);

    // Undo: the decision is forgotten, the rule goes, and the move goes back
    expect((await api(`/screener/${encodeURIComponent(SPAM)}`, { method: "DELETE" })).removed).toBe(true);
    await waitFor(async () => !(await script())?.includes(SPAM), { what: "the rule to go" });
    expect((await api(`/undo/${d.undo[0]}`, { method: "POST" })).restored).toBe(2);
    await waitFor(async () => { await syncFolder(inbox.id); return (await tab("screener")).includes("Buy now"); }, { what: "the moved mail to come back" });
    expect((await screener()).senders.map((s: any) => s.address)).toContain(SPAM);
  });

  it("a No is forgotten when its sender becomes a VIP", async () => {
    await api("/screener", { body: { address: SPAM, decision: "no" } });
    await api("/vips", { body: { addresses: [SPAM] } });
    await waitFor(async () => !(await api<any[]>("/screener/decisions")).some((d) => d.address === SPAM), { what: "the No to be forgotten" });
    await waitFor(async () => !(await script())?.includes(SPAM), { what: "its filter rule to go" });
    await api(`/vips/${encodeURIComponent(SPAM)}`, { method: "DELETE" });
  });
});
