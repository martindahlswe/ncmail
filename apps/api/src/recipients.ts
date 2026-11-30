import { createRequire } from "node:module";

/**
 * Recipients arrive as free text ("Anna <anna@example.org>"). The message is built by nodemailer, which reads the address
 * with its own parser, so the same parser decides here: a recipient must be exactly one address, its display name may not
 * contain angle brackets, and it is passed on in one canonical form. Otherwise what the composer shows (and checks keys for)
 * could differ from where the message goes, e.g. "x <evil@x.test> <friend@y.test>" is delivered to evil@x.test only.
 */
const addressparser: (s: string, o?: { flatten?: boolean }) => { name?: string; address?: string; group?: unknown[] }[] =
  createRequire(import.meta.url)("nodemailer/lib/addressparser");

const EMAIL = /^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+$/;

export interface Recipient { name: string; address: string }

/** The one address in `s`, or null when it holds none, several, a group, or a display name with angle brackets. */
export function parseRecipient(s: string): Recipient | null {
  if (/[\r\n]/.test(s)) return null;
  const list = addressparser(s);
  if (list.length !== 1 || list[0]!.group) return null;
  const name = (list[0]!.name ?? "").trim(), address = (list[0]!.address ?? "").trim();
  // a display name that looks like an address would show one recipient while the mail goes to another
  if (!EMAIL.test(address) || /[<>]/.test(name) || /[^\s@]+@[^\s@]+\.[^\s@]+/.test(name)) return null;
  if ((s.match(/</g) ?? []).length > 1) return null; // a second <...> would be folded into the name
  return { name, address };
}

/** One recipient as header text that every parser reads the same way. */
export const formatRecipient = ({ name, address }: Recipient) => (name ? `"${name.replace(/[\\"]/g, "\\$&")}" <${address}>` : address);
