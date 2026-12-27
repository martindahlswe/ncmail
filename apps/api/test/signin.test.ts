import net from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { IMAP_PORT, SMTP_PORT, TEST_PASSWORD, user } from "./env.ts";
import { startApi } from "./server.ts";
import { resetMailbox, waitFor } from "./helpers.ts";
import { startRelay, type Relay } from "./imapproxy.ts";
import { imapClient, inUidSet, smtpTransport } from "../src/mail.ts";
import { withSieve } from "../src/sieve/managesieve.ts";

/** Signing in to mail servers. */
const U = user(72);
let server: Awaited<ReturnType<typeof startApi>>;
let id = "";
const call = async (path: string, body?: unknown, method = body === undefined ? "GET" : "POST") => {
  const r = await fetch(`${server.url}/api${path}`, { method, ...(body !== undefined ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}) });
  const text = await r.text();
  return { status: r.status, data: text ? JSON.parse(text) : undefined };
};
const srv = (port: number, host = "127.0.0.1") => ({ host, port, security: "none", username: U, password: TEST_PASSWORD });

/** A Sieve server that writes down what it is told, and refuses every sign-in. */
let sieve: net.Server, sievePort = 0;
const told: string[] = [];
beforeAll(async () => {
  await resetMailbox(U);
  sieve = net.createServer((s) => {
    s.write('"IMPLEMENTATION" "Test"\r\n"SASL" "PLAIN"\r\n"SIEVE" "fileinto"\r\nOK "ready"\r\n');
    s.on("data", (d) => { told.push(d.toString()); s.write('NO "no"\r\n'); });
    s.on("error", () => {});
  });
  await new Promise<void>((r) => sieve.listen(0, "127.0.0.1", r));
  sievePort = (sieve.address() as net.AddressInfo).port;
  server = await startApi(4272, { NCMAIL_INITIAL_SYNC_MONTHS: "0", NCMAIL_BUSY_PAUSE_MS: "4000", NCMAIL_IDLE_TICK_MS: "500", NCMAIL_RECONNECT_BACKOFF_MS: "100" }, "ncmail_signin");
  id = (await call("/accounts", { name: "Sign-in", email: U, imap: srv(IMAP_PORT), smtp: srv(SMTP_PORT) })).data.id;
}, 90_000);
afterAll(async () => { if (id) await call(`/accounts/${id}`, undefined, "DELETE"); await server?.stop(); sieve?.close(); });

describe("filters after the account's mail server was changed", () => {
  it("asks which sign-in to use for the filter server", async () => {
    await call(`/accounts/${id}/sieve/connection`, { host: "127.0.0.1", port: sievePort, security: "none" }, "PUT");
    await call(`/accounts/${id}/sieve`);
    expect(told.some((x) => x.startsWith("AUTHENTICATE"))).toBe(true); // this account's own server: signed in to
    expect((await call(`/accounts/${id}`, { name: "Sign-in", email: U, imap: srv(IMAP_PORT, "localhost"), smtp: srv(SMTP_PORT) }, "PATCH")).status).toBe(200);
    told.length = 0;
    const { data } = await call(`/accounts/${id}/sieve`);
    expect(told).toEqual([]);
    expect(data.available).toBe(false);
    expect(data.error).toMatch(/127\.0\.0\.1.*localhost.*Connection to the Sieve service/s);
    // a login of its own for that server is used there
    await call(`/accounts/${id}/sieve/connection`, { host: "127.0.0.1", port: sievePort, security: "none", useImapLogin: false, username: "filters", password: TEST_PASSWORD }, "PUT");
    await call(`/accounts/${id}/sieve`);
    expect(told.some((x) => x.startsWith("AUTHENTICATE"))).toBe(true);
  });
});

/** A server that greets, answers each line by `answer`, and writes down what it was told. */
async function lineServer(greeting: string, answer: (line: string) => string) {
  const heard: string[] = [];
  const s = net.createServer((c) => {
    let buf = "";
    c.write(greeting);
    c.on("error", () => {});
    c.on("data", (d) => { buf += d; for (let i; (i = buf.indexOf("\r\n")) >= 0;) { const l = buf.slice(0, i); buf = buf.slice(i + 2); heard.push(l); const a = answer(l); if (a) c.write(a); } });
  });
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return { heard, port: (s.address() as net.AddressInfo).port, close: () => s.close() };
}
const PASSWORD_WORDS = /LOGIN |AUTH/i;

describe("a password without encryption", () => {
  /** Runs with every connection of this process seeming to go to `ip`. */
  async function connectedTo<T>(ip: string, run: () => Promise<T>): Promise<T> {
    const sockets = net.Socket.prototype as unknown as { _getpeername: () => object }, real = sockets._getpeername; // (what remoteAddress reads)
    sockets._getpeername = () => ({ address: ip, port: 1, family: "IPv4" });
    try { return await run(); } finally { sockets._getpeername = real; }
  }
  const imapAnswer = (caps: string) => (l: string) => { const tag = l.split(" ")[0]; return /CAPABILITY/i.test(l) ? `* CAPABILITY IMAP4rev1 ${caps}\r\n${tag} OK done\r\n` : `${tag} OK done\r\n`; };
  const at = (port: number, security: "none" | "starttls" = "none") => ({ host: "127.0.0.1", port, security, username: "pat", password: TEST_PASSWORD });
  const open = async (port: number, security: "none" | "starttls" = "none") => { const c = imapClient(at(port, security), undefined); c.on("error", () => {}); try { await c.connect(); } finally { c.close(); } };

  it("goes to a mail server on the local network, and to no other", async () => {
    const s = await lineServer("* OK ready\r\n", imapAnswer("AUTH=PLAIN SASL-IR"));
    try {
      await connectedTo("203.0.113.5", async () => { await expect(open(s.port)).rejects.toThrow(/not sent unencrypted to the mail server.*Choose SSL\/TLS or STARTTLS/s); });
      expect(s.heard.filter((l) => PASSWORD_WORDS.test(l))).toEqual([]);
      await connectedTo("192.168.1.9", () => open(s.port));
      expect(s.heard.some((l) => PASSWORD_WORDS.test(l))).toBe(true);
    } finally { s.close(); }
  });
  it("nor to such an outgoing or filter server", async () => {
    const smtp = await lineServer("220 ready\r\n", (l) => (/^EHLO/i.test(l) ? "250-hello\r\n250 AUTH PLAIN LOGIN\r\n" : /^AUTH/i.test(l) ? "235 ok\r\n" : "250 ok\r\n"));
    const filters = await lineServer('"SASL" "PLAIN"\r\nOK\r\n', () => "OK\r\n");
    try {
      await connectedTo("203.0.113.5", async () => {
        await expect((await smtpTransport(at(smtp.port))).verify()).rejects.toThrow(/not sent unencrypted to the outgoing mail server/);
        await expect(withSieve(at(filters.port), async () => {})).rejects.toThrow(/not sent unencrypted to the filter \(Sieve\) server/);
      });
      expect([...smtp.heard, ...filters.heard].filter((l) => PASSWORD_WORDS.test(l))).toEqual([]);
      await (await smtpTransport(at(smtp.port))).verify();
      expect(smtp.heard.some((l) => PASSWORD_WORDS.test(l))).toBe(true);
    } finally { smtp.close(); filters.close(); }
  });
  it("is kept when the server says it wants none, or doesn't offer the STARTTLS that was chosen", async () => {
    for (const [caps, security] of [["AUTH=PLAIN SASL-IR LOGINDISABLED", "none"], ["LOGINDISABLED", "none"], ["AUTH=PLAIN", "starttls"]] as const) {
      const s = await lineServer("* OK ready\r\n", (l) => (/STARTTLS/i.test(l) ? `${l.split(" ")[0]} BAD what\r\n` : imapAnswer(caps)(l)));
      try { await expect(open(s.port, security)).rejects.toThrow(); expect(s.heard.filter((l) => PASSWORD_WORDS.test(l)), caps).toEqual([]); } finally { s.close(); }
    }
  });
});

describe("signing in to the filter service", () => {
  const dialog = (sasl: string, o: { after?: string; put?: string } = {}) => {
    let step = 0;
    return lineServer(`"SASL" "${sasl}"\r\n"SIEVE" "fileinto"\r\nOK\r\n`, (l) => {
      if (/^AUTHENTICATE "LOGIN"/.test(l)) { step = 1; return '"VXNlcm5hbWU6"\r\n'; }
      if (step === 1) { step = 2; return '{12}\r\nUGFzc3dvcmQ6\r\n'; }
      if (step === 2) { step = 0; return "OK\r\n"; }
      if (l === "CAPABILITY") return `"SIEVE" "${o.after ?? "fileinto copy"}"\r\nOK\r\n`;
      if (/^PUTSCRIPT/.test(l)) return "";
      return o.put && !/^(AUTHENTICATE|LOGOUT)/.test(l) ? o.put : "OK\r\n";
    });
  };
  const at = (port: number) => ({ host: "127.0.0.1", port, security: "none" as const, username: "pat", password: TEST_PASSWORD });
  const b64 = (s: string) => `"${Buffer.from(s).toString("base64")}"`;

  it("uses LOGIN where that is all there is, and reads the extensions again afterwards", async () => {
    const s = await dialog("LOGIN");
    try {
      expect(await withSieve(at(s.port), async (m) => m.extensions)).toEqual(["fileinto", "copy"]);
      expect(s.heard.slice(0, 3)).toEqual(['AUTHENTICATE "LOGIN"', b64("pat"), b64(TEST_PASSWORD)]);
    } finally { s.close(); }
  });
  it("says which sign-ins the server takes when it is neither", async () => {
    const s = await dialog("GSSAPI XOAUTH2");
    try { await expect(withSieve(at(s.port), async () => {})).rejects.toThrow("The Sieve server only takes sign-ins this app doesn't offer (GSSAPI, XOAUTH2)."); expect(s.heard).toEqual([]); } finally { s.close(); }
  });
  it("passes on the server's warnings about a script", async () => {
    const s = await dialog("PLAIN", { put: 'OK (WARNINGS) {28}\r\nline 3: careful\r\n  line 4: x\r\n' });
    try { expect(await withSieve(at(s.port), (m) => m.check("keep;"))).toBe("line 3: careful line 4: x"); } finally { s.close(); }
  });
});

describe("what the mail server says at sign-in", () => {
  let relay: Relay, acc = "";
  const list = async () => (await call(`/accounts/${acc}/folders`)).data as any[];
  beforeAll(async () => {
    relay = await startRelay();
    acc = (await call("/accounts", { name: "Relay", email: U, imap: srv(relay.port), smtp: srv(SMTP_PORT) })).data.id;
    await call(`/accounts/${acc}/sync`, {});
    await waitFor(async () => (await list()).length > 0, { what: "the folders" });
  }, 60_000);
  afterAll(async () => { if (acc) await call(`/accounts/${acc}`, undefined, "DELETE"); await relay?.close(); });
  const refuse = (answer: string) => ({ command: (_l: string, rest: string) => (/^(LOGIN|AUTHENTICATE)/i.test(rest) ? answer : undefined) });

  it.each([
    ["NO [EXPIRED] Password expired", /password for this account has expired/],
    ["NO [UNAVAILABLE] Backend down", /cannot reach this mailbox right now.*Backend down/],
    ["NO [CONTACTADMIN] Account locked", /contact its administrator.*Account locked/],
    ["NO [ALERT] Application-specific password required", /It said: Application-specific password required/],
    ["NO [AUTHENTICATIONFAILED] Nope", /did not accept the sign-in. Check the password \(or app password\)/],
  ])("%s", async (answer, said) => {
    relay.rules = refuse(answer);
    const { data } = await call("/accounts/test", { imap: srv(relay.port), smtp: srv(SMTP_PORT) });
    relay.rules = {};
    expect(data.imap.error).toMatch(said);
  });

  it("a notice for the person is kept once, whatever the number of sign-ins", async () => {
    relay.rules = { response: (l) => (/^\* OK \[CAPABILITY/.test(l) ? `* OK [ALERT] Maintenance tonight\r\n${l}` : l) };
    for (let i = 0; i < 2; i++) {
      relay.cut(); relay.opened = 0;
      await call(`/accounts/${acc}/sync`, {});
      await waitFor(async () => relay.opened > 0 && (await call("/alerts")).data.length > 0, { what: "the notice" });
    }
    relay.rules = {};
    expect((await call("/alerts")).data).toEqual([{ accountId: acc, text: "Maintenance tonight" }]);
  });

  it("a server with too many connections is left alone for a while", async () => {
    relay.rules = refuse("NO [UNAVAILABLE] Maximum number of connections exceeded");
    relay.cut(); relay.opened = 0;
    await waitFor(async () => relay.opened >= 1, { what: "a first try" });
    const after = relay.opened;
    await new Promise((r) => setTimeout(r, 3000));
    expect(relay.opened - after).toBeLessThanOrEqual(1); // (one that was on its way)
    relay.rules = {};
    const idle = async () => ((await call("/idle")).data as any[]).find((w) => w.accountId === acc)?.state;
    await waitFor(async () => (await idle()) === "idle", { timeout: 25_000, what: "the live connection to come back" });
  }, 45_000);
});

it("reads IMAP sequence sets", () => {
  for (const [uid, set, want] of [[4, "4,7:9", true], [8, "4,7:9", true], [10, "4,7:9", false], [25, "20:*", true], [3, "9:2", true]] as const) expect(inUidSet(uid, set)).toBe(want);
});
