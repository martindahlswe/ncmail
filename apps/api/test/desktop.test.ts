import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { spawn } from "node:child_process";
import { IMAP_HOST, IMAP_PORT, SMTP_PORT, TEST_PASSWORD, user } from "./env.ts";
import { deliver, resetMailbox, waitFor } from "./helpers.ts";
import { startApi } from "./server.ts";

/**
 * The service as the desktop app (apps/desktop) runs it: single-user, answering only requests that carry the app's token,
 * with the Nextcloud address entered by the user and new mail announced to the app for the dock badge and notifications.
 */
const U = user(44);
const TOKEN = "desktop-test-token-0123456789abcdefghijklmnopqrstuvwxyz";
const PORT = 4167; // its own: shared.test.ts uses 4161, and files run in parallel
const DB = "ncmail_desktop";
let api: { url: string; stop: () => Promise<void> };
let nc: Server, ncUrl = "";

const call = async (path: string, o: { method?: string; body?: unknown; token?: string | null } = {}) => {
  const token = o.token === undefined ? TOKEN : o.token;
  const r = await fetch(`${api.url}/api${path}`, {
    method: o.method ?? (o.body !== undefined ? "POST" : "GET"),
    headers: { ...(token ? { "x-ncmail-desktop": token } : {}), ...(o.body !== undefined ? { "content-type": "application/json" } : {}) },
    body: o.body !== undefined ? JSON.stringify(o.body) : undefined,
  });
  const text = await r.text();
  return { status: r.status, data: text ? JSON.parse(text) : undefined };
};

beforeAll(async () => {
  // a stand-in Nextcloud: only its status.php matters here; /moved/ sends visitors elsewhere, /other/ is some other web server
  nc = createServer((req, res) => {
    if (req.url?.startsWith("/moved/")) { res.writeHead(301, { location: "https://cloud.example.com/status.php" }); res.end(); return; }
    if (req.url === "/other/status.php") { res.writeHead(200, { "content-type": "text/html" }); res.end("<html>hello</html>"); return; }
    if (req.url === "/status.php") { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ installed: true, maintenance: false, productname: "Test Cloud", version: "34.0.0" })); return; }
    res.writeHead(404); res.end();
  });
  await new Promise<void>((r) => nc.listen(0, "127.0.0.1", () => r()));
  ncUrl = `http://127.0.0.1:${(nc.address() as any).port}`;
  api = await startApi(PORT, { NCMAIL_DESKTOP_TOKEN: TOKEN, NCMAIL_BG_TICK_MS: "1000" }, DB);
  for (const a of (await call("/accounts")).data) await call(`/accounts/${a.id}`, { method: "DELETE" });
  await call("/desktop/nextcloud", { method: "DELETE" });
  await resetMailbox(U);
});
afterAll(async () => { await api?.stop(); nc?.close(); });

describe("the desktop app's token", () => {
  it("refuses requests without it or with another one", async () => {
    for (const token of [null, "wrong", TOKEN.slice(0, -1) + "!"]) {
      for (const path of ["/accounts", "/health", "/auth/me", "/desktop/unread"]) {
        const r = await call(path, { token });
        expect(r.status, `${path} with ${token}`).toBe(403);
        expect(r.data.code).toBe("desktop");
      }
    }
  });
  it("answers with it, and says it is the desktop app", async () => {
    expect((await call("/accounts")).status).toBe(200);
    expect((await call("/auth/me")).data).toMatchObject({ authRequired: false, desktop: true });
  });
  it("does not proxy the Nextcloud theme (the app keeps its own look)", async () => {
    expect((await call("/theme")).data).toEqual({ enabled: false });
  });
});

describe("starting", () => {
  it("is refused with the token and Nextcloud sign-in together", async () => {
    const child = spawn(process.execPath, ["--import", "tsx", "src/server.ts"], {
      cwd: new URL("..", import.meta.url).pathname,
      env: { ...process.env, NCMAIL_DESKTOP_TOKEN: TOKEN, NCMAIL_AUTH: "nextcloud", NEXTCLOUD_URL: "https://cloud.example.com", API_PORT: String(PORT + 1), SECRET_KEY: Buffer.alloc(32, 7).toString("base64") },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let log = "";
    child.stdout.on("data", (d) => { log += d; });
    child.stderr.on("data", (d) => { log += d; });
    const code = await new Promise<number | null>((r) => child.once("exit", r));
    expect(code).not.toBe(0);
    expect(log).toMatch(/NCMAIL_DESKTOP_TOKEN .*cannot be combined with NCMAIL_AUTH=nextcloud/);
  }, 30_000);
});

describe("the Nextcloud address the user enters", () => {
  it("is refused when it is not one", async () => {
    expect((await call("/desktop/nextcloud", { method: "PUT", body: { url: "http://cloud.example.com" } })).data.error).toMatch(/https/);
    expect((await call("/desktop/nextcloud", { method: "PUT", body: { url: "https://me:pw@cloud.example.com" } })).data.error).toMatch(/user name and password/);
    expect((await call("/desktop/nextcloud", { method: "PUT", body: { url: `${ncUrl}/other` } })).data.error).toMatch(/does not answer like a Nextcloud/);
    expect((await call("/desktop/nextcloud", { method: "PUT", body: { url: `${ncUrl}/moved` } })).data.error).toMatch(/cloud\.example\.com/);
    expect((await call("/nextcloud")).data.available).toBe(false);
  });
  it("is checked, trimmed to the Nextcloud itself, and turns the Nextcloud features on", async () => {
    const r = await call("/desktop/nextcloud", { method: "PUT", body: { url: `${ncUrl}/index.php/apps/files/?dir=/Documents` } });
    expect(r.status).toBe(200);
    expect(r.data).toEqual({ url: ncUrl, name: "Test Cloud" });
    expect((await call("/nextcloud")).data).toMatchObject({ available: true, connected: false, baseUrl: ncUrl });
  });
  it("leaves every request without the token refused", async () => {
    for (const [method, path] of [["GET", "/accounts"], ["GET", "/nextcloud"], ["GET", "/desktop/nextcloud"], ["PUT", "/desktop/nextcloud"], ["GET", "/auth/me"], ["GET", "/health"]]) {
      const r = await call(path!, { method, token: null, ...(method === "PUT" ? { body: { url: "https://cloud.example.com" } } : {}) });
      expect(r.status, `${method} ${path}`).toBe(403);
      expect(r.data.code).toBe("desktop");
    }
  });
  it("is kept when the service starts again", async () => {
    await api.stop();
    api = await startApi(PORT, { NCMAIL_DESKTOP_TOKEN: TOKEN, NCMAIL_BG_TICK_MS: "1000" }, DB);
    expect((await call("/nextcloud")).data).toMatchObject({ available: true, baseUrl: ncUrl });
  });
  it("can be removed", async () => {
    expect((await call("/desktop/nextcloud", { method: "DELETE" })).status).toBe(204);
    expect((await call("/nextcloud")).data.available).toBe(false);
    expect((await call("/desktop/nextcloud")).data.url).toBe("");
  });
});

describe("new mail for the dock badge and notifications", () => {
  let inbox = "";
  const sync = () => call(`/folders/${inbox}/sync`, { method: "POST" });
  it("announces mail that arrives, once, and takes it back when it is read", async () => {
    await deliver(U, "INBOX", { subject: "Already there", text: "old" });
    const acct = (await call("/accounts", { body: {
      name: "Desktop", email: U,
      imap: { host: IMAP_HOST, port: IMAP_PORT, security: "none", username: U, password: TEST_PASSWORD },
      smtp: { host: IMAP_HOST, port: SMTP_PORT, security: "none", username: U, password: TEST_PASSWORD },
    } })).data;
    inbox = await waitFor(async () => (await call(`/accounts/${acct.id}/folders`)).data?.find((f: any) => f.specialUse === "\\Inbox")?.id, { what: "the inbox" });
    await waitFor(async () => (await call(`/folders/${inbox}/messages`)).data?.items?.length === 1 || (await sync(), false), { what: "the first sync" });
    expect((await call("/desktop/notifications", { method: "POST" })).data.new).toEqual([]); // what was there before is not news

    await deliver(U, "INBOX", { subject: "Fresh news", text: "new" });
    const fresh = await waitFor(async () => { await sync(); const n = (await call("/desktop/notifications", { method: "POST" })).data; return n.new.length ? n.new : null; }, { what: "the announcement" });
    expect(fresh).toEqual([expect.objectContaining({ subject: "Fresh news", account: "Desktop" })]);
    expect((await call("/desktop/unread")).data.unread).toBe(2);
    expect((await call("/desktop/notifications", { method: "POST" })).data).toEqual({ new: [], done: [] }); // only once

    expect((await call(`/messages/${fresh[0].id}`, { method: "PATCH", body: { seen: true } })).status).toBe(200);
    expect((await call("/desktop/notifications", { method: "POST" })).data.done).toEqual([fresh[0].id]);
    expect((await call("/desktop/unread")).data.unread).toBe(1);
  });
});
