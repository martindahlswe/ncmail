import { ImapFlow } from "imapflow";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { IMAP_HOST, SMTP_PORT, TEST_PASSWORD, user } from "./env.ts";
import { dbQuery, startApi } from "./server.ts";
import { buildRaw, waitFor } from "./helpers.ts";
import { startRelay, without, type Relay } from "./imapproxy.ts";

/**
 * A mail server whose folders sit under "INBOX." with dots between the parts (testing/dovecot-prefix.conf), with other people's folders
 * and public ones beside them, the latter under a name that IMAP writes in modified UTF-7.
 */
const PREFIX_PORT = 11144, DB = "ncmail_prefix";
const OWNER = user(73), OTHER = user(74);
let server: Awaited<ReturnType<typeof startApi>>;
let relay: Relay;
const ids: Record<string, string> = {};

const call = async (path: string, body?: unknown, method = body === undefined ? "GET" : "POST") => {
  const r = await fetch(`${server.url}/api${path}`, { method, ...(body !== undefined ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}) });
  const text = await r.text();
  return { status: r.status, data: text ? JSON.parse(text) : undefined };
};
/** Another mail app; paths are whole ("INBOX.Team"), so commands imapflow would put its prefix before are sent as they are. */
async function direct<T>(u: string, fn: (c: ImapFlow) => Promise<T>): Promise<T> {
  const c = new ImapFlow({ host: IMAP_HOST, port: PREFIX_PORT, secure: false, doSTARTTLS: false, auth: { user: u, pass: TEST_PASSWORD }, logger: false });
  c.on("error", () => {});
  await c.connect();
  (c as any).namespace = { ...(c as any).namespace, prefix: "" };
  try { return await fn(c); } finally { await c.logout().catch(() => {}); }
}
const deliver = (u: string, box: string, subject: string) => direct(u, async (c) => { await c.append(box, await buildRaw({ subject }, u)); });
const subjects = (u: string, box: string) => direct(u, async (c) => { const l = await c.getMailboxLock(box); try { const out: string[] = []; if ((c.mailbox as any).exists) for await (const m of c.fetch("1:*", { envelope: true })) out.push(m.envelope!.subject!); return out; } finally { l.release(); } });
const reset = (u: string) => direct(u, async (c) => {
  for (const b of (await c.list()).filter((b) => /^INBOX(\.|$)/.test(b.path) && !b.flags.has("\\Noselect"))) {
    const l = await c.getMailboxLock(b.path); try { if ((c.mailbox as any).exists) await c.messageDelete("1:*"); } finally { l.release(); }
    if (!/^INBOX(\.(Drafts|Sent|Trash|Junk|Archive))?$/.test(b.path)) await c.mailboxDelete(b.path);
  }
});
const folders = async (u: string) => (await call(`/accounts/${ids[u]}/folders`)).data as any[];
const until = (u: string, path: string) => waitFor(async () => { await call(`/accounts/${ids[u]}/sync`, {}); return (await folders(u)).find((f) => f.path === path); }, { what: `${path} for ${u}`, timeout: 60_000, interval: 300 });
const messages = async (u: string, path: string) => {
  const f = await until(u, path);
  await call(`/folders/${f.id}/sync`, {});
  return waitFor(async () => { const l = (await call(`/folders/${f.id}/messages?limit=50`)).data.items as any[]; return l.length ? l : false; }, { what: `the messages of ${path}` });
};

beforeAll(async () => {
  await reset(OWNER); await reset(OTHER);
  relay = await startRelay({}, PREFIX_PORT);
  server = await startApi(4273, { NCMAIL_SNOOZE_TICK_MS: "500", NCMAIL_INITIAL_SYNC_MONTHS: "0", NCMAIL_IMAP_MAX_AGE_MS: "1500" }, DB);
  for (const u of [OWNER, OTHER]) {
    const srv = (port: number) => ({ host: IMAP_HOST, port, security: "none", username: u, password: TEST_PASSWORD });
    ids[u] = (await call("/accounts", { name: u, email: u, imap: srv(u === OWNER ? relay.port : PREFIX_PORT), smtp: srv(SMTP_PORT) })).data.id;
  }
}, 90_000);
afterAll(async () => {
  for (const id of Object.values(ids)) await call(`/accounts/${id}`, undefined, "DELETE");
  await server?.stop(); await relay?.close();
  await reset(OWNER); await reset(OTHER);
});

describe("folders under INBOX.", { timeout: 150_000 }, () => {
  it("snoozes into INBOX.Snoozed, made when it isn't there, and brings the message back", async () => {
    await deliver(OWNER, "INBOX", "Later");
    const [m] = await messages(OWNER, "INBOX");
    const r = await call("/messages/bulk", { action: "snooze", messageIds: [m.id], until: new Date(Date.now() + 3600_000).toISOString() });
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    expect(await subjects(OWNER, "INBOX.Snoozed")).toEqual(["Later"]);
    expect((await folders(OWNER)).map((f) => f.path).filter((p) => /snoozed/i.test(p))).toEqual(["INBOX.Snoozed"]);
    // what is snoozed is not in the lists over all accounts
    expect((await call("/unified/messages?limit=50")).data.items?.map((x: any) => x.subject) ?? []).not.toContain("Later");
    await dbQuery(DB, "update snoozes set until = now()");
    await waitFor(async () => (await subjects(OWNER, "INBOX")).includes("Later"), { what: "the message to come back" });
  });

  it("shows folders others share, and reads and changes mail in them", async () => {
    await direct(OWNER, (c) => c.mailboxCreate("INBOX.Team"));
    await deliver(OWNER, "INBOX.Team", "Plans");
    const team = await until(OWNER, "INBOX.Team");
    expect(team.namespace).toBe("personal");
    expect((await call(`/folders/${team.id}/acl`, { user: OTHER, access: "write" }, "PUT")).status).toBe(200);
    const f = await waitFor(async () => { await call(`/accounts/${ids[OTHER]}/sync`, {}); return (await folders(OTHER)).find((x) => x.namespace === "other" && x.selectable); }, { what: "the shared folder", timeout: 60_000, interval: 300 });
    expect(f).toMatchObject({ sharedOwner: "u73" });
    expect(f.path).toMatch(/^shared\.u73\..*Team$/);
    const [m] = await messages(OTHER, f.path);
    expect(m.subject).toBe("Plans");
    expect((await call(`/messages/${m.id}`, { flagged: true }, "PATCH")).status).toBe(200);
  });

  it("knows a public folder by its name, whatever the letters in it", async () => {
    await direct(OWNER, async (c) => { await c.mailboxCreate("Öffentlich.Aktuelles").catch(() => {}); });
    await deliver(OWNER, "Öffentlich.Aktuelles", "News");
    const f = await until(OTHER, "Öffentlich.Aktuelles");
    expect(f).toMatchObject({ namespace: "shared", rights: "lrs", specialUse: null });
    expect((await messages(OTHER, "Öffentlich.Aktuelles")).at(-1).subject).toBe("News");
  });

  it("shares with the older letters on a server that knows no others", async () => {
    relay.rules = { response: without("RIGHTS=texk") }; relay.cut();
    await direct(OWNER, (c) => c.mailboxCreate("INBOX.Older"));
    const f = await until(OWNER, "INBOX.Older");
    relay.rules = { ...relay.rules, command: (_l, rest) => (/^SETACL/i.test(rest) ? "OK done" : undefined) };
    relay.seen.length = 0;
    expect((await call(`/folders/${f.id}/acl`, { user: OTHER, access: "write" }, "PUT")).status).toBe(200);
    const sent = relay.seen.find((x) => /^SETACL/i.test(x))!;
    expect(sent.split(" ").at(-1)!.replaceAll('"', "")).toMatch(/^[lrswipcd]+$/);
    relay.rules = {};
  });
});
