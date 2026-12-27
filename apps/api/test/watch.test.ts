import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SMTP_PORT, TEST_PASSWORD, user } from "./env.ts";
import { startApi } from "./server.ts";
import { createMailbox, deliver, resetMailbox, waitFor } from "./helpers.ts";
import { startRelay, type Relay } from "./imapproxy.ts";

/** New mail in other folders than the Inbox: which are watched, how many, and what happens when the server minds. */
const U = user(75);
let server: Awaited<ReturnType<typeof startApi>>;
let relay: Relay;
let id = "";
const call = async (path: string, body?: unknown, method = body === undefined ? "GET" : "POST") => {
  const r = await fetch(`${server.url}/api${path}`, { method, ...(body !== undefined ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}) });
  const text = await r.text();
  return { status: r.status, data: text ? JSON.parse(text) : undefined };
};
const folders = async () => (await call(`/accounts/${id}/folders`)).data as any[];
const items = async (path: string) => (await call(`/folders/${(await folders()).find((f) => f.path === path).id}/messages?limit=50`)).data.items as any[];
const watch = async () => (await call(`/accounts/${id}/watch`)).data as { extra: number; max: number; mode: string; paused: boolean; folders: string[] };
const set = (extra: number) => call(`/accounts/${id}/watch`, { extra }, "PUT");
const watched = (want: string[]) => waitFor(async () => JSON.stringify((await watch()).folders.sort()) === JSON.stringify(want), { what: `watching ${want.join(", ") || "nothing"}`, timeout: 30_000 });

beforeAll(async () => {
  await resetMailbox(U);
  const now = Date.now();
  for (const [box, n, age] of [["Lists", 5, 1], ["Work", 3, 2], ["Quiet", 1, 3], ["Old", 9, 60]] as const) {
    await createMailbox(U, box);
    await deliver(U, box, Array.from({ length: n }, (_, i) => ({ subject: `${box} ${i}`, date: new Date(now - age * 86_400_000) })));
  }
  await deliver(U, "Junk", Array.from({ length: 7 }, (_, i) => ({ subject: `Spam ${i}`, date: new Date(now) })));
  relay = await startRelay();
  server = await startApi(4274, { NCMAIL_INITIAL_SYNC_MONTHS: "0", NCMAIL_IDLE_TICK_MS: "500", NCMAIL_WATCH_CHOOSE_MS: "1500" }, "ncmail_watch");
  const srv = (port: number) => ({ host: "127.0.0.1", port, security: "none", username: U, password: TEST_PASSWORD });
  id = (await call("/accounts", { name: "Watch", email: U, imap: srv(relay.port), smtp: srv(SMTP_PORT) })).data.id;
  await call(`/accounts/${id}/sync`, {});
  for (const box of ["Lists", "Work", "Quiet", "Old", "Junk"]) { // (read here once; after that only the live connections bring news)
    const f = await waitFor(async () => (await folders()).find((x) => x.path === box), { what: `the folder ${box}` });
    await call(`/folders/${f.id}/sync`, {});
  }
  await waitFor(async () => (await items("Lists")).length === 5 && (await items("Work")).length === 3 && (await items("Old")).length === 9, { what: "the folders to sync", timeout: 60_000 });
}, 120_000);
afterAll(async () => { if (id) await call(`/accounts/${id}`, undefined, "DELETE"); await server?.stop(); await relay?.close(); await resetMailbox(U); });

describe("new mail in other folders", { timeout: 90_000 }, () => {
  it("watches the two folders with the most recent mail, and new mail there shows up at once", async () => {
    await watched(["Lists", "Work"]);
    expect(await watch()).toMatchObject({ extra: 2, max: 2, mode: "idle", paused: false });
    await deliver(U, "Lists", { subject: "Just in" });
    await waitFor(async () => (await items("Lists")).some((m) => m.subject === "Just in"), { what: "the new message", timeout: 6000 });
  });
  it("as many as the account's setting says, never more than the administrator's limit", async () => {
    expect((await set(1)).data.extra).toBe(1);
    await watched(["Lists"]);
    expect((await set(0)).data).toMatchObject({ extra: 0, folders: [] });
    expect((await set(5)).data.extra).toBe(2);
    expect((await set(-1)).status).toBe(400);
    await watched(["Lists", "Work"]);
  });
  it("does without them when the server turns one away, and keeps the Inbox's", async () => {
    await set(0); await watched([]);
    relay.rules = { command: (_l, rest) => (/^(LOGIN|AUTHENTICATE)/i.test(rest) ? "NO [LIMIT] Too many connections" : undefined) };
    await set(2);
    await waitFor(async () => (await watch()).paused, { what: "the extra connections to be given up" });
    relay.rules = {};
    expect(await watch()).toMatchObject({ mode: "idle", folders: [] });
    await set(2); // asked for by hand: tried again
    await watched(["Lists", "Work"]);
  });
});
