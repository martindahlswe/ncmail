import { describe, expect, it } from "vitest";
import forge from "node-forge";
import * as openpgp from "openpgp";
import { X509Certificate } from "node:crypto";
import { makeCert, makePgp, type Cert } from "./secure-fixtures.ts";
import type { StoredKey } from "../src/secure/types.ts";

/** How signatures are judged (secure/pgp.ts, secure/smime.ts): what counts as proof of the sender, and what does not. */
const { parsePgp, pgpDecrypt, pgpSign, pgpVerify, withRevocation } = await import("../src/secure/pgp.ts");
const { parseSmime, readSigned, smimeSign } = await import("../src/secure/smime.ts");
const { chainTo } = await import("../src/secure/chain.ts");
const entity = Buffer.from("Content-Type: text/plain; charset=utf-8\r\n\r\nHello\r\n");
const ANN = "ann@example.org";

/** The key as stored, with its private part. */
const stored = async (armored: string, extra: Partial<StoredKey> = {}): Promise<StoredKey> => {
  const r = await parsePgp(Buffer.from(armored));
  return { ...r.keys[0]!, id: r.keys[0]!.fingerprint, ...extra };
};
/** ...as someone else's public key. */
const contact = (k: StoredKey, extra: Partial<StoredKey> = {}): StoredKey => ({ ...k, hasPrivate: false, privateData: undefined, ...extra });

describe("OpenPGP signatures and where the key came from", async () => {
  const a = await stored((await makePgp(ANN, "Ann")).privateArmored), b = await stored((await makePgp(ANN, "Ann")).privateArmored);
  const sig = await pgpSign(entity, a);

  it("vouches for the sender with a key that was imported, made here or found at their provider", async () => {
    for (const origin of [null, "created", "wkd"] as const)
      expect((await pgpVerify(entity, sig, [contact(a, { origin })], ANN)).status).toBe("valid");
  });

  it("does not vouch for the sender with a key that only came with mail", async () => {
    const s = await pgpVerify(entity, sig, [contact(a, { origin: "autocrypt" })], ANN);
    expect(s.status).toBe("untrusted");
    expect(s.message).toMatch(/only came with the sender's mail/);
    // the same inside an encrypted message
    const me = await stored((await makePgp("me@example.org")).privateArmored);
    const both = await openpgp.encrypt({ message: await openpgp.createMessage({ binary: entity }), encryptionKeys: await openpgp.readKey({ armoredKey: me.publicData }),
      signingKeys: await openpgp.readPrivateKey({ armoredKey: a.privateData! }) }) as string;
    const d: any = await pgpDecrypt(both, [me], [contact(a, { origin: "autocrypt" })], ANN);
    expect(d.info.status).toBe("decrypted");
    expect(d.signature.status).toBe("untrusted");
    expect(((await pgpDecrypt(both, [me], [contact(a)], ANN)) as any).signature.status).toBe("valid");
  });

  it("says so when the key is not the one you have for the sender", async () => {
    const s = await pgpVerify(entity, sig, [contact(a, { origin: "autocrypt" }), contact(b)], ANN);
    expect(s.status).toBe("mismatch");
    expect(s.message).toMatch(/not the key you have for ann@example\.org/);
  });

  it("prefers the better source when several keys share a key ID, and tries them all", async () => {
    const fromMail = contact(a, { origin: "autocrypt", id: "mail" });
    expect((await pgpVerify(entity, sig, [fromMail, contact(a)], ANN)).status).toBe("valid");
    const sameId = contact(b, { keyIds: a.keyIds, origin: "autocrypt", id: "same" });
    expect((await pgpVerify(entity, sig, [sameId, contact(a)], ANN)).status).toBe("valid");
    expect((await pgpVerify(entity, sig, [contact(b, { keyIds: a.keyIds }), contact(a)], ANN)).status).toBe("valid");
  });
});

describe("keys that are revoked, and mail that unpacks to too much", async () => {
  const k = await makePgp(ANN, "Ann");
  const priv = await openpgp.readPrivateKey({ armoredKey: k.privateArmored });
  const revoke = async (flag: number, date?: Date) => ((await openpgp.revokeKey({ key: priv, reasonForRevocation: { flag }, date, format: "object" })).publicKey as openpgp.PublicKey).armor();
  const gone = await revoke(openpgp.enums.reasonForRevocation.keyCompromised);

  it("reports a revoked key apart from the usable ones, whichever copy in the file says so", async () => {
    for (const file of [gone, `${k.privateArmored}\n${gone}`, `${gone}\n${k.publicArmored}`]) {
      const r = await parsePgp(Buffer.from(file));
      expect(r.keys).toEqual([]);
      expect(r.revoked).toMatchObject([{ hasPrivate: false, canSign: false, canEncrypt: false, emails: [ANN] }]);
      expect(r.revoked![0]!.privateData).toBeUndefined();
      expect(r.errors.join()).toMatch(/has been revoked/);
    }
  });

  it("adds the revocation to the stored key, and says why its signatures no longer count", async () => {
    const mine = await stored(k.privateArmored);
    const sig = await pgpSign(entity, mine);
    expect((await pgpVerify(entity, sig, [contact(mine)], ANN)).status).toBe("valid");
    const merged = await withRevocation(mine.publicData, gone);
    expect(await (await openpgp.readKey({ armoredKey: merged })).isRevoked()).toBe(true);
    const s = await pgpVerify(entity, sig, [contact(mine, { publicData: merged, revoked: true })], ANN);
    expect(s).toMatchObject({ status: "expired", message: expect.stringMatching(/owner has revoked the key/) });
  });

  it("says when a subkey that signed was revoked", async () => {
    const g = await openpgp.generateKey({ type: "ecc", curve: "curve25519Legacy", userIDs: [{ email: ANN }], subkeys: [{ sign: true }], format: "object" });
    const mine = await stored(g.privateKey.armor());
    const sig = await pgpSign(entity, mine);
    const sub = g.privateKey.getSubkeys()[0]! as any;
    const revokedSub = await sub.revoke(g.privateKey.keyPacket, { flag: openpgp.enums.reasonForRevocation.keyCompromised });
    const whole = g.privateKey as any;
    whole.subkeys[0] = revokedSub;
    const s = await pgpVerify(entity, sig, [contact(mine, { publicData: whole.toPublic().armor() })], ANN);
    expect(s).toMatchObject({ status: "expired", message: expect.stringMatching(/revoked/) });
  });

  it("does not open mail that unpacks to more than the limit", async () => {
    const me = await stored((await makePgp("me@example.org")).privateArmored);
    const big = await openpgp.encrypt({ message: await openpgp.createMessage({ binary: Buffer.alloc(300_000) }), encryptionKeys: await openpgp.readKey({ armoredKey: me.publicData }),
      config: { preferredCompressionAlgorithm: openpgp.enums.compression.zlib } }) as string;
    expect(big.length).toBeLessThan(20_000);
    const d = await pgpDecrypt(big, [me], [], ANN, 100_000);
    expect(d).toEqual({ info: { protocol: "pgp", status: "failed", message: "Not opened: the content is too large once unpacked." } });
    expect(((await pgpDecrypt(big, [me], [], ANN)) as any).data.length).toBe(300_000);
  });
});

describe("who issued a certificate", () => {
  const x = (c: Cert) => new X509Certificate(c.certDer);
  const root = makeCert({ cn: "Root", ca: true, keyIndex: 2, eku: "none" });
  const leaf = (issuer: Cert, o: Parameters<typeof makeCert>[0] = {}) => makeCert({ email: ANN, keyIndex: 1, issuer, ...o });
  const ca = (o: Parameters<typeof makeCert>[0] = {}) => makeCert({ cn: "CA", ca: true, keyIndex: 3, eku: "none", issuer: root, ...o });
  const leads = (c: Cert, ...pool: Cert[]) => chainTo(x(c), pool.map(x), [x(root)], new Date())?.subject ?? null;
  const { asn1 } = forge;
  const seq = (...v: any[]) => asn1.create(asn1.Class.UNIVERSAL, asn1.Type.SEQUENCE, true, v);
  const names = (tag: 0 | 1, ...bases: any[]) => asn1.create(asn1.Class.CONTEXT_SPECIFIC, tag, true, bases.map((b) => seq(b)));
  const mail = (v: string) => asn1.create(asn1.Class.CONTEXT_SPECIFIC, 1, false, v), dns = (v: string) => asn1.create(asn1.Class.CONTEXT_SPECIFIC, 2, false, v);
  const dir = (name: string) => asn1.create(asn1.Class.CONTEXT_SPECIFIC, 4, true, [(forge.pki as any).distinguishedNameToAsn1({ attributes: [{ type: forge.pki.oids.commonName, valueTagClass: asn1.Type.UTF8, value: name }] })]);
  const limits = (...parts: any[]) => ({ extra: [{ id: "2.5.29.30", critical: true, value: asn1.toDer(seq(...parts)).getBytes() }] });

  it("follows CAs to a root", () => {
    expect(leads(leaf(root))).toContain("Root");
    const c = ca();
    expect(leads(leaf(c), c)).toContain("Root");
    expect(leads(leaf(c))).toBeNull();
    const mailCa = ca({ eku: "email" });
    expect(leads(leaf(mailCa), mailCa)).toContain("Root");
  });

  it("not through a CA that is for something else", () => {
    const c = ca({ eku: "server" });
    expect(leads(leaf(c), c)).toBeNull();
  });

  it("only for the names a CA may issue for", () => {
    const allowed = (...parts: any[]) => { const c = ca(limits(...parts)); return !!leads(leaf(c), c); };
    expect(allowed(names(0, mail("example.org")))).toBe(true);
    expect(allowed(names(0, mail(ANN)))).toBe(true);
    expect(allowed(names(0, mail(".example.org")))).toBe(false); // hosts below it, not itself
    expect(allowed(names(0, mail("example.com")))).toBe(false);
    expect(allowed(names(0, mail("example.com"), mail("example.org")))).toBe(true);
    expect(allowed(names(1, mail("example.org")))).toBe(false);
    expect(allowed(names(1, mail("example.com")))).toBe(true);
    expect(allowed(names(0, dns("example.com")))).toBe(true); // the signer has no such name
    expect(allowed(names(0, dir("Somebody else")))).toBe(false);
    expect(allowed(names(0, dir("Test Person")))).toBe(true);
    expect(allowed(names(1, dir("Test Person")))).toBe(false);
    expect(allowed(seq())).toBe(false); // cannot be read
  });

  it("not with a critical extension that is not understood, or a signature with SHA-1", () => {
    const odd = (critical: boolean) => ({ extra: [{ id: "1.2.3.4", critical, value: asn1.toDer(seq()).getBytes() }] });
    expect(leads(leaf(root, odd(false)))).toContain("Root");
    expect(leads(leaf(root, odd(true)))).toBeNull();
    const c = ca(odd(true));
    expect(leads(leaf(c), c)).toBeNull();
    expect(leads(leaf(root, { md: "sha1" }))).toBeNull();
    const old = ca({ md: "sha1" });
    expect(leads(leaf(old), old)).toBeNull();
  });
});

describe("S/MIME signatures and the part they were sent with", () => {
  const c = makeCert({ email: ANN, keyIndex: 1 });
  const key = { ...parseSmime([{ name: "c.pem", data: Buffer.from(c.certPem + c.keyPem) }]).keys[0]!, id: "c" };

  it("refuses a detached signature that carries content of its own", () => {
    const p7 = forge.pkcs7.createSignedData();
    p7.content = forge.util.createBuffer(entity.toString("latin1"));
    p7.addCertificate(c.cert);
    p7.addSigner({ key: c.key as any, certificate: c.cert, digestAlgorithm: forge.pki.oids.sha256!, authenticatedAttributes: [
      { type: forge.pki.oids.contentType!, value: forge.pki.oids.data }, { type: forge.pki.oids.messageDigest! }] });
    p7.sign();
    const opaque = readSigned(Buffer.from(forge.asn1.toDer(p7.toAsn1()).getBytes(), "latin1"));
    expect(opaque.verify(null, [key], ANN).status).toBe("valid"); // on its own it is an ordinary signed message
    for (const part of [entity, Buffer.from("Content-Type: text/plain\r\n\r\nOther\r\n")]) expect(opaque.verify(part, [key], ANN).status).toBe("invalid");
    expect(readSigned(smimeSign(entity, key)).verify(entity, [key], ANN)).toMatchObject({ status: "valid", revocationUnchecked: true });
  });

  it("finds the signer it names first, and looks at no more than 32 certificates", () => {
    const others = Array.from({ length: 40 }, () => makeCert({ email: "other@example.org", keyIndex: 0 }));
    const signedWith = (certs: Cert[]) => {
      const p7 = forge.pkcs7.createSignedData();
      p7.content = forge.util.createBuffer(entity.toString("latin1"));
      certs.forEach((x) => p7.addCertificate(x.cert));
      p7.addSigner({ key: c.key as any, certificate: c.cert, digestAlgorithm: forge.pki.oids.sha256!, authenticatedAttributes: [
        { type: forge.pki.oids.contentType!, value: forge.pki.oids.data }, { type: forge.pki.oids.messageDigest! }] });
      p7.sign({ detached: true });
      return readSigned(Buffer.from(forge.asn1.toDer(p7.toAsn1()).getBytes(), "latin1"));
    };
    // two certificates for the same key: the one it names is the signer
    const twin = makeCert({ email: "twin@example.org", keyIndex: 1 });
    expect(signedWith([twin, ...others.slice(0, 5), c]).verify(entity, [], ANN).signer!.emails).toEqual([ANN]);
    expect(signedWith([...others, c]).verify(entity, [], ANN).status).toBe("invalid");
  });
});
