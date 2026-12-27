import { createRequire } from "node:module";

/**
 * Recipients arrive as free text ("Anna <anna@example.org>"). The message is built by nodemailer, which reads the address
 * with its own parser, so the same parser decides here: a recipient must be exactly one address, its display name may not
 * contain angle brackets, and it is passed on in one canonical form. Otherwise what the composer shows (and checks keys for)
 * could differ from where the message goes, e.g. "x <evil@x.test> <friend@y.test>" is delivered to evil@x.test only.
 * A name that only repeats the address ("anna@example.org" <anna@example.org>, as Outlook writes it) is left out.
 */
const addressparser: (s: string, o?: { flatten?: boolean }) => { name?: string; address?: string; group?: unknown[] }[] =
  createRequire(import.meta.url)("nodemailer/lib/addressparser");

const EMAIL = /^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+$/;

export interface Recipient { name: string; address: string }

/** A display name as it reads: one that is still in quotes (sent quoted twice, or as mailparser gives some) loses them and its backslashes. */
function plainName(s: string): string {
  const n = s.trim();
  const quoted = /^"((?:[^"\\]|\\.)*)"$/.exec(n);
  return (quoted ? quoted[1]!.replace(/\\(.)/g, "$1") : n).trim();
}

/** The one address in `s`, or null when it holds none, several, a group, or a display name with angle brackets. */
export function parseRecipient(s: string): Recipient | null {
  if (/[\r\n]/.test(s)) return null;
  const list = addressparser(s);
  if (list.length !== 1 || list[0]!.group) return null;
  const address = (list[0]!.address ?? "").trim();
  let name = plainName(list[0]!.name ?? "");
  if (name.replace(/^'(.*)'$/, "$1").toLowerCase() === address.toLowerCase()) name = "";
  // a display name that looks like an address would show one recipient while the mail goes to another
  if (!EMAIL.test(address) || /[<>]/.test(name) || /[^\s@]+@[^\s@]+\.[^\s@]+/.test(name)) return null;
  if ((s.match(/</g) ?? []).length > 1) return null; // a second <...> would be folded into the name
  return { name, address };
}

/**
 * Recipients read from a message (a draft another program saved), as header text the composer shows and sends: a name that only
 * repeats the address, or that would not be accepted as one (it holds an address or angle brackets), is left out, so the draft
 * can always be sent.
 */
export function recipientText(r: Recipient): string {
  const address = r.address.trim(), name = plainName(r.name).replace(/[\r\n\t]+/g, " ");
  if (!name) return address;
  const text = formatRecipient({ name, address });
  const ok = parseRecipient(text);
  return ok ? formatRecipient(ok) : address;
}

/** One recipient as header text that every parser reads the same way. */
export const formatRecipient = ({ name, address }: Recipient) => (name ? `"${name.replace(/[\\"]/g, "\\$&")}" <${address}>` : address);
