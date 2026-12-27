import { simpleParser } from "mailparser";
import { pool } from "../db.ts";
import { baseSubject } from "../threads.ts";
import { addrOf, fromAddress, type EncryptionInfo, type Protocol, type SecurityInfo, type SignatureInfo, type SignatureStatus, type StoredKey } from "./types.ts";
import {
  assemblePgpEncrypted, assembleSigned, assembleSmimeEnveloped, entityOf, headerValue, parseContentType, parseHeaders, partBody,
  secureKindOf, splitMessage, splitMultipart, trimTrailingCrlf, type Header,
} from "./mime.ts";
import { pgpDecrypt, pgpEncrypt, pgpSign, pgpVerify } from "./pgp.ts";
import { readSigned, smimeDecrypt, smimeEncrypt, smimeSign } from "./smime.ts";
import { encryptionKey, knownKeys, ownEncryptionKey, privateKeys, signingKey } from "./store.ts";

const httpError = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });
export interface SecurityRequest { sign: boolean; encrypt: boolean; protocol: Protocol }
const label = (p: Protocol) => (p === "pgp" ? "PGP key" : "S/MIME certificate");

/** The encryption key for every recipient, or a 400 that names all recipients without one. */
export async function recipientKeys(owner: string, recipients: string[], protocol: Protocol): Promise<StoredKey[]> {
  const found: StoredKey[] = [], missing: string[] = [];
  for (const r of [...new Set(recipients.map(addrOf))]) {
    const k = await encryptionKey(owner, r, protocol);
    k ? found.push(k) : missing.push(r);
  }
  if (missing.length) throw httpError(400, `Cannot encrypt: no ${label(protocol)} for ${missing.join(", ")}. Import their ${protocol === "pgp" ? "public key" : "certificate"} under Settings > (account) > Encryption, or turn encryption off.`);
  return found;
}

/** What stands outside for a subject that is only inside the encrypted part ("..." as most mail programs write it, "[...]" in RFC 9788). */
const HIDDEN = ["...", "[...]"];
/**
 * Whether an encrypted message must not show its subject outside: it answers or passes on one whose own subject was only
 * inside the encryption, or continues a conversation with one. Other mail keeps its subject readable.
 */
async function subjectIsSecret(owner: string, raw: Buffer): Promise<boolean> {
  const hs = parseHeaders(splitMessage(raw).head);
  const line = hs.find((h) => h.name.toLowerCase() === "subject");
  const subject = line ? (await simpleParser(Buffer.from(`${line.raw}\r\n\r\n`, "latin1"))).subject?.trim() : "";
  if (!subject) return false;
  const ids = ["in-reply-to", "references"].flatMap((n) => (headerValue(hs, n) ?? "").split(/\s+/)).filter(Boolean);
  const mine = "from messages m join folders f on f.id = m.folder_id join accounts a on a.id = f.account_id where a.owner = $1";
  const { rowCount: answered } = await pool.query(`select 1 ${mine} and m.message_id = any($2::text[]) and (m.subject_inner or m.subject = any($3::text[])) limit 1`, [owner, ids, HIDDEN]);
  if (answered) return true;
  const base = baseSubject(subject);
  return (await pool.query(`select distinct m.subject ${mine} and m.subject_inner`, [owner])).rows.some((r) => baseSubject(r.subject) === base);
}

/** The subject put inside, for the part that is encrypted, and "..." outside. */
function hideSubject(raw: Buffer): { outer: Header[]; entity: Buffer } {
  const { outer, entity } = entityOf(raw);
  const subject = outer.find((h) => h.name.toLowerCase() === "subject");
  if (!subject) return { outer, entity };
  const { head, body } = splitMessage(entity);
  const lines = parseHeaders(head).map((h) => (h.name.toLowerCase() === "content-type" ? `${h.raw.trimEnd().replace(/;$/, "")};\r\n protected-headers="v1"` : h.raw));
  return {
    outer: outer.map((h) => (h === subject ? { name: "Subject", value: HIDDEN[0]!, raw: `Subject: ${HIDDEN[0]}` } : h)),
    entity: Buffer.concat([Buffer.from([...lines, subject.raw].join("\r\n") + "\r\n\r\n", "latin1"), body]),
  };
}

/**
 * Sign and/or encrypt a finished message. The message's own headers stay readable (a mail server needs them to deliver it);
 * the content is wrapped as multipart/signed, multipart/encrypted (PGP/MIME) or application/pkcs7-mime (S/MIME).
 * Signing happens first, so what gets encrypted is the signed message. Only a subject that came to you hidden stays hidden.
 */
export async function protectMessage(owner: string, raw: Buffer, from: string, recipients: string[], req: SecurityRequest): Promise<Buffer> {
  if (!req.sign && !req.encrypt) return raw;
  const me = addrOf(from);
  let own: StoredKey | null = null;
  if (req.sign) {
    own = await signingKey(owner, me, req.protocol);
    if (!own) throw httpError(400, `You have no valid ${label(req.protocol)} for ${me}, so this message cannot be signed. Add one under Settings > (account) > Encryption.`);
  }
  const targets: StoredKey[] = [];
  if (req.encrypt) {
    targets.push(...await recipientKeys(owner, recipients, req.protocol));
    const self = await encryptionKey(owner, me, req.protocol); // so the copy in Sent stays readable to you
    if (self && !targets.some((t) => t.id === self.id)) targets.push(self);
  }

  let { outer, entity } = req.encrypt && await subjectIsSecret(owner, raw) ? hideSubject(raw) : entityOf(raw);
  let msg = raw;
  if (own) {
    const bytes = trimTrailingCrlf(entity);
    msg = req.protocol === "pgp"
      ? assembleSigned(outer, entity, { protocol: "application/pgp-signature", micalg: "pgp-sha256", sigType: "application/pgp-signature", sigName: "signature.asc", signature: Buffer.from(await pgpSign(bytes, own)), sigEncoding: "7bit" })
      : assembleSigned(outer, entity, { protocol: "application/pkcs7-signature", micalg: "sha-256", sigType: "application/pkcs7-signature", sigName: "smime.p7s", signature: smimeSign(bytes, own), sigEncoding: "base64" });
    ({ outer, entity } = entityOf(msg));
  }
  if (req.encrypt) {
    msg = req.protocol === "pgp" ? assemblePgpEncrypted(outer, await pgpEncrypt(entity, targets)) : assembleSmimeEnveloped(outer, smimeEncrypt(entity, targets));
  }
  return msg;
}

/**
 * A draft of a message marked for encryption, encrypted to the sender's own key only, so the copy on the mail server is not
 * readable there. The headers are treated as on a sent message. Null when the sender has no own key to decrypt it with again.
 */
export async function encryptDraft(owner: string, raw: Buffer, from: string, protocol: Protocol): Promise<Buffer | null> {
  const self = await ownEncryptionKey(owner, addrOf(from), protocol);
  if (!self) return null;
  const { outer, entity } = await subjectIsSecret(owner, raw) ? hideSubject(raw) : entityOf(raw);
  return protocol === "pgp" ? assemblePgpEncrypted(outer, await pgpEncrypt(entity, [self])) : assembleSmimeEnveloped(outer, smimeEncrypt(entity, [self]));
}

/** Open a draft saved by encryptDraft. Plain drafts come back unchanged; one that cannot be decrypted is a 400. */
export async function openDraft(owner: string, raw: Buffer): Promise<{ raw: Buffer; encrypted: Protocol | null }> {
  const kind = secureKindOf(headerValue(parseHeaders(splitMessage(raw).head), "content-type"));
  if (kind !== "pgp-encrypted" && kind !== "smime-encrypted") return { raw, encrypted: null };
  const { inner, security } = await inspectSecure(owner, raw);
  if (security.encryption?.status !== "decrypted") throw httpError(400, "This draft is encrypted with a key you do not have here, so it cannot be edited.");
  return { raw: inner, encrypted: kind === "pgp-encrypted" ? "pgp" : "smime" };
}

// ------------------------------------------------------------------ reading
/**
 * Header fields that a signed or encrypted part may carry itself, so that they are protected too: these replace the outer
 * ones, which may only be a placeholder such as "...".
 */
const PROTECTED = new Set(["subject", "to", "cc", "reply-to", "date", "message-id", "in-reply-to", "references"]);

/** A header line as every parser reads it: a printable name, and no line that some would take for the empty one that ends the headers. Null when it is none. */
function plainHeader(h: Header): string | null {
  if (!/^[!-9;-~]+$/.test(h.name) || !h.raw.startsWith(h.name)) return null;
  return h.raw.replace(/\r\n/g, "\n").replace(/[\x00-\x08\x0b-\x1f\x7f]/g, " ").split("\n").filter((l, i) => i === 0 || l.trim()).join("\r\n");
}
const block = (hs: Header[]) => hs.map(plainHeader).filter((l) => l !== null).map((l) => l + "\r\n").join("");

/**
 * The outer headers in front of a part opened from inside them, and whether the part carried header fields of its own, which
 * then replace the outer ones. The part's body stays the body whatever the outer lines are, so what was signed or encrypted
 * is what is shown, all of it and nothing else. A From inside is not taken: the sender shown stays the outer one, which the
 * signature, the mail server's checks and the warnings are all judged against.
 */
export function joinPart(outerHeaders: Header[], part: Buffer): { message: Buffer; protectedHeaders: boolean } {
  const { head, body } = splitMessage(part);
  const inner = parseHeaders(head);
  const lower = (h: Header) => h.name.toLowerCase();
  const own = new Set(inner.map(lower).filter((n) => PROTECTED.has(n)));
  const outer = outerHeaders.filter((h) => !lower(h).startsWith("content-") && !own.has(lower(h)));
  // (a line of the part's own ends the outer lines, in case the part begins with something that reads as a continuation)
  const front = block(outer) + (/^[ \t]/.test(head) ? "MIME-Version: 1.0\r\n" : "");
  if (!own.size) return { message: Buffer.concat([Buffer.from(front, "latin1"), part]), protectedHeaders: false };
  // the outer headers as the sender sent them (HP-Outer, RFC 9788) are only a record of what was outside
  const kept = inner.filter((h) => !["from", "hp-outer"].includes(lower(h)));
  return { message: Buffer.concat([Buffer.from(front + block(kept) + "\r\n", "latin1"), body]), protectedHeaders: true };
}

/** Of the signatures found in the layers of a message, the one that says the least good about it. */
const SIGNATURE_RANK: SignatureStatus[] = ["valid", "untrusted", "expired", "mismatch", "unknown-key", "invalid"];
function worstSignature(a?: SignatureInfo, b?: SignatureInfo): SignatureInfo | undefined {
  if (!a || !b) return a ?? b;
  const rank = (s: SignatureInfo) => SIGNATURE_RANK.indexOf(s.status) * 2 + (s.revocationUnchecked ? 1 : 0);
  return rank(b) > rank(a) ? b : a;
}
/** The same for encryption: a layer that could not be opened, or that nothing vouches for, is said of the whole. */
function worstEncryption(a?: EncryptionInfo, b?: EncryptionInfo): EncryptionInfo | undefined {
  if (!a || !b) return a ?? b;
  const rank = (e: EncryptionInfo) => ["decrypted", "no-key", "failed"].indexOf(e.status) * 2 + (e.authenticated === false ? 1 : 0);
  const worst = rank(b) > rank(a) ? b : a;
  return a.authenticated === false || b.authenticated === false ? { ...worst, authenticated: false } : worst;
}

/**
 * Open a protected message: decrypt it if it is encrypted, check any signature, and return the message to show
 * (the inner content, with the outer headers) together with what was found. Plain messages come back unchanged.
 */
/**
 * `sender` is the address the reader shows for this message (the mail server's envelope From): a signature is judged against
 * exactly that address. Without it the From header is read with the same parser that reads addresses everywhere else.
 */
export async function inspectSecure(owner: string, raw: Buffer, depth = 0, sender?: string): Promise<{ inner: Buffer; security: SecurityInfo }> {
  const { head, body } = splitMessage(raw);
  const hs = parseHeaders(head);
  const kind = secureKindOf(headerValue(hs, "content-type"));
  if (!kind || depth > 2) return { inner: raw, security: {} };
  const outer = hs.filter((h) => !/^content-/i.test(h.name));
  const from = (sender ?? fromAddress(headerValue(hs, "from") ?? "")).trim().toLowerCase();
  const { params } = parseContentType(headerValue(hs, "content-type"));
  const inside = async (part: Buffer) => {
    const { message, protectedHeaders } = joinPart(outer, part);
    const nested = await inspectSecure(owner, message, depth + 1, from);
    if (protectedHeaders) nested.security.protectedHeaders = true;
    return nested;
  };

  try {
    if (kind === "pgp-signed" || kind === "smime-signed") {
      const parts = splitMultipart(body, params.boundary ?? "");
      if (parts.length < 2) throw new Error("the signature part is missing");
      const known = await knownKeys(owner);
      const sigBody = partBody(parts[1]!).body;
      const signature = kind === "pgp-signed" ? await pgpVerify(parts[0]!, sigBody.toString("utf8"), known.filter((k) => k.kind === "pgp"), from)
        : readSigned(sigBody).verify(parts[0]!, known.filter((k) => k.kind === "smime"), from);
      const nested = await inside(parts[0]!);
      return { inner: nested.inner, security: { ...nested.security, signature: worstSignature(signature, nested.security.signature) } };
    }
    if (kind === "smime-opaque-signed") {
      const cms = readSigned(partBody(Buffer.concat([Buffer.from(hs.filter((h) => /^content-/i.test(h.name)).map((h) => h.raw).join("\r\n") + "\r\n\r\n", "latin1"), body])).body);
      const known = (await knownKeys(owner)).filter((k) => k.kind === "smime");
      const signature = cms.verify(null, known, from);
      const nested = await inside(cms.content ?? Buffer.alloc(0));
      return { inner: nested.inner, security: { ...nested.security, signature: worstSignature(signature, nested.security.signature) } };
    }
    if (kind === "pgp-encrypted") {
      const parts = splitMultipart(body, params.boundary ?? "");
      if (parts.length < 2) throw new Error("the encrypted part is missing");
      const r = await pgpDecrypt(partBody(parts[1]!).body.toString("utf8"), await privateKeys(owner, "pgp"), (await knownKeys(owner)).filter((k) => k.kind === "pgp"), from);
      if (!("data" in r)) return { inner: raw, security: { encryption: r.info } };
      const nested = await inside(r.data);
      return { inner: nested.inner, security: { ...nested.security, encryption: worstEncryption(nested.security.encryption, r.info), signature: worstSignature(nested.security.signature, r.signature) } };
    }
    // smime-encrypted
    const der = partBody(Buffer.concat([Buffer.from(hs.filter((h) => /^content-/i.test(h.name)).map((h) => h.raw).join("\r\n") + "\r\n\r\n", "latin1"), body])).body;
    const plain = smimeDecrypt(der, await privateKeys(owner, "smime"));
    if (plain === "no-key") return { inner: raw, security: { encryption: { protocol: "smime", status: "no-key", message: "This message is encrypted for a certificate you do not have." } } };
    const nested = await inside(plain);
    // CMS enveloped data carries no integrity check: only a valid signature by the sender vouches for what was decrypted
    const sig = nested.security.signature;
    const authenticated = sig?.status === "valid" && !!from && !!sig.signer?.emails.includes(from);
    const message = authenticated ? "Decrypted with your certificate." : "Decrypted with your certificate, but it is not signed by the sender, so it may have been changed on the way. Remote content is not loaded.";
    return { inner: nested.inner, security: { ...nested.security, encryption: worstEncryption({ protocol: "smime", status: "decrypted", message, authenticated }, nested.security.encryption) } };
  } catch (e: any) {
    const protocol: Protocol = kind.startsWith("pgp") ? "pgp" : "smime";
    const msg = `This ${protocol === "pgp" ? "PGP" : "S/MIME"} message could not be processed (${e.message}).`;
    return { inner: raw, security: kind.includes("encrypted") ? { encryption: { protocol, status: "failed", message: msg } } : { signature: { protocol, status: "invalid", message: msg } } };
  }
}
