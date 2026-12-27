/**
 * Names and addresses as they are shown. Unicode has characters that turn the direction of the text after them ("right-to-left
 * override" and its kin): in a name, one must not turn the address beside it, and none belongs in an address or a file name.
 * The service takes them out as mail comes in (its shown.ts); this does the same for mail stored before that.
 * Where a name stands beside other text it is isolated too: <bdi>, or isolated() in a text without elements.
 */
const TURNS = /[\u202a-\u202e\u2066-\u2069]/g;
const ALL = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
const ANY = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]|\\u(?:061c|200[ef]|202[a-e]|206[6-9])/i; // as they are, or written out

/** A person's name or a subject without the characters that turn text around. */
export const plainName = (s: string) => s.replace(TURNS, "");
/** An address or a file name without any direction character. */
export const plainAddress = (s: string) => s.replace(ALL, "");
/** A name inside a text without elements (a tooltip, a question): its direction stays its own. */
export const isolated = (s: string) => (/^[\x20-\x7e\xa0-\u024f]*$/.test(s) ? s : `\u2068${plainName(s)}\u2069`);

const ADDRESSES = new Set(["fromAddr", "address", "email", "filename", "listPost", "receiptTo"]);
const NAMES = new Set(["fromName", "subject"]);
/** An answer of the service (JSON) with the names, addresses, file names and subjects in it as above; all else, the mail's own text first of all, is as it came. */
export function parseAnswer(json: string): any {
  if (!ANY.test(json)) return JSON.parse(json);
  return JSON.parse(json, function (this: any, key: string, value: unknown) {
    if (typeof value === "string") {
      if (ADDRESSES.has(key)) return plainAddress(value);
      if (NAMES.has(key) || (key === "name" && ("address" in this || "email" in this))) return plainName(value);
    } else if (key === "names" && Array.isArray(value)) return value.map((v) => (typeof v === "string" ? plainName(v) : v));
    return value;
  });
}
