import MailComposer from "nodemailer/lib/mail-composer/index.js";
import { toPlainText } from "./signature.ts";
import type { AccountConfig } from "./accounts.ts";
import { pool } from "./db.ts";
import { isConnectionLost, withImap } from "./mail.ts";
import { describeImapError, isImapRefusal } from "./imapError.ts";
import { isQuarantined, myRights } from "./acl.ts";
import { offlineOrNot, SendError, sendRaw } from "./smtp.ts";
import { syncFolder } from "./sync.ts";
import { resolveAttachments, type AttachmentInput } from "./uploads.ts";
import type { Identity } from "@ncmail/shared";
import { ownerOf } from "./auth.ts";
import { extractInlineImages } from "./inlineImages.ts";
import { protectMessage, recipientKeys, type SecurityRequest } from "./secure/protect.ts";
import { autocryptHeaderFor } from "./secure/encryption.ts";

export interface OutgoingMail {
  to: string[]; cc: string[]; bcc: string[];
  subject: string; text: string;
  /** Rich-text body. When present it is sent as multipart/alternative with a generated plain-text part. */
  html?: string;
  inReplyTo?: string; references: string[];
  attachments: AttachmentInput[];
  /** Sign and/or encrypt (PGP/MIME or S/MIME). */
  security?: SecurityRequest;
  /** Ask the recipients' mail programs to confirm when the message is read (Disposition-Notification-To, RFC 8098). */
  readReceipt?: boolean;
}

type Sender = Pick<Identity, "name" | "email"> & Partial<Pick<Identity, "signatureHtml" | "signatureText" | "replyTo">>;

// Providers that file sent mail in Sent automatically; appending ourselves would create duplicates.
const AUTO_SAVES_SENT = /(gmail\.com|googlemail\.com|office365\.com|outlook\.com)$/i;

const MAX_SUBJECT = 998;
/** A subject longer than one header line may be is refused with a clear answer. */
export function checkSubject(subject: string) {
  if ([...subject].length > MAX_SUBJECT) throw Object.assign(new Error(`The subject can be at most ${MAX_SUBJECT} characters. Shorten it, then send again.`), { statusCode: 400 });
}

/**
 * A Message-ID as a header carries it: exactly one <id>, its angle brackets added when it has none. Null for anything else
 * (empty, white space or a control character in it, more than one id, very long): such an id from a received message is left
 * out of a reply rather than written into its headers.
 */
export function cleanMessageId(id: string | null | undefined): string | null {
  const s = (id ?? "").trim();
  const inner = s.startsWith("<") ? (s.endsWith(">") ? s.slice(1, -1) : "") : s;
  return inner && inner.length <= 900 && !/[\s<>\p{Cc}]/u.test(inner) ? `<${inner}>` : null;
}
/** How many of a long conversation's References are kept: the first (its start) and the latest ones. */
const MAX_REFERENCES = 21;
export function cleanReferences(list: string[]): string[] {
  const refs = list.flatMap((r) => r.split(/(?<=>)\s*(?=<)/)).map(cleanMessageId).filter((r): r is string => !!r);
  return refs.length > MAX_REFERENCES ? [refs[0]!, ...refs.slice(-(MAX_REFERENCES - 1))] : refs;
}

/** Builds the RFC 5322 message. Drafts keep Bcc; sent mail must not leak it. */
export async function buildRaw(cfg: AccountConfig, from: Sender, m: OutgoingMail, opts: { keepBcc?: boolean; messageId?: string; /** the Autocrypt header's value (secure/encryption.ts) */ autocrypt?: string | null } = {}): Promise<Buffer> {
  const inline = m.html ? extractInlineImages(m.html, from.email.split("@")[1] || undefined) : { html: undefined, images: [] };
  const inlineBytes = inline.images.reduce((n, i) => n + i.content.length, 0);
  // uploads and forwarded messages belong to someone: look up the account's owner only when one is referenced
  const files = await resolveAttachments(m.attachments, m.attachments.some((a) => !("contentBase64" in a)) ? await ownerOf(cfg.id) : "", inlineBytes);
  const mail = new MailComposer({
    from: { name: from.name, address: from.email },
    // only when replies should go somewhere else than the From address
    ...(from.replyTo && from.replyTo.toLowerCase() !== from.email.toLowerCase() ? { replyTo: from.replyTo } : {}),
    to: m.to, cc: m.cc, bcc: m.bcc,
    subject: m.subject,
    ...(inline.html
      ? { html: inline.html, text: toPlainText(m.html!, from) } // the signature is compared as stored, with its pictures as data: URLs
      : { text: m.text }),
    messageId: opts.messageId,
    inReplyTo: cleanMessageId(m.inReplyTo) ?? undefined, references: cleanReferences(m.references),
    headers: {
      ...(m.readReceipt ? { "Disposition-Notification-To": from.email } : {}),
      // already folded, and plain ASCII: nodemailer must not encode it
      ...(opts.autocrypt ? { Autocrypt: { prepared: true, value: opts.autocrypt } } : {}),
    },
    attachments: [...files, ...inline.images],
  }).compile();
  mail.keepBcc = !!opts.keepBcc;
  return mail.build();
}

/**
 * A finished message and who it goes to. Everything needed to deliver it later, with nothing left to look up.
 * `copies` are separately encrypted messages, one per Bcc recipient, each sent on its own; only `raw` is filed in Sent.
 */
export interface Prepared { raw: Buffer; envelopeFrom: string; envelopeTo: string[]; copies?: { to: string; raw: Buffer }[] }

export async function prepareMail(cfg: AccountConfig, from: Sender, m: OutgoingMail): Promise<Prepared> {
  const owner = await ownerOf(cfg.id);
  // your key goes along (Autocrypt), so people can write back encrypted
  const raw = await buildRaw(cfg, from, m, { autocrypt: await autocryptHeaderFor(cfg.id, owner, from.email) });
  const all = [...m.to, ...m.cc, ...m.bcc];
  const sec = m.security;
  if (!sec || (!sec.sign && !sec.encrypt)) return { raw, envelopeFrom: from.email, envelopeTo: all };
  const protect = (recipients: string[]) => protectMessage(owner, raw, from.email, recipients, sec);
  if (!sec.encrypt || !m.bcc.length) return { raw: await protect(all), envelopeFrom: from.email, envelopeTo: all };
  // Encrypted mail names each recipient's key, so the To/Cc copy is encrypted for To and Cc only (and you), and every
  // Bcc recipient gets a copy encrypted just for them (and you).
  await recipientKeys(owner, all, sec.protocol); // report every missing key at once
  const open = [...m.to, ...m.cc];
  const copies = [];
  for (const b of [...new Set(m.bcc)]) copies.push({ to: b, raw: await protect([b]) });
  return { raw: await protect(open), envelopeFrom: from.email, envelopeTo: open, copies };
}

/** A part of a message that went: the message itself, or one of its Bcc copies (the recipient it was for). */
export type Part = { main: true } | { copyTo: string };

/** Why there is no copy of a sent message where it was to be saved. */
export interface CopyNote {
  /** The folder it was to be saved in ("": this account has no Sent folder). */
  folder: string;
  /** missing: that folder isn't on the server. rights: you may not add mail to it. failed: the server didn't take it. none: no Sent folder at all. */
  reason: "missing" | "rights" | "failed" | "none";
  /** Saved in your own Sent instead. */
  saved: boolean;
  error?: string;
}

/**
 * Delivers a message: the message itself (unless `mainSent`: an earlier try sent it), then each Bcc copy in a transaction of
 * its own. `before` runs before each of them, `went` after each that went, so a later try sends only what is left.
 * Throws a SendError (smtp.ts). The copy in Sent is another matter: see saveSentCopy.
 */
export async function deliverParts(cfg: AccountConfig, p: Prepared, o: { mainSent?: boolean; before?: () => Promise<void>; went?: (part: Part) => Promise<void> } = {}) {
  const send = async (to: string[], raw: Buffer, part: Part) => {
    await o.before?.();
    try { await sendRaw(cfg.smtp, p.envelopeFrom, to, raw); }
    catch (e) { throw e instanceof SendError ? await offlineOrNot(e, cfg.imap.host) : e; }
    await o.went?.(part);
  };
  if (p.envelopeTo.length && !o.mainSent) await send(p.envelopeTo, p.raw, { main: true });
  for (const c of p.copies ?? []) await send([c.to], c.raw, { copyTo: c.to });
}

/** Saves `raw` in a folder, and brings that folder up to date in the background. */
async function append(cfg: AccountConfig, f: { id: string; path: string }, raw: Buffer) {
  await withImap(cfg.imap, (c) => c.append(f.path, raw, ["\\Seen"]));
  syncFolder(String(f.id)).catch(() => {});
}

/** The folder a sender address keeps its sent mail in, when a copy may be saved there now; else why not. */
async function ownSentFolder(cfg: AccountConfig, path: string): Promise<{ id: string; path: string } | "missing" | "rights"> {
  const { rows: [f] } = await pool.query(
    `select f.id, f.path, f.selectable, f.rights, f.namespace, f.drops, f.dropped_at, a.supports_acl
     from folders f join accounts a on a.id = f.account_id where f.account_id = $1 and f.path = $2`, [cfg.id, path]);
  if (!f?.selectable) return "missing";
  let rights: string | null = f.rights;
  // rights in someone else's folder are asked again now; when that can't be asked, the last known ones count
  if (f.namespace !== "personal" && f.supports_acl && !isQuarantined(f))
    rights = (await withImap(cfg.imap, (c) => myRights(c, path)).catch(() => null)) ?? rights;
  return rights != null && !rights.includes("i") ? "rights" : { id: f.id, path: f.path };
}

/**
 * The copy of a message that went: in the folder its sender address keeps sent mail in, else in your own Sent (unless the
 * provider files sent mail itself). Never throws, because the message has gone: null when all is well, else what to tell.
 */
export async function saveSentCopy(cfg: AccountConfig, from: string, raw: Buffer): Promise<CopyNote | null> {
  if (AUTO_SAVES_SENT.test(cfg.smtp.host)) return null;
  let moved: { folder: string; reason: "missing" | "rights" | "failed" } | null = null;
  try {
    const { rows: [own] } = await pool.query("select sent_folder from identities where account_id = $1 and lower(email) = lower($2)", [cfg.id, from]);
    if (own?.sent_folder) {
      const f = await ownSentFolder(cfg, own.sent_folder);
      if (typeof f === "string") moved = { folder: own.sent_folder, reason: f };
      else {
        try { await append(cfg, f, raw); return null; }
        catch (e: any) { moved = { folder: own.sent_folder, reason: String(e?.serverResponseCode).toUpperCase() === "NOPERM" ? "rights" : "failed" }; }
      }
    }
    const { rows: [sent] } = await pool.query("select id, path from folders where account_id = $1 and special_use = '\\Sent'", [cfg.id]);
    if (!sent) return moved ? { ...moved, saved: false } : { folder: "", reason: "none", saved: false };
    try { await append(cfg, sent, raw); return moved ? { ...moved, saved: true } : null; }
    catch (e) { return { ...(moved ?? { folder: sent.path, reason: "failed" as const }), saved: false, error: isConnectionLost(e) ? "The connection to the mail server was lost." : isImapRefusal(e) ? describeImapError(e, "save it") : "The mail server could not be reached." }; }
  } catch { return { ...(moved ?? { folder: "", reason: "failed" as const }), saved: false }; } // (the database)
}

/** Sends at once, for mail the app writes itself (unsubscribing). */
export async function sendMail(cfg: AccountConfig, from: Sender, m: OutgoingMail) {
  const p = await prepareMail(cfg, from, m);
  await deliverParts(cfg, p);
  await saveSentCopy(cfg, p.envelopeFrom, p.raw);
}
