import { domainToASCII } from "node:url";
import { pool } from "./db.ts";

/**
 * Cues that a message may not be from who it says: what the receiving mail server concluded about SPF / DKIM / DMARC
 * (from its Authentication-Results header), and whether the sender looks like someone you know but is not.
 */

export interface AuthResult {
  spf: string; dkim: string; dmarc: string; fromDomain: string; dkimDomain: string; spfDomain: string; present: boolean;
  /** One entry per DKIM signature that passed: its domain (header.d, else the domain of header.i), "" when neither is given. */
  dkimPass: string[];
  /** The message names more than one sender: which one the checks were about can't be told, so it never counts as confirmed. */
  severalFrom: boolean;
}

// ---- reading the header (RFC 8601) ----
type Token = { value: string } | "=" | ";";
/**
 * The pieces of an Authentication-Results value. Comments (nested, with \-escapes) go, quoted strings are kept whole, so
 * nothing inside either is ever read as a result. An "=" inside a property's value belongs to it (smtp.mailfrom=prvs=1=a@b.c).
 */
function tokens(v: string): Token[] {
  const out: Token[] = [];
  let cur = "", have = false;
  const flush = () => { if (have) out.push({ value: cur }); cur = ""; have = false; };
  for (let i = 0; i < v.length; i++) {
    const c = v[i]!;
    if (c === "(") {
      flush();
      for (let depth = 1; depth > 0 && ++i < v.length;) { if (v[i] === "\\") i++; else if (v[i] === "(") depth++; else if (v[i] === ")") depth--; }
    } else if (c === '"') {
      have = true;
      while (++i < v.length && v[i] !== '"') { if (v[i] === "\\") i++; cur += v[i] ?? ""; }
    } else if (c === ";" || (c === "=" && !(have && out[out.length - 1] === "="))) { flush(); out.push(c); }
    else if (/\s/.test(c)) flush();
    else { have = true; cur += c; }
  }
  flush();
  return out;
}

const lower = (s: string) => s.trim().replace(/\.$/, "").toLowerCase();
/** The domain of a property's value: after its last @, lower case, without a final dot. */
const domainPart = (v: string) => lower(v.split("@").pop() ?? "");

interface MethodResult { method: string; result: string; props: Map<string, string> }
/** One Authentication-Results value taken apart: the name of the server that wrote it, then each result with its own properties. */
function readResults(v: string): { id: string; results: MethodResult[] } {
  const parts: Token[][] = [[]];
  for (const t of tokens(v)) if (t === ";") parts.push([]); else parts[parts.length - 1]!.push(t);
  const head = parts[0]!;
  // some servers leave their name out and start with the first result: that names nobody
  const id = typeof head[0] === "object" && head[1] !== "=" ? lower(head[0].value) : "";
  const results: MethodResult[] = [];
  for (const p of head[1] === "=" ? parts : parts.slice(1)) {
    const [m, eq, r] = p;
    if (typeof m !== "object" || eq !== "=" || typeof r !== "object") continue;
    const props = new Map<string, string>();
    for (let i = 3; i + 2 < p.length;) {
      const k = p[i], val = p[i + 2];
      if (typeof k !== "object" || p[i + 1] !== "=" || typeof val !== "object") { i++; continue; }
      const key = k.value.toLowerCase();
      if (!props.has(key)) props.set(key, val.value);
      i += 3;
    }
    results.push({ method: m.value.split("/")[0]!.toLowerCase(), result: r.value.toLowerCase(), props }); // "dkim/1": a version is no part of the name
  }
  return { id, results };
}

const passed = (results: MethodResult[]) => results.filter((r) => r.method === "dkim" && r.result === "pass")
  .map((r) => lower(r.props.get("header.d") ?? "") || domainPart(r.props.get("header.i") ?? ""));
/** The DKIM results that passed in one Authentication-Results value: their domains. */
export const passedDkim = (v: string): string[] => passed(readResults(v).results);
/** The name of the server that wrote one Authentication-Results value (its authserv-id), "" when it gives none. */
export const authservId = (v: string): string => readResults(v).id;

/** What a parsed message says that the sender checks need: kept as it came, judged each time (parseAuth). */
export interface AuthInputs { authResults: string[]; receivedSpf: string | null; fromCount: number }
/** The values of one header field in a fetched header block (unfolded), in the order they appear (topmost first). */
export function headerValues(block: string, name: string): string[] {
  const prefix = `${name.toLowerCase()}:`;
  return block.replace(/\r?\n[ \t]+/g, " ").split(/\r?\n/).filter((l) => l.toLowerCase().startsWith(prefix)).map((l) => l.slice(prefix.length).trim());
}
const unfold = (l: string) => l.slice(l.indexOf(":") + 1).replace(/\r?\n[ \t]*/g, " ").trim();
export function authInputs(p: { headerLines?: readonly { key: string; line: string }[]; from?: { value: { address?: string; group?: unknown[] }[] } }): AuthInputs {
  const values = (key: string) => (p.headerLines ?? []).filter((l) => l.key === key).map((l) => unfold(l.line));
  const senders = (p.from?.value ?? []).reduce((n, a) => n + (a.group ? a.group.length : 1), 0);
  return { authResults: values("authentication-results").slice(0, 20).map((v) => v.slice(0, 16_384)), receivedSpf: values("received-spf")[0]?.slice(0, 1000) ?? null,
    fromCount: Math.max(senders, values("from").length) };
}

// ---- whose results are believed ----
/**
 * Whose Authentication-Results are believed for an account (authserv.ts: trustOf). Anyone can write such a header into a
 * message, so only results under a name that is set count (`names`: NCMAIL_AUTHSERV_ID, else the account's own setting).
 * With none set, the mail server's host name is taken as a guess: its results count in the topmost header only, and only
 * once recent mail shows that the server writes them (`hostSeen`). Until then nothing confirms a sender, and only what
 * failed counts (nobody forges that about their own mail).
 */
export interface Trust { names: string[]; host: string; hostSeen: boolean }

/** A received message as the server's name is told from it: when, the topmost Authentication-Results' name ("" for none), the sender's domain. */
export type Seen = [at: number, id: string, domain: string];
/** How many of the newest Inbox messages that looks at. */
export const SEEN_MAX = 50;
const SERVER_NAME = /^(?=.{1,253}$)[a-z0-9_][a-z0-9._-]*$/;
/** One message for that. Null for one without results from the account's own domains: servers often deliver mail between their users unchecked. */
export function seenOf(at: number, authResults: string[], fromAddr: string, ownDomains: Set<string>): Seen | null {
  const id = authservId(authResults[0] ?? ""), domain = domainOf(fromAddr).replace(/\u0000/g, "").slice(0, 253);
  return authResults.length || !ownDomains.has(domain) ? [at, SERVER_NAME.test(id) ? id : "", domain] : null;
}
/** What is known of the newest messages, with `more` of them. */
export function newestSeen(seen: Seen[], more: (Seen | null)[]): Seen[] {
  const known = new Set(seen.map(String)); // (mail stored again after an interrupted sync)
  return [...seen, ...more.filter((s): s is Seen => !!s && !known.has(String(s)))].sort((a, b) => a[0] - b[0]).slice(-SEEN_MAX);
}
const domainsOf = (seen: Seen[]) => new Set(seen.map((s) => s[2]).filter(Boolean)).size;
/** Recent mail shows that the server writes its results under its host name: nearly every message has it topmost, whoever sent it. */
export function writesHost(seen: Seen[], host: string): boolean {
  const by = seen.filter((s) => !!s[1] && s[1] === lower(host));
  return by.length >= 10 && domainsOf(by) >= 5 && by.length * 10 >= seen.length * 9;
}
/** The name the server most likely writes, when most recent mail has the same one topmost: only ever a suggestion for the person to confirm. */
export function suggestServerName(seen: Seen[]): string | null {
  const count = new Map<string, Seen[]>();
  for (const s of seen) if (SERVER_NAME.test(s[1])) count.set(s[1], [...(count.get(s[1]) ?? []), s]);
  const [top] = [...count].sort((a, b) => b[1].length - a[1].length);
  return top && top[1].length >= 5 && top[1].length * 2 > seen.length && domainsOf(top[1]) >= 3 ? top[0] : null;
}
/** Mail server names as typed (several separated by commas); throws, with what to do, for what is none. */
export function parseServerNames(s: string): string[] {
  const names = [...new Set(s.split(",").map(lower).filter(Boolean))];
  if (names.some((n) => !SERVER_NAME.test(n))) throw Object.assign(new Error("Enter a mail server name such as mx.example.com: letters, digits, dots and hyphens, no spaces."), { statusCode: 400 });
  if (names.length > 5) throw Object.assign(new Error("Enter at most 5 mail server names."), { statusCode: 400 });
  return names;
}

const NOTHING: AuthResult = { spf: "", dkim: "", dmarc: "", fromDomain: "", dkimDomain: "", spfDomain: "", present: false, dkimPass: [], severalFrom: false };

/**
 * The receiving server's results, from a message's Authentication-Results values (topmost first), as far as they are
 * believed (Trust). Received-SPF is a fallback for the SPF result only (it never confirms a domain on its own).
 */
export function parseAuth(values: string[], receivedSpf: string | null | undefined, trust: Trust, fromCount = 1): AuthResult {
  const severalFrom = fromCount > 1;
  const all = values.map(readResults), host = lower(trust.host), names = trust.names.map(lower);
  const first = (rs: MethodResult[], m: string) => rs.find((r) => r.method === m);
  const chosen = names.length ? all.find((x) => names.includes(x.id)) : trust.hostSeen && host && all[0]?.id === host ? all[0] : undefined;
  if (!chosen && !names.length && !trust.hostSeen) {
    // whose results these are isn't known: only a failed check counts, in the topmost header or under the host name
    for (const x of all.filter((a, i) => i === 0 || (!!host && a.id === host))) {
      const of = (m: string) => first(x.results, m)?.result ?? "";
      const a = { ...NOTHING, present: true, severalFrom, spf: of("spf"), dkim: of("dkim"), dmarc: of("dmarc") };
      if (!authWarnings(a, "").length) continue;
      for (const k of ["spf", "dkim", "dmarc"] as const) if (a[k] === "pass") a[k] = "";
      return a;
    }
  }
  const fallback = receivedSpf?.match(/^\s*([a-z]+)/i)?.[1]?.toLowerCase() ?? "";
  if (!chosen) return { ...NOTHING, severalFrom, spf: fallback, present: !!receivedSpf };
  const rs = chosen.results, prop = (m: string, k: string) => first(rs, m)?.props.get(k) ?? "";
  return {
    spf: first(rs, "spf")?.result ?? fallback, dkim: first(rs, "dkim")?.result ?? "", dmarc: first(rs, "dmarc")?.result ?? "", present: true, severalFrom,
    dkimPass: passed(rs), fromDomain: domainPart(prop("dmarc", "header.from")), dkimDomain: lower(prop("dkim", "header.d")), spfDomain: domainPart(prop("spf", "smtp.mailfrom")),
  };
}

// ---- which domains belong together ----
const SECOND_LEVEL = new Set(["co", "com", "net", "org", "ac", "gov", "edu", "ne", "or"]);
/** Suffixes under which anyone can have a name of their own (shared hosting). Not a full public suffix list: the common ones. */
const SHARED_SUFFIXES = ["github.io", "gitlab.io", "herokuapp.com", "netlify.app", "vercel.app", "pages.dev", "workers.dev", "web.app", "firebaseapp.com",
  "appspot.com", "blogspot.com", "azurewebsites.net", "cloudfront.net", "onrender.com", "fly.dev", "glitch.me"];
/** The organisation's domain, the name just under the public suffix (example.com, shop.co.uk, x.github.io); a suffix itself stays as it is. */
export function organisation(domain: string): string {
  const labels = lower(domain).split("."), n = labels.length;
  const country = n >= 2 && labels[n - 1]!.length === 2 && SECOND_LEVEL.has(labels[n - 2]!);
  return labels.slice(country || SHARED_SUFFIXES.includes(labels.slice(-2).join(".")) ? -3 : -2).join(".");
}
/** a and b are the same domain, or one sits under the other within one organisation's domain (relaxed alignment). */
const aligned = (a: string, b: string) => !!a && !!b && (a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`)) && organisation(a) === organisation(b);
/** A domain with other letters than a-z may be written in either form (bücher.example, xn--bcher-kva.example): compared in the second. */
const plain = (d: string) => domainToASCII(lower(d)) || lower(d);

/**
 * The receiving server positively confirmed the From domain: DMARC passed for that very domain, or a passing DKIM signature
 * or an SPF pass is for a domain aligned with it. No results at all is not confirmation, and a message with more than one
 * sender is never confirmed.
 */
export function senderAuthenticated(a: AuthResult | null | undefined, fromDomain: string): boolean {
  if (!a?.present || a.severalFrom) return false;
  const from = plain(fromDomain);
  if (!from) return false;
  if (a.dmarc === "pass" && plain(a.fromDomain) === from) return true;
  if (a.dkimPass.some((d) => aligned(from, plain(d)))) return true;
  return a.spf === "pass" && aligned(from, plain(a.spfDomain));
}

/** The domain of an address, lower case, without a final dot ("" without an @). */
export const domainOf = (addr: string) => { const a = addr.trim(), at = a.lastIndexOf("@"); return at < 0 ? "" : a.slice(at + 1).replace(/\.$/, "").toLowerCase(); };

/**
 * What the receiving server's Authentication-Results say about one message's sender, from the header values (topmost
 * first): whether it wrote any that are believed (Trust), and whether they confirm the From domain.
 */
export function senderVerdict(authResults: string[], fromAddr: string, fromCount: number, trust: Trust): { present: boolean; confirmed: boolean } {
  const a = parseAuth(authResults, undefined, trust, fromCount);
  return { present: a.present, confirmed: senderAuthenticated(a, domainOf(fromAddr)) };
}

/**
 * Whether a message counts as "Not verified" in the list: its sender is not confirmed, except
 *  - in Sent and Drafts (your own mail)
 *  - before the account's server has confirmed any sender (`checked`): a server that writes no results, or under a name not
 *    known yet, is no reason to doubt anyone
 *  - with no results at all, from one of the account's own domains (servers often deliver mail between their own users unchecked)
 */
export function isUnverified(v: { present: boolean; confirmed: boolean }, fromAddr: string, o: { ownFolder: boolean; checked: boolean; ownDomains: Set<string> }): boolean {
  if (v.confirmed || o.ownFolder || !o.checked) return false;
  return v.present || !o.ownDomains.has(domainOf(fromAddr));
}

export interface Warning { kind: "auth" | "unverified" | "lookalike" | "name-spoof" | "impersonation"; level: "bad" | "warn"; message: string }

export function authWarnings(a: AuthResult, fromDomain: string): Warning[] {
  if (!a.present) return [];
  const out: Warning[] = [];
  const failed = (r: string) => r === "fail" || r === "permerror";
  if (a.dmarc === "fail") out.push({ kind: "auth", level: "bad", message: `This message failed the sender checks (DMARC): the server that sent it is not allowed to send mail as ${fromDomain || "this address"}. It may be forged.` });
  else if (failed(a.spf) && a.dkim !== "pass") out.push({ kind: "auth", level: "bad", message: `This message did not pass the sender checks (SPF ${a.spf}${a.dkim ? `, DKIM ${a.dkim}` : ""}). It may be forged.` });
  else if (a.spf === "softfail" && a.dkim !== "pass") out.push({ kind: "auth", level: "warn", message: "The sending server is not clearly allowed to send for this address (SPF softfail), and there is no valid signature (DKIM)." });
  // A valid signature from another domain is normal (mail sent through Microsoft 365, mailing services...). Whether it is acceptable
  // is what DMARC alignment decides, and that is covered above.
  return out;
}

/** What the reader says of mail whose sender could not be confirmed: anyone can write a known address. */
export const unverifiedWarning = (fromAddr: string): Warning => ({ kind: "unverified", level: "warn",
  message: `Your mail server could not confirm that this message comes from ${fromAddr}. Anyone can write a sender's address, so it may not be from who it says.` });

// ---- look-alikes ----
const BRANDS = ["paypal.com", "microsoft.com", "office.com", "outlook.com", "google.com", "gmail.com", "apple.com", "icloud.com", "amazon.com", "facebook.com", "linkedin.com", "dropbox.com", "docusign.com", "netflix.com", "github.com", "nextcloud.com"];

export function lev(a: string, b: string): number {
  if (Math.abs(a.length - b.length) > 2) return 3;
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0]![j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++)
    d[i]![j] = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length]![b.length]!;
}
/** What the eye sees: 0 for o, 1/l/i alike, rn for m, and so on. */
export const skeleton = (s: string) => s.toLowerCase().replace(/rn/g, "m").replace(/vv/g, "w").replace(/cl/g, "d").replace(/0/g, "o").replace(/[1il|]/g, "l").replace(/5/g, "s").replace(/3/g, "e").replace(/\$/g, "s");
/** Top-level domains only their owner can register under (a message from mail.microsoft is from Microsoft), and sending infrastructure of big providers. */
const BRAND_TLDS = new Set(["microsoft", "google", "apple", "amazon", "azure", "office", "windows", "bing", "skype", "xbox", "aws", "youtube", "android", "chrome", "gmail", "linkedin", "facebook", "meta", "ibm", "oracle", "sap", "ing", "bmw"]);
const TRUSTED_INFRA = ["microsoft.com", "microsoftonline.com", "office365.com", "onmicrosoft.com", "outlook.com", "office.com", "amazonses.com", "google.com", "googlemail.com", "gmail.com", "sendgrid.net", "mailchimp.com", "mcsv.net", "mandrillapp.com", "salesforce.com", "atlassian.net", "github.com", "nextcloud.com"];
/** The name an organisation's domain is known by: paypal in paypal.com and in paypal.co.uk. */
const sld = (d: string) => organisation(d).split(".")[0]!;
const mixedScript = (d: string) => /[^\u0000-\u007f]/.test(d) || d.split(".").some((l) => l.startsWith("xn--"));

export function domainWarnings(domain: string, known: { domain: string; weight: number }[]): Warning[] {
  domain = domain.toLowerCase();
  if (BRAND_TLDS.has(domain.split(".").pop() ?? "") || TRUSTED_INFRA.some((t) => domain === t || domain.endsWith(`.${t}`))) return [];
  const reg = organisation(domain);
  const out: Warning[] = [];
  if (mixedScript(domain)) out.push({ kind: "lookalike", level: "warn", message: `The sender's domain (${domain}) uses unusual characters that can imitate a familiar name.` });
  if (known.some((k) => k.domain === reg || domain === k.domain || domain.endsWith(`.${k.domain}`))) return out;
  for (const k of known) {
    const a = sld(reg), b = sld(k.domain);
    if (a === b || b.length < 5 || a.length < 5) continue;
    const sa = skeleton(a), sb = skeleton(b); // compare how they look, so paypa1-security matches paypal
    // one changed letter only counts for names long enough that it is unlikely to be chance (mail / gmail, or / ibm)
    const similar = (lev(a, b) === 1 && a.length >= 6 && b.length >= 6) || sa === sb || sa.split("-").includes(sb) || (a.length > b.length + 3 && sa.includes(sb));
    if (similar) { out.push({ kind: "lookalike", level: "bad", message: `The sender's domain (${reg}) looks like ${k.domain}, but it is not the same. This is a common way to trick people.` }); break; }
  }
  return out;
}

export async function senderWarnings(owner: string, accountId: string, fromName: string, fromAddr: string): Promise<Warning[]> {
  const addr = fromAddr.toLowerCase();
  const domain = addr.split("@")[1] ?? "";
  if (!domain) return [];
  // someone you have written to, or whose address is one of yours, is not second-guessed
  const { rows: self } = await pool.query(
    `select 1 from contacts c join accounts a on a.id = c.account_id where a.owner = $1 and c.email = $2 and c.to_count > 0
     union select 1 from identities i join accounts a on a.id = i.account_id where a.owner = $1 and lower(i.email) = $2 limit 1`, [owner, addr]);
  if (self.length) return [];
  const out: Warning[] = [];
  const { rows: ds } = await pool.query(
    `select split_part(c.email, '@', 2) as d, sum(c.to_count * 3 + c.from_count)::int as w from contacts c join accounts a on a.id = c.account_id
     where a.owner = $1 group by 1 having sum(c.to_count) > 0 or sum(c.from_count) >= 3 order by w desc limit 400`, [owner]);
  const { rows: own } = await pool.query("select distinct split_part(lower(i.email), '@', 2) as d from identities i join accounts a on a.id = i.account_id where a.owner = $1", [owner]);
  const known = [...own.map((r) => ({ domain: r.d as string, weight: 99 })), ...ds.map((r) => ({ domain: r.d as string, weight: r.w as number })), ...BRANDS.map((d) => ({ domain: d, weight: 1 }))];
  out.push(...domainWarnings(domain, known));

  const name = fromName.trim();
  const inName = name.match(/[^\s<>"']+@([^\s<>"']+\.[a-z]{2,})/i);
  if (inName && inName[1]!.toLowerCase() !== domain) out.push({ kind: "name-spoof", level: "bad", message: `The name shown (“${name}”) contains an address at ${inName[1]!.toLowerCase()}, but the message really comes from ${domain}.` });
  if (name.split(/\s+/).length >= 2 && !inName) {
    const { rows } = await pool.query(
      `select c.email from contacts c join accounts a on a.id = c.account_id where a.owner = $1 and lower(c.name) = lower($2) and c.email <> $3 and (c.to_count > 0 or c.from_count >= 2) limit 2`, [owner, name, addr]);
    if (rows.length) out.push({ kind: "impersonation", level: "warn", message: `You know someone called ${name} at ${rows[0].email}, but this message comes from a different address (${addr}).` });
  }
  return out;
}
