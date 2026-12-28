import { randomUUID } from "node:crypto";
import * as openpgp from "openpgp";
import { pool } from "../db.ts";
import { decrypt } from "../crypto.ts";
import { loadAccount } from "../accounts.ts";
import { smtpTransport } from "../mail.ts";
import { autocryptCurrent, autocryptUpdate, autocryptValue, pickAutocrypt, type PeerState } from "./autocrypt.ts";
import { assemblePgpEncrypted, entityOf } from "./mime.ts";
import { parsePgp, pgpEncrypt } from "./pgp.ts";
import { encryptionKey, isMarkedRevoked, markRevoked, ownEncryptionKey, saveKey } from "./store.ts";
import { addrOf, mailOnly, type KeyOrigin, type ParsedKey, type StoredKey } from "./types.ts";
import { confirmationResponse, fetchWkdKey, parseWks, skipsDomain, splitAddress, submissionAddress } from "./wkd.ts";

/**
 * Encryption made easy (Settings > account > Encryption): a key made with one button and a backup file of it, recipients'
 * keys found by themselves (at their mail provider, or with their mail), your own key sent along with your mail, encryption
 * switched on by itself when everyone can get it, and your key published at your provider.
 *
 * A key that came with someone's mail (Autocrypt) is unverified: anyone can put any key in a header, so it is used only when
 * you choose to encrypt, never suggested nor switched on by itself. A key from their provider's directory is as good as an
 * imported one: the provider vouches for whose it is.
 */

const httpError = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });

export interface EncryptionSettings { lookUpKeys: boolean; keepAutocryptKeys: boolean; sendAutocrypt: boolean; autoEncrypt: boolean }
/** Looking keys up tells a recipient's provider whom you write to, so it is off until switched on; the rest is on, but never encrypting by itself. */
export const DEFAULT_SETTINGS: EncryptionSettings = { lookUpKeys: false, keepAutocryptKeys: true, sendAutocrypt: true, autoEncrypt: false };

export async function encryptionSettings(accountId: string): Promise<EncryptionSettings> {
  const { rows: [r] } = await pool.query("select * from encryption_settings where account_id = $1", [accountId]);
  return r ? { lookUpKeys: r.look_up_keys, keepAutocryptKeys: r.keep_autocrypt_keys, sendAutocrypt: r.send_autocrypt, autoEncrypt: r.auto_encrypt } : { ...DEFAULT_SETTINGS };
}

/** Changes only what is given. */
export async function setEncryptionSettings(accountId: string, patch: Partial<EncryptionSettings>): Promise<EncryptionSettings> {
  const s = { ...(await encryptionSettings(accountId)), ...Object.fromEntries(Object.entries(patch).filter(([, v]) => typeof v === "boolean")) };
  await pool.query(
    `insert into encryption_settings (account_id, look_up_keys, keep_autocrypt_keys, send_autocrypt, auto_encrypt) values ($1, $2, $3, $4, $5)
     on conflict (account_id) do update set look_up_keys = $2, keep_autocrypt_keys = $3, send_autocrypt = $4, auto_encrypt = $5, updated_at = now()`,
    [accountId, s.lookUpKeys, s.keepAutocryptKeys, s.sendAutocrypt, s.autoEncrypt]);
  return s;
}

/** The account's sender addresses (lower case, the default one first, each once) and the default identity's name. */
export async function accountAddresses(accountId: string): Promise<{ emails: string[]; name: string }> {
  const { rows } = await pool.query("select name, email from identities where account_id = $1 order by is_default desc, created_at", [accountId]);
  const emails = [...new Set(rows.map((r) => String(r.email).trim().toLowerCase()).filter((e) => e.includes("@")))];
  return { emails, name: String(rows[0]?.name ?? "") };
}

/** Whether the account has an OpenPGP key of your own that can decrypt (one made here or imported). */
export async function hasOwnPgpKey(accountId: string): Promise<boolean> {
  const { rows: [r] } = await pool.query("select exists (select 1 from crypto_keys where account_id = $1 and kind = 'pgp' and has_private and can_encrypt) as has", [accountId]);
  return !!r?.has;
}

// ------------------------------------------------------------------ making a key, and its backup file

/**
 * An OpenPGP key (Curve25519) for all of the account's sender addresses. It is stored like an imported one (unlocked, sealed
 * with SECRET_KEY); a copy locked with `passphrase` is kept, sealed too, for the backup file.
 */
export async function createKey(accountId: string, passphrase: string): Promise<{ id: string; fingerprint: string; emails: string[] }> {
  if (passphrase.length < 8) throw httpError(400, "Choose a passphrase of at least 8 characters.");
  const { emails, name: rawName } = await accountAddresses(accountId);
  if (!emails.length) throw httpError(400, "Add a sender address to this account first.");
  const name = rawName.replace(/[\p{Cc}<>]/gu, "").trim();
  const { privateKey: locked } = await openpgp.generateKey({
    type: "ecc", curve: "curve25519Legacy", userIDs: emails.map((email) => (name ? { name, email } : { email })), passphrase, format: "armored",
  });
  const unlocked = await openpgp.decryptKey({ privateKey: await openpgp.readPrivateKey({ armoredKey: locked }), passphrase });
  const parsed = await parsePgp(Buffer.from(unlocked.armor()));
  const key = parsed.keys[0];
  if (!key) throw httpError(500, parsed.errors[0] ?? "The key could not be made.");
  const { id } = await saveKey(accountId, key, { origin: "created", backup: locked });
  return { id, fingerprint: key.fingerprint, emails: key.emails };
}

/** The passphrase-locked copy of a key made here, as a file name and its content. */
export async function keyBackup(id: string): Promise<{ filename: string; data: string }> {
  const { rows: [r] } = await pool.query("select emails, backup_enc from crypto_keys where id = $1 and has_private", [id]);
  if (!r?.backup_enc) throw httpError(404, "There is no backup of this key here: only keys made in NCMail have one.");
  const safe = String(r.emails?.[0] ?? "").replace(/[^A-Za-z0-9@._-]/g, "_");
  return { filename: `${safe || "OpenPGP"} secret key backup.asc`, data: decrypt(r.backup_enc) };
}

/** A public key cut down to the user ID of one address (the first one when none matches): what goes in a header or to a directory. */
async function keyFor(publicArmored: string, addr: string) {
  const k = await openpgp.readKey({ armoredKey: publicArmored });
  const mine = k.users.filter((u) => u.userID?.email?.toLowerCase() === addr);
  k.users = mine.length ? mine : k.users.slice(0, 1);
  return k;
}

// ------------------------------------------------------------------ keys found for people

/**
 * Stores a key found for someone. An imported key (or one marked as revoked) stays as it is; one found the same way before
 * gets these addresses added and its key data refreshed. A key can come both ways: what the provider's directory says counts
 * for the address it was asked about, and addresses known only from mail are listed as such (info.fromMail).
 */
async function saveFoundKey(accountId: string, k: ParsedKey, origin: KeyOrigin, peer: PeerState | null = null) {
  if (await isMarkedRevoked(accountId, k)) return;
  const { rows: [had] } = await pool.query("select id, origin, emails, info from crypto_keys where account_id = $1 and kind = $2 and fingerprint = $3", [accountId, k.kind, k.fingerprint]);
  if (!had) {
    await pool.query(
      `insert into crypto_keys (account_id, kind, has_private, emails, name, fingerprint, key_ids, not_before, not_after, can_sign, can_encrypt, public_data, info, origin, peer)
       values ($1, $2, false, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) on conflict (account_id, kind, fingerprint) do nothing`,
      [accountId, k.kind, k.emails, k.name, k.fingerprint, k.keyIds, k.notBefore, k.notAfter, k.canSign, k.canEncrypt, k.publicData, JSON.stringify(k.info), origin, peer ? JSON.stringify(peer) : null]);
  } else if (had.origin === "wkd" && origin === "autocrypt") {
    // the directory's copy stays: mail only adds an address (as one known from mail), and says it was seen
    const add = k.emails.filter((e) => !had.emails.includes(e));
    await pool.query("update crypto_keys set emails = emails || $2::text[], info = $3, peer = coalesce($4::jsonb, peer) where id = $1",
      [had.id, add, JSON.stringify({ ...had.info, fromMail: [...(had.info?.fromMail ?? []), ...add] }), peer ? JSON.stringify(peer) : null]);
  } else if (had.origin === "wkd" || had.origin === "autocrypt") {
    const mail = new Set<string>(had.origin === "autocrypt" ? had.emails : had.info?.fromMail ?? []);
    for (const e of k.emails) mail.delete(e);
    await pool.query(
      `update crypto_keys set emails = array(select distinct e from unnest(emails || $2::text[]) e), name = $3, public_data = $4, can_sign = $5, can_encrypt = $6,
         not_before = $7, not_after = $8, peer = coalesce($9::jsonb, peer), key_ids = $10, origin = $11, info = $12 where id = $1`,
      [had.id, k.emails, k.name, k.publicData, k.canSign, k.canEncrypt, k.notBefore, k.notAfter, peer ? JSON.stringify(peer) : null, k.keyIds, origin,
       JSON.stringify({ ...k.info, ...(origin === "wkd" && mail.size ? { fromMail: [...mail] } : {}) })]);
  }
}

/** The public key in `data` that can encrypt and has a user ID for `addr`, with only that address kept; null when there is none. Revoked ones go to `revoked`. */
async function publicKeyFor(data: Buffer, addr: string, revoked?: (k: ParsedKey) => Promise<unknown>): Promise<ParsedKey | null> {
  const r = await parsePgp(data);
  for (const k of r.revoked ?? []) await revoked?.(k);
  const k = r.keys.find((x) => !x.hasPrivate && x.canEncrypt && x.emails.includes(addr));
  return k ? { ...k, emails: [addr] } : null;
}

/** Lookups at providers: running now, or found nothing (asked again after MISS_FOR). */
const lookups = new Map<string, { pending: true } | { pending: false; at: number }>();
const MISS_FOR_MS = 6 * 3600_000;
export const looking = (addr: string) => lookups.get(addr.toLowerCase())?.pending === true;

/**
 * Looks for the OpenPGP keys of these addresses in their providers' key directories, in the background (only when the
 * account looks keys up): the composer asks again and finds them stored. Addresses already looked up without luck wait.
 */
export async function findKeys(accountId: string, owner: string, addrs: string[]) {
  if (!(await encryptionSettings(accountId)).lookUpKeys) return;
  for (const raw of addrs) {
    const a = raw.toLowerCase();
    const s = splitAddress(a);
    if (!s || skipsDomain(s.domain)) continue;
    const l = lookups.get(a);
    if (l && (l.pending || Date.now() - l.at < MISS_FOR_MS)) continue;
    const have = await encryptionKey(owner, a, "pgp");
    if (have && !mailOnly(have, a)) continue;
    lookups.set(a, { pending: true });
    (async () => {
      let saved = false;
      try {
        const data = await fetchWkdKey(a);
        const k = data && await publicKeyFor(data, a, (r) => markRevoked(accountId, r));
        if (k) { await saveFoundKey(accountId, k, "wkd"); const now = await encryptionKey(owner, a, "pgp"); saved = !!now && !mailOnly(now, a); }
      } catch { /* not found is not an error */ }
      if (saved) lookups.delete(a); else lookups.set(a, { pending: false, at: Date.now() });
    })();
  }
}

/** How `addr` can be reached with OpenPGP: whether there is a key, where it came from, and whether it is only an unverified one. */
export async function pgpReach(owner: string, addr: string): Promise<{ pgp: boolean; pgpFrom: KeyOrigin | null; pgpUnverified: boolean; pgpStale: boolean }> {
  const k = await encryptionKey(owner, addr, "pgp");
  if (!k) return { pgp: false, pgpFrom: null, pgpUnverified: false, pgpStale: false };
  const unverified = mailOnly(k, addr);
  return { pgp: true, pgpFrom: unverified ? "autocrypt" : k.origin ?? null, pgpUnverified: unverified, pgpStale: unverified && !!k.peer && !autocryptCurrent(k.peer) };
}

// ------------------------------------------------------------------ Autocrypt

/** The Autocrypt header's value for a message from `from`, when the account sends one and you have a key for that address. */
export async function autocryptHeaderFor(accountId: string, owner: string, from: string): Promise<string | null> {
  const s = await encryptionSettings(accountId);
  if (!s.sendAutocrypt) return null;
  const addr = addrOf(from);
  const own = await ownEncryptionKey(owner, addr, "pgp");
  if (!own) return null;
  try { return autocryptValue(addr, s.autoEncrypt, Buffer.from((await keyFor(own.publicData, addr)).write())); }
  catch { return null; }
}

/**
 * The Autocrypt header of a message that was opened, and Autocrypt's rules for one without: the sender's key is kept,
 * replaced, or noted as not sent anymore. Only for a message with one sender, and not when the receiving server checks senders
 * and did not confirm this one (`unverified`). A revocation counts either way: it proves itself, by the key's own signature.
 * Never throws.
 */
export async function noteAutocrypt(m: { accountId: string; owner: string; folderSpecial: string | null; from: string; fromCount: number; unverified: boolean; date: Date | null; values: string[] }) {
  try {
    // spam is not trusted with keys, and your own mail is about your keys, not someone else's
    if (m.folderSpecial && ["\\Junk", "\\Sent", "\\Drafts"].includes(m.folderSpecial)) return;
    const from = addrOf(m.from);
    if (!from.includes("@") || m.fromCount > 1) return;
    const header = pickAutocrypt(m.values, from);
    const found = header && await publicKeyFor(header.keydata, from, (r) => markRevoked(m.accountId, r));
    if (m.unverified) return;
    const { rows: [peer] } = await pool.query(
      "select id, fingerprint, peer from crypto_keys where account_id = $1 and kind = 'pgp' and (origin = 'autocrypt' or origin = 'wkd' and coalesce(info->'fromMail', '[]') ? $2) and $2 = any(emails) and info->>'revoked' is distinct from 'true' order by created_at desc limit 1", [m.accountId, from]);
    if (!header && !peer) return;
    if (!(await encryptionSettings(m.accountId)).keepAutocryptKeys) return;
    const { rows: [own] } = await pool.query(
      "select 1 from identities i join accounts a on a.id = i.account_id where a.owner = $1 and lower(i.email) = $2 limit 1", [m.owner, from]);
    if (own) return;
    const now = Date.now();
    const date = Math.min(m.date && !Number.isNaN(m.date.getTime()) ? m.date.getTime() : now, now);
    const state: PeerState | null = peer?.peer ?? null;
    const change = autocryptUpdate(state, header, date);
    if (change.kind === "seen" && peer) {
      await pool.query("update crypto_keys set peer = $2 where id = $1", [peer.id, JSON.stringify({ ...state, lastSeen: change.at })]);
    } else if (change.kind === "key" && header) {
      // only a key with a user ID for the sender's address: anyone can send someone else's key in a header
      const k = found;
      if (!k || await isMarkedRevoked(m.accountId, k)) return;
      if (peer && peer.fingerprint !== k.fingerprint) {
        // a new key for them replaces the one kept from their earlier mail (for this address only)
        await pool.query("update crypto_keys set emails = array_remove(emails, $2::text), info = case when info ? 'fromMail' then jsonb_set(info, '{fromMail}', (info->'fromMail') - $2::text) else info end where id = $1", [peer.id, from]);
        await pool.query("delete from crypto_keys where id = $1 and cardinality(emails) = 0", [peer.id]);
      }
      await saveFoundKey(m.accountId, k, "autocrypt", change.state);
    }
  } catch { /* a header that cannot be used is left alone */ }
}

// ------------------------------------------------------------------ publishing at your provider (Web Key Service)

export interface Publishable { email: string; keyId: string; fingerprint: string; submissionAddress: string | null; state: "sent" | "confirmed" | null }

/** The sender addresses you have a key for, whether their provider takes keys for its directory, and how far publishing got. */
export async function publishStatus(accountId: string, owner: string): Promise<Publishable[]> {
  const { emails } = await accountAddresses(accountId);
  const { rows } = await pool.query("select email, fingerprint, state from key_publish where account_id = $1", [accountId]);
  const out = await Promise.all(emails.map(async (email): Promise<Publishable | null> => {
    const key = await ownEncryptionKey(owner, email, "pgp");
    const s = splitAddress(email);
    if (!key || !s) return null;
    const sub = await submissionAddress(s.domain).catch(() => null);
    const st = rows.find((r) => r.email === email && r.fingerprint === key.fingerprint);
    return { email, keyId: key.id, fingerprint: key.fingerprint, submissionAddress: sub, state: st?.state ?? null };
  }));
  return out.filter((p): p is Publishable => !!p);
}

/** A Web Key Service message: one part of `contentType`. */
function wksMail(from: string, to: string, subject: string, contentType: string, body: string): Buffer {
  const one = (s: string) => s.replace(/[\r\n]+/g, " ");
  const domain = from.split("@")[1] ?? "localhost";
  return Buffer.from(
    `From: ${one(from)}\r\nTo: ${one(to)}\r\nSubject: ${one(subject)}\r\nDate: ${new Date().toUTCString().replace("GMT", "+0000")}\r\n` +
    `Message-ID: <${randomUUID()}@${one(domain)}>\r\nMIME-Version: 1.0\r\nWks-Draft-Version: 3\r\nContent-Type: ${one(contentType)}\r\nContent-Transfer-Encoding: 7bit\r\n\r\n` +
    body.replace(/\r?\n/g, "\r\n"), "utf8");
}

/** The message encrypted to the key `to` publishes in its own directory, or as it is when it publishes none. */
async function encryptedFor(to: string, raw: Buffer): Promise<Buffer> {
  const data = await fetchWkdKey(to).catch(() => null);
  const k = data && await publicKeyFor(data, to);
  if (!k) return raw;
  const { outer, entity } = entityOf(raw);
  return assemblePgpEncrypted(outer, await pgpEncrypt(entity, [{ ...k, id: "", hasPrivate: false } as StoredKey]));
}

/** Sends through the account's mail server, without a copy in Sent. */
async function sendPlain(accountId: string, from: string, to: string, raw: Buffer) {
  const cfg = await loadAccount(accountId);
  const smtp = await smtpTransport(cfg.smtp);
  await smtp.sendMail({ envelope: { from, to: [to] }, raw });
}

/** Sends your key for one of your addresses to your provider's Web Key Service. It answers with a message to confirm, which is answered when you open it. */
export async function publishKey(accountId: string, owner: string, email: string): Promise<{ submissionAddress: string }> {
  const addr = email.trim().toLowerCase();
  const { emails } = await accountAddresses(accountId);
  if (!emails.includes(addr)) throw httpError(400, "That is not one of this account's sender addresses.");
  const key = await ownEncryptionKey(owner, addr, "pgp");
  if (!key) throw httpError(400, "You have no OpenPGP key for this address yet.");
  const sub = await submissionAddress(splitAddress(addr)?.domain ?? "");
  if (!sub) throw httpError(400, "Your mail provider has no key directory to publish your key in.");
  const raw = await encryptedFor(sub, wksMail(addr, sub, "Key publishing request", "application/pgp-keys", (await keyFor(key.publicData, addr)).armor()));
  try { await sendPlain(accountId, addr, sub, raw); }
  catch (e: any) { throw httpError(502, `Your key could not be sent: ${e?.message ?? e}`); }
  await pool.query(
    `insert into key_publish (account_id, email, fingerprint, submission_address, state) values ($1, $2, $3, $4, 'sent')
     on conflict (account_id, email) do update set fingerprint = $3, submission_address = $4, state = 'sent', updated_at = now()`,
    [accountId, addr, key.fingerprint, sub]);
  return { submissionAddress: sub };
}

/** Whether the account waits for a provider to ask for confirmation (so opened mail is worth a look). */
export async function awaitsConfirmation(accountId: string): Promise<boolean> {
  const { rows: [r] } = await pool.query("select exists (select 1 from key_publish where account_id = $1 and state = 'sent') as w", [accountId]);
  return !!r?.w;
}

/**
 * A Web Key Service's confirmation request, found in a message that was opened: when it is for a key sent from here and
 * comes from that provider's submission address, the confirmation goes back. Never throws.
 */
export async function wksConfirm(accountId: string, from: string, inner: Buffer): Promise<boolean> {
  try {
    const text = inner.toString("utf8");
    if (!text.includes("confirmation-request") || !/application\/vnd\.gnupg\.wks/i.test(text)) return false;
    const req = parseWks(text);
    if (!req || req.type !== "confirmation-request" || !req.nonce) return false;
    const { rows: [sent] } = await pool.query("select * from key_publish where account_id = $1 and email = $2 and state = 'sent'", [accountId, req.address]);
    if (!sent || sent.fingerprint !== req.fingerprint) return false;
    const sub = await submissionAddress(splitAddress(req.address)?.domain ?? "");
    if (!sub || sub !== req.sender || addrOf(from) !== req.sender) return false;
    const raw = await encryptedFor(req.sender, wksMail(req.address, req.sender, "Key publication confirmation", "application/vnd.gnupg.wks", confirmationResponse(req)));
    await sendPlain(accountId, req.address, req.sender, raw);
    await pool.query("update key_publish set state = 'confirmed', updated_at = now() where account_id = $1 and email = $2", [accountId, req.address]);
    return true;
  } catch { return false; }
}
