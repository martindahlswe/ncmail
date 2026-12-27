import { isolated, parseAnswer } from "./bidi.ts";
import { fmtMediumDate, fmtShortDate, fmtTime } from "./format.ts";
import { ownPath } from "./folderDrag.ts";
export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  // Only declare JSON when there is a body: Fastify rejects an empty body with a JSON content-type.
  const headers = init?.body != null ? { "content-type": "application/json" } : undefined;
  const r = await fetch(`/api${path}`, { ...init, headers });
  if (!r.ok) {
    const body = await r.json().catch(() => ({}));
    if (r.status === 401 && body.code === "auth") window.dispatchEvent(new Event("ncmail:auth-required"));
    throw new Error(body.error ?? r.statusText);
  }
  return r.status === 204 ? (undefined as T) : parseAnswer(await r.text());
}

/** Whether the server's live updates (/api/events) are flowing: while they are, nothing needs to poll. */
export const liveEvents = { open: false };
/** Ask the open list, conversation and banners to reload; several asks within a moment become one. */
let refreshTimer: ReturnType<typeof setTimeout> | undefined;
export const refreshSoon = (ms = 300) => { clearTimeout(refreshTimer); refreshTimer = setTimeout(() => window.dispatchEvent(new Event("ncmail:refresh")), ms); };

export interface Folder {
  id: string; accountId: string; path: string; delimiter: string | null; name: string; specialUse: string | null;
  selectable: boolean; total: number; unseen: number; syncing: boolean; syncError: string | null; queued?: boolean; olderOnServer?: number;
  /** when the copy of this folder was last brought up to date with the server */
  lastSyncedAt?: string | null;
  /** "personal", or someone else's ("other": shared by sharedOwner; "shared": a shared namespace). */
  namespace?: "personal" | "other" | "shared"; sharedOwner?: string | null;
  /** IMAP rights in a shared folder (RFC 4314), null when everything is allowed. */
  rights?: string | null;
  /** The prefix the server keeps your own folders under ("INBOX." on Courier, Cyrus and many hosting setups), on the
   *  folders under it: the top of the folder list, so "INBOX.Projects" is "Projects" at the top. */
  prefix?: string;
}
/** Whether a folder allows these IMAP rights: w = flags, s = read state, i = add mail, t+e = delete/move away, k = subfolders. */
export const can = (f: { rights?: string | null } | null | undefined, rights: string) => !f?.rights || [...rights].every((r) => f.rights!.includes(r));
export const isShared = (f: { namespace?: string } | null | undefined) => !!f?.namespace && f.namespace !== "personal";
export interface Addr { name: string; address: string }
export interface MessageItem {
  id: string; uid: string; subject: string; fromName: string; fromAddr: string; date: string;
  seen: boolean; flagged: boolean; answered: boolean; hasAttachments: boolean; labels?: string[]; accountId?: string; accountName?: string;
  /** Bytes on the mail server */
  size?: number;
  /** The start of the message's text, when asked for (`preview=1`) and the account's text index has it */
  preview?: string;
  /** The receiving mail server could not confirm the sender: anyone can write a From address (only sent when true) */
  unverified?: boolean;
  /** Its conversation is muted: new mail in it skips the Inbox (only sent when true) */
  muted?: boolean;
  /** Its List-Unsubscribe offers a way out: the split inbox's Newsletters tab offers Unsubscribe (only sent when true) */
  canUnsubscribe?: boolean;
  /** Conversation mode only */
  threadId?: string | null; count?: number; unseenCount?: number; names?: string[];
  /** Search results only */
  folderId?: string; folderName?: string;
  /** Who it was sent to: its first To and then Cc addresses (at most 5; only sent when there are any), and how many more */
  toList?: Addr[]; toMore?: number;
}
export type SignatureStatus = "valid" | "untrusted" | "mismatch" | "expired" | "invalid" | "unknown-key";
export interface SecurityInfo {
  signature?: { protocol: "pgp" | "smime"; status: SignatureStatus; message: string; canSave?: boolean; /** S/MIME: whether the certificate was revoked since was not looked up */ revocationUnchecked?: boolean; signer?: { name: string; email: string; fingerprint: string; emails: string[] } };
  /** authenticated: false when nothing proves the decrypted content is unchanged from the sender (S/MIME without their signature). */
  encryption?: { protocol: "pgp" | "smime"; status: "decrypted" | "no-key" | "failed"; message: string; authenticated?: boolean };
}
export interface MessageFull extends MessageItem {
  security?: SecurityInfo | null;
  auth?: { spf: string; dkim: string; dmarc: string; present: boolean } | null;
  warnings?: { kind: string; level: "bad" | "warn"; message: string }[];
  hasInvite?: boolean;
  folderId: string; to: Addr[]; cc: Addr[]; messageId: string | null; references: string[]; replyTo: Addr[];
  /** Your addresses the server delivered it to (Delivered-To, X-Original-To). */
  deliveredTo?: string[];
  /** Whom a server forwarded it to you from (someone else's address; left out when nobody did). */
  forwardedFrom?: string;
  /** How to leave the mailing list this came from: the service posts for you (one-click), mails the list, or you open its page. */
  unsubscribe?: { method: "one-click" | "mail" | "link"; target: string } | null;
  /** The mailing list's posting address (List-Post), for "Reply to list". */
  listPost?: string | null;
  /** The sender asked for a read receipt to this address, and it has not been answered yet. */
  receiptTo?: string | null;
  /** Whether "always show images from this sender" may apply (not in Junk, sender checks passed, content verified). */
  imagesTrustable?: boolean;
  html: string | null; hasRemoteImages: boolean; text: string;
  /** Remote images were removed because the content is not verified (they cannot be loaded at all). */
  remoteBlocked?: boolean;
  attachments: { idx: number; filename: string; contentType: string; size: number }[];
}
export interface ListPage {
  items: MessageItem[]; next: { v?: string; date: string; id: string } | null;
  total?: number; capped?: boolean; partial?: boolean; notes?: string[];
  index?: { enabled: boolean; indexed: number; total: number };
  /** Search only: older mail on the server is still being searched; an event ("search") says when it is done. */
  pulling?: boolean;
}
export interface SearchState { q: string; scope: "all" | "folder"; text: boolean; onScope: (s: "all" | "folder") => void; onText: (t: boolean) => void; onClear: () => void }

/** A folder's own name as shown: the Inbox always as "Inbox" (most servers call it INBOX), any other as the server names it. */
export const folderName = (f: { name: string; specialUse: string | null }) => (f.specialUse === "\\Inbox" ? "Inbox" : f.name);
/** "Clients/Acme": a folder's full path, shown the same way whatever separator (and prefix) the server uses. */
export const folderPath = (f: { path: string; delimiter: string | null; specialUse: string | null; prefix?: string }) =>
  f.specialUse === "\\Inbox" ? "Inbox" : ownPath(f).split(f.delimiter || "/").filter(Boolean).join("/");
const SPECIAL = ["\\Inbox", "\\Drafts", "\\Sent", "\\Archive", "\\Junk", "\\Trash"];
/** Folders in the order people expect: the standard ones first, then the rest by path, so subfolders sit under their parents. */
const folderCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" }); // (one collator: localeCompare with options builds a new one per comparison)
export const sortFolders = <T extends { path: string; delimiter: string | null; specialUse: string | null; prefix?: string }>(list: T[]) =>
  list.map((f) => { const r = SPECIAL.indexOf(f.specialUse ?? ""); return { f, r: r < 0 ? 99 : r, p: folderPath(f) }; })
    .sort((a, b) => a.r - b.r || folderCollator.compare(a.p, b.p)).map((x) => x.f);

export const fmtAddr = (a: Addr) => (a.name ? `${a.name} <${a.address}>` : a.address);
/** The same to be shown inside other text (a tooltip, a list): the name keeps its direction to itself. */
export const shownAddr = (a: Addr) => (a.name ? `${isolated(a.name)} <${a.address}>` : a.address);
export const fmtSize = (n: number) => (n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
// Dates go through format.ts, which keeps one formatter per shape (one per list row would be slow).
let today = { from: 0, to: -1, year: 0 }; // today's span in local time, worked out again once it has passed
export function fmtDate(iso: string) {
  const d = new Date(iso), t = d.getTime(), now = Date.now();
  if (Number.isNaN(t)) return "Invalid Date"; // (what toLocaleDateString said; format() would throw)
  if (now < today.from || now >= today.to) { const n = new Date(now); today = { from: new Date(n.getFullYear(), n.getMonth(), n.getDate()).getTime(), to: new Date(n.getFullYear(), n.getMonth(), n.getDate() + 1).getTime(), year: n.getFullYear() }; }
  if (t >= today.from && t < today.to) return fmtTime(d);
  if (d.getFullYear() === today.year) return fmtShortDate(d);
  return fmtMediumDate(d);
}

/** "Re: Fwd: Topic" -> "Topic" (conversation titles). */
export const stripSubject = (s: string) => s.replace(/^\s*((re|fwd?|aw|sv|vs|wg)(\[\d+\])?\s*:\s*)+/i, "").trim() || s;
export const initials = (name: string) => {
  const parts = name.replace(/[<>"@.]/g, " ").trim().split(/\s+/).filter(Boolean);
  return ((parts[0]?.[0] ?? "?") + (parts.length > 1 ? parts[parts.length - 1]![0] : "")).toUpperCase();
};
export const avatarColor = (key: string) => {
  let h = 0;
  for (const ch of key.toLowerCase()) h = (h * 31 + ch.charCodeAt(0)) % 360;
  return `hsl(${h} 42% 32%)`; // dark enough for white initials at 4.5:1 on every hue (WCAG AA)
};

export const escapeHtml = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));
/** Plain text -> simple HTML paragraphs (blank line = new paragraph, newline = <br>). */
export const textToHtml = (t: string) => (t.trim() ? t.split(/\n{2,}/).map((p) => `<p>${escapeHtml(p).replace(/\n/g, "<br>")}</p>`).join("") : "<p></p>");
export const htmlToPlain = (h: string) => new DOMParser().parseFromString(h, "text/html").body.textContent ?? "";

export type SortKey = "date_desc" | "date_asc" | "from" | "subject" | "size";
export type FilterKey = "all" | "unread" | "starred" | "attachments";
export const SORT_LABELS: Record<SortKey, string> = { date_desc: "Newest first", date_asc: "Oldest first", from: "Sender A–Z", subject: "Subject A–Z", size: "Largest first" };
export const FILTER_LABELS: Record<FilterKey, string> = { all: "All", unread: "Unread", starred: "Starred", attachments: "Attachments" };

export interface UploadedFile { id: string; filename: string; contentType: string; size: number }
/** A whole message attached to a new one ("forward as attachment") looks like an upload whose id names the message. */
export const messageAttachment = (m: { id: string; subject: string; size?: number }): UploadedFile =>
  ({ id: `msg:${m.id}`, filename: emlName(m.subject), contentType: "message/rfc822", size: m.size ?? 0 });
export const emlName = (subject: string) => `${(subject || "message").replace(/[\\/:*?"<>|\r\n\t]+/g, "_").trim().slice(0, 80).trim() || "message"}.eml`;
/** How the send and draft requests refer to an attachment: an upload, or a message fetched from the mail server. */
export const attachmentRef = (a: { id: string; filename: string }) =>
  a.id.startsWith("msg:") ? { messageId: a.id.slice(4), filename: a.filename } : { uploadId: a.id, filename: a.filename };
/** Upload one file with progress (fetch cannot report upload progress). */
export function uploadFile(file: File, onProgress: (fraction: number) => void): { promise: Promise<UploadedFile>; abort: () => void } {
  const xhr = new XMLHttpRequest();
  const promise = new Promise<UploadedFile>((resolve, reject) => {
    xhr.open("POST", "/api/uploads");
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
    xhr.onload = () => {
      try {
        const j = JSON.parse(xhr.responseText || "{}");
        xhr.status >= 200 && xhr.status < 300 ? resolve(j) : reject(new Error(j.error ?? `Upload failed (${xhr.status})`));
      } catch { reject(new Error("Upload failed")); }
    };
    xhr.onerror = () => reject(new Error("Upload failed: network error"));
    xhr.onabort = () => reject(new Error("Upload cancelled"));
    const fd = new FormData(); fd.append("file", file, file.name);
    xhr.send(fd);
  });
  return { promise, abort: () => xhr.abort() };
}

export type BulkAction = "read" | "unread" | "star" | "unstar" | "move" | "copy" | "delete" | "spam" | "notspam" | "snooze" | "label" | "unlabel";
export const bulk = (body: Record<string, unknown>) =>
  api<{ affected: number; undo: string | null }>("/messages/bulk", { method: "POST", body: JSON.stringify(body) });
/** Mute (or unmute) the conversations of these messages; muting archives them. `undo` moves them back (with undoMove). */
export interface Muted { muted: boolean; accountId: string | null; threadIds: string[]; threads: number; archived: number; undo: string | null }
export const muteThreads = (messageIds: string[], muted: boolean) =>
  api<Muted>("/threads/mute", { method: "POST", body: JSON.stringify({ messageIds, muted }) });
/** Undoes a mute (or an unmute): the same conversations, wherever their messages are now, then the move to Archive. */
export async function undoMute(m: Muted) {
  if (m.accountId && m.threadIds.length) await api("/threads/mute", { method: "POST", body: JSON.stringify({ accountId: m.accountId, threads: m.threadIds, muted: !m.muted }) });
  if (m.undo) await undoMove(m.undo);
}
export const undoMove = (token: string) => api<{ restored: number }>(`/undo/${token}`, { method: "POST" });

export const isEmail = (s: string) => /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(s);
/** A person as an address field holds them: "Name <address>", the name in quotes when it has a comma or the like; the address alone without a name of its own. */
export function recipient(name: string, address: string): string {
  const n = name.replace(/[<>\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
  if (!n || n.toLowerCase() === address.toLowerCase()) return address;
  return `${/[",;\\]/.test(n) ? `"${n.replace(/["\\]/g, "\\$&")}"` : n} <${address}>`;
}
/** Split at commas and semicolons, except inside a quoted name ("Berg, Anna" <a@b.c>) or angle brackets. `open`: ends inside a quoted name. */
function splitQuoted(s: string): { parts: string[]; open: boolean } {
  const parts: string[] = [];
  let cur = "", quoted = false, angled = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (quoted && c === "\\" && i + 1 < s.length) { cur += c + s[++i]; continue; }
    if (c === '"' && !angled) quoted = !quoted;
    else if (c === "<" && !quoted) angled = true;
    else if (c === ">" && !quoted) angled = false;
    else if ((c === "," || c === ";") && !quoted && !angled) { parts.push(cur); cur = ""; continue; }
    cur += c;
  }
  return { parts: [...parts, cur], open: quoted };
}
/** Whether the text ends inside a quoted name (a comma typed there belongs to the name). */
export const inQuotedName = (s: string) => splitQuoted(s).open;
/** (a quote that is never closed is not one: 5" pipe) */
const splitRecipients = (s: string) => { const r = splitQuoted(s); return r.open ? s.split(/[,;]/) : r.parts; };
/** '"Berg, Anna" <a@b.c>, d@e.f' -> list of entries; entries that are not an address are flagged invalid. */
export function parseRecipients(s: string): { raw: string; label: string; address: string; valid: boolean }[] {
  return splitRecipients(s).map((x) => x.trim()).filter(Boolean).map((raw) => {
    // one <...> at most: with two, the server would deliver to a different one than the chip shows, so it is not an address
    const m = raw.match(/^([^<>]*)<([^<>]+)>$/);
    const address = (m ? m[2]! : raw).trim(), name = m ? m[1]!.trim().replace(/^"([\s\S]*)"$/, "$1").replace(/\\(.)/g, "$1").trim() : "";
    return { raw, label: name || address, address, valid: isEmail(address) };
  });
}
