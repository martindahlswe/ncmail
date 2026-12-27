import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { IMAP_HOST, IMAP_PORT, TEST_PASSWORD, user } from "./env.ts";
import { dbQuery, startApi } from "./server.ts";
import { fakeSmtp, header } from "./fakeSmtp.ts";
import { makePgp } from "./secure-fixtures.ts";
import { deliver, imap, resetMailbox, waitFor } from "./helpers.ts";
import { setAcl } from "../src/acl.ts";

/**
 * Sending when things go wrong: refused recipients, a busy server, a connection that breaks, no copy in Sent. Two processes
 * share the database, so everything here also shows that a message is sent once however many of them look at the queue.
 */
const DB = "ncmail_sending";
const U = user(67), SHARED = user(68);
const SHARED_ADDRESS = "support@example.org";
let one: Awaited<ReturnType<typeof startApi>>, two: Awaited<ReturnType<typeof startApi>>;
let smtp: Awaited<ReturnType<typeof fakeSmtp>>;
let rcpt: (a: string) => string | undefined = () => undefined;
let message: () => string | undefined = () => undefined;
let account = "";
const events: any[] = [];
const stop = new AbortController();

const call = async (path: string, o: { method?: string; body?: unknown } = {}) => {
  const r = await fetch(`${one.url}/api${path}`, { method: o.method ?? (o.body !== undefined ? "POST" : "GET"), headers: o.body !== undefined ? { "content-type": "application/json" } : undefined, body: o.body !== undefined ? JSON.stringify(o.body) : undefined });
  const t = await r.text();
  return { status: r.status, data: t ? JSON.parse(t) : undefined };
};
const send = (body: Record<string, unknown>) => call(`/accounts/${account}/send`, { body: { to: ["friend@example.org"], text: "Hello", ...body } });
const outbox = async () => (await call("/outbox")).data as any[];
const row = (id: string, ok: (o: any) => boolean, what: string) => waitFor(async () => { const o = (await outbox()).find((x) => x.id === id); return o && ok(o) ? o : false; }, { what });
const taken = (subject: string) => smtp.taken.filter((t) => header(t.raw, "Subject") === subject);
const due = (id: string) => dbQuery(DB, "update outbox set send_at = now() where id = $1", [id]);
const folders = async () => (await call(`/accounts/${account}/folders`)).data as any[];
const inFolder = (path: string, u = U) => imap(u, async (c) => {
  const lock = await c.getMailboxLock(path);
  try {
    const out: string[] = [];
    if (c.mailbox && c.mailbox.exists) for await (const m of c.fetch("1:*", { envelope: true })) out.push(m.envelope?.subject ?? "");
    return out;
  } finally { lock.release(); }
});
const draft = async (subject: string) => (await call(`/accounts/${account}/drafts`, { body: { to: ["friend@example.org"], subject, text: "Hello" } })).data.uid as number;
const copyNote = (folder: string) => waitFor(async () => events.find((e) => e.type === "sentCopy" && e.folder === folder), { what: "the note about the copy" });

/** Collects a process's live events: they are told by the one that did the work, and either may send what is queued. */
function listen(api: { url: string }) {
  void (async () => {
    const res = await fetch(`${api.url}/api/events`, { signal: stop.signal });
    let buf = "";
    for await (const chunk of res.body as any) {
      buf += Buffer.from(chunk).toString();
      for (let i; (i = buf.indexOf("\n\n")) >= 0;) { const d = /^data: (.*)$/m.exec(buf.slice(0, i))?.[1]; buf = buf.slice(i + 2); if (d) try { events.push(JSON.parse(d)); } catch { /* a ping */ } }
    }
  })().catch(() => {});
}

beforeAll(async () => {
  smtp = await fakeSmtp({ rcpt: (a) => rcpt(a), message: () => message() });
  one = await startApi(4231, {}, DB);
  two = await startApi(4232, {}, DB);
  await resetMailbox(U); await resetMailbox(SHARED);
  // shared before anyone signs in: the test server lists a new share only in sessions opened after it
  await deliver(SHARED, "INBOX", Array.from({ length: 4 }, (_, i) => ({ subject: `Question ${i}`, from: "Asker <asker@example.org>", to: SHARED_ADDRESS, text: "?" })));
  await imap(SHARED, async (c) => { await setAcl(c, "INBOX", U, "lrs"); await setAcl(c, "Sent", U, "lrswi"); });
  const r = await call("/accounts", { body: { name: "Sending", email: U,
    imap: { host: IMAP_HOST, port: IMAP_PORT, security: "none", username: U, password: TEST_PASSWORD },
    smtp: { host: "127.0.0.1", port: smtp.port, security: "none", username: U, password: TEST_PASSWORD } } });
  expect(r.status).toBe(201);
  account = r.data.id;
  await call(`/accounts/${account}/sync`, { method: "POST" });
  await waitFor(async () => (await folders()).some((f) => f.specialUse === "\\Sent"), { what: "the folders" });
  listen(one); listen(two);
}, 120_000);
afterAll(async () => {
  stop.abort();
  if (account) await call(`/accounts/${account}`, { method: "DELETE" });
  await one?.stop(); await two?.stop();
  smtp?.close();
  await imap(SHARED, async (c) => { for (const p of ["INBOX", "Sent"]) await setAcl(c, p, U, "").catch(() => {}); });
});

describe("a message that fails to go", () => {
  it("goes to no one when a recipient is refused, and says who and that it was not sent", async () => {
    rcpt = (a) => (a === "gone@example.org" ? "550 5.1.1 User unknown" : undefined);
    const r = await send({ to: ["friend@example.org", "gone@example.org"], subject: "One refused" });
    rcpt = () => undefined;
    expect(r.status).toBe(502);
    expect(r.data.error).toBe("The server refused gone@example.org: no such address. Check the address, then send it again. The message was not sent.");
    expect(taken("One refused")).toEqual([]);
    expect(await inFolder("Sent")).not.toContain("One refused");
  });

  it("waits in the outbox while the server is busy, and is sent once by whichever process gets to it", async () => {
    rcpt = () => "451 4.7.1 Greylisted";
    const { outboxId } = (await send({ subject: "Greylisted", delaySeconds: 1 })).data;
    const waiting = await row(outboxId, (o) => o.retry === "later", "the first failed try");
    expect(waiting).toMatchObject({ status: "pending", attempts: 1, scheduled: false });
    expect(waiting.error).toContain("Greylisted");
    const wait = Date.parse(waiting.sendAt) - Date.now();
    expect(wait).toBeGreaterThan(45_000); expect(wait).toBeLessThan(61_000);
    await due(outboxId);
    const again = await row(outboxId, (o) => o.attempts === 2, "the second failed try");
    expect(Date.parse(again.sendAt) - Date.now()).toBeGreaterThan(100_000);
    rcpt = () => undefined;
    await due(outboxId);
    await waitFor(async () => !(await outbox()).some((o) => o.id === outboxId), { what: "the message to go" });
    await new Promise((r) => setTimeout(r, 2500)); // both processes have looked at the queue again
    expect(taken("Greylisted")).toHaveLength(1);
    // dated when it went
    expect(Math.abs(Date.parse(header(taken("Greylisted")[0]!.raw, "Date")!) - Date.now())).toBeLessThan(60_000);
  });

  it("is sent once when many are due at the same time and several processes look", async () => {
    const at = new Date(Date.now() + 3000).toISOString();
    const subjects = Array.from({ length: 8 }, (_, i) => `Many ${i}`);
    for (const subject of subjects) expect((await send({ subject, sendAt: at })).status).toBe(200);
    await waitFor(async () => subjects.every((s) => taken(s).length), { timeout: 40_000, what: "all of them" });
    await new Promise((r) => setTimeout(r, 1500));
    expect(subjects.map((s) => taken(s).length)).toEqual(subjects.map(() => 1));
  });

  it("survives a restart: what waits for its next try is still there", async () => {
    rcpt = () => "451 busy";
    const { outboxId } = (await send({ subject: "Across a restart", delaySeconds: 1 })).data;
    await row(outboxId, (o) => o.retry === "later", "the first failed try");
    await two.stop();
    two = await startApi(4232, {}, DB); listen(two);
    expect((await outbox()).find((o) => o.id === outboxId)).toMatchObject({ retry: "later", attempts: 1 });
    rcpt = () => undefined;
    await call(`/outbox/${outboxId}/send-now`, { method: "POST" });
    await waitFor(async () => taken("Across a restart").length === 1, { what: "it to be sent" });
  });

  it("gives up after a day, and Try again starts over", async () => {
    rcpt = () => "451 busy";
    const { outboxId } = (await send({ subject: "A day", delaySeconds: 1 })).data;
    await row(outboxId, (o) => o.retry === "later", "the first failed try");
    await dbQuery(DB, "update outbox set failing_since = now() - interval '24 hours', send_at = now() where id = $1", [outboxId]);
    const failed = await row(outboxId, (o) => o.status === "failed", "giving up");
    expect(failed.error).toMatch(/^NCMail tried for a day and gave up\. The last try failed: The outgoing mail server is busy/);
    expect(failed.retry).toBeNull();
    rcpt = () => undefined;
    expect((await call(`/outbox/${outboxId}/send-now`, { method: "POST" })).status).toBe(200);
    await waitFor(async () => taken("A day").length === 1, { what: "it to be sent" });
    expect((await call(`/outbox/${outboxId}/send-now`, { method: "POST" })).status).toBe(409); // gone already
  });

  it("is never tried again by itself when it may have been delivered", async () => {
    message = () => "hang up";
    const direct = await send({ subject: "In doubt, at once" });
    expect(direct.status).toBe(502);
    expect(direct.data.error).toContain("It may have been delivered: check Sent before sending it again.");
    expect(direct.data.error).not.toContain("was not sent");
    const { outboxId } = (await send({ subject: "In doubt", delaySeconds: 1 })).data;
    const failed = await row(outboxId, (o) => o.status === "failed", "the failure");
    message = () => undefined;
    expect(failed.error).toContain("It may have been delivered");
    const before = smtp.connections;
    await new Promise((r) => setTimeout(r, 2500));
    expect(smtp.connections).toBe(before);
    expect((await call(`/outbox/${outboxId}`, { method: "DELETE" })).status).toBe(204);
  });

  it("waits for the network, without counting the tries", async () => {
    await dbQuery(DB, "update accounts set smtp_host = 'smtp.no-such-host.invalid', imap_host = 'imap.no-such-host.invalid' where id = $1", [account]);
    try {
      const { outboxId } = (await send({ subject: "Offline", delaySeconds: 1 })).data;
      const w = await row(outboxId, (o) => o.retry === "offline", "waiting for the network");
      expect(w).toMatchObject({ status: "pending", attempts: 0, error: 'The outgoing mail server address "smtp.no-such-host.invalid" could not be found.' });
      expect(Date.parse(w.sendAt) - Date.now()).toBeLessThan(31_000);
      expect((await call(`/outbox/${outboxId}/cancel`, { method: "POST" })).data).toEqual({ cancelled: true });
    } finally { await dbQuery(DB, "update accounts set smtp_host = '127.0.0.1', imap_host = $2 where id = $1", [account, IMAP_HOST]); }
  });

  it("sends only the rest when a part of it went (encrypted mail with Bcc)", async () => {
    const asc = async (email: string, own = false) => { const k = await makePgp(email, "Key"); return { name: `${email}.asc`, contentBase64: Buffer.from(own ? k.privateArmored : k.publicArmored).toString("base64") }; };
    const keys = await call(`/accounts/${account}/keys/import`, { body: { files: [await asc(U, true), await asc("friend@example.org"), await asc("bcc1@example.org"), await asc("bcc2@example.org")] } });
    expect(keys.data.errors).toEqual([]);
    rcpt = (a) => (a === "bcc2@example.org" ? "451 busy" : undefined);
    const r = await send({ subject: "In parts", bcc: ["bcc1@example.org", "bcc2@example.org"], security: { sign: false, encrypt: true, protocol: "pgp" } });
    expect(r).toMatchObject({ status: 200, data: { ok: true, partly: true } });
    const rest = (await outbox()).find((o) => o.id === r.data.outboxId);
    expect(rest).toMatchObject({ status: "pending", retry: "later" });
    expect(rest.error).toContain("It went to some of the recipients, but not all. Trying again sends it only to the rest.");
    expect(taken("In parts").map((t) => t.to)).toEqual([["friend@example.org"], ["bcc1@example.org"]]);
    rcpt = () => undefined;
    await due(r.data.outboxId);
    await waitFor(async () => taken("In parts").length === 3, { what: "the rest" });
    expect(taken("In parts").map((t) => t.to)).toEqual([["friend@example.org"], ["bcc1@example.org"], ["bcc2@example.org"]]);
    await waitFor(async () => (await inFolder("Sent")).filter((s) => s === "In parts").length === 1, { what: "one copy in Sent" });
  });
});

describe("the copy of a sent message", () => {
  it("not saved is not a failed send: the draft stays as the copy, and the user is told", async () => {
    const uid = await draft("No copy");
    await dbQuery(DB, "update folders set path = 'Not there' where account_id = $1 and special_use = '\\Sent'", [account]);
    try {
      expect(await send({ subject: "No copy", draftUid: uid })).toEqual({ status: 200, data: { ok: true } });
      expect(taken("No copy")).toHaveLength(1);
      expect(await copyNote("Not there")).toMatchObject({ reason: "failed", saved: false, draftKept: true, error: expect.stringContaining("does not exist") });
      expect(await inFolder("Drafts")).toContain("No copy");
    } finally { await dbQuery(DB, "update folders set path = 'Sent' where account_id = $1 and special_use = '\\Sent'", [account]); }
    await call(`/accounts/${account}/drafts/${uid}`, { method: "DELETE" });
  });

  it("has nowhere to go without a Sent folder: that is said too, also for a queued message", async () => {
    const uid = await draft("No Sent folder");
    // kept that way by the database: a sync of the folder list in the meantime would put it back
    await dbQuery(DB, "create function no_sent() returns trigger language plpgsql as $$ begin if new.special_use = '\\Sent' then new.special_use := null; end if; return new; end $$");
    await dbQuery(DB, "create trigger no_sent before insert or update on folders for each row execute function no_sent()");
    await dbQuery(DB, "update folders set special_use = null where account_id = $1 and special_use = '\\Sent'", [account]);
    try {
      expect((await send({ subject: "No Sent folder", draftUid: uid, delaySeconds: 1 })).status).toBe(200);
      expect(await copyNote("")).toMatchObject({ reason: "none", saved: false, draftKept: true });
      expect(taken("No Sent folder")).toHaveLength(1);
      expect(await inFolder("Drafts")).toContain("No Sent folder");
    } finally {
      await dbQuery(DB, "drop trigger no_sent on folders"); await dbQuery(DB, "drop function no_sent()");
      await dbQuery(DB, "update folders set special_use = '\\Sent' where account_id = $1 and path = 'Sent'", [account]);
    }
  });

  it("removes the draft once there is a copy", async () => {
    const uid = await draft("With a copy");
    await send({ subject: "With a copy", draftUid: uid });
    expect(await inFolder("Sent")).toContain("With a copy");
    expect(await inFolder("Drafts")).not.toContain("With a copy");
  });
});

describe("sending from a shared mailbox", () => {
  const suggestions = async () => (await call(`/accounts/${account}/shared-senders`)).data as any[];
  const listed = (path: string, rights: RegExp) => waitFor(async () => { await call(`/accounts/${account}/sync`, { method: "POST" }); return (await folders()).find((f) => f.path === path && rights.test(f.rights ?? "")); }, { what: path, timeout: 60_000, interval: 300 });

  it("is offered once its address is clear, and keeps sent mail in its Sent", { timeout: 120_000 }, async () => {
    await listed("Shared/u68", /r/); await listed("Shared/u68/Sent", /i/);
    const [s] = await suggestions();
    expect(s).toEqual({ address: SHARED_ADDRESS, root: "Shared/u68", name: "u68", sentFolder: "Shared/u68/Sent" });
    // a folder that isn't there is refused
    expect((await call(`/accounts/${account}/identities`, { body: { name: "Support", email: SHARED_ADDRESS, sentFolder: "Nowhere" } })).status).toBe(400);
    const id = await call(`/accounts/${account}/identities`, { body: { name: "Support", email: SHARED_ADDRESS, sentFolder: s.sentFolder, sharedRoot: s.root } });
    expect(id).toMatchObject({ status: 201, data: { sentFolder: "Shared/u68/Sent" } });
    expect(await suggestions()).toEqual([]);

    await send({ subject: "Answer from support", identityId: id.data.id });
    expect(await inFolder("Sent", SHARED)).toContain("Answer from support");
    expect(await inFolder("Sent")).not.toContain("Answer from support");

    // the right to add mail there was taken away: the copy goes to your own Sent, and that is said
    await imap(SHARED, (c) => setAcl(c, "Sent", U, "lrs"));
    await waitFor(async () => {
      events.length = 0;
      await send({ subject: "Not allowed there", identityId: id.data.id });
      await new Promise((r) => setTimeout(r, 500)); // (the event comes a moment after the answer)
      return events.find((e) => e.type === "sentCopy" && e.reason === "rights");
    }, { what: "the changed rights to count", timeout: 60_000, interval: 1000 });
    expect(events.find((e) => e.type === "sentCopy")).toMatchObject({ folder: "Shared/u68/Sent", saved: true, draftKept: false });
    expect(await inFolder("Sent")).toContain("Not allowed there");
    await call(`/accounts/${account}/identities/${id.data.id}`, { method: "DELETE" });
    expect(await suggestions()).toEqual([]); // answered: not offered again
    await dbQuery(DB, "delete from shared_senders_answered");
    expect((await suggestions())[0]).toMatchObject({ address: SHARED_ADDRESS });
    await call(`/accounts/${account}/shared-senders/decline`, { body: { root: "Shared/u68" } });
    expect(await suggestions()).toEqual([]);
  });
});

describe("what a message may hold", () => {
  it("a subject of at most 998 characters, and names without line breaks, with an answer that says so", async () => {
    const long = await send({ subject: "x".repeat(999) });
    expect([long.status, long.data.error]).toEqual([400, "The subject can be at most 998 characters. Shorten it, then send again."]);
    const name = await call(`/accounts/${account}/identities`, { body: { name: "Bad\r\nBcc: x@y.test", email: "bad@example.test" } });
    expect([name.status, name.data.error]).toEqual([400, "The name can't contain line breaks or other control characters"]);
  });

  it("a draft another program saved reopens with recipients that can be sent to", async () => {
    const raw = `From: ${U}\r\nTo: "jane@example.org" <jane@example.org>, "'bo@example.org'" <bo@example.org>,\r\n "Doe, John" <john@example.org>\r\nSubject: Started elsewhere\r\nDate: Mon, 02 Nov 2026 09:00:00 +0000\r\nMessage-ID: <elsewhere@example.org>\r\n\r\nHello\r\n`;
    await imap(U, (c) => c.append("Drafts", Buffer.from(raw), ["\\Draft"]));
    const drafts = (await folders()).find((f) => f.specialUse === "\\Drafts");
    await call(`/folders/${drafts.id}/sync`, { method: "POST" });
    const m = await waitFor(async () => (await call(`/folders/${drafts.id}/messages?threads=0`)).data.items.find((x: any) => x.subject === "Started elsewhere"), { what: "the draft" });
    const d = (await call(`/messages/${m.id}/draft`)).data;
    expect(d.to).toBe('jane@example.org, bo@example.org, "Doe, John" <john@example.org>');
    expect((await send({ subject: d.subject, to: ["jane@example.org", "bo@example.org", '"Doe, John" <john@example.org>'] })).status).toBe(200);
    expect(taken("Started elsewhere")[0]!.to).toEqual(["jane@example.org", "bo@example.org", "john@example.org"]);
  });

  it("attaches a message with line ends mail can carry, and a strange type as a file", async () => {
    await send({ subject: "Parts", references: Array.from({ length: 40 }, (_, i) => `<r${i}@x.test>`), inReplyTo: "not an\r\nid", attachments: [
      { filename: `${"n".repeat(300)}.eml`, contentType: "message/rfc822", contentBase64: Buffer.from("Subject: inner\n\nText\n").toString("base64") },
      { filename: "odd.bin", contentType: "no type", contentBase64: Buffer.from("x").toString("base64") }] });
    const raw = taken("Parts")[0]!.raw;
    expect(raw).toContain("Subject: inner\r\n\r\nText\r\n");
    expect(raw).toMatch(/Content-Type: application\/octet-stream; name=odd\.bin/);
    expect(header(raw, "In-Reply-To")).toBeNull();
    expect(header(raw, "References")!.split(" ")).toEqual(["<r0@x.test>", ...Array.from({ length: 20 }, (_, i) => `<r${20 + i}@x.test>`)]);
  });
});
