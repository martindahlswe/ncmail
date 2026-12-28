/**
 * What kind of mail a message is, from its headers alone, for the split inbox (screener.ts): written by a person, a
 * newsletter or mailing list, or a notification sent by a machine.
 *  - a notification says so (Auto-Submitted other than "no", RFC 3834), or comes from an address nobody reads
 *    (noreply@, notifications@, mailer-daemon@ and the like)
 *    (mail a mailbox rule in Exchange passed on is marked Auto-Submitted too, but is as its sender wrote it: see forwardedByRule)
 *  - a newsletter or mailing list carries a List-Unsubscribe or List-Id (RFC 2369, 2919), or Precedence bulk, list or junk
 *  - anything else is from a person
 * What the headers can't tell is decided where the mail is stored: your own mail, and replies in a conversation you took
 * part in, are always from a person (screener.ts: settle).
 */
export type Category = "people" | "newsletter" | "notification";

/** The header fields the kind is told from (fetched with each message, sync.ts). */
export const CATEGORY_HEADERS = ["list-id", "list-unsubscribe", "precedence", "auto-submitted", "resent-from", "x-ms-exchange-generated-message-source"];

/** What the headers say: unfolded values, or null when the header isn't there. */
export interface Signals { listId: string | null; listUnsubscribe: string | null; precedence: string | null; autoSubmitted: string | null; forwardedByRule?: boolean }

/** The first value of a header field in a header block, unfolded; null when it isn't there. */
function first(block: string, name: string): string | null {
  const prefix = `${name}:`;
  const line = block.replace(/\r?\n[ \t]+/g, " ").split(/\r?\n/).find((l) => l.toLowerCase().startsWith(prefix));
  return line == null ? null : line.slice(prefix.length).trim();
}

/** The signals in a fetched header block. */
export const signalsOf = (block: string): Signals => ({
  listId: first(block, "list-id"), listUnsubscribe: first(block, "list-unsubscribe"),
  precedence: first(block, "precedence"), autoSubmitted: first(block, "auto-submitted"),
  // Exchange marks what an inbox rule forwards or redirects as sent by itself: the rule is a machine, the mail may not be
  forwardedByRule: !!first(block, "resent-from") && first(block, "x-ms-exchange-generated-message-source")?.toLowerCase() === "mailbox rules agent",
});

/** The start of an address nobody reads (before the @, with any +tag left off). */
const NO_REPLY = new Set(["noreply", "no-reply", "no_reply", "donotreply", "do-not-reply", "do_not_reply", "notification", "notifications",
  "notify", "mailer-daemon", "postmaster", "bounce", "bounces", "alerts"]);

/** True when `addr` looks like an address that sends and never reads: noreply@, notifications@, mailer-daemon@… */
export function isNoReply(addr: string): boolean {
  const a = addr.trim();
  const at = a.lastIndexOf("@");
  if (at < 0) return false;
  const base = a.slice(0, at).toLowerCase().split("+")[0]!;
  return NO_REPLY.has(base) || ["noreply", "no-reply", "donotreply", "do-not-reply"].some((p) => base.startsWith(p));
}

/** The kind of a message from its sender's address and its headers. */
export function classify(fromAddr: string, s: Signals): Category {
  const present = (v: string | null) => !!v && v.trim() !== "";
  const auto = (s.forwardedByRule ? "" : s.autoSubmitted ?? "").trim().toLowerCase();
  // "no" (or a value that starts with it, as "no; comment") means sent by a person
  if ((auto && auto.split(/[; ]/)[0] !== "no") || isNoReply(fromAddr)) return "notification";
  const precedence = (s.precedence ?? "").trim().toLowerCase();
  if (present(s.listUnsubscribe) || present(s.listId) || ["bulk", "list", "junk"].includes(precedence)) return "newsletter";
  return "people";
}

/** Whether a List-Unsubscribe value offers a way out (a web address or a mail address), as the row's Unsubscribe needs. */
export const offersUnsubscribe = (v: string | null) =>
  [...(v ?? "").matchAll(/<\s*([^>\s]+)\s*>/g)].some((m) => /^(https?:\/\/\S+|mailto:\S+@\S+)$/i.test(m[1]!));
