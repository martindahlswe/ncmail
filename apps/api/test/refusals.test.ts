import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SMTP_PORT, TEST_PASSWORD, user } from "./env.ts";
import { dbQuery, startApi } from "./server.ts";
import { deliver, imap, resetMailbox, waitFor } from "./helpers.ts";
import { startRelay, without, type Relay } from "./imapproxy.ts";

/**
 * What a mail server refuses, renumbers or can't do: nothing is reported as done that wasn't, nothing acts on the wrong
 * message, and nobody else's deleted mail is removed. A relay in front of the test server plays those servers.
 */
const U = user(71);
let server: Awaited<ReturnType<typeof startApi>>;
let relay: Relay;
let id = "";
const DB = "ncmail_refusals";

const call = async (path: string, body?: unknown, method = body === undefined ? "GET" : "POST") => {
  const r = await fetch(`${server.url}/api${path}`, { method, ...(body !== undefined ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}) });
  const text = await r.text();
  return { status: r.status, data: text ? JSON.parse(text) : undefined };
};
const folder = async (path: string) => ((await call(`/accounts/${id}/folders`)).data as any[]).find((f) => f.path === path);
const list = async (path: string) => (await call(`/folders/${(await folder(path)).id}/messages?limit=100`)).data.items as any[];
const sync = async (path: string) => {
  const f = await folder(path);
  await call(`/folders/${f.id}/sync`, {});
  await waitFor(async () => !(await call(`/folders/${f.id}`)).data.syncing, { what: `${path} to sync` });
};
const uids = (box: string) => imap(U, async (c) => { const l = await c.getMailboxLock(box); try { return ((await c.search({ all: true }, { uid: true })) || []) as number[]; } finally { l.release(); } });
const subjects = (box: string) => imap(U, async (c) => { const l = await c.getMailboxLock(box); try { const out: string[] = []; if ((c.mailbox as any).exists) for await (const m of c.fetch("1:*", { envelope: true })) out.push(m.envelope!.subject!); return out; } finally { l.release(); } });

beforeAll(async () => {
  await resetMailbox(U);
  relay = await startRelay();
  server = await startApi(4271, { NCMAIL_SNOOZE_TICK_MS: "500", NCMAIL_INITIAL_SYNC_MONTHS: "0", NCMAIL_LOST_RETRY_MS: "400" }, DB);
  const srv = (port: number) => ({ host: "127.0.0.1", port, security: "none", username: U, password: TEST_PASSWORD });
  id = (await call("/accounts", { name: "Refusals", email: U, imap: srv(relay.port), smtp: srv(SMTP_PORT) })).data.id;
  await call(`/accounts/${id}/sync`, {});
  await waitFor(async () => (await folder("INBOX"))?.uidvalidity !== undefined || !!(await folder("INBOX")), { what: "the folders" });
}, 90_000);
afterAll(async () => { if (id) await call(`/accounts/${id}`, undefined, "DELETE"); await server?.stop(); await relay?.close(); await resetMailbox(U); });
/** A server that behaves, and connections that know it (a pooled one keeps the capabilities it was told). */
const play = (rules: Relay["rules"]) => { relay.rules = rules; relay.cut(); };
const syncFolders = () => call(`/accounts/${id}/sync`, {});
beforeEach(async () => { play({}); await resetMailbox(U); await syncFolders(); });
afterEach(() => play({}));

describe("a move, copy or delete the mail server refuses", () => {
  const no = (cmd: string) => (_l: string, rest: string) => (new RegExp(`^(UID )?${cmd} `, "i").test(rest) ? "NO [OVERQUOTA] Quota exceeded (mailbox for user is full)" : undefined);
  beforeEach(async () => { await deliver(U, "INBOX", { subject: "Stays" }); await sync("INBOX"); });

  it.each([
    ["a single move", "MOVE", async (m: any) => call(`/messages/${m.id}/move`, { folderId: (await folder("Archive")).id })],
    ["a delete to Trash", "MOVE", async (m: any) => call(`/messages/${m.id}`, undefined, "DELETE")],
    ["a bulk move", "MOVE", async (m: any) => call("/messages/bulk", { action: "move", messageIds: [m.id], targetFolderId: (await folder("Archive")).id })],
    ["a bulk copy", "COPY", async (m: any) => call("/messages/bulk", { action: "copy", messageIds: [m.id], targetFolderId: (await folder("Archive")).id })],
    ["a snooze", "MOVE", async (m: any) => call("/messages/bulk", { action: "snooze", messageIds: [m.id], until: new Date(Date.now() + 3600_000).toISOString() })],
  ])("%s says so, and the message stays", async (_name, cmd, act) => {
    const [m] = await list("INBOX");
    play({ command: no(cmd) });
    const r = await act(m);
    expect(r.status).toBe(502);
    expect(r.data.error).toMatch(/over its storage quota/);
    expect((await list("INBOX")).map((x) => x.subject)).toEqual(["Stays"]);
    expect(await subjects("INBOX")).toEqual(["Stays"]);
  });

  it("deleting for good (in Trash) says so too", async () => {
    await deliver(U, "Trash", { subject: "In Trash" }); await sync("Trash");
    const [m] = await list("Trash");
    play({ command: (_l, rest) => (/^UID (STORE|EXPUNGE)/i.test(rest) ? "NO [NOPERM] Permission denied" : undefined) });
    expect((await call(`/messages/${m.id}`, undefined, "DELETE")).status).toBe(502);
    expect((await call("/messages/bulk", { action: "delete", messageIds: [m.id] })).status).toBe(502);
    expect((await list("Trash")).map((x) => x.subject)).toEqual(["In Trash"]);
  });

  it("an Undo that is refused can be tried again", async () => {
    const [m] = await list("INBOX");
    const { data } = await call("/messages/bulk", { action: "move", messageIds: [m.id], targetFolderId: (await folder("Archive")).id });
    play({ command: no("MOVE") });
    expect((await call(`/undo/${data.undo}`, {})).status).toBe(502);
    play({});
    expect((await call(`/undo/${data.undo}`, {})).data).toEqual({ restored: 1 });
    expect(await subjects("INBOX")).toEqual(["Stays"]);
  });

  it("a snooze whose return is refused waits and is tried again", async () => {
    const [m] = await list("INBOX");
    await call("/messages/bulk", { action: "snooze", messageIds: [m.id], until: new Date(Date.now() + 3600_000).toISOString() });
    const [due] = await dbQuery(DB, "select id from snoozes");
    play({ command: no("MOVE") });
    await dbQuery(DB, "update snoozes set until = now() where id = $1", [due.id]);
    await waitFor(async () => relay.seen.some((x) => /^UID MOVE/.test(x)) && (await dbQuery(DB, "select 1 from snoozes where until > now()")).length === 1, { what: "the snooze to be put off" });
    play({});
    await dbQuery(DB, "update snoozes set until = now()");
    await waitFor(async () => (await subjects("INBOX")).includes("Stays"), { what: "the message to come back" });
    await waitFor(async () => !(await dbQuery(DB, "select 1 from snoozes")).length, { what: "the snooze to be done" });
  });
});

describe("a folder the mail server renumbered", () => {
  /** The server says another UIDVALIDITY than the one the messages were mirrored under. */
  const renumbered = { response: (l: string) => l.replace(/\[UIDVALIDITY \d+\]/, "[UIDVALIDITY 77]").replace(/UIDVALIDITY \d+(?=[ )])/, "UIDVALIDITY 77") };
  beforeEach(async () => { await deliver(U, "INBOX", { subject: "Stays" }); await sync("INBOX"); });

  it.each([
    ["marking as read", async (m: any) => call(`/messages/${m.id}`, { seen: true }, "PATCH")],
    ["marking many", async (m: any) => call("/messages/bulk", { action: "read", messageIds: [m.id] })],
    ["a move", async (m: any) => call(`/messages/${m.id}/move`, { folderId: (await folder("Archive")).id })],
    ["a delete", async (m: any) => call(`/messages/${m.id}`, undefined, "DELETE")],
    ["a bulk copy", async (m: any) => call("/messages/bulk", { action: "copy", messageIds: [m.id], targetFolderId: (await folder("Archive")).id })],
    ["a snooze", async (m: any) => call("/messages/bulk", { action: "snooze", messageIds: [m.id], until: new Date(Date.now() + 3600_000).toISOString() })],
  ])("%s changes nothing there, and says so", async (_n, act) => {
    const [m] = await list("INBOX");
    play(renumbered);
    relay.seen.length = 0;
    const r = await act(m);
    expect(r.status).toBe(409);
    expect(r.data.error).toMatch(/was renumbered on the mail server.*Nothing was changed/);
    expect(relay.seen.filter((x) => /^UID (STORE|MOVE|COPY|EXPUNGE)/i.test(x))).toEqual([]);
    // the folder is mirrored afresh, and then it works
    await waitFor(async () => { const [now] = await list("INBOX"); return now && now.id !== m.id; }, { what: "the folder to be mirrored again" });
    const [again] = await list("INBOX");
    expect((await call(`/messages/${again.id}`, { seen: true }, "PATCH")).status).toBe(200);
  });

  it("an Undo and a returning snooze leave it alone too", async () => {
    const [m] = await list("INBOX");
    const { data } = await call("/messages/bulk", { action: "move", messageIds: [m.id], targetFolderId: (await folder("Archive")).id });
    play(renumbered);
    expect((await call(`/undo/${data.undo}`, {})).status).toBe(409);
    expect(await subjects("Archive")).toEqual(["Stays"]);
    play({});
    await deliver(U, "INBOX", { subject: "Later" }); await sync("INBOX");
    const later = (await list("INBOX")).find((x) => x.subject === "Later");
    await call("/messages/bulk", { action: "snooze", messageIds: [later.id], until: new Date(Date.now() + 3600_000).toISOString() });
    play(renumbered);
    relay.seen.length = 0;
    await dbQuery(DB, "update snoozes set until = now()");
    await waitFor(async () => !(await dbQuery(DB, "select 1 from snoozes")).length, { what: "the snooze to be let go" });
    expect(relay.seen.filter((x) => /^UID MOVE/.test(x))).toEqual([]);
    expect(await subjects("Snoozed")).toEqual(["Later"]);
  });
});

describe("a mail server that can't remove single messages (no UIDPLUS)", () => {
  /** Another mail app marked "Theirs" as deleted and has not cleaned up yet. */
  const setUp = async (box: string, theirs: boolean) => {
    for (const subject of ["Mine", "Theirs"]) await deliver(U, box, { subject });
    if (theirs) await imap(U, async (c) => { const l = await c.getMailboxLock(box); try { await c.messageFlagsAdd("2", ["\\Deleted"]); } finally { l.release(); } });
    await sync(box);
    return (await list(box)).find((x) => x.subject === "Mine");
  };
  const deletedFlag = (box: string) => imap(U, async (c) => { const l = await c.getMailboxLock(box); try { return ((await c.search({ deleted: true }, { uid: true })) || []) as number[]; } finally { l.release(); } });

  it("deleting for good leaves another app's deleted messages in place", async () => {
    const m = await setUp("Trash", true);
    play({ response: without("UIDPLUS") });
    expect((await call(`/messages/${m.id}`, undefined, "DELETE")).status).toBe(200);
    expect(relay.seen.some((x) => /^(UID )?EXPUNGE/i.test(x))).toBe(false);
    expect((await subjects("Trash")).sort()).toEqual(["Mine", "Theirs"]);
    expect(await deletedFlag("Trash")).toEqual(await uids("Trash")); // both wait for the clean-up
  });
  it("and so does a move on a server without MOVE", async () => {
    const m = await setUp("INBOX", true);
    play({ response: without("UIDPLUS", "MOVE") });
    expect((await call(`/messages/${m.id}/move`, { folderId: (await folder("Archive")).id })).status).toBe(200);
    expect(await subjects("Archive")).toEqual(["Mine"]);
    expect((await subjects("INBOX")).sort()).toEqual(["Mine", "Theirs"]);
  });
  it("with nobody else's marked, the message is really gone", async () => {
    const m = await setUp("Trash", false);
    play({ response: without("UIDPLUS") });
    relay.seen.length = 0;
    expect((await call(`/messages/${m.id}`, undefined, "DELETE")).status).toBe(200);
    expect(relay.seen).toContain("EXPUNGE");
    expect(await subjects("Trash")).toEqual(["Theirs"]);
  });
});

describe("a mail server that leaves out UIDVALIDITY or UIDNEXT", () => {
  const strip = (l: string) => l.replace(/^\* OK \[UIDVALIDITY \d+\].*$/, "* OK Nothing").replace(/^\* OK \[UIDNEXT \d+\].*$/, "* OK Nothing").replace(/ ?UID(VALIDITY|NEXT) \d+(?=[ )])/g, "");
  it.each([["neither", strip], ["a UIDVALIDITY of 0", (l: string) => l.replace(/UIDVALIDITY \d+/, "UIDVALIDITY 0")]])("gives %s: new, changed and deleted mail is followed", async (_n, response) => {
    play({ response });
    await deliver(U, "INBOX", { subject: "One" }); await sync("INBOX");
    expect((await list("INBOX")).map((x) => x.subject)).toEqual(["One"]);
    const [one] = await list("INBOX");
    await deliver(U, "INBOX", { subject: "Two" }); await sync("INBOX");
    expect((await list("INBOX")).map((x) => x.subject).sort()).toEqual(["One", "Two"]);
    expect((await list("INBOX")).find((x) => x.subject === "One").id).toBe(one.id); // kept, not mirrored again each time
    expect((await call(`/messages/${one.id}`, { seen: true }, "PATCH")).status).toBe(200);
    await imap(U, async (c) => { const l = await c.getMailboxLock("INBOX"); try { await c.messageDelete("1"); } finally { l.release(); } });
    await sync("INBOX");
    expect((await list("INBOX")).map((x) => x.subject)).toEqual(["Two"]);
  });
  it("and other messages under the known numbers are noticed", async () => {
    play({ response: strip });
    await deliver(U, "INBOX", { subject: "One" }); await sync("INBOX");
    const [one] = await list("INBOX");
    // the mirror's row now stands for another message than the server's UID 1
    await dbQuery(DB, "update messages set message_id = '<another@example.test>' where id = $1", [one.id]);
    const r = await call(`/messages/${one.id}`, { seen: true }, "PATCH");
    expect(r.status).toBe(409);
    await waitFor(async () => { const [now] = await list("INBOX"); return now && now.id !== one.id; }, { what: "the folder to be mirrored again" });
  });
});
