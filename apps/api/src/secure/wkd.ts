import { createHash } from "node:crypto";
import { guardUrl, httpRequest } from "../netguard.ts";

/**
 * The Web Key Directory (draft-koch-openpgp-webkey-service): where a mail provider publishes its users' OpenPGP keys, and
 * the Web Key Service address a key is sent to for publishing there.
 *
 * The key of `Joe.Doe@Example.ORG` is at
 *  - the advanced method: https://openpgpkey.example.org/.well-known/openpgpkey/example.org/hu/<hash>?l=Joe.Doe
 *  - the direct method, used when there is no openpgpkey. host: https://example.org/.well-known/openpgpkey/hu/<hash>?l=Joe.Doe
 * where <hash> is the SHA-1 of the lower-case local part in z-base-32.
 *
 * Every request goes through the private-network guard (netguard.ts: NCMAIL_PRIVATE_HOSTS), over https only, without
 * cookies, and reads at most MAX_BYTES. NCMAIL_TEST_WKD_BASE (tests only) sends them to a stand-in server instead:
 * https://host/path becomes <base>/host/path.
 */

const ZBASE32 = "ybndrfg8ejkmcpqxot1uwisza345h769";

/** z-base-32 as GnuPG writes it: no padding, the last group cut to the bits there are. */
export function zbase32(data: Uint8Array): string {
  let out = "", acc = 0, bits = 0;
  for (const b of data) {
    acc = ((acc << 8) | b) & 0xffff;
    bits += 8;
    while (bits >= 5) { bits -= 5; out += ZBASE32[(acc >> bits) & 31]; }
  }
  if (bits > 0) out += ZBASE32[(acc << (5 - bits)) & 31];
  return out;
}

/** The hu name of a local part: z-base-32 of the SHA-1 of its lower-case form. */
export const wkdHash = (local: string) => zbase32(createHash("sha1").update(local.toLowerCase(), "utf8").digest());

/** Splits local@domain (the domain in lower case), or null when it is not an address a key could be published for. */
export function splitAddress(addr: string): { local: string; domain: string } | null {
  const a = addr.trim();
  const at = a.lastIndexOf("@");
  if (at <= 0) return null;
  const local = a.slice(0, at), domain = a.slice(at + 1).replace(/\.$/, "").toLowerCase();
  const hostOk = domain.includes(".") && domain.split(".").every((l) => /^[a-z0-9-]+$/.test(l));
  if (!hostOk || /[\s\p{Cc}]/u.test(local)) return null;
  return { local, domain };
}

/** Where the key of an address would be, by either method. */
export function wkdUrls(addr: string): { advanced: string; direct: string } | null {
  const s = splitAddress(addr);
  if (!s) return null;
  const hash = wkdHash(s.local), l = encodeURIComponent(s.local).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return {
    advanced: `https://openpgpkey.${s.domain}/.well-known/openpgpkey/${s.domain}/hu/${hash}?l=${l}`,
    direct: `https://${s.domain}/.well-known/openpgpkey/hu/${hash}?l=${l}`,
  };
}

/** Where a provider that runs a Web Key Service names its submission address (advanced, then direct). */
export function submissionAddressUrls(domain: string): [string, string] {
  const d = domain.trim().replace(/\.$/, "").toLowerCase();
  return [`https://openpgpkey.${d}/.well-known/openpgpkey/${d}/submission-address`, `https://${d}/.well-known/openpgpkey/submission-address`];
}

/** The submission-address file: its first line, when that is an address. */
export function readSubmissionAddress(body: string): string | null {
  const line = body.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
  return line && splitAddress(line) && !/[<>"]/.test(line) ? line.toLowerCase() : null;
}

/** Domains reserved for examples and tests (RFC 2606, RFC 6761): nothing is ever published there, so they are never asked. */
export function reservedDomain(domain: string): boolean {
  const d = domain.replace(/\.$/, "").toLowerCase();
  const tld = d.split(".").pop() ?? "";
  return ["test", "example", "invalid", "localhost", "local"].includes(tld)
    || ["example.com", "example.net", "example.org"].some((e) => d === e || d.endsWith(`.${e}`));
}

/** The fields of a Web Key Service message (application/vnd.gnupg.wks): "name: value" lines. */
export interface WksMessage { type: string; sender: string; address: string; fingerprint: string; nonce: string }

export function parseWks(text: string): WksMessage | null {
  const m: WksMessage = { type: "", sender: "", address: "", fingerprint: "", nonce: "" };
  for (const line of text.split(/\r?\n/)) {
    const i = line.indexOf(":");
    if (i < 0) continue;
    const k = line.slice(0, i).trim().toLowerCase(), v = line.slice(i + 1).trim();
    if (k === "type") m.type = v;
    else if (k === "sender") m.sender = v.toLowerCase();
    else if (k === "address") m.address = v.toLowerCase();
    else if (k === "fingerprint") m.fingerprint = v.toUpperCase();
    else if (k === "nonce") m.nonce = v;
  }
  return m.type ? m : null;
}

/** The answer to a confirmation request. */
export const confirmationResponse = (r: WksMessage) =>
  `type: confirmation-response\nsender: ${r.sender}\naddress: ${r.address}\nfingerprint: ${r.fingerprint}\nnonce: ${r.nonce}\n`;

// ------------------------------------------------------------------ fetching

const TIMEOUT_MS = 6000;
const MAX_BYTES = 512 * 1024;

export type Fetched = { kind: "body"; body: Buffer } | { kind: "answered" } | { kind: "unreachable" };

/** Where a request for `url` really goes: the stand-in server in tests, else the address itself. */
function target(url: string): URL {
  const base = process.env.NCMAIL_TEST_WKD_BASE;
  if (!base) return new URL(url);
  const u = new URL(url);
  return new URL(`${base.replace(/\/$/, "")}/${u.host}${u.pathname}${u.search}`);
}
/** Whether reserved domains are skipped (they are not when tests send every request to a stand-in server). */
export const skipsDomain = (domain: string) => !process.env.NCMAIL_TEST_WKD_BASE && reservedDomain(domain);

/** One GET, following at most 3 redirects (each checked again), https only. "answered": the server is there and has nothing. */
export async function fetchWkd(url: string): Promise<Fetched> {
  let u = target(url);
  for (let hop = 0; hop < 4; hop++) {
    if (u.protocol !== "https:" && !process.env.NCMAIL_TEST_WKD_BASE) return { kind: "unreachable" };
    let r;
    try {
      const lookup = await guardUrl(u, "key directory");
      r = await httpRequest(u, { method: "GET", headers: { accept: "application/octet-stream, text/plain, */*" }, lookup, timeoutMs: TIMEOUT_MS, maxBytes: MAX_BYTES });
    } catch { return { kind: "unreachable" }; }
    if (r.status >= 300 && r.status < 400 && r.headers.get("location")) {
      try { u = new URL(r.headers.get("location")!, u); } catch { return { kind: "answered" }; }
      continue;
    }
    if (!r.ok) return { kind: "answered" };
    try {
      const body = await r.bytes();
      return body.length ? { kind: "body", body } : { kind: "answered" };
    } catch { return { kind: "answered" }; }
  }
  return { kind: "answered" };
}

/** The key file published for an address: the advanced method first, the direct one only when no openpgpkey. host answers. */
export async function fetchWkdKey(addr: string): Promise<Buffer | null> {
  const urls = wkdUrls(addr);
  if (!urls || skipsDomain(splitAddress(addr)!.domain)) return null;
  const a = await fetchWkd(urls.advanced);
  if (a.kind === "body") return a.body;
  if (a.kind === "answered") return null;
  const d = await fetchWkd(urls.direct);
  return d.kind === "body" ? d.body : null;
}

const SUBMISSION_FOR_MS = 3600_000;
const submissions = new Map<string, { at: number; found: string | null }>();

/** The provider's submission address (null: it takes no keys), asked at most once an hour per domain. */
export async function submissionAddress(domain: string): Promise<string | null> {
  const d = domain.toLowerCase();
  const hit = submissions.get(d);
  if (hit && Date.now() - hit.at < SUBMISSION_FOR_MS) return hit.found;
  let found: string | null = null;
  if (!skipsDomain(d)) {
    for (const url of submissionAddressUrls(d)) {
      const r = await fetchWkd(url);
      if (r.kind === "body") { found = readSubmissionAddress(r.body.toString("utf8")); break; }
      if (r.kind === "answered") break; // an advanced host that answers without one: the provider has none
    }
  }
  submissions.set(d, { at: Date.now(), found });
  return found;
}
