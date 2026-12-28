import forge from "node-forge";
import type { X509Certificate } from "node:crypto";

/**
 * Whether a certificate leads to a trusted root, judged as RFC 5280 section 6 asks for email: every CA on the way may issue
 * certificates, is meant for email if it says what it is for, and allows the names of the ones below it. Read from the DER,
 * so any key type works.
 */

const { asn1 } = forge;
const der = (s: string): any => asn1.fromDer(forge.util.createBuffer(s), { decodeBitStrings: false } as any);
const oidOf = (o: any): string => asn1.derToOid(o.value);
const context = (n: any, tag?: number) => n.tagClass === asn1.Class.CONTEXT_SPECIFIC && (tag === undefined || n.type === tag);

export const CLOCK_SKEW_MS = 5 * 60_000;
const EMAIL_PROTECTION = "1.3.6.1.5.5.7.3.4", ANY_EKU = "2.5.29.37.0", EMAIL_ATTRIBUTE = "1.2.840.113549.1.9.1";
/** Whether a certificate that says what it is for (extended key usage) may be used for email. */
export const forEmail = (c: X509Certificate) => { const eku = c.keyUsage as string[] | undefined; return !eku?.length || eku.includes(EMAIL_PROTECTION) || eku.includes(ANY_EKU); };

/** Extensions that are handled here or by Node, or change nothing for this use; an unknown critical one means "do not rely on this". */
const UNDERSTOOD = new Set(["2.5.29.19", "2.5.29.15", "2.5.29.37", "2.5.29.17", "2.5.29.18", "2.5.29.30", "2.5.29.14", "2.5.29.35", "2.5.29.32", "2.5.29.33", "2.5.29.36", "2.5.29.54", "2.5.29.31", "1.3.6.1.5.5.7.1.1"]);

/** Algorithms a certificate may be signed with. Not MD5 or SHA-1: collisions can be made to order, so they no longer show who issued it. */
const SIGNED_WITH = new Set([
  "1.2.840.113549.1.1.14", "1.2.840.113549.1.1.11", "1.2.840.113549.1.1.12", "1.2.840.113549.1.1.13", // RSA with SHA-224, 256, 384, 512
  "1.2.840.10045.4.3.1", "1.2.840.10045.4.3.2", "1.2.840.10045.4.3.3", "1.2.840.10045.4.3.4", // ECDSA with the same
  "1.3.101.112", "1.3.101.113", // Ed25519, Ed448
]);
const RSA_PSS = "1.2.840.113549.1.1.10";
const PSS_HASHES = new Set(["2.16.840.1.101.3.4.2.4", "2.16.840.1.101.3.4.2.1", "2.16.840.1.101.3.4.2.2", "2.16.840.1.101.3.4.2.3"]);

type Name = { oid: string; text: string }[][];
interface Facts { serial: string; issuer: string; subject: Name; emails: string[]; altForms: Set<number>; extensions: Map<string, any>; critical: string[]; soundSignature: boolean }

const text = (n: any): string => {
  const b = Buffer.from(String(n.value), "latin1");
  const s = n.type === asn1.Type.BMPSTRING ? b.subarray(0, b.length & ~1).swap16().toString("utf16le") : n.type === asn1.Type.UTF8 ? b.toString("utf8") : b.toString("latin1");
  return s.trim().replace(/\s+/g, " ").toLowerCase();
};
const nameOf = (n: any): Name => (n.value as any[]).map((rdn) => (rdn.value as any[]).map((atv) => ({ oid: oidOf(atv.value[0]), text: text(atv.value[1]) })));

/** What is needed of a certificate; throws when its structure cannot be read. */
function facts(c: X509Certificate): Facts {
  const [tbs, alg] = der(c.raw.toString("latin1")).value;
  const f: any[] = tbs.value, at = context(f[0], 0) ? 1 : 0; // the optional [0] version comes first
  const extensions = new Map<string, any>(), critical: string[] = [];
  for (const e of f.find((x) => context(x, 3))?.value?.[0]?.value ?? []) {
    const oid = oidOf(e.value[0]);
    if (extensions.has(oid)) throw new Error("the same extension twice");
    extensions.set(oid, e.value[e.value.length - 1].value);
    if (e.value.length > 2 && e.value[1].value !== "\0") critical.push(oid);
  }
  const alt: any[] = extensions.has("2.5.29.17") ? der(extensions.get("2.5.29.17")).value : [];
  const subject = nameOf(f[at + 4]);
  const oid = oidOf(alg.value[0]);
  const pssHash = oid === RSA_PSS ? (alg.value[1]?.value as any[] | undefined)?.find((x) => context(x, 0)) : undefined; // left out, it is SHA-1
  return {
    serial: forge.util.bytesToHex(f[at].value), issuer: asn1.toDer(f[at + 2]).getBytes(), subject, extensions, critical,
    emails: [...subject.flat().filter((a) => a.oid === EMAIL_ATTRIBUTE).map((a) => a.text), ...alt.filter((n) => context(n, 1)).map((n) => String(n.value).trim().toLowerCase())],
    altForms: new Set(alt.filter((n) => context(n)).map((n) => n.type)),
    soundSignature: SIGNED_WITH.has(oid) || !!pssHash && PSS_HASHES.has(oidOf(pssHash.value[0].value[0])),
  };
}

/** Whether `c` is the certificate that a signature names by its issuer (a DER node) and serial number. */
export function isNamed(c: X509Certificate, issuer: any, serial: any): boolean {
  try { const f = facts(c); return f.serial === forge.util.bytesToHex(serial.value) && f.issuer === asn1.toDer(issuer).getBytes(); } catch { return false; }
}

/** Whether `c` may issue the certificate below it: a CA (basicConstraints cA), allowed to sign certificates, valid at `at`,
 *  and with no more intermediates below it than its pathLenConstraint allows. */
function canIssue(c: X509Certificate, f: Facts, intermediatesBelow: number, at: Date): boolean {
  if (!c.ca || +at < +new Date(c.validFrom) - CLOCK_SKEW_MS || +at > +new Date(c.validTo) + CLOCK_SKEW_MS) return false;
  if (f.extensions.has("2.5.29.15")) { // keyUsage: keyCertSign is bit 5
    const bits: string = der(f.extensions.get("2.5.29.15")).value;
    if (!(bits.length > 1 && (bits.charCodeAt(1) & 0x04))) return false;
  }
  if (f.extensions.has("2.5.29.19")) { // basicConstraints: optional pathLenConstraint
    const len = (der(f.extensions.get("2.5.29.19")).value as any[]).find((x) => x.type === asn1.Type.INTEGER);
    if (len && intermediatesBelow > parseInt(forge.util.bytesToHex(len.value) || "0", 16)) return false;
  }
  return true;
}

/** An address within an rfc822Name constraint: one mailbox, all of one host, or (starting with a dot) all hosts of a domain. */
function emailWithin(c: string, email: string): boolean {
  const host = email.slice(email.lastIndexOf("@") + 1);
  return c.includes("@") ? c === email : c.startsWith(".") ? host.endsWith(c) : host === c;
}
const nameWithin = (base: Name, name: Name) => base.length <= name.length &&
  base.every((rdn, i) => rdn.length === name[i]!.length && rdn.every((a, j) => a.oid === name[i]![j]!.oid && a.text === name[i]![j]!.text));

/**
 * Whether a CA's name constraints (RFC 5280 section 4.2.1.10) allow the certificates below it, the signer first. Addresses and
 * subjects are checked; when names of another kind are constrained and the signer has such names, or something in the
 * extension cannot be read, the answer is no.
 */
function allows(ca: Facts, below: Facts[]): boolean {
  if (!ca.extensions.has("2.5.29.30")) return true;
  const emails: [string[], string[]] = [[], []], dirs: [Name[], Name[]] = [[], []]; // permitted, excluded
  const signer = below[0]!;
  for (const part of der(ca.extensions.get("2.5.29.30")).value as any[]) {
    if (!context(part, 0) && !context(part, 1)) return false;
    for (const subtree of part.value as any[]) {
      const base = subtree.value[0];
      if (!base || !context(base)) return false;
      if (base.type === 1) emails[part.type as 0 | 1].push(String(base.value).trim().toLowerCase());
      else if (base.type === 4) dirs[part.type as 0 | 1].push(nameOf(base.value[0]));
      else if (signer.altForms.has(base.type)) return false;
    }
  }
  const ok = <T, V>([permitted, excluded]: [T[], T[]], within: (c: T, v: V) => boolean, v: V) => (!permitted.length || permitted.some((c) => within(c, v))) && !excluded.some((c) => within(c, v));
  return signer.emails.every((e) => ok(emails, emailWithin, e)) && below.every((b) => !b.subject.length || ok(dirs, nameWithin, b.subject));
}

/** The root that `signer` leads to through the certificates in `pool`, or null. */
export function chainTo(signer: X509Certificate, pool: X509Certificate[], roots: X509Certificate[], at: Date): X509Certificate | null {
  const sound = (f: Facts) => f.critical.every((o) => UNDERSTOOD.has(o));
  const isRoot = (c: X509Certificate) => roots.some((r) => r.fingerprint256 === c.fingerprint256);
  try {
    let cur = signer;
    const below = [facts(signer)];
    if (!sound(below[0]!)) return null;
    for (let depth = 0; depth < 6; depth++) {
      if (isRoot(cur)) return cur;
      if (!below[depth]!.soundSignature) return null;
      let up: { c: X509Certificate; f: Facts } | undefined;
      for (const c of [...pool, ...roots]) {
        if (c.fingerprint256 === cur.fingerprint256 || !cur.checkIssued(c)) continue;
        try {
          const f = facts(c);
          if (canIssue(c, f, depth, at) && sound(f) && forEmail(c) && allows(f, below) && cur.verify(c.publicKey)) { up = { c, f }; break; }
        } catch { /* one that cannot be read vouches for nothing */ }
      }
      if (!up) return null;
      below.push(up.f); cur = up.c;
    }
    return isRoot(cur) ? cur : null;
  } catch { return null; }
}
