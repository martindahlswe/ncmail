import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { user } from "./env.ts";
import { addAccount, api, deliver, mailboxStatus, resetMailbox, syncFolder, type Acct } from "./helpers.ts";

/**
 * Bulk flag changes on many messages, on every path the app has: the folder's "Mark all as read" (scope folder), a
 * selection of every message (ids), conversation mode (threadIds) and the unified inbox. A big folder's "Mark all as read"
 * once failed with "Too many messages at once (limit 20000)", because it sent every message in the folder, read ones too.
 */
const U = user(5);
const N = 1000, UNREAD = 700;
let acct: Acct, inbox: any;
const bulk = (body: Record<string, unknown>) => api("/messages/bulk", { body });
/** Every row of a list, page by page as the app loads them. */
async function all(base: string) {
  const out: any[] = [];
  for (let cur: any = null; ;) {
    const r = await api(`${base}${base.includes("?") ? "&" : "?"}limit=300${cur ? `&cursor=${encodeURIComponent(JSON.stringify({ v: cur.v ?? cur.date, id: cur.id }))}` : ""}`);
    out.push(...r.items);
    if (!r.next) return out;
    cur = r.next;
  }
}
const unseen = async () => (await mailboxStatus(U, "INBOX")).unseen;
/** Back to 700 unread of 1000: the oldest 300 read. */
async function reset() {
  await bulk({ action: "unread", scope: "folder", folderId: inbox.id });
  const ids = (await all(`/folders/${inbox.id}/messages?sort=date_asc`)).slice(0, N - UNREAD).map((m) => m.id);
  await bulk({ action: "read", messageIds: ids, folderId: inbox.id });
  expect(await unseen()).toBe(UNREAD);
}

beforeAll(async () => {
  await resetMailbox(U);
  await deliver(U, "INBOX", Array.from({ length: N }, (_, i) => ({ subject: `Many ${i}`, messageId: `<many-${i}@t>`, seen: i < N - UNREAD, date: new Date(Date.UTC(2026, 5, 1, 8) + i * 60_000) })));
  acct = await addAccount(U);
  inbox = await acct.folder("INBOX");
  await syncFolder(inbox.id);
}, 180_000);
afterAll(async () => { if (acct) await api(`/accounts/${acct.id}`, { method: "DELETE" }); });

describe("marking many messages read", () => {
  it("marks a whole folder read, changing only the unread ones", async () => {
    expect(await unseen()).toBe(UNREAD);
    expect((await bulk({ action: "read", scope: "folder", folderId: inbox.id })).affected).toBe(UNREAD);
    expect(await unseen()).toBe(0);
    expect((await acct.folder("INBOX")).unseen).toBe(0);
    // and back: every message that is read
    expect((await bulk({ action: "unread", scope: "folder", folderId: inbox.id })).affected).toBe(N);
    expect(await unseen()).toBe(N);
  });

  it("marks every message of a selection read, in chunks the server takes", async () => {
    await reset();
    const ids = (await all(`/folders/${inbox.id}/messages`)).map((m) => m.id);
    expect(ids).toHaveLength(N);
    expect((await bulk({ action: "read", messageIds: ids, folderId: inbox.id })).affected).toBe(N);
    expect(await unseen()).toBe(0);
  });

  it("marks every conversation read", async () => {
    await reset();
    const threads = (await all(`/folders/${inbox.id}/messages?threads=1`)).map((c) => c.threadId);
    expect(threads.length).toBe(N);
    await bulk({ action: "read", threadIds: threads, folderId: inbox.id });
    expect(await unseen()).toBe(0);
  });

  it("marks everything in the unified inbox read", async () => {
    await reset();
    // other test files add their own accounts at the same time; the app sends each account's part on its own
    const ids = (await all("/unified/messages")).filter((m) => m.accountId === acct.id).map((m) => m.id);
    expect(ids.length).toBeGreaterThanOrEqual(N);
    await bulk({ action: "read", messageIds: ids });
    expect(await unseen()).toBe(0);
    expect((await acct.folder("INBOX")).unseen).toBe(0);
  });
});
