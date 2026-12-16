import http from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as openpgp from "openpgp";
import pg from "pg";
import { IMAP_HOST, IMAP_PORT, MAILPIT_URL, SMTP_PORT, TEST_PASSWORD, user } from "./env.ts";
import { imap, mailpit, resetMailbox, waitFor } from "./helpers.ts";
import { startApi } from "./server.ts";

/**
 * Encryption made easy: a key made here and its backup file, your key sent along (Autocrypt), keys that come with mail,
 * keys looked up at recipients' providers (a stand-in Web Key Directory), and publishing your key there (Web Key Service).
 */
const U = user(53);
const SUB = "key-submission@example.test";
const BOB = "bob@keys.test"; // has a key in his provider's directory
const DAVE = "dave@keys.test"; // has none
const CAROL = "carol@friends.test"; // sends her key with her mail
const ALIAS = "u53-alias@nowkd.test"; // a provider without a key directory
const PASSPHRASE = "correct horse battery"; // gitleaks:allow (a test passphrase for a key made in the test)
const DB = "ncmail_encryption_test";
const PG = process.env.TEST_PG_URL || "postgres://ncmail:ncmail@127.0.0.1:15432";

let api: { url: string; stop: () => Promise<void> };
let wkd: http.Server, wkdBase = "";
const served = new Map<string, Buffer>();
const asked: string[] = [];
let acctId = "", inboxId = "";

const call = async <T = any>(path: string, o: { method?: string; body?: unknown } = {}): Promise<{ status: number; data: T; headers: Headers; text: string }> => {
  const r = await fetch(`${api.url}/api${path}`, {
    method: o.method ?? (o.body !== undefined ? "POST" : "GET"),
    headers: o.body !== undefined ? { "content-type": "application/json" } : undefined,
    body: o.body !== undefined ? JSON.stringify(o.body) : undefined,
  });
  const text = await r.text();
  let data: any;
  try { data = text ? JSON.parse(text) : undefined; } catch { data = undefined; }
  return { status: r.status, data, headers: r.headers, text };
};
const ok = async <T = any>(path: string, o: { method?: string; body?: unknown } = {}) => {
  const r = await call<T>(path, o);
  if (r.status >= 300) throw new Error(`${path}: ${r.status} ${r.text}`);
  return r.data;
};
const security = (to: string) => ok(`/accounts/${acctId}/security?to=${encodeURIComponent(to)}`);
const settings = (patch: Record<string, boolean>) => ok(`/accounts/${acctId}/encryption`, { method: "PATCH", body: patch });
const rawOf = async (id: string) => Buffer.from(await (await fetch(`${MAILPIT_URL}/api/v1/message/${id}/raw`)).arrayBuffer());
/** Mail that went to `to` with this subject, since this test started (newest first). */
const sentTo = (to: string, subject: string) => waitFor(async () => (await mailpit.recent()).find((m) => m.Subject === subject && m.To.some((t: any) => t.Address === to)), { what: `"${subject}" to ${to}` });

/** Decrypts a PGP/MIME message with this private key: the inner MIME entity, as text. */
async function decryptMime(raw: Buffer, key: openpgp.PrivateKey) {
  const armored = raw.toString("utf8").match(/-----BEGIN PGP MESSAGE-----[\s\S]*?-----END PGP MESSAGE-----/)?.[0];
  if (!armored) throw new Error("not encrypted");
  const r = await openpgp.decrypt({ message: await openpgp.readMessage({ armoredMessage: armored }), decryptionKeys: key, format: "binary" });
  return Buffer.from(r.data as Uint8Array).toString("utf8");
}

/** Puts a raw message in the inbox, syncs, and opens it as the reader does. */
async function receive(raw: string, subject: string) {
  await imap(U, (c) => c.append("INBOX", Buffer.from(raw)));
  await ok(`/folders/${inboxId}/sync`, { method: "POST" });
  const item = await waitFor(async () => (await ok(`/folders/${inboxId}/messages?threads=0&limit=200`)).items.find((i: any) => i.subject === subject), { what: `"${subject}" in the inbox` });
  return ok(`/messages/${item.id}`);
}
const head = (from: string, subject: string, extra = "") =>
  `From: ${from}\r\nTo: ${U}\r\nSubject: ${subject}\r\nDate: ${new Date().toUTCString()}\r\nMessage-ID: <${Math.random().toString(36).slice(2)}@test>\r\nMIME-Version: 1.0\r\n${extra}`;
const autocryptOf = (addr: string, key: openpgp.Key) => {
  const b64 = Buffer.from(key.toPublic().write()).toString("base64").replace(/(.{76})/g, "$1\r\n ");
  return `Autocrypt: addr=${addr}; prefer-encrypt=mutual; keydata=\r\n ${b64}\r\n`;
};

const makeKey = async (email: string) => (await openpgp.generateKey({ type: "ecc", curve: "curve25519Legacy", userIDs: [{ email }], format: "object" })).privateKey;
let subKey: openpgp.PrivateKey, bobKey: openpgp.PrivateKey, carolKey: openpgp.PrivateKey;
let myKeyId = "", myFingerprint = "";

beforeAll(async () => {
  [subKey, bobKey, carolKey] = await Promise.all([makeKey(SUB), makeKey(BOB), makeKey(CAROL)]);
  const { wkdHash } = await import("../src/secure/wkd.ts");
  const adv = (domain: string, local: string) => `/openpgpkey.${domain}/.well-known/openpgpkey/${domain}/hu/${wkdHash(local)}`;
  served.set(`/openpgpkey.example.test/.well-known/openpgpkey/example.test/submission-address`, Buffer.from(`${SUB}\n`));
  served.set(adv("example.test", "key-submission"), Buffer.from(subKey.toPublic().write()));
  served.set(adv("keys.test", "bob"), Buffer.from(bobKey.toPublic().write()));
  wkd = http.createServer((req, res) => {
    const path = (req.url ?? "").split("?")[0]!;
    asked.push(path);
    const body = served.get(path);
    if (!body) { res.writeHead(404).end(); return; }
    res.writeHead(200, { "content-type": "application/octet-stream" }).end(body);
  });
  await new Promise<void>((r) => wkd.listen(0, "127.0.0.1", r));
  wkdBase = `http://127.0.0.1:${(wkd.address() as any).port}`;

  api = await startApi(4253, { NCMAIL_TEST_WKD_BASE: wkdBase }, DB);
  await resetMailbox(U);
  const a = await ok("/accounts", { body: {
    name: "Encryption", email: U,
    imap: { host: IMAP_HOST, port: IMAP_PORT, security: "none", username: U, password: TEST_PASSWORD },
    smtp: { host: IMAP_HOST, port: SMTP_PORT, security: "none", username: U, password: TEST_PASSWORD },
  } });
  acctId = a.id;
  await ok(`/accounts/${acctId}/sync`, { method: "POST" });
  inboxId = await waitFor(async () => (await ok(`/accounts/${acctId}/folders`)).find((f: any) => f.specialUse === "\\Inbox")?.id, { what: "the inbox" });
  await ok(`/accounts/${acctId}/identities`, { body: { name: "Alias", email: ALIAS } });
}, 120_000);

afterAll(async () => {
  if (acctId) await call(`/accounts/${acctId}`, { method: "DELETE" }).catch(() => {});
  await api?.stop();
  await new Promise((r) => wkd?.close(r));
});

describe("making a key", () => {
  it("starts with no key, keys looked up only once switched on, and the rest on", async () => {
    const s = await ok(`/accounts/${acctId}/encryption`);
    expect(s.hasPgpKey).toBe(false);
    expect(s.settings).toEqual({ lookUpKeys: false, keepAutocryptKeys: true, sendAutocrypt: true, autoEncrypt: false });
    expect(s.addresses).toEqual([U, ALIAS]);
    expect((await call(`/accounts/${acctId}/encryption`, { method: "PATCH", body: { nonsense: true } })).status).toBe(400);
  });

  it("makes an OpenPGP key for every sender address, with a passphrase-locked backup file", async () => {
    expect((await call(`/accounts/${acctId}/keys/create`, { body: { passphrase: "short" } })).status).toBe(400);
    const made = await ok(`/accounts/${acctId}/keys/create`, { body: { passphrase: PASSPHRASE } });
    expect(made.emails.sort()).toEqual([U, ALIAS].sort());
    myKeyId = made.id; myFingerprint = made.fingerprint;
    expect((await ok(`/accounts/${acctId}/encryption`)).hasPgpKey).toBe(true);
    const own = (await ok(`/accounts/${acctId}/keys`)).identities.find((i: any) => i.email === U).keys;
    expect(own).toHaveLength(1);
    expect(own[0]).toMatchObject({ kind: "pgp", hasPrivate: true, canSign: true, canEncrypt: true, origin: "created", hasBackup: true });

    const backup = await call(`/keys/${myKeyId}/backup`);
    expect(backup.status).toBe(200);
    expect(backup.headers.get("content-disposition")).toContain(`${U} secret key backup.asc`);
    const locked = await openpgp.readPrivateKey({ armoredKey: backup.text });
    expect(locked.isDecrypted()).toBe(false);
    expect(locked.getFingerprint().toUpperCase()).toBe(myFingerprint);
    expect(locked.keyPacket.algorithm).toBe(openpgp.enums.publicKey.eddsaLegacy);
    await expect(openpgp.decryptKey({ privateKey: locked, passphrase: `${PASSPHRASE}!` })).rejects.toThrow();
    expect((await openpgp.decryptKey({ privateKey: locked, passphrase: PASSPHRASE })).isDecrypted()).toBe(true);
  });

  it("keeps the private key and its backup sealed at rest", async () => {
    const c = new pg.Client({ connectionString: `${PG}/${DB}` });
    await c.connect();
    try {
      const { rows: [r] } = await c.query("select private_enc, backup_enc from crypto_keys where id = $1", [myKeyId]);
      expect(r.private_enc).toBeTruthy();
      expect(r.backup_enc).toBeTruthy();
      expect(r.private_enc).not.toContain("PGP PRIVATE KEY");
      expect(r.backup_enc).not.toContain("PGP PRIVATE KEY");
    } finally { await c.end(); }
  });
});

describe("sending my key with my mail", () => {
  it("adds an Autocrypt header with my key, unless switched off", async () => {
    const subject = `With my key ${Date.now().toString(36)}`;
    await ok(`/accounts/${acctId}/send`, { body: { to: ["friend@example.org"], subject, text: "Hello." } });
    const m = await sentTo("friend@example.org", subject);
    const raw = (await rawOf(m.ID)).toString("latin1");
    const value = raw.match(/^Autocrypt: ([^\r\n]*(?:\r\n[ \t][^\r\n]*)*)/m)?.[1]?.replace(/\r\n[ \t]/g, " ");
    expect(value).toBeTruthy();
    const { parseAutocrypt } = await import("../src/secure/autocrypt.ts");
    const h = parseAutocrypt(value!)!;
    expect(h.addr).toBe(U);
    expect(h.preferEncrypt).toBe(false);
    const k = await openpgp.readKey({ binaryKey: h.keydata });
    expect(k.isPrivate()).toBe(false);
    expect(k.getFingerprint().toUpperCase()).toBe(myFingerprint);
    expect(k.getUserIDs().every((id) => id.includes(U))).toBe(true); // only the address it is sent from

    await settings({ sendAutocrypt: false });
    const quiet = `Without my key ${Date.now().toString(36)}`;
    await ok(`/accounts/${acctId}/send`, { body: { to: ["friend@example.org"], subject: quiet, text: "Hello." } });
    expect((await rawOf((await sentTo("friend@example.org", quiet)).ID)).toString("latin1")).not.toMatch(/^Autocrypt:/m);
    await settings({ sendAutocrypt: true });
  });
});

describe("finding recipients' keys at their providers", () => {
  it("asks nobody until it is switched on", async () => {
    const before = asked.length;
    const s = await security(BOB);
    expect(s.recipients[0]).toMatchObject({ email: BOB, pgp: false, looking: false });
    await new Promise((r) => setTimeout(r, 300));
    expect(asked.slice(before).some((p) => p.includes("keys.test"))).toBe(false);
  });

  it("finds a key in the provider's directory, and says when there is none", async () => {
    await settings({ lookUpKeys: true });
    const first = await security(`${BOB},${DAVE}`);
    expect(first.recipients.some((r: any) => r.looking)).toBe(true);
    const found = await waitFor(async () => { const s = await security(`${BOB},${DAVE}`); return !s.looking && s; }, { what: "the lookups" });
    expect(found.recipients.find((r: any) => r.email === BOB)).toMatchObject({ pgp: true, pgpFrom: "wkd", pgpUnverified: false });
    expect(found.recipients.find((r: any) => r.email === DAVE)).toMatchObject({ pgp: false, looking: false });
    expect(asked.some((p) => p.startsWith("/openpgpkey.keys.test/.well-known/openpgpkey/keys.test/hu/"))).toBe(true);
    const contacts = (await ok(`/accounts/${acctId}/keys`)).contacts;
    expect(contacts.find((k: any) => k.emails.includes(BOB))).toMatchObject({ origin: "wkd", unverified: false });
    // a miss is not asked again at once
    const n = asked.length;
    await security(DAVE);
    await new Promise((r) => setTimeout(r, 300));
    expect(asked.length).toBe(n);
  });

  it("connects only where the private-network rules allow", async () => {
    const { fetchWkd } = await import("../src/secure/wkd.ts");
    const saved = { base: process.env.NCMAIL_TEST_WKD_BASE, hosts: process.env.NCMAIL_PRIVATE_HOSTS };
    process.env.NCMAIL_TEST_WKD_BASE = wkdBase;
    try {
      const url = "https://openpgpkey.example.test/.well-known/openpgpkey/example.test/submission-address";
      process.env.NCMAIL_PRIVATE_HOSTS = "block";
      const n = asked.length;
      expect((await fetchWkd(url)).kind).toBe("unreachable");
      expect(asked.length).toBe(n); // refused before connecting
      process.env.NCMAIL_PRIVATE_HOSTS = "allow";
      const r = await fetchWkd(url);
      expect(r.kind === "body" && r.body.toString().trim()).toBe(SUB);
    } finally {
      for (const [k, v] of [["NCMAIL_TEST_WKD_BASE", saved.base], ["NCMAIL_PRIVATE_HOSTS", saved.hosts]] as const) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });
});

describe("keys that come with mail (Autocrypt)", () => {
  it("keeps the sender's key, marked unverified", async () => {
    await receive(`${head(`Carol <${CAROL}>`, "Carol writes")}${autocryptOf(CAROL, carolKey)}Content-Type: text/plain\r\n\r\nHi!\r\n`, "Carol writes");
    const s = await waitFor(async () => { const x = await security(CAROL); return x.recipients[0].pgp && x; }, { what: "Carol's key" });
    expect(s.recipients[0]).toMatchObject({ pgp: true, pgpFrom: "autocrypt", pgpUnverified: true, pgpStale: false });
    const k = (await ok(`/accounts/${acctId}/keys`)).contacts.find((x: any) => x.emails.includes(CAROL));
    expect(k).toMatchObject({ origin: "autocrypt", unverified: true, fingerprint: carolKey.getFingerprint().toUpperCase() });
  });

  it("can still be used by hand", async () => {
    const subject = `Encrypted to Carol ${Date.now().toString(36)}`;
    await ok(`/accounts/${acctId}/send`, { body: { to: [CAROL], subject, text: "Secret.", security: { sign: false, encrypt: true, protocol: "pgp" } } });
    const m = await sentTo(CAROL, subject);
    expect(await decryptMime(await rawOf(m.ID), carolKey)).toContain("Secret.");
  });

  it("never takes a key for another address, and keeps none when switched off", async () => {
    const mallory = "mallory@friends.test";
    await receive(`${head(`Mallory <${mallory}>`, "Not my key")}${autocryptOf(CAROL, bobKey)}Content-Type: text/plain\r\n\r\nHi\r\n`, "Not my key");
    await new Promise((r) => setTimeout(r, 500));
    expect((await security(mallory)).recipients[0].pgp).toBe(false);
    expect((await ok(`/accounts/${acctId}/keys`)).contacts.find((x: any) => x.emails.includes(CAROL)).fingerprint).toBe(carolKey.getFingerprint().toUpperCase());

    await settings({ keepAutocryptKeys: false });
    const erin = "erin@friends.test";
    const erinKey = await makeKey(erin);
    await receive(`${head(`Erin <${erin}>`, "Erin writes")}${autocryptOf(erin, erinKey)}Content-Type: text/plain\r\n\r\nHi\r\n`, "Erin writes");
    await new Promise((r) => setTimeout(r, 500));
    expect((await security(erin)).recipients[0].pgp).toBe(false);
    await settings({ keepAutocryptKeys: true });
  });
});

describe("publishing my key at my provider", () => {
  it("says which providers take keys", async () => {
    const r = await ok(`/accounts/${acctId}/encryption/publish`);
    expect(r.addresses.find((p: any) => p.email === U)).toMatchObject({ submissionAddress: SUB, state: null, fingerprint: myFingerprint });
    expect(r.addresses.find((p: any) => p.email === ALIAS)).toMatchObject({ submissionAddress: null, state: null });
    expect((await call(`/accounts/${acctId}/encryption/publish`, { body: { email: ALIAS } })).status).toBe(400);
    expect((await call(`/accounts/${acctId}/encryption/publish`, { body: { email: "someone@else.test" } })).status).toBe(400);
  });

  it("sends my key to the submission address, encrypted to the service's key", async () => {
    expect((await ok(`/accounts/${acctId}/encryption/publish`, { body: { email: U } })).submissionAddress).toBe(SUB);
    const m = await sentTo(SUB, "Key publishing request");
    const inner = await decryptMime(await rawOf(m.ID), subKey);
    expect(inner).toMatch(/Content-Type: application\/pgp-keys/i);
    const sent = await openpgp.readKey({ armoredKey: inner.match(/-----BEGIN PGP PUBLIC KEY BLOCK-----[\s\S]*?-----END PGP PUBLIC KEY BLOCK-----/)![0] });
    expect(sent.getFingerprint().toUpperCase()).toBe(myFingerprint);
    expect(sent.getUserIDs().every((id) => id.includes(U))).toBe(true);
    expect((await ok(`/accounts/${acctId}/encryption/publish`)).addresses.find((p: any) => p.email === U).state).toBe("sent");
  });

  it("answers the provider's confirmation request when it is opened, and only from the provider", async () => {
    const backup = await call(`/keys/${myKeyId}/backup`);
    const mine = (await openpgp.readPrivateKey({ armoredKey: backup.text })).toPublic();
    const request = (nonce: string) =>
      `Content-Type: multipart/mixed; boundary="wks"\r\n\r\n--wks\r\nContent-Type: text/plain\r\n\r\nPlease confirm.\r\n--wks\r\nContent-Type: application/vnd.gnupg.wks\r\nContent-Transfer-Encoding: 7bit\r\n\r\n` +
      `type: confirmation-request\nsender: ${SUB}\naddress: ${U}\nfingerprint: ${myFingerprint}\nnonce: ${nonce}\n\r\n--wks--\r\n`;
    const encrypted = async (from: string, subject: string, nonce: string) => {
      const armored = await openpgp.encrypt({ message: await openpgp.createMessage({ text: request(nonce) }), encryptionKeys: mine });
      return `${head(from, subject)}Content-Type: multipart/encrypted; protocol="application/pgp-encrypted"; boundary="enc"\r\n\r\n--enc\r\nContent-Type: application/pgp-encrypted\r\n\r\nVersion: 1\r\n\r\n--enc\r\nContent-Type: application/octet-stream\r\n\r\n${armored}\r\n--enc--\r\n`;
    };
    // the same request from someone else is not answered
    await receive(await encrypted("Mallory <mallory@example.test>", "Confirm your key (forged)", "forged-nonce"), "Confirm your key (forged)");
    await new Promise((r) => setTimeout(r, 1000));
    expect((await ok(`/accounts/${acctId}/encryption/publish`)).addresses.find((p: any) => p.email === U).state).toBe("sent");

    await receive(await encrypted(`Key service <${SUB}>`, "Confirm your key", "the-real-nonce"), "Confirm your key");
    const answer = await sentTo(SUB, "Key publication confirmation");
    const inner = await decryptMime(await rawOf(answer.ID), subKey);
    expect(inner).toContain("type: confirmation-response");
    expect(inner).toContain("nonce: the-real-nonce");
    expect(inner).not.toContain("forged-nonce");
    await waitFor(async () => (await ok(`/accounts/${acctId}/encryption/publish`)).addresses.find((p: any) => p.email === U).state === "confirmed", { what: "the confirmation" });
  });
});
