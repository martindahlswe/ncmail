import http from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import forge from "node-forge";
import * as openpgp from "openpgp";
import pg from "pg";
import { IMAP_HOST, IMAP_PORT, MAILPIT_URL, SMTP_PORT, TEST_PASSWORD, user } from "./env.ts";
import { imap, mailpit, resetMailbox, sleep, waitFor } from "./helpers.ts";
import { makeCert, type Cert } from "./secure-fixtures.ts";
import { startApi } from "./server.ts";

/**
 * Signed and encrypted mail as the reader shows it: which keys are kept from mail, what several layers say together, header
 * fields inside the protected part (and a hidden subject that stays hidden), and keys their owners revoked.
 */
const U = user(54);
const CHECKED = "news@checked.test"; // whose mail the receiving server confirms
const CAROL = "carol@friends.test", BOB = "bob@keys.test", ANN = "ann@example.org", ZOE = "zoe@keys.test";
const DB = "ncmail_messagechecks_test";
const PG = process.env.TEST_PG_URL || "postgres://ncmail:ncmail@127.0.0.1:15432";

let api: { url: string; stop: () => Promise<void> };
let wkd: http.Server;
const served = new Map<string, Buffer>();
let acctId = "", inboxId = "", identityId = "";
let mine: openpgp.PrivateKey, ann: openpgp.PrivateKey, myCert: Cert;

const call = async <T = any>(path: string, o: { method?: string; body?: unknown } = {}): Promise<{ status: number; data: T }> => {
  const r = await fetch(`${api.url}/api${path}`, {
    method: o.method ?? (o.body !== undefined ? "POST" : "GET"),
    headers: o.body !== undefined ? { "content-type": "application/json" } : undefined,
    body: o.body !== undefined ? JSON.stringify(o.body) : undefined,
  });
  const text = await r.text();
  return { status: r.status, data: text ? JSON.parse(text) : undefined };
};
const ok = async <T = any>(path: string, o: { method?: string; body?: unknown } = {}) => {
  const r = await call<T>(path, o);
  if (r.status >= 300) throw new Error(`${path}: ${r.status} ${JSON.stringify(r.data)}`);
  return r.data;
};
const makeKey = async (...emails: string[]) => (await openpgp.generateKey({ type: "ecc", curve: "curve25519Legacy", userIDs: emails.map((email) => ({ email })), format: "object" })).privateKey;
const fp = (k: openpgp.Key) => k.getFingerprint().toUpperCase();
const importKey = (armored: string, name = "key.asc") => ok(`/accounts/${acctId}/keys/import`, { body: { files: [{ name, contentBase64: Buffer.from(armored).toString("base64") }] } });
const contacts = async (addr: string) => (await ok(`/accounts/${acctId}/keys`)).contacts.filter((k: any) => k.emails.includes(addr));
const reach = async (addr: string) => (await ok(`/accounts/${acctId}/security?to=${encodeURIComponent(addr)}`)).recipients[0];
const query = async (sql: string, args: unknown[] = []) => {
  const c = new pg.Client({ connectionString: `${PG}/${DB}` });
  await c.connect();
  try { return (await c.query(sql, args)).rows; } finally { await c.end(); }
};

let n = 0;
const id = () => `<mc-${Date.now().toString(36)}-${++n}@test>`;
const head = (from: string, subject: string, extra = "") =>
  `From: ${from}\r\nTo: ${U}\r\nSubject: ${subject}\r\nDate: ${new Date().toUTCString()}\r\nMessage-ID: ${id()}\r\nMIME-Version: 1.0\r\n${extra}`;
const list = async (folder = inboxId) => (await ok(`/folders/${folder}/messages?threads=0&limit=200`)).items as any[];
/** Puts a raw message in the inbox, syncs, and opens it as the reader does. */
async function receive(raw: string) {
  const before = new Set((await list()).map((i) => i.id));
  await imap(U, (c) => c.append("INBOX", Buffer.from(raw, "utf8")));
  await ok(`/folders/${inboxId}/sync`, { method: "POST" });
  const item = await waitFor(async () => (await list()).find((i) => !before.has(i.id)), { what: "the new message in the inbox" });
  return ok(`/messages/${item.id}`);
}
const autocrypt = (addr: string, key: openpgp.Key) => `Autocrypt: addr=${addr}; keydata=\r\n ${Buffer.from(key.toPublic().write()).toString("base64").replace(/(.{76})/g, "$1\r\n ")}\r\n`;
const PASS = `Authentication-Results: mx.test; dmarc=pass header.from=friends.test\r\n`, NONE = `Authentication-Results: mx.test; spf=none; dkim=none\r\n`;
const TEXT = "Content-Type: text/plain\r\n\r\nHi\r\n";

/** multipart/encrypted around an entity (PGP/MIME), optionally signed inside the encryption. */
async function sealed(entity: string, sign?: openpgp.PrivateKey) {
  const armored = await openpgp.encrypt({ message: await openpgp.createMessage({ binary: Buffer.from(entity) }), encryptionKeys: mine.toPublic(), signingKeys: sign });
  return `Content-Type: multipart/encrypted; protocol="application/pgp-encrypted"; boundary="enc"\r\n\r\n--enc\r\nContent-Type: application/pgp-encrypted\r\n\r\nVersion: 1\r\n\r\n--enc\r\nContent-Type: application/octet-stream\r\n\r\n${armored}\r\n--enc--\r\n`;
}
/** multipart/signed around an entity, with a boundary of its own. */
async function signed(entity: string, key: openpgp.PrivateKey, b = "sig", after = "") {
  entity = entity.replace(/\r?\n/g, "\r\n"); // (armored text inside a part comes with bare line feeds)
  const sig = await openpgp.sign({ message: await openpgp.createMessage({ binary: Buffer.from(entity) }), signingKeys: key, detached: true });
  return `Content-Type: multipart/signed; protocol="application/pgp-signature"; micalg=pgp-sha512; boundary="${b}"\r\n${after}\r\n--${b}\r\n${entity}\r\n--${b}\r\nContent-Type: application/pgp-signature\r\n\r\n${sig}\r\n--${b}--\r\n`;
}
/** application/pkcs7-mime (enveloped, not authenticated) around an entity. */
function enveloped(entity: string) {
  const p7 = forge.pkcs7.createEnvelopedData();
  p7.addRecipient(myCert.cert); p7.content = forge.util.createBuffer(entity); p7.encrypt();
  const der = Buffer.from(forge.asn1.toDer(p7.toAsn1()).getBytes(), "latin1").toString("base64").replace(/(.{76})/g, "$1\r\n");
  return `Content-Type: application/pkcs7-mime; smime-type=enveloped-data; name="smime.p7m"\r\nContent-Transfer-Encoding: base64\r\n\r\n${der}\r\n`;
}

beforeAll(async () => {
  [mine, ann] = await Promise.all([makeKey(U), makeKey(ANN)]);
  myCert = makeCert({ email: U, keyIndex: 0 });
  wkd = http.createServer((req, res) => {
    const body = served.get((req.url ?? "").split("?")[0]!);
    if (!body) { res.writeHead(404).end(); return; }
    res.writeHead(200, { "content-type": "application/octet-stream" }).end(body);
  });
  await new Promise<void>((r) => wkd.listen(0, "127.0.0.1", r));
  api = await startApi(4254, { NCMAIL_TEST_WKD_BASE: `http://127.0.0.1:${(wkd.address() as any).port}` }, DB);
  await resetMailbox(U);
  acctId = (await ok("/accounts", { body: {
    name: "Checks", email: U,
    imap: { host: IMAP_HOST, port: IMAP_PORT, security: "none", username: U, password: TEST_PASSWORD },
    smtp: { host: IMAP_HOST, port: SMTP_PORT, security: "none", username: U, password: TEST_PASSWORD },
  } })).id;
  await ok(`/accounts/${acctId}/authserv`, { method: "PUT", body: { ids: "mx.test" } }); // whose sender checks are believed
  await ok(`/accounts/${acctId}/sync`, { method: "POST" });
  inboxId = await waitFor(async () => (await ok(`/accounts/${acctId}/folders`)).find((f: any) => f.specialUse === "\\Inbox")?.id, { what: "the inbox" });
  identityId = (await ok(`/accounts/${acctId}/identities`))[0].id;
  await importKey(mine.armor());
  await importKey(ann.toPublic().armor());
  await ok(`/accounts/${acctId}/keys/import`, { body: { files: [{ name: "me.pem", contentBase64: Buffer.from(myCert.certPem + myCert.keyPem).toString("base64") }] } });
}, 120_000);

afterAll(async () => {
  if (acctId) await call(`/accounts/${acctId}`, { method: "DELETE" }).catch(() => {});
  await api?.stop();
  await new Promise((r) => wkd?.close(r));
});

describe("keys that come with mail, and who sent it", () => {
  it("keeps one before the server has confirmed any sender", async () => {
    const dan = "dan@friends.test";
    await receive(`${head(dan, "Dan writes")}${autocrypt(dan, await makeKey(dan))}${TEXT}`);
    await waitFor(async () => (await contacts(dan)).length, { what: "Dan's key" });
  });

  it("does not take one from a message with several senders", async () => {
    const eve = "eve@friends.test";
    await receive(`${head(`${eve}, Else <else@friends.test>`, "Two senders")}${autocrypt(eve, await makeKey(eve))}${TEXT}`);
    await sleep(700);
    expect(await contacts(eve)).toEqual([]);
  });

  it("takes them only from confirmed senders once the server confirms senders", async () => {
    await receive(`${head(CHECKED, "Confirmed news", "Authentication-Results: mx.test; dmarc=pass header.from=checked.test\r\n")}${TEXT}`);
    const first = await makeKey(CAROL), other = await makeKey(CAROL);
    // nothing vouches for this one: no key is kept
    expect((await receive(`${NONE}${head(CAROL, "Unconfirmed 1")}${autocrypt(CAROL, other)}${TEXT}`)).unverified).toBe(true);
    await sleep(700);
    expect(await contacts(CAROL)).toEqual([]);
    await receive(`${PASS}${head(CAROL, "Confirmed 1")}${autocrypt(CAROL, first)}${TEXT}`);
    await waitFor(async () => (await contacts(CAROL)).length, { what: "Carol's key" });
    const [{ peer }] = await query("select peer from crypto_keys where fingerprint = $1", [fp(first)]);
    // ...nor is one replaced, or noted as not sent any more
    await sleep(1100); // (dates have whole seconds)
    await receive(`${NONE}${head(CAROL, "Unconfirmed 2")}${autocrypt(CAROL, other)}${TEXT}`);
    await receive(`Authentication-Results: mx.test; dmarc=fail header.from=friends.test\r\n${head(CAROL, "Failed 1")}${TEXT}`);
    await sleep(700);
    expect((await contacts(CAROL)).map((k: any) => k.fingerprint)).toEqual([fp(first)]);
    expect((await query("select peer from crypto_keys where fingerprint = $1", [fp(first)]))[0].peer).toEqual(peer);
    // a confirmed message replaces it
    await receive(`${PASS}${head(CAROL, "Confirmed 2")}${autocrypt(CAROL, other)}${TEXT}`);
    await waitFor(async () => (await contacts(CAROL))[0]?.fingerprint === fp(other), { what: "Carol's new key" });
  });

  it("says that a signature by such a key does not vouch for the sender", async () => {
    const key = await makeKey(CAROL);
    await sleep(1100);
    await receive(`${PASS}${head(CAROL, "With a key")}${autocrypt(CAROL, key)}${TEXT}`);
    await waitFor(async () => (await contacts(CAROL))[0]?.fingerprint === fp(key), { what: "the key" });
    const m = await receive(`${PASS}${head(CAROL, "Signed by Carol")}${await signed("Content-Type: text/plain\r\n\r\nHello", key)}`);
    expect(m.security.signature.status).toBe("untrusted");
    expect(m.security.signature.canSave).toBe(false);
    expect((await call(`/messages/${m.id}/security/save-key`, { method: "POST" })).status).toBe(400);
  });

  it("counts a key as found at the provider once it is, for that address", async () => {
    const { wkdHash } = await import("../src/secure/wkd.ts");
    const alias = "bob@friends.test";
    const key = await makeKey(BOB, alias);
    for (const a of [BOB, alias]) await receive(`Authentication-Results: mx.test; dmarc=pass header.from=${a.split("@")[1]}\r\n${head(a, `Key of ${a}`)}${autocrypt(a, key)}${TEXT}`);
    await waitFor(async () => (await contacts(alias)).length && (await contacts(BOB)).length, { what: "Bob's key" });
    expect(await reach(BOB)).toMatchObject({ pgp: true, pgpFrom: "autocrypt", pgpUnverified: true });
    served.set(`/openpgpkey.keys.test/.well-known/openpgpkey/keys.test/hu/${wkdHash("bob")}`, Buffer.from(key.toPublic().write()));
    await ok(`/accounts/${acctId}/encryption`, { method: "PATCH", body: { lookUpKeys: true } });
    const r = await waitFor(async () => { const x = await reach(BOB); return x.pgpFrom === "wkd" && x; }, { what: "the lookup" });
    expect(r).toMatchObject({ pgp: true, pgpUnverified: false, looking: false });
    // his other address still has it from his mail only
    expect(await reach(alias)).toMatchObject({ pgp: true, pgpFrom: "autocrypt", pgpUnverified: true });
    const text = "Content-Type: text/plain\r\n\r\nHello";
    expect((await receive(`${head(BOB, "Signed by Bob")}${await signed(text, key)}`)).security.signature.status).toBe("valid");
    expect((await receive(`${head(alias, "Signed by Bob too")}${await signed(text, key)}`)).security.signature.status).toBe("untrusted");
  });
});

describe("messages with several layers", () => {
  const HTML = 'Content-Type: text/html\r\n\r\n<p>Hi <img src="https://pictures.example/p.png"></p>';

  it("shows what the least protected layer of encryption says, and loads no remote content then", async () => {
    const alone = await receive(`${head(ANN, "One layer")}${enveloped(HTML)}`);
    const inside = await receive(`${head(ANN, "Two layers")}${await sealed(enveloped(HTML))}`);
    for (const m of [alone, inside]) {
      expect(m.security.encryption).toMatchObject({ status: "decrypted", authenticated: false });
      expect(m).toMatchObject({ remoteBlocked: true, hasRemoteImages: false, imagesTrustable: false });
      expect(m.html).not.toContain("pictures.example");
    }
    const sound = await receive(`${head(ANN, "Sound layer")}${await sealed(HTML)}`);
    expect(sound).toMatchObject({ remoteBlocked: false, hasRemoteImages: true });
  });

  it("shows the worst of several signatures", async () => {
    const stranger = await makeKey("stranger@example.net");
    const text = "Content-Type: text/plain\r\n\r\nHello";
    const inner = (await signed(text, stranger, "in")).replace(/\r\n$/, "");
    expect((await receive(`${head(ANN, "Signed twice")}${await signed(inner, ann, "out")}`)).security.signature.status).toBe("unknown-key");
    const innerAnn = (await signed(text, ann, "in")).replace(/\r\n$/, "");
    expect((await receive(`${head(ANN, "Signed twice 2")}${await signed(innerAnn, stranger, "out")}`)).security.signature.status).toBe("unknown-key");
    expect((await receive(`${head(ANN, "Signed twice 3")}${await signed(innerAnn, ann, "out")}`)).security.signature.status).toBe("valid");
    expect((await receive(`${head(ANN, "Sealed and signed")}${await sealed(innerAnn, stranger)}`)).security.signature.status).toBe("unknown-key");
  });
});

describe("the reader shows only what was signed", () => {
  const ODD: [string, string][] = [
    ["", "\f: x\r\n \r\nAdded: words\r\n"],
    ["", "X-A: b\r\n\t\r\nAdded: words\r\n"],
    ["Content-Type: text/html\r\n", "Content-Transfer-Encoding: base64\r\n"],
    ["Subject: a\v\r\n \f\r\n", "no header at all\r\n\f\r\nAdded: words\r\n"],
    ["X-B: a\rAdded: words\r\r", ""],
  ];
  it("whatever header lines are around the signed part, and whatever stands beside it", async () => {
    const { inspectSecure, joinPart } = await import("../src/secure/protect.ts");
    const { parseSource } = await import("../src/content.ts");
    const { parseHeaders, splitMessage } = await import("../src/secure/mime.ts");
    expect(inspectSecure).toBeTypeOf("function");
    for (const [before, after] of ODD) for (const part of ["Content-Type: text/plain\r\n\r\nWhat Ann wrote", "Content-Type: text/html\r\n\r\n<p>What Ann wrote</p>", "\r\nWhat Ann wrote", "Subject: inside\r\nContent-Type: text/plain\r\n\r\nWhat Ann wrote"]) {
      const { message } = joinPart(parseHeaders(splitMessage(Buffer.from(`From: ${ANN}\r\n${before}${after}\r\n`)).head), Buffer.from(part));
      const { cache } = await parseSource(message);
      const words = part.includes("<p>") ? cache.html! : cache.text;
      expect(words, JSON.stringify([before, after, part])).toContain("What Ann wrote");
      expect(`${cache.html} ${cache.text}`.toLowerCase()).not.toContain("added");
    }
    const part = "Content-Type: text/plain\r\n\r\nWhat Ann wrote";
    const body = (await signed(part, ann)).replace("\r\n\r\n--sig", "\r\n\r\nAdded before\r\n--sig") + "Added after\r\n";
    const extra = body.replace("--sig--", "--sig\r\nContent-Type: text/plain\r\n\r\nAdded part\r\n--sig--");
    for (const [i, raw] of [body, extra].entries()) {
      const m = await receive(`${head(ANN, `Only the signed part ${i}`)}${raw}`);
      expect(m.security.signature.status).toBe("valid");
      expect(m.text.trim()).toBe("What Ann wrote");
      expect(m.attachments).toEqual([]);
    }
  });
});

describe("header fields inside the protected part", () => {
  const protectedPart = (subject: string) => `Content-Type: text/plain; protected-headers="v1"\r\nSubject: ${subject}\r\nTo: ${U}, Carl <carl@example.net>\r\nCc: Cat <cat@example.net>\r\nDate: Tue, 02 May 2026 09:00:00 +0000\r\nFrom: Someone <else@example.net>\r\n\r\nInside`;

  it("shows them for encrypted mail, and the list the subject from then on", async () => {
    const m = await receive(`${head(ANN, "...")}${await sealed(protectedPart("=?utf-8?q?M=C3=A5nadsrapport?="))}`);
    expect(m).toMatchObject({ subject: "Månadsrapport", fromAddr: ANN, date: "2026-05-02T09:00:00.000Z" });
    expect(m.to.map((a: any) => a.address)).toEqual([U, "carl@example.net"]);
    expect(m.cc).toEqual([{ name: "Cat", address: "cat@example.net" }]);
    expect((await list()).find((i) => i.id === m.id).subject).toBe("Månadsrapport");
    // what is searched stays what was outside
    expect((await query("select search_text, subject_inner from messages where id = $1", [m.id]))[0]).toMatchObject({ search_text: expect.not.stringContaining("rapport"), subject_inner: true });
  });

  it("shows them for signed mail only when the signature is valid", async () => {
    const good = await receive(`${head(ANN, "Outside 1")}${await signed(protectedPart("Inside 1"), ann)}`);
    expect(good.security.signature.status).toBe("valid");
    expect(good.subject).toBe("Inside 1");
    const bad = await receive(`${head(ANN, "Outside 2")}${(await signed(protectedPart("Inside 2"), ann)).replace("\r\n\r\nInside", "\r\n\r\nChanged")}`);
    expect(bad.security.signature.status).toBe("invalid");
    expect(bad.subject).toBe("Outside 2");
    expect(bad.to.map((a: any) => a.address)).toEqual([U]);
  });

  it("keeps a hidden subject hidden when answering, forwarding and saving a draft", async () => {
    const messageId = id();
    const raw = `${head(ANN, "...").replace(/Message-ID: .*\r\n/, `Message-ID: ${messageId}\r\n`)}${await sealed(protectedPart("Quarterly figures"))}`;
    expect((await receive(raw)).subject).toBe("Quarterly figures");
    const mail = (subject: string, reply: boolean, encrypt = true) => ({
      identityId, to: [ANN], subject, text: "An answer", ...(reply ? { inReplyTo: messageId, references: [messageId] } : {}), security: { sign: !encrypt, encrypt, protocol: "pgp" },
    });
    const sent = async (m: any) => {
      const before = new Set((await mailpit.recent()).map((x) => x.ID));
      await ok(`/accounts/${acctId}/send`, { body: m });
      const hit = await waitFor(async () => (await mailpit.recent()).find((x) => !before.has(x.ID) && x.From?.Address === U), { what: "the sent message" });
      return Buffer.from(await (await fetch(`${MAILPIT_URL}/api/v1/message/${hit.ID}/raw`)).arrayBuffer()).toString("utf8");
    };
    for (const [subject, reply] of [["Re: Quarterly figures", true], ["Another subject", true], ["Fwd: Quarterly figures", false]] as const) {
      const out = await sent(mail(subject, reply));
      expect(out).toMatch(/^Subject: \.\.\.\r?$/m);
      expect(out).not.toMatch(/figures|Another/);
      const armored = out.match(/-----BEGIN PGP MESSAGE-----[\s\S]*?-----END PGP MESSAGE-----/)![0];
      const inner = String((await openpgp.decrypt({ message: await openpgp.readMessage({ armoredMessage: armored }), decryptionKeys: ann })).data);
      expect(inner).toContain(`Subject: ${subject}`);
      expect(inner).toMatch(/protected-headers="v1"/);
    }
    // other encrypted mail keeps its subject outside, and so does an answer that is not encrypted
    expect(await sent(mail("Lunch plans", false))).toMatch(/^Subject: Lunch plans\r?$/m);
    expect(await sent(mail("Re: Quarterly figures", true, false))).toMatch(/^Subject: Re: Quarterly figures\r?$/m);

    // the copy in Sent, and a draft: hidden on the server, whole again when opened here
    const folders = await ok(`/accounts/${acctId}/folders`);
    const sentId = folders.find((f: any) => f.specialUse === "\\Sent").id, draftsId = folders.find((f: any) => f.specialUse === "\\Drafts").id;
    const copies = await waitFor(async () => { await ok(`/folders/${sentId}/sync`, { method: "POST" }); const l = (await list(sentId)).filter((i) => i.subject === "..."); return l.length === 3 && l; }, { what: "the copies in Sent" });
    const shown = await Promise.all(copies.map((i) => ok(`/messages/${i.id}`)));
    expect(shown.map((m) => m.subject).sort()).toEqual(["Another subject", "Fwd: Quarterly figures", "Re: Quarterly figures"]);
    expect((await ok(`/accounts/${acctId}/drafts`, { body: mail("Re: Quarterly figures", true) })).encrypted).toBe(true);
    const draft = await waitFor(async () => { await ok(`/folders/${draftsId}/sync`, { method: "POST" }); return (await list(draftsId))[0]; }, { what: "the draft" });
    expect(draft.subject).toBe("...");
    expect(await ok(`/messages/${draft.id}/draft`)).toMatchObject({ subject: "Re: Quarterly figures", inReplyTo: messageId, text: expect.stringContaining("An answer") });
  });
});

describe("keys their owners revoked", () => {
  const revoke = async (key: openpgp.PrivateKey) => (await openpgp.revokeKey({ key, reasonForRevocation: { flag: openpgp.enums.reasonForRevocation.keyCompromised }, format: "object" })).publicKey as openpgp.PublicKey;
  const text = "Content-Type: text/plain\r\n\r\nHello";

  it("marks the copy you have when the revoked key is imported, and an older copy does not undo it", async () => {
    const who = "rita@example.net", key = await makeKey(who);
    await importKey(key.toPublic().armor());
    expect((await receive(`${head(who, "Before")}${await signed(text, key)}`)).security.signature.status).toBe("valid");
    const r = await importKey((await revoke(key)).armor());
    expect(r.imported).toEqual([]);
    expect(r.errors.join(" ")).toMatch(/has been revoked.*now marked as revoked and will not be used/s);
    expect((await contacts(who))[0]).toMatchObject({ status: "revoked", canEncrypt: false, canSign: false });
    expect((await reach(who)).pgp).toBe(false);
    const again = await importKey(key.toPublic().armor());
    expect(again.imported).toEqual([]);
    expect(again.errors.join(" ")).toMatch(/revoked/);
    expect((await contacts(who))[0].status).toBe("revoked");
    const after = await receive(`${head(who, "After")}${await signed(text, key)}`);
    expect(after.security.signature.status).toBe("expired");
    expect(after.security.signature.message).toMatch(/owner has revoked the key/);
  });

  it("takes a revocation that comes with mail, whoever sent it, or from the provider's directory", async () => {
    const { wkdHash } = await import("../src/secure/wkd.ts");
    const vera = "vera@friends.test", key = await makeKey(vera);
    await importKey(key.toPublic().armor());
    await receive(`${NONE}${head(vera, "Revoked by mail")}${autocrypt(vera, await revoke(key))}${TEXT}`);
    await waitFor(async () => (await contacts(vera))[0].status === "revoked", { what: "the revocation" });

    const zoe = await makeKey(ZOE);
    await receive(`Authentication-Results: mx.test; dmarc=pass header.from=${ZOE.split("@")[1]}\r\n${head(ZOE, "Zoe's key")}${autocrypt(ZOE, zoe)}${TEXT}`);
    await waitFor(async () => (await contacts(ZOE)).length, { what: "Zoe's key" });
    served.set(`/openpgpkey.keys.test/.well-known/openpgpkey/keys.test/hu/${wkdHash("zoe")}`, Buffer.from((await revoke(zoe)).write()));
    await waitFor(async () => { await reach(ZOE); return (await contacts(ZOE))[0].status === "revoked"; }, { what: "the revocation from the directory" });
    expect((await reach(ZOE)).pgp).toBe(false);
  });

  it("no longer signs with a key of your own that you revoked, but still reads mail with it", async () => {
    const old = await receive(`${head(ANN, "Sealed earlier")}${await sealed(text)}`);
    await importKey((await revoke(mine)).armor());
    const s = await ok(`/accounts/${acctId}/security?to=${ANN}`);
    expect(s.sign.pgp).toBe(false);
    expect((await ok(`/accounts/${acctId}/encryption`)).hasPgpKey).toBe(false);
    expect((await ok(`/messages/${old.id}`)).text).toContain("Hello");
  });
});
