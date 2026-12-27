import type { FastifyInstance } from "fastify";
import type { ListResponse } from "imapflow";
import { names as specialNames } from "imapflow/lib/special-use.js";
import { z } from "zod";
import { pool } from "./db.ts";
import { loadAccount } from "./accounts.ts";
import { withImap } from "./mail.ts";
import { isQuarantined, namespaceOf } from "./acl.ts";

/**
 * Sending as a shared mailbox you can read. Someone else's mailbox (or a public one) is offered as a sender address once its
 * address is known for sure: the address most of the mail in its Inbox was delivered to. When that isn't clear, nothing is
 * offered. Adding it or saying no thanks is remembered, so each is offered only once. Where mail sent from it is saved is the
 * sender address's own setting (identities.sent_folder, used in send.ts).
 */

/** How many of a shared Inbox's newest messages are looked at. */
const LOOK_AT = 100;
/** The fewest messages that can tell a mailbox's address. */
const AT_LEAST = 3;
/** At most this many shared mailboxes are opened for one answer. */
const MAX_MAILBOXES = 20;

export interface SharedFolder {
  path: string; name: string; delimiter: string;
  kind: "personal" | "other" | "shared";
  selectable: boolean;
  /** The server itself flags it \Sent. */
  flaggedSent: boolean;
}
export interface SharedMailbox { /** its top folder */ root: string; inbox: string; name: string }

const parentOf = (f: Pick<SharedFolder, "path" | "delimiter">) => { const i = f.delimiter ? f.path.lastIndexOf(f.delimiter) : -1; return i < 0 ? null : f.path.slice(0, i); };
const depth = (f: SharedFolder) => f.path.split(f.delimiter).length;
const PLAIN_SENT = ["sent", "sent items", "sent messages"];
const SENT_NAMES = new Set([...PLAIN_SENT, ...((specialNames as Record<string, string[]>)["\\Sent"] ?? [])]);
const isSent = (f: SharedFolder) => f.flaggedSent || SENT_NAMES.has(f.name.toLowerCase());

/**
 * The shared mailboxes in a folder list: someone else's (or a public) folder named INBOX makes its parent one; another user's
 * top folder ("Shared/support": Dovecot lists their Inbox so) is their Inbox; a public folder at the top of its namespace
 * ("Public/support") is a mailbox's Inbox when a Sent folder is in it, else only a shared folder.
 */
export function sharedMailboxes(folders: SharedFolder[]): SharedMailbox[] {
  const out = new Map<string, SharedMailbox>();
  const shared = folders.filter((f) => f.kind !== "personal" && f.selectable && f.delimiter);
  for (const f of shared) {
    const root = f.name.toUpperCase() === "INBOX" ? parentOf(f) : null;
    if (root) out.set(root, { root, inbox: f.path, name: root.split(f.delimiter).pop()! });
  }
  for (const f of shared) {
    if (depth(f) !== 2 || out.has(f.path) || f.name.toUpperCase() === "INBOX") continue;
    if (f.kind === "other" || folders.some((c) => c.path.startsWith(f.path + f.delimiter) && isSent(c))) out.set(f.path, { root: f.path, inbox: f.path, name: f.name });
  }
  return [...out.values()].sort((a, b) => (a.root < b.root ? -1 : 1));
}

/** The Sent folder inside a shared mailbox: the one its server flags \Sent (the topmost), else a folder right under its top named Sent, Sent Items, Sent Messages, or Sent in another language. */
export function sentFolderIn(root: string, folders: SharedFolder[]): string | null {
  const inside = folders.filter((f) => f.selectable && f.delimiter && f.path.startsWith(root + f.delimiter));
  const flagged = inside.filter((f) => f.flaggedSent).sort((a, b) => depth(a) - depth(b) || (a.path < b.path ? -1 : 1));
  if (flagged[0]) return flagged[0].path;
  const rank = (f: SharedFolder) => { const i = PLAIN_SENT.indexOf(f.name.toLowerCase()); return i < 0 ? PLAIN_SENT.length : i; };
  return inside.filter((f) => parentOf(f) === root && isSent(f)).sort((a, b) => rank(a) - rank(b) || (a.path < b.path ? -1 : 1))[0]?.path ?? null;
}

const EMAIL = /^[^\s@<>",;:]+@[^\s@<>",;:]+\.[^\s@<>",;:]+$/;
/**
 * A shared mailbox's address from who its mail went to: for each message the addresses the server delivered it to (else those in
 * To and Cc), without your own. One address must be on at least 60% of the messages (and at least three), and on more than
 * twice as many as any other; otherwise there is no telling, and null.
 */
export function mailboxAddress(messages: { delivered: string[]; to: string[] }[], own: Set<string>): string | null {
  const counts = new Map<string, number>();
  let n = 0;
  const others = (l: string[]) => new Set(l.map((a) => a.toLowerCase()).filter((a) => EMAIL.test(a) && !own.has(a)));
  for (const m of messages) {
    const delivered = others(m.delivered), pick = delivered.size ? delivered : others(m.to);
    if (!pick.size) continue;
    n++;
    for (const a of pick) counts.set(a, (counts.get(a) ?? 0) + 1);
  }
  const [best, second] = [...counts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  if (!best || best[1] < AT_LEAST || best[1] * 10 < n * 6 || best[1] <= 2 * (second?.[1] ?? 0)) return null;
  return best[0];
}

/** The addresses in the named headers of a header block, wherever they are in them (Delivered-To and the like are written in many ways). */
export function addressesIn(block: string, names: string[]): string[] {
  const out = new Set<string>();
  for (const line of block.replace(/\r?\n[ \t]+/g, " ").split(/\r?\n/)) {
    const i = line.indexOf(":");
    if (i < 1 || !names.includes(line.slice(0, i).trim().toLowerCase())) continue;
    for (const w of line.slice(i + 1).split(/[\s<>"',;]+/)) {
      const a = w.replace(/^:+/, "").toLowerCase();
      if (/^[^@]+@.*[^@]$/.test(a)) out.add(a);
    }
  }
  return [...out];
}

export interface SharedSender { address: string; root: string; name: string; /** where mail sent from it is saved; null: your own Sent */ sentFolder: string | null }

/** The shared mailboxes of the account whose address is known for sure, and that are neither a sender address yet nor answered before. */
async function suggestions(accountId: string, owner: string): Promise<SharedSender[]> {
  const { rows: mirrored } = await pool.query("select path, namespace, selectable, rights, drops, dropped_at, open_refused_at from folders where account_id = $1", [accountId]);
  if (!mirrored.some((f) => f.namespace !== "personal")) return []; // nothing is shared with you: the mail server is not asked
  const { rows: mine } = await pool.query("select lower(email) as email from identities where account_id = $1 union select lower(email) from accounts where id = $1", [accountId]);
  const { rows: done } = await pool.query("select root from shared_senders_answered where account_id = $1", [accountId]);
  const own = new Set<string>(mine.map((r) => r.email)), answered = new Set<string>(done.map((r) => r.root));
  const known = new Map(mirrored.map((f) => [f.path as string, f]));
  const cfg = await loadAccount(accountId, owner);
  return withImap(cfg.imap, async (c) => {
    const folders: SharedFolder[] = (await c.list()).map((f: ListResponse) => ({
      path: f.path, name: f.name, delimiter: f.delimiter ?? "", kind: namespaceOf(c, f.path).kind,
      selectable: !f.flags.has("\\Noselect") && !f.flags.has("\\NonExistent"), flaggedSent: f.flags.has("\\Sent"),
    }));
    const out: SharedSender[] = [];
    for (const m of sharedMailboxes(folders).filter((x) => !answered.has(x.root)).slice(0, MAX_MAILBOXES)) {
      const k = known.get(m.inbox);
      // only what the folder list shows as readable; a folder the server crashed on or would not open is left alone
      if (!k?.selectable || isQuarantined(k) || k.open_refused_at || (k.rights != null && !k.rights.includes("r"))) continue;
      const messages: { delivered: string[]; to: string[] }[] = [];
      let lock;
      try { lock = await c.getMailboxLock(m.inbox, { readOnly: true }); }
      catch (e) { if (!c.usable) throw e; continue; } // one that won't open tells nothing
      try {
        const exists = c.mailbox ? c.mailbox.exists : 0;
        if (exists) for await (const msg of c.fetch(`${Math.max(1, exists - LOOK_AT + 1)}:*`, { headers: ["to", "cc", "delivered-to", "x-original-to", "envelope-to"] })) {
          const block = msg.headers?.toString("utf8") ?? "";
          messages.push({ delivered: addressesIn(block, ["delivered-to", "x-original-to", "envelope-to"]), to: addressesIn(block, ["to", "cc"]) });
        }
      } finally { lock.release(); }
      const address = mailboxAddress(messages, own);
      if (!address || out.some((s) => s.address === address)) continue;
      // its Sent only when you may add mail to it
      const sent = sentFolderIn(m.root, folders), s = sent ? known.get(sent) : undefined;
      out.push({ address, root: m.root, name: m.name, sentFolder: s?.selectable && (s.rights == null || s.rights.includes("i")) ? sent : null });
    }
    return out;
  });
}

/** Remembers that a shared mailbox was offered and answered, so it isn't offered again. */
export const markAnswered = (accountId: string, root: string) =>
  pool.query("insert into shared_senders_answered (account_id, root) values ($1, $2) on conflict do nothing", [accountId, root]);

export async function sharedSenderRoutes(app: FastifyInstance) {
  app.get<{ Params: { id: string } }>("/api/accounts/:id/shared-senders", async (req) => suggestions(req.params.id, req.owner));

  app.post<{ Params: { id: string } }>("/api/accounts/:id/shared-senders/decline", async (req) => {
    const { root } = z.object({ root: z.string().min(1).max(1000) }).parse(req.body);
    await markAnswered(req.params.id, root);
    return { ok: true };
  });
}
