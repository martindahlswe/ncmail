import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hasOpenssl, makeCert, openssl, type Cert } from "./secure-fixtures.ts";

/**
 * People's certificates kept by the computer (the macOS keychain, the Windows certificate store), which the desktop app
 * hands the service as a PEM file (NCMAIL_TRUSTED_CERTS): such a certificate vouches for itself, for the addresses it names.
 * Checked in-process with signatures made by openssl; no servers.
 */
const dir = mkdtempSync(join(tmpdir(), "ncmail-system-certs-"));
const FILE = join(dir, "certs.pem");
process.env.NCMAIL_TRUSTED_CERTS = FILE;
process.env.NCMAIL_TRUSTED_CERTS_SOURCE = "your keychain";
const { readSigned, systemCerts } = await import("../src/secure/smime.ts");

const sign = (c: Cert, opts: { withCert?: boolean } = {}) => openssl(
  ["smime", "-sign", "-nodetach", "-binary", "-outform", "DER", "-in", "@in.txt", "-signer", "@c.pem", "-inkey", "@k.pem", ...(opts.withCert === false ? ["-nocerts"] : [])],
  undefined, { "in.txt": "Content-Type: text/plain\r\n\r\nHello\r\n", "c.pem": c.certPem, "k.pem": c.keyPem });
const check = (der: Buffer, from: string) => readSigned(der).verify(null, [], from);
const keychain = (...certs: Cert[]) => writeFileSync(FILE, certs.map((c) => c.certPem).join("\n"));

describe.skipIf(!hasOpenssl)("certificates from the computer's own store", () => {
  const signer = makeCert({ email: "signer@example.org", cn: "Signer", keyIndex: 1 });

  it("leaves a self-made certificate untrusted while the store does not hold it", () => {
    rmSync(FILE, { force: true });
    expect(check(sign(signer), "signer@example.org").status).toBe("untrusted");
    keychain(makeCert({ email: "someone.else@example.org", cn: "Someone else", keyIndex: 2 }));
    expect(check(sign(signer), "signer@example.org").status).toBe("untrusted");
  });

  it("trusts it for its address once the store holds it, and says where it was found", () => {
    keychain(makeCert({ email: "someone.else@example.org", cn: "Someone else", keyIndex: 2 }), signer);
    const r = check(sign(signer), "Signer@Example.org");
    expect(r.status).toBe("valid");
    expect(r.message).toBe("The signature is correct and the certificate is the one your keychain holds for signer@example.org.");
  });

  it("checks a signature that carries no certificate with the one in the store", () => {
    expect(check(sign(signer, { withCert: false }), "signer@example.org").status).toBe("valid");
  });

  it("still ties the signature to the sender", () => {
    expect(check(sign(signer), "boss@example.org").status).toBe("mismatch");
  });

  it("does not let a CA certificate in the store vouch for what it issued", () => {
    const ca = makeCert({ cn: "Home CA", email: "ca@example.org", ca: true, keyIndex: 3 });
    const leaf = makeCert({ email: "leaf@example.org", cn: "Leaf", keyIndex: 4, issuer: { cert: ca.cert, key: ca.key } });
    keychain(ca);
    expect(systemCerts()).toEqual([]);
    expect(check(sign(leaf), "leaf@example.org").status).toBe("untrusted");
  });

  it("does not trust an expired certificate because the store holds it", () => {
    const old = makeCert({ email: "old@example.org", cn: "Old", keyIndex: 5, startDaysAgo: 400, days: -10 });
    keychain(old);
    expect(check(sign(old), "old@example.org").status).toBe("expired");
  });
});
