/**
 * Autocrypt Level 1 (https://autocrypt.org/level1.html): the `Autocrypt:` header that carries the sender's public key in
 * every message, and the rules for keeping what it says about someone (the newest message wins). Pure, tested in
 * test/unit.test.ts.
 */

export interface AutocryptHeader {
  /** the address it is for (lower case) */
  addr: string;
  /** prefer-encrypt=mutual */
  preferEncrypt: boolean;
  /** the key, as binary OpenPGP packets */
  keydata: Buffer;
}

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** Reads one header value (folded or not). Null when it is not valid: no addr or keydata, or an unknown attribute that does not start with "_". */
export function parseAutocrypt(value: string): AutocryptHeader | null {
  let addr: string | null = null, preferEncrypt = false, keydata: Buffer | null = null;
  for (const raw of value.split(";")) {
    const attr = raw.trim();
    if (!attr) continue;
    const eq = attr.indexOf("=");
    if (eq < 0) return null;
    const name = attr.slice(0, eq).trim().toLowerCase(), v = attr.slice(eq + 1).trim();
    if (name === "addr") addr = v.replace(/^<|>$/g, "").toLowerCase();
    else if (name === "prefer-encrypt") preferEncrypt = v.toLowerCase() === "mutual";
    else if (name === "keydata") {
      const clean = v.replace(/\s+/g, "");
      if (!clean || !BASE64.test(clean) || clean.length % 4 === 1) return null;
      keydata = Buffer.from(clean, "base64");
    } else if (!name.startsWith("_")) return null;
  }
  if (!addr || !addr.includes("@") || !keydata?.length) return null;
  return { addr, preferEncrypt, keydata };
}

/** The header that counts for a message from `from`: exactly one valid one for that address. Several (or one for another address) count as none. */
export function pickAutocrypt(values: string[], from: string): AutocryptHeader | null {
  const f = from.trim().toLowerCase();
  const found = values.map(parseAutocrypt).filter((h): h is AutocryptHeader => !!h && h.addr === f);
  return found.length === 1 ? found[0]! : null;
}

/** The header's value (without "Autocrypt: "), folded so that no line of the header passes 78 characters. */
export function autocryptValue(addr: string, preferEncrypt: boolean, keydata: Buffer): string {
  const head = `addr=${addr.trim().toLowerCase()}; ${preferEncrypt ? "prefer-encrypt=mutual; " : ""}keydata=`;
  const b64 = keydata.toString("base64");
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += 76) lines.push(b64.slice(i, i + 76));
  return `${head}\r\n ${lines.join("\r\n ")}`;
}

/** What is kept about someone who sent a header (Autocrypt's peers[addr], without the key itself). Times are milliseconds. */
export interface PeerState { lastSeen: number; autocryptTimestamp: number; preferEncrypt: boolean }

export type PeerChange =
  | { kind: "nothing" }
  /** a message without a header, newer than any seen: only lastSeen moves */
  | { kind: "seen"; at: number }
  /** a header newer than the one kept: this key and state replace what was there */
  | { kind: "key"; state: PeerState };

/** Autocrypt's update rules for one message from someone, dated `effective` (its Date, never later than now). */
export function autocryptUpdate(old: PeerState | null, header: AutocryptHeader | null, effective: number): PeerChange {
  if (old && effective < old.lastSeen) return { kind: "nothing" };
  if (header && (!old || effective > old.autocryptTimestamp)) {
    return { kind: "key", state: { lastSeen: effective, autocryptTimestamp: effective, preferEncrypt: header.preferEncrypt } };
  }
  if (old && !header && effective > old.lastSeen) return { kind: "seen", at: effective };
  return { kind: "nothing" };
}

/** Autocrypt's 35 days: a key that has not come with someone's mail for longer than this (while their mail kept coming without it) may be out of date. */
export const STALE_MS = 35 * 86_400_000;

/** Whether the kept key is still current (not "discourage"). */
export const autocryptCurrent = (s: PeerState) => s.lastSeen <= s.autocryptTimestamp || s.lastSeen - s.autocryptTimestamp <= STALE_MS;
