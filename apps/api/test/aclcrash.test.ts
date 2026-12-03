import net from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { IMAP_HOST, IMAP_PORT, SMTP_PORT, TEST_PASSWORD, user } from "./env.ts";
import { startApi } from "./server.ts";
import { createMailbox, deliver, imap, resetMailbox, sleep, waitFor } from "./helpers.ts";
import { setAcl } from "../src/acl.ts";

/**
 * A mail server whose IMAP process crashes on MYRIGHTS for one shared folder (Dovecot 2.3 did, for some shared mailboxes:
 * "Module context acl_storage_module missing"). NCMail used to ask on every folder-list sync and reconnect at once, so the
 * crash repeated all day. A proxy in front of the test server stands in for the crash: it cuts the connection when it sees
 * that command. The folder must be asked about at most twice, then left alone, while the rest of the folders keep working.
 */
const OWNER = user(47), VIEWER = user(48), O = OWNER.split("@")[0];
const CRASHY = `Shared/${O}/Crashy`, FINE = `Shared/${O}/Fine`;

let proxy: net.Server;
let proxyPort = 0;
const seen = { crashy: 0, fine: 0, connections: 0, id: "" };
let server: Awaited<ReturnType<typeof startApi>>;
let id = "";
const call = async (path: string, body?: unknown) => {
  const r = await fetch(`${server.url}/api${path}`, body !== undefined ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : undefined);
  return r.json();
};
const folders = async () => { await call(`/accounts/${id}/sync`, {}); return (await call(`/accounts/${id}/folders`)) as any[]; };

beforeAll(async () => {
  await resetMailbox(OWNER); await resetMailbox(VIEWER);
  for (const box of ["Crashy", "Fine"]) {
    await createMailbox(OWNER, box);
    await deliver(OWNER, box, { subject: `In ${box}`, text: "x" });
    await imap(OWNER, (c) => setAcl(c, box, VIEWER, "lrs"));
  }
  proxy = net.createServer((client) => {
    seen.connections++;
    const upstream = net.connect(IMAP_PORT, IMAP_HOST);
    let line = "";
    client.on("data", (d) => {
      line = (line + d.toString("latin1")).slice(-4096);
      const m = /\bID \((.*)\)\r\n/.exec(line);
      if (m) seen.id = m[1]!;
      if (/MYRIGHTS "?Shared\/u47\/Fine"?\r\n/.test(line)) { seen.fine++; line = ""; }
      if (/MYRIGHTS "?Shared\/u47\/Crashy"?\r\n/.test(line)) { seen.crashy++; client.destroy(); upstream.destroy(); return; }
      if (line.endsWith("\r\n")) line = "";
      upstream.write(d);
    });
    upstream.on("data", (d) => client.write(d));
    const end = () => { client.destroy(); upstream.destroy(); };
    client.on("error", end); upstream.on("error", end); client.on("close", end); upstream.on("close", end);
  });
  await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", () => r()));
  proxyPort = (proxy.address() as net.AddressInfo).port;
  server = await startApi(4164, { NCMAIL_BG_TICK_MS: "1000", NCMAIL_BG_HEALTHY_MS: "2000", NCMAIL_BG_DEGRADED_MS: "2000",
    NCMAIL_RECONNECT_BACKOFF_MS: "1000", NCMAIL_INITIAL_SYNC_MONTHS: "0" }, "ncmail_aclcrash");
  const srv = (port: number) => ({ host: IMAP_HOST, port, security: "none", username: VIEWER, password: TEST_PASSWORD });
  id = (await call("/accounts", { name: "Viewer", email: VIEWER, imap: srv(proxyPort), smtp: srv(SMTP_PORT) })).id;
}, 90_000);
afterAll(async () => {
  if (id) await fetch(`${server.url}/api/accounts/${id}`, { method: "DELETE" });
  await server?.stop();
  proxy?.close();
  await resetMailbox(OWNER); await resetMailbox(VIEWER);
});

describe("a mail server that crashes on MYRIGHTS for one shared folder", { timeout: 150_000 }, () => {
  it("names itself NCMail to the server", async () => {
    await waitFor(async () => seen.id || false, { what: "the ID command", timeout: 30_000 });
    expect(seen.id).toMatch(/"name" "NCMail"/);
    expect(seen.id).not.toMatch(/imapflow/i);
  });

  it("asks about that folder twice, then leaves it read-only, while the other folders keep working", async () => {
    const list = await waitFor(async () => {
      const l = await folders().catch(() => []);
      const crashy = l.find((f) => f.path === CRASHY), fine = l.find((f) => f.path === FINE);
      return crashy?.rights === "lr" && fine?.rights === "lrs" ? l : false;
    }, { what: "both shared folders, the crashing one read-only", timeout: 90_000, interval: 1000 });
    expect(list.find((f) => f.path === "INBOX")).toBeTruthy();
    expect(seen.crashy).toBe(2);
    // many more folder-list syncs (the background one runs every 2 seconds): the other folder is asked each time (a right
    // its owner takes back must count at once), the crashing one never again
    const fineBefore = seen.fine;
    for (let i = 0; i < 5; i++) { await sleep(2000); await folders(); }
    expect(seen.crashy).toBe(2);
    expect(seen.fine).toBeGreaterThan(fineBefore);
  });
});
