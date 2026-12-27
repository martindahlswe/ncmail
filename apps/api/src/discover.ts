import { Resolver } from "node:dns/promises";
import { randomInt } from "node:crypto";
import { guardUrl, httpRequest } from "./netguard.ts";
import { probe } from "./mailprobe.ts";

/**
 * Finds the mail servers of an email domain, for people adding their account and for the admin page's "Add mail server", in the
 * order mail apps use:
 *  1. the domain's own autoconfig file (autoconfig.<domain>, then <domain>/.well-known/autoconfig);
 *  2. Thunderbird's public database of mail providers (autoconfig.thunderbird.net), unless NCMAIL_ISPDB=0: for the domain, then
 *     for the provider its mail goes to (its MX record: a domain hosted by a big provider). Only domains are sent there;
 *  3. DNS SRV records (RFC 6186 for IMAP and submission, RFC 5804 for ManageSieve). A record with the target "." says the
 *     service is not offered: it is never connected to, and no hosts are guessed for a domain that says so;
 *  4. Microsoft's autodiscover file (the plain XML one, without a sign-in), which is sent the address, so only when a person looks
 *     up their own. Where, in the order its specification gives (MS-OXDISCO 3.1.5): https://<domain>, https://autodiscover.<domain>,
 *     where http://autodiscover.<domain> redirects to (only to https, and nothing is sent over http), then the host the
 *     _autodiscover._tcp SRV record names. The last two are named by answers anyone on the way could forge, so a host outside
 *     the domain gives servers that are only shown, to be checked;
 *  5. a guess: imap., mail. and smtp. hosts of the domain that answer as mail servers on their usual ports.
 *
 * No password is sent anywhere here, and unencrypted servers are never offered. Every connection goes through the same address
 * policy as everything else the service connects to (NCMAIL_PRIVATE_HOSTS).
 */
type Security = "tls" | "starttls" | "none";
export interface Found { host: string; port: number; security: Security }
/** Found servers, before saying where. */
export interface Servers {
  imap: Found; smtp: Found; sieve?: Found;
  username: "email" | "local";
  /** The provider's name in the file, if any. */
  name?: string;
}
export interface Discovery extends Servers {
  /**
   * "guess": hosts that answered as mail servers, not published. "srv-elsewhere": the domain's DNS records name servers outside it.
   * Anyone who can change the DNS answers on the way could name their own (RFC 6186 section 6), so like a guess these are only shown, to be
   * checked. "autodiscover-elsewhere": a host outside the domain, found by a plain-http redirect or an SRV record, answered.
   */
  source: "autoconfig" | "ispdb" | "srv" | "srv-elsewhere" | "autodiscover" | "autodiscover-elsewhere" | "guess";
  /** Where the settings were found, to show. */
  from: string;
}

export const DOMAIN = /^(?=.{3,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const MAX_BYTES = 200_000;
const FETCH_MS = 6000;
/** Everything together: a domain where nothing answers must not keep the person waiting for each step's own limit. */
const TOTAL_MS = 30_000;

/**
 * A host name a domain's published settings may point at: letters, digits, dots and hyphens, with a dot, and not an IP
 * address. (An address or a single-label name like "localhost" can only point inwards.)
 */
export const publicHost = (h: string) => /^(?=.{3,253}$)[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(h) && !/^[\d.]+$/.test(h) && !h.includes("..");
const validPort = (p: number) => Number.isInteger(p) && p > 0 && p < 65536;

// ---- Reading the XML files. They are looked through as text, in linear time: real ones have single quotes, stray spaces and any case. ----

/** Lower case, letter for letter (toLowerCase can change a text's length, and with it the positions). */
const lower = (s: string) => s.replace(/[A-Z]+/g, (x) => x.toLowerCase());
/** The text of the first `<name>` element (trimmed; empty when there is none). */
function tag(xml: string, name: string): string {
  const l = lower(xml), open = `<${name.toLowerCase()}>`, at = l.indexOf(open);
  if (at < 0) return "";
  const end = l.indexOf(`</${name.toLowerCase()}>`, at);
  const inner = end < 0 ? "<" : xml.slice(at + open.length, end);
  return inner.includes("<") ? "" : inner.trim();
}
const unescape = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
const escape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
/** The value of an attribute in the inside of a start tag: type="imap", type = 'imap'. */
const attribute = (head: string, name: string) => [...head.matchAll(/([a-z:_-]+)\s{0,20}=\s{0,20}(?:"([^"]*)"|'([^']*)')/g)].find((m) => m[1] === name)?.slice(2).find((x) => x !== undefined)?.trim();
/** The elements of this name: the inside of the start tag (lower case) and the content. */
function* elements(xml: string, name: string): Generator<{ head: string; body: string }> {
  const l = lower(xml), open = `<${name.toLowerCase()}`, close = `</${name.toLowerCase()}>`;
  for (let at = l.indexOf(open); at >= 0;) {
    const headEnd = l.indexOf(">", at);
    const end = headEnd < 0 ? -1 : l.indexOf(close, headEnd);
    if (end < 0) return;
    const head = l.slice(at + open.length, headEnd);
    if (!head || /^[\s/]/.test(head)) { // (a longer name that starts the same is another element)
      yield { head, body: xml.slice(headEnd + 1, end) };
      at = l.indexOf(open, end + close.length);
    } else at = l.indexOf(open, headEnd);
  }
}

type WithLogin = Found & { login: string };
/** The best usable server: encrypted, on a public host name, SSL/TLS before STARTTLS. */
const best = (all: WithLogin[]) => all.filter((s) => s.security !== "none" && publicHost(s.host) && validPort(s.port))
  .sort((a, b) => Number(a.security !== "tls") - Number(b.security !== "tls"))[0] ?? null;
const bare = ({ host, port, security }: Found): Found => ({ host, port, security });

/** A Mozilla autoconfig document (config-v1.1.xml). */
export function parseAutoconfig(xml: string, domain: string): Servers | null {
  const server = (element: string, type: string) => best([...elements(xml, element)].filter((e) => attribute(e.head, "type") === type).map(({ body }) => ({
    host: unescape(tag(body, "hostname")).replace(/%EMAILDOMAIN%/g, domain).toLowerCase(),
    port: Number(tag(body, "port")),
    // anything else is unencrypted: never offered, the password would cross the network readable
    security: ({ SSL: "tls", TLS: "tls", STARTTLS: "starttls" } as Record<string, Security>)[tag(body, "socketType").toUpperCase()] ?? "none",
    login: unescape(tag(body, "username")).trim(),
  })));
  const imap = server("incomingServer", "imap"), smtp = server("outgoingServer", "smtp");
  if (!imap || !smtp) return null;
  const name = unescape(tag(xml, "displayName"));
  // only the whole placeholder is the part before the @ ("%EMAILLOCALPART%@other.example" is not); a server that fills the
  // placeholders in itself was asked about "user@<domain>"
  const username = imap.login === "%EMAILLOCALPART%" || imap.login === "user" ? "local" as const : "email" as const;
  return { imap: bare(imap), smtp: bare(smtp), username, ...(name ? { name } : {}) };
}

/** Outlook's plain autodiscover request (no sign-in): the address only. */
export const autodiscoverRequest = (email: string) => `<?xml version="1.0" encoding="utf-8"?>
<Autodiscover xmlns="http://schemas.microsoft.com/exchange/autodiscover/outlook/requestschema/2006">
  <Request>
    <EMailAddress>${escape(email)}</EMailAddress>
    <AcceptableResponseSchema>http://schemas.microsoft.com/exchange/autodiscover/outlook/responseschema/2006a</AcceptableResponseSchema>
  </Request>
</Autodiscover>`;

/** A Microsoft autodiscover answer (the 2006a Outlook schema). A redirect to another address or URL in it isn't followed. */
export function parseAutodiscover(xml: string, email: string): Servers | null {
  const server = (type: string) => best([...elements(xml, "Protocol")].filter((e) => tag(e.body, "Type").toUpperCase() === type).map(({ body }) => {
    const port = Number(tag(body, "Port")), encryption = tag(body, "Encryption").toLowerCase();
    return {
      host: unescape(tag(body, "Server")).toLowerCase(), port, login: unescape(tag(body, "LoginName")),
      security: encryption === "ssl" ? "tls" : encryption === "tls" ? "starttls" : encryption === "none" ? "none"
        // "auto" or not said: SSL on or off, and the port
        : tag(body, "SSL").toLowerCase() === "off" ? "none" : port === 993 || port === 465 ? "tls" : "starttls",
    };
  }));
  const imap = server("IMAP"), smtp = server("SMTP");
  if (!imap || !smtp) return null;
  const name = unescape(tag(xml, "DisplayName"));
  const local = email.split("@")[0]!.toLowerCase();
  return { imap: bare(imap), smtp: bare(smtp), username: imap.login && imap.login.toLowerCase() === local ? "local" : "email", ...(name ? { name } : {}) };
}

/** Where a plain-http autodiscover answer redirects to, when that is usable: an https address on a public host, without a login in it. */
export function autodiscoverRedirect(location: string | null): string | null {
  try {
    const u = new URL(location ?? "");
    return u.protocol === "https:" && !u.username && !u.password && publicHost(u.hostname.toLowerCase()) ? u.href : null;
  } catch { return null; }
}

// ---- DNS ----

export interface Srv { priority: number; weight: number; port: number; name: string }
/**
 * SRV records in the order RFC 2782 says to try them: lowest priority first, and among records of the same priority a weighted
 * random draw, again and again. Records of weight 0 go first in the list the draw walks, so beside weighted ones they are
 * picked rarely; when all weigh 0, each is as likely. `random(n)`: a whole number from 0 to n, both included.
 */
export function srvOrder(records: Srv[], random: (n: number) => number = (n) => randomInt(n + 1)): Srv[] {
  const out: Srv[] = [];
  for (const priority of [...new Set(records.map((r) => r.priority))].sort((a, b) => a - b)) {
    const group = records.filter((r) => r.priority === priority);
    const left = [...group.filter((r) => !r.weight), ...group.filter((r) => r.weight)];
    while (left.length) {
      const sum = left.reduce((n, r) => n + r.weight, 0);
      let at: number;
      if (!sum) at = random(left.length - 1);
      else {
        // 0 only while a weight-0 record is left (it is first): the weighted ones share 1..sum by weight
        const low = left[0]!.weight ? 1 : 0, draw = low + random(sum - low);
        let running = 0;
        at = left.findIndex((r) => (running += r.weight) >= draw);
      }
      out.push(...left.splice(Math.max(0, at), 1));
    }
  }
  return out;
}
/** The server to use among SRV records; "none" when the only ones say "." (the service is not offered); null without a usable one. */
export function pickSrv(records: Srv[], random?: (n: number) => number): { name: string; port: number } | "none" | null {
  let none = false;
  for (const r of srvOrder(records, random)) {
    const name = r.name.replace(/\.+$/, "").toLowerCase();
    if (!name) { none = true; continue; }
    if (validPort(r.port) && publicHost(name)) return { name, port: r.port };
  }
  return none ? "none" : null;
}

/** The registrable part of a host name, near enough without the public suffix list: the last two labels, or three under a two-level country suffix (example.co.uk). */
export function baseDomain(host: string): string {
  const l = host.split(".");
  const two = l.length > 2 && l.at(-1)!.length === 2 && ["co", "com", "net", "org", "ac", "gov", "edu", "ne", "or"].includes(l.at(-2)!);
  return l.slice(two ? -3 : -2).join(".");
}
/** The domain itself, a host under it, or the registrable domain it is part of. */
const withinDomain = (host: string, domain: string) => host === domain || host.endsWith(`.${domain}`) || host === baseDomain(domain);

/** What the network is asked, replaceable in tests. */
export interface Net {
  /** A GET, or a POST of `body`; null when it can't be reached or allowed. */
  fetch(url: string, body: string | undefined, ms: number): Promise<{ status: number; location: string | null; text: string } | null>;
  srv(name: string): Promise<Srv[]>;
  mx(domain: string): Promise<{ priority: number; exchange: string }[]>;
  answers(kind: "imap" | "smtp", s: Found, ms: number): Promise<boolean>;
}
const dns = () => new Resolver({ timeout: 2500, tries: 2 });
const network: Net = {
  async fetch(url, body, ms) {
    try {
      const u = new URL(url);
      const lookup = await guardUrl(u, "autoconfig server");
      const r = await httpRequest(u, { method: body === undefined ? "GET" : "POST", headers: { accept: "application/xml, text/xml", ...(body === undefined ? {} : { "content-type": "text/xml; charset=utf-8" }) }, body, lookup, timeoutMs: ms, maxBytes: MAX_BYTES });
      return { status: r.status, location: r.headers.get("location"), text: await r.text() };
    } catch { return null; }
  },
  srv: (name) => dns().resolveSrv(name),
  mx: (domain) => dns().resolveMx(domain),
  answers: async (kind, s, ms) => (await probe(kind, s, ms, true)).ok,
};

/** Looks the domain up. `email`: the whole address, for autodiscover (the only step that is sent it); without it that step is left out. */
export async function discover(domainIn: string, email?: string, net: Net = network): Promise<Discovery | null> {
  const domain = domainIn.trim().toLowerCase().replace(/^@/, "").replace(/\.$/, "");
  if (!DOMAIN.test(domain)) throw Object.assign(new Error("Enter a domain such as example.com."), { statusCode: 400 });
  const until = Date.now() + TOTAL_MS;
  const xml = async (url: string, marker: string, body?: string) => {
    const ms = Math.min(FETCH_MS, until - Date.now());
    const r = ms > 0 ? await net.fetch(url, body, ms) : null;
    return r && r.status >= 200 && r.status < 300 && lower(r.text).includes(marker) ? r.text : null;
  };
  const srv = async (name: string) => pickSrv(await net.srv(`${name}.${domain}`).catch(() => []));

  // 1) the domain's own file
  const own = [
    `https://autoconfig.${domain}/mail/config-v1.1.xml?emailaddress=${encodeURIComponent(`user@${domain}`)}`,
    `https://${domain}/.well-known/autoconfig/mail/config-v1.1.xml`,
  ];
  for (const [i, x] of (await Promise.all(own.map((u) => xml(u, "<clientconfig")))).entries()) {
    const found = x && parseAutoconfig(x, domain);
    if (found) return { source: "autoconfig", from: new URL(own[i]!).host, ...found };
  }

  // 2) Thunderbird's list: the domain, then the provider that takes its mail
  if (process.env.NCMAIL_ISPDB !== "0") {
    const listed = async (provider: string) => { const x = await xml(`https://autoconfig.thunderbird.net/v1.1/${provider}`, "<clientconfig"); return x && parseAutoconfig(x, domain); };
    const found = await listed(domain);
    if (found) return { source: "ispdb", from: "Thunderbird's list of mail providers", ...found };
    const mx = (await net.mx(domain).catch(() => [])).sort((a, b) => a.priority - b.priority)[0]?.exchange.replace(/\.$/, "").toLowerCase() ?? "";
    const provider = publicHost(mx) ? baseDomain(mx) : domain;
    const theirs = provider !== domain && await listed(provider);
    if (theirs) return { source: "ispdb", from: `Thunderbird's list of mail providers (${provider}, which takes mail for ${domain})`, ...theirs };
  }

  // 3) DNS. Implicit TLS first (RFC 8314); a "." for it moves on to the STARTTLS record.
  const [imaps, imap, subs, sub, sieve] = await Promise.all(["_imaps._tcp", "_imap._tcp", "_submissions._tcp", "_submission._tcp", "_sieve._tcp"].map(srv));
  // both records of a service say ".": the domain has said it has no such service
  const noMail = (imaps === "none" && imap === "none") || (subs === "none" && sub === "none");
  const at = (a: typeof imaps, security: Security): Found | null => (a && a !== "none" ? { host: a.name, port: a.port, security } : null);
  const i = at(imaps, "tls") ?? at(imap, "starttls"), s = at(subs, "tls") ?? at(sub, "starttls"), sv = at(sieve, "starttls");
  if (!noMail && i && s) {
    const inside = [i, s, sv].every((f) => !f || withinDomain(f.host, domain));
    return { source: inside ? "srv" : "srv-elsewhere", from: `DNS records of ${domain}`, imap: i, smtp: s, ...(sv ? { sieve: sv } : {}), username: "email" };
  }

  // 4) autodiscover
  if (email) {
    const ask = async (url: string, protectedAnswer: boolean): Promise<Discovery | null> => {
      const x = await xml(url, "<autodiscover", autodiscoverRequest(email));
      const found = x && parseAutodiscover(x, email);
      if (!found) return null;
      const host = new URL(url).hostname;
      return { source: protectedAnswer || withinDomain(host, domain) ? "autodiscover" : "autodiscover-elsewhere", from: host, ...found };
    };
    const path = "/autodiscover/autodiscover.xml";
    const found = await ask(`https://${domain}${path}`, true) ?? await ask(`https://autodiscover.${domain}${path}`, true);
    if (found) return found;
    // the redirect: a GET over http, so nothing of the person's goes out unencrypted
    const ms = Math.min(FETCH_MS, until - Date.now());
    const r = ms > 0 ? await net.fetch(`http://autodiscover.${domain}${path}`, undefined, ms) : null;
    const redirect = r && r.status >= 300 && r.status < 400 ? autodiscoverRedirect(r.location) : null;
    const named = await srv("_autodiscover._tcp");
    for (const url of [redirect, named && named !== "none" ? `https://${named.name}${named.port === 443 ? "" : `:${named.port}`}${path}` : null]) {
      const there = url && await ask(url, false);
      if (there) return there;
    }
  }

  // 5) a guess
  if (!noMail && until > Date.now()) {
    const first = async (kind: "imap" | "smtp", names: string[], ports: [number, Security][]) => {
      const all = ports.flatMap(([port, security]) => names.map((n) => ({ host: `${n}.${domain}`, port, security })));
      const ok = await Promise.all(all.map((f) => net.answers(kind, f, 4000).catch(() => false)));
      return all.find((_, k) => ok[k]) ?? null;
    };
    const [gi, gs] = await Promise.all([first("imap", ["imap", "mail"], [[993, "tls"], [143, "starttls"]]), first("smtp", ["smtp", "mail"], [[465, "tls"], [587, "starttls"]])]);
    if (gi && gs) return { source: "guess", from: `mail servers that answered at ${domain}`, imap: gi, smtp: gs, username: "email" };
  }
  return null;
}
