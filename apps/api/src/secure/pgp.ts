import * as openpgp from "openpgp";
import { EMAIL, mailOnly, usable, type EncryptionInfo, type ParsedKey, type ParseResult, type SignatureInfo, type StoredKey } from "./types.ts";

const ARMOR = /-----BEGIN PGP (PUBLIC|PRIVATE) KEY BLOCK-----/;

const emailsOf = (userIds: string[]) => [...new Set(userIds.flatMap((u) => (u.match(EMAIL) ?? []).map((e) => e.toLowerCase())))];
const nameOf = (userIds: string[]) => userIds[0]?.replace(/<[^>]*>/, "").replace(/\(.*?\)/g, "").trim() ?? "";

/** Read keys from an OpenPGP file: ASCII-armored (.asc, .pgp, .key) or binary (.gpg, .pgp, .pub), one key or a whole keyring. */
export async function parsePgp(data: Buffer, passphrase?: string): Promise<ParseResult> {
  const keys: ParsedKey[] = [], revoked: ParsedKey[] = [], errors: string[] = [];
  let needsPassword = false;
  let list: openpgp.Key[];
  try {
    const text = data.toString("utf8");
    if (ARMOR.test(text)) {
      // an armored file can hold several blocks (a keyring export, or a public key followed by a private one)
      const blocks = text.match(/-----BEGIN PGP (?:PUBLIC|PRIVATE) KEY BLOCK-----[\s\S]*?-----END PGP (?:PUBLIC|PRIVATE) KEY BLOCK-----/g) ?? [];
      list = (await Promise.all(blocks.map((b) => openpgp.readKeys({ armoredKeys: b })))).flat();
    } else list = await openpgp.readKeys({ binaryKeys: data });
  } catch (e: any) { return { keys, errors: [`Not a readable OpenPGP key (${e.message})`] }; }

  // a public and a private block for the same key are one key
  const byFp = new Map<string, openpgp.Key>();
  for (const k of list) { const fp = k.getFingerprint(); if (!byFp.has(fp) || k.isPrivate()) byFp.set(fp, k); }
  // one revoked copy is enough: the revocation is signed by the key itself
  const revokedCopies = new Map<string, openpgp.Key>();
  for (const k of list) if (await k.isRevoked().catch(() => false)) revokedCopies.set(k.getFingerprint(), k);

  for (const k of byFp.values()) {
    try {
      const userIds = k.getUserIDs();
      const gone = revokedCopies.get(k.getFingerprint());
      if (gone) {
        errors.push(`The key for ${userIds[0] ?? k.getFingerprint()} has been revoked`);
        revoked.push({ ...factsOf(gone), hasPrivate: false, notAfter: null, canSign: false, canEncrypt: false, publicData: (gone.isPrivate() ? (gone as openpgp.PrivateKey).toPublic() : gone).armor() });
        continue;
      }
      let privateData: string | undefined;
      if (k.isPrivate()) {
        let priv = k as openpgp.PrivateKey;
        if (!priv.isDecrypted()) {
          if (!passphrase) { needsPassword = true; errors.push(`The key for ${userIds[0] ?? k.getFingerprint()} is protected by a passphrase`); continue; }
          try { priv = await openpgp.decryptKey({ privateKey: priv, passphrase }); }
          catch { needsPassword = true; errors.push("The passphrase is not correct"); continue; }
        }
        privateData = priv.armor();
      }
      const pub = k.isPrivate() ? (k as openpgp.PrivateKey).toPublic() : k;
      const exp = await k.getExpirationTime().catch(() => null);
      const canEncrypt = await k.getEncryptionKey().then(() => true).catch(() => false);
      const canSign = privateData ? await k.getSigningKey().then(() => true).catch(() => false) : true;
      keys.push({ ...factsOf(k), hasPrivate: !!privateData, notAfter: exp instanceof Date ? exp : null, canSign, canEncrypt, publicData: pub.armor(), privateData });
    } catch (e: any) { errors.push(`Could not read a key (${e.message})`); }
  }
  return { keys, errors, needsPassword, revoked };
}

const keyIdsOf = (k: openpgp.Key) => [k, ...k.getSubkeys()].map((x) => x.getKeyID().toHex().toLowerCase());
function factsOf(k: openpgp.Key) {
  const userIds = k.getUserIDs();
  return {
    kind: "pgp" as const, emails: emailsOf(userIds), name: nameOf(userIds), fingerprint: k.getFingerprint().toUpperCase(), keyIds: keyIdsOf(k),
    notBefore: k.getCreationTime(), info: { algorithm: String(k.keyPacket.algorithm), userIds },
  };
}

/** The stored public key with the revocation from another copy of it added; that copy itself when they cannot be put together. */
export async function withRevocation(storedArmored: string, revokedArmored: string): Promise<string> {
  try {
    const both = await (await openpgp.readKey({ armoredKey: storedArmored })).update(await openpgp.readKey({ armoredKey: revokedArmored }));
    if (await both.isRevoked()) return both.armor();
  } catch { /* the revoked copy says enough */ }
  return revokedArmored;
}

const readPrivate = (k: StoredKey) => openpgp.readPrivateKey({ armoredKey: k.privateData! });

/** Detached signature over exactly these bytes. */
export async function pgpSign(data: Buffer, key: StoredKey): Promise<string> {
  const sig = await openpgp.sign({
    message: await openpgp.createMessage({ binary: data }), signingKeys: await readPrivate(key), detached: true, format: "armored",
    config: { preferredHashAlgorithm: openpgp.enums.hash.sha256 },
  });
  return sig as string;
}

export async function pgpEncrypt(data: Buffer, recipients: StoredKey[]): Promise<string> {
  const keys = await Promise.all(recipients.map((r) => openpgp.readKey({ armoredKey: r.publicData })));
  return (await openpgp.encrypt({ message: await openpgp.createMessage({ binary: data }), encryptionKeys: keys, format: "armored" })) as string;
}

export interface PgpDecrypted { data: Buffer; info: EncryptionInfo; signature?: SignatureInfo }

/** What a message may unpack to: a few kilobytes of compressed data can hold gigabytes. */
export const MAX_UNPACKED_BYTES = 256 * 1024 * 1024;

/** Decrypt with whichever of your private keys the message was encrypted to. */
export async function pgpDecrypt(armored: string, mine: StoredKey[], known: StoredKey[], from: string, maxUnpacked = MAX_UNPACKED_BYTES): Promise<PgpDecrypted | { info: EncryptionInfo }> {
  let message: openpgp.Message<any>;
  try { message = await openpgp.readMessage({ armoredMessage: armored }); }
  catch (e: any) { return { info: { protocol: "pgp", status: "failed", message: `The encrypted part is damaged (${e.message})` } }; }
  const ids = message.getEncryptionKeyIDs().map((i) => i.toHex().toLowerCase());
  const candidates = mine.filter((k) => k.hasPrivate && k.privateData && k.keyIds.some((id) => ids.includes(id)));
  if (!candidates.length) return { info: { protocol: "pgp", status: "no-key", message: "This message is encrypted for a key you do not have." } };
  try {
    const decryptionKeys = await Promise.all(candidates.map(readPrivate));
    let data: Buffer | undefined;
    const signature = await judge(async (verificationKeys) => {
      const r = await openpgp.decrypt({ message: data ? await openpgp.readMessage({ armoredMessage: armored }) : message, decryptionKeys, verificationKeys, format: "binary",
        config: { maxDecompressedMessageSize: maxUnpacked } });
      data ??= Buffer.from(r.data as Uint8Array);
      return r.signatures;
    }, known, from);
    return { data: data!, info: { protocol: "pgp", status: "decrypted", message: "Decrypted with your key." }, signature: signature ?? undefined };
  } catch (e: any) {
    const tooLarge = /maximum decompressed message size/i.test(e?.message ?? "");
    return { info: { protocol: "pgp", status: "failed", message: tooLarge ? "Not opened: the content is too large once unpacked." : `Could not be decrypted (${e.message})` } };
  }
}

/** Check a detached signature over `signed`. `known` are the public keys you have for people (and yourself). */
export async function pgpVerify(signed: Buffer, armoredSignature: string, known: StoredKey[], from: string): Promise<SignatureInfo> {
  try {
    const run = async (verificationKeys: openpgp.Key[]) => (await openpgp.verify({
      message: await openpgp.createMessage({ binary: signed }), signature: await openpgp.readSignature({ armoredSignature }), verificationKeys,
    })).signatures;
    return await judge(run, known, from) ?? { protocol: "pgp", status: "invalid", message: "The signature is empty." };
  } catch (e: any) { return { protocol: "pgp", status: "invalid", message: `The signature could not be read (${e.message})` }; }
}

/**
 * Checks what `run` finds against the keys you have, and says what the result is worth; null when there is no signature.
 * The library tries only the first key with the signature's key ID. Key IDs are short enough to be made to order, so yours
 * and the ones you chose come first, and when one does not fit, the others with that ID are tried on their own.
 */
async function judge(run: (keys: openpgp.Key[]) => Promise<any[]>, known: StoredKey[], from: string): Promise<SignatureInfo | null> {
  const rank = (k: StoredKey) => (k.hasPrivate ? 0 : k.origin === "autocrypt" ? 3 : k.fromMail?.length ? 2 : 1);
  const keys: { stored: StoredKey; key: openpgp.Key }[] = [];
  for (const stored of [...known].sort((a, b) => rank(a) - rank(b))) {
    try { keys.push({ stored, key: await openpgp.readKey({ armoredKey: stored.publicData }) }); } catch { /* one unreadable key does not keep the others from being tried */ }
  }
  /** what is wrong with the first signature, checked with these keys; undefined when it is correct */
  const problem = async (use: openpgp.Key[]): Promise<{ keyId: string; error?: Error } | null> => {
    const sigs = await run(use);
    if (!sigs[0]) return null;
    const keyId = sigs[0].keyID.toHex().toLowerCase();
    try { await sigs[0].verified; return { keyId }; } catch (error: any) { return { keyId, error }; }
  };
  const first = await problem(keys.map((k) => k.key));
  if (!first) return null;
  const fits = keys.filter((k) => keyIdsOf(k.key).includes(first.keyId));
  if (!fits.length) return { protocol: "pgp", status: "unknown-key", message: `Signed with a key you do not have (${first.keyId.toUpperCase()}), so it cannot be checked. Import the sender's public key to check it.` };
  let found = { stored: fits[0]!.stored, error: first.error };
  if (found.error && fits.length > 1) {
    const tried = [];
    for (const f of fits) tried.push({ stored: f.stored, error: (await problem([f.key]))?.error });
    found = tried.find((t) => !t.error) ?? tried.find((t) => !NOT_THIS_KEY.test(t.error!.message)) ?? tried[0]!;
  }
  return found.error ? failed(found.stored, found.error.message ?? "") : worth(found.stored, known, from);
}

const NOT_THIS_KEY = /digest did not match|signature verification failed/i;

function failed(key: StoredKey, why: string): SignatureInfo {
  const base = { protocol: "pgp" as const, signer: signerOf(key) };
  if (/revoked/i.test(why)) return { ...base, status: "expired", message: "The signature is correct, but its owner has revoked the key, so it no longer vouches for anything." };
  if (/expired/i.test(why)) return { ...base, status: "expired", message: "The signature is correct, but the key had expired." };
  if (/signing key|embedded signature/i.test(why)) return { ...base, status: "invalid", message: `The signature cannot be trusted: the key it was made with is not meant for signing (${why}).` };
  return { ...base, status: "invalid", message: `The signature does not match the message (${why}). It may have been altered.` };
}

/** A correct signature is worth what ties its key to the sender. */
function worth(key: StoredKey, known: StoredKey[], from: string): SignatureInfo {
  const base = { protocol: "pgp" as const, signer: signerOf(key) };
  const sender = from.toLowerCase();
  if (!key.emails.includes(sender)) return { ...base, status: "mismatch", message: `The signature is correct, but the key belongs to ${key.emails.join(", ") || "someone else"}, not the sender (${from}).` };
  if (!mailOnly(key, sender)) return { ...base, status: "valid", message: "The signature is correct and the key is in your key list." };
  if (known.some((k) => k.kind === "pgp" && !k.revoked && k.emails.includes(sender) && !mailOnly(k, sender)))
    return { ...base, status: "mismatch", message: `The signature is correct, but it was made with a key that came with a message, not the key you have for ${from}.` };
  return { ...base, status: "untrusted", message: "The signature is correct, but the key only came with the sender's mail, so nothing shows it is theirs. Import their key to check their signatures." };
}

const signerOf = (k: StoredKey) => ({ name: k.name, email: k.emails[0] ?? "", fingerprint: k.fingerprint, emails: k.emails });
export { usable };
