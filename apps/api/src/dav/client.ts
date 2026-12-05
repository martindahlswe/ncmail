import { XMLParser } from "fast-xml-parser";
import { guardUrl, httpRequest } from "../netguard.ts";

/**
 * A CalDAV (RFC 4791) and CardDAV (RFC 6352) client for any server: Nextcloud, Radicale, Baïkal, Fastmail, iCloud and the like.
 * Calendars and address books are found the standard way (RFC 6764): the address the user gave, or its /.well-known/caldav and
 * /.well-known/carddav, names the user's principal, and the principal names the calendar and address book homes.
 *
 * The server is chosen by the user, so every request goes through the network guard (no private addresses where that is not
 * allowed), answers are read only up to a size, and credentials never follow a redirect to another host. Addresses the server
 * names in its answers (the principal, the homes, collections, objects) are used only on the same origin as the request they
 * came from: the password is never sent to another server because an answer pointed there.
 */
export interface DavCreds { username: string; password: string }
export interface DavResponse { status: number; ok: boolean; url: string; headers: { get(name: string): string | null }; text(): Promise<string> }

export const httpError = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });
const xml = new XMLParser({ removeNSPrefix: true, ignoreAttributes: false, attributeNamePrefix: "@_", parseTagValue: false, trimValues: true });
const arr = <T>(v: T | T[] | undefined): T[] => (v === undefined || v === null ? [] : Array.isArray(v) ? v : [v]);
// some servers write line ends inside the XML as character references (&#13;), which the parser leaves alone
const decodeRefs = (t: string) => t.replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n))).replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
const text = (v: unknown): string => (v === undefined || v === null ? "" : typeof v === "object" ? String((v as any)["#text"] ?? "") : String(v));

/** A list of collections is a few kilobytes; a calendar's events for a few weeks, or an address book, may be more. */
const MAX_XML = 4 * 1024 * 1024;
export const MAX_DATA = 32 * 1024 * 1024;
/** Most answers come in well under this; a slow server building a large answer (an address book with photos) gets longer. */
const TIMEOUT = 20_000;
export const DATA_TIMEOUT = 90_000;

/** The address as typed, as a URL: https:// added when left out, no user name or password in it. */
export function davUrl(input: string): string {
  let s = input.trim();
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `https://${s}`;
  let u: URL;
  try { u = new URL(s); } catch { throw httpError(400, "That is not a web address. Enter the server's address, for example https://dav.example.com"); }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw httpError(400, "The address must start with https:// or http://");
  if (u.username || u.password) throw httpError(400, "Leave the user name and password out of the address.");
  u.hash = "";
  return u.toString();
}

/** One request; redirects are followed (for /.well-known) only on the same host and never from https to http. */
export async function davRequest(c: DavCreds, url: string, init: { method: string; headers?: Record<string, string>; body?: string; maxBytes?: number; follow?: boolean; timeoutMs?: number }): Promise<DavResponse> {
  let u = new URL(url);
  for (let hop = 0; ; hop++) {
    const lookup = await guardUrl(u, "calendar and contacts server", { nextcloud: true });
    const auth: Record<string, string> = c.username || c.password ? { authorization: `Basic ${Buffer.from(`${c.username}:${c.password}`).toString("base64")}` } : {};
    const r = await httpRequest(u, {
      method: init.method, body: init.body, lookup, timeoutMs: init.timeoutMs ?? TIMEOUT, maxBytes: init.maxBytes ?? MAX_XML,
      headers: { "user-agent": "NCMail", ...auth, ...init.headers },
    }).catch((e: any) => { throw httpError(502, e?.code === "TIMEOUT" ? `${u.host} did not answer in time.` : `Could not reach ${u.host} (${e?.code ?? e?.message ?? e}).`); });
    if (init.follow && [301, 302, 303, 307, 308].includes(r.status) && hop < 5) {
      const loc = r.headers.get("location");
      if (!loc) break;
      const next = new URL(loc, u);
      if (next.hostname !== u.hostname) throw httpError(400, `${u.host} sends calendar and contacts requests to ${next.host}. Enter that address instead.`);
      if (u.protocol === "https:" && next.protocol !== "https:") throw httpError(400, `${u.host} redirects to an unencrypted address, so the sign-in was stopped.`);
      u = next;
      continue;
    }
    if (r.status === 401) throw httpError(400, "The server did not accept the user name and password. Some servers need an app password (Nextcloud, iCloud, Fastmail).");
    const body = () => r.text().catch((e: any) => {
      throw httpError(502, e?.code === "TOO_LARGE" ? "The server sent more data than this answer can hold."
        : e?.code === "TIMEOUT" ? `${u.host} took too long to send its answer.`
        : `Could not read the server's answer (${e?.message ?? e}).`);
    });
    return { status: r.status, ok: r.ok, url: u.toString(), headers: r.headers, text: body };
  }
  throw httpError(502, `${u.host} kept redirecting.`);
}

const propfind = (props: string, extraNs = "") =>
  `<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:card="urn:ietf:params:xml:ns:carddav" xmlns:cs="http://calendarserver.org/ns/" xmlns:ic="http://apple.com/ns/ical/"${extraNs}><d:prop>${props}</d:prop></d:propfind>`;

interface MsResponse { href: string; props: Record<string, any> }
/** The responses of a multistatus answer, each with the properties that came back with 200. */
async function multistatus(r: DavResponse): Promise<MsResponse[]> {
  const doc = xml.parse(await r.text());
  return arr<any>(doc?.multistatus?.response).map((resp) => {
    const props: Record<string, any> = {};
    for (const ps of arr<any>(resp.propstat)) if (text(ps.status).includes(" 200")) Object.assign(props, ps.prop ?? {});
    return { href: text(resp.href), props };
  });
}
const hrefOf = (v: any): string => text(arr<any>(v?.href)[0] ?? "");
/** An address from an answer, made absolute against the address that answered; null when there is none or it is on another origin. */
function sameOrigin(href: string, base: string): string | null {
  if (!href) return null;
  try { const u = new URL(href, base); return u.origin === new URL(base).origin ? u.toString() : null; } catch { return null; }
}

export interface Discovered { principal: string; calendarHome: string; addressbookHome: string }

/** Finds the user's calendar home and address book home from the address they entered. */
export async function discover(c: DavCreds, address: string): Promise<Discovered> {
  const start = new URL(davUrl(address));
  const root = `${start.protocol}//${start.host}`;
  const tries = [...new Set([
    start.toString(),
    `${root}/.well-known/caldav`, `${root}/.well-known/carddav`,
    `${root}/remote.php/dav/`, // Nextcloud and ownCloud, when the well-known redirects are not set up on the web server
  ])];
  let principal = "", lastStatus = 0;
  for (const t of tries) {
    let r: DavResponse;
    try { r = await davRequest(c, t, { method: "PROPFIND", follow: true, headers: { depth: "0", "content-type": "application/xml; charset=utf-8" }, body: propfind("<d:current-user-principal/>") }); }
    catch (e: any) { if (e?.statusCode === 400) throw e; continue; } // wrong password or a refused redirect: say so; unreachable: try the next
    lastStatus = r.status;
    if (r.status !== 207) continue;
    const found = (await multistatus(r)).map((x) => sameOrigin(hrefOf(x.props["current-user-principal"]), r.url)).find(Boolean);
    if (found) { principal = found; break; }
  }
  if (!principal) throw httpError(400, lastStatus ? `No calendar or contacts service answered at ${start.host} (${lastStatus}). Check the address: some servers need the full path, for example https://dav.example.com/dav/.` : `Could not reach ${start.host}.`);
  const r = await davRequest(c, principal, { method: "PROPFIND", headers: { depth: "0", "content-type": "application/xml; charset=utf-8" }, body: propfind("<c:calendar-home-set/><card:addressbook-home-set/>") });
  if (r.status !== 207) throw httpError(502, `The server answered ${r.status} when asked for your calendars and address books.`);
  const props = (await multistatus(r))[0]?.props ?? {};
  const calHome = sameOrigin(hrefOf(props["calendar-home-set"]), r.url), cardHome = sameOrigin(hrefOf(props["addressbook-home-set"]), r.url);
  if (!calHome && !cardHome) throw httpError(400, "That server has no calendars or address books for this user (here: ones kept on another server are not used).");
  return { principal, calendarHome: calHome ?? "", addressbookHome: cardHome ?? "" };
}

export interface Collection { url: string; name: string; color: string; readOnly: boolean; components: string[] }

/** The calendars (that can hold events) or address books in a home. */
export async function listCollections(c: DavCreds, home: string, kind: "calendar" | "addressbook"): Promise<Collection[]> {
  if (!home) return [];
  const r = await davRequest(c, home, { method: "PROPFIND", headers: { depth: "1", "content-type": "application/xml; charset=utf-8" },
    body: propfind("<d:resourcetype/><d:displayname/><ic:calendar-color/><c:supported-calendar-component-set/><d:current-user-privilege-set/>") });
  if (r.status !== 207) throw httpError(502, `The server answered ${r.status} when listing your ${kind === "calendar" ? "calendars" : "address books"}.`);
  const out: Collection[] = [];
  for (const x of await multistatus(r)) {
    const types = x.props.resourcetype && typeof x.props.resourcetype === "object" ? Object.keys(x.props.resourcetype) : [];
    if (!types.includes(kind)) continue;
    const components = arr<any>(x.props["supported-calendar-component-set"]?.comp).map((v) => text(v?.["@_name"]).toUpperCase()).filter(Boolean);
    if (kind === "calendar" && components.length && !components.includes("VEVENT")) continue; // task lists and the like
    const privs = x.props["current-user-privilege-set"];
    const granted = privs ? arr<any>(privs.privilege).flatMap((p) => (p && typeof p === "object" ? Object.keys(p) : [])) : null;
    const readOnly = granted ? !granted.some((p) => ["write", "write-content", "all", "bind"].includes(p)) : false;
    const url = sameOrigin(x.href, r.url);
    if (!url) continue;
    const color = (text(x.props["calendar-color"]).match(/^#[0-9a-f]{6}/i)?.[0] ?? "").toLowerCase();
    const name = text(x.props.displayname) || decodeURIComponent(url.replace(/\/+$/, "").split("/").pop() ?? "") || (kind === "calendar" ? "Calendar" : "Contacts");
    out.push({ url, name, color, readOnly, components });
  }
  return out;
}

export interface DavObject { url: string; etag: string; data: string }
const fmt = (d: Date) => d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");

/** The calendar objects with an event in the time range (the server works out repeating events). */
export async function calendarQuery(c: DavCreds, calendarUrl: string, from: Date, to: Date): Promise<DavObject[]> {
  const body = `<?xml version="1.0" encoding="utf-8"?><c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:getetag/><c:calendar-data/></d:prop>` +
    `<c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"><c:time-range start="${fmt(from)}" end="${fmt(to)}"/></c:comp-filter></c:comp-filter></c:filter></c:calendar-query>`;
  const r = await davRequest(c, calendarUrl, { method: "REPORT", maxBytes: MAX_DATA, headers: { depth: "1", "content-type": "application/xml; charset=utf-8" }, body });
  if (r.status !== 207) throw httpError(502, `The calendar server answered ${r.status}.`);
  return (await multistatus(r)).filter((x) => x.props["calendar-data"] !== undefined && sameOrigin(x.href, r.url))
    .map((x) => ({ url: sameOrigin(x.href, r.url)!, etag: text(x.props.getetag), data: decodeRefs(text(x.props["calendar-data"])) }));
}

/** Every contact card in an address book. */
export async function addressbookQuery(c: DavCreds, bookUrl: string): Promise<DavObject[]> {
  const body = `<?xml version="1.0" encoding="utf-8"?><card:addressbook-query xmlns:d="DAV:" xmlns:card="urn:ietf:params:xml:ns:carddav"><d:prop><d:getetag/><card:address-data/></d:prop></card:addressbook-query>`;
  const r = await davRequest(c, bookUrl, { method: "REPORT", maxBytes: MAX_DATA, timeoutMs: DATA_TIMEOUT, headers: { depth: "1", "content-type": "application/xml; charset=utf-8" }, body });
  if (r.status !== 207) throw httpError(502, `The contacts server answered ${r.status}.`);
  return (await multistatus(r)).filter((x) => x.props["address-data"] !== undefined && sameOrigin(x.href, r.url))
    .map((x) => ({ url: sameOrigin(x.href, r.url)!, etag: text(x.props.getetag), data: decodeRefs(text(x.props["address-data"])) }));
}

export async function getObject(c: DavCreds, url: string): Promise<DavObject | null> {
  const r = await davRequest(c, url, { method: "GET", maxBytes: MAX_DATA });
  if (r.status === 404) return null;
  if (!r.ok) throw httpError(502, `The calendar server answered ${r.status}.`);
  return { url, etag: r.headers.get("etag") ?? "", data: await r.text() };
}

/** Create (only if absent) or replace (only if still the version read, when its ETag is known) one object. */
export async function putObject(c: DavCreds, url: string, data: string, opts: { create?: boolean; etag?: string; type?: string } = {}): Promise<string> {
  const cond: Record<string, string> = opts.create ? { "if-none-match": "*" } : opts.etag ? { "if-match": opts.etag } : {};
  const r = await davRequest(c, url, { method: "PUT", headers: { "content-type": opts.type ?? "text/calendar; charset=utf-8", ...cond }, body: data });
  if (r.status === 412) throw httpError(409, opts.create ? "Something with that name already exists on the server." : "It was changed somewhere else in the meantime. Reload and try again.");
  if (r.status === 403) throw httpError(403, "The server does not allow changes here (a read-only calendar?).");
  if (!r.ok) throw httpError(502, `The server refused the change (${r.status}).`);
  return r.headers.get("etag") ?? "";
}

export async function deleteObject(c: DavCreds, url: string, etag?: string): Promise<void> {
  const r = await davRequest(c, url, { method: "DELETE", headers: etag ? { "if-match": etag } : {} });
  if (r.status === 412) throw httpError(409, "It was changed somewhere else in the meantime. Reload and try again.");
  if (r.status === 403) throw httpError(403, "The server does not allow changes here (a read-only calendar?).");
  if (!r.ok && r.status !== 404) throw httpError(502, `The server refused to delete it (${r.status}).`);
}

/** Every object in a collection with its ETag: what changed since the last sync is what has another ETag. */
export async function listEtags(c: DavCreds, collectionUrl: string, what = "calendar"): Promise<{ url: string; etag: string }[]> {
  const r = await davRequest(c, collectionUrl, { method: "PROPFIND", maxBytes: MAX_DATA, timeoutMs: DATA_TIMEOUT, headers: { depth: "1", "content-type": "application/xml; charset=utf-8" }, body: propfind("<d:getetag/><d:resourcetype/>") });
  if (r.status !== 207) throw httpError(502, `The ${what} server answered ${r.status}.`);
  const self = new URL(collectionUrl).pathname.replace(/\/+$/, "");
  return (await multistatus(r))
    .filter((x) => sameOrigin(x.href, r.url))
    .map((x) => ({ url: sameOrigin(x.href, r.url)!, etag: text(x.props.getetag), collection: !!(x.props.resourcetype && typeof x.props.resourcetype === "object" && "collection" in x.props.resourcetype) }))
    .filter((x) => !x.collection && new URL(x.url).pathname.replace(/\/+$/, "") !== self)
    .map(({ url, etag }) => ({ url, etag }));
}

const hrefList = (urls: string[]) => urls.map((u) => `<d:href>${new URL(u).pathname.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</d:href>`).join("");

/** The calendar objects at these addresses, in one request (RFC 4791 calendar-multiget). */
export async function multiget(c: DavCreds, calendarUrl: string, urls: string[]): Promise<DavObject[]> {
  if (!urls.length) return [];
  const hrefs = hrefList(urls);
  const body = `<?xml version="1.0" encoding="utf-8"?><c:calendar-multiget xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:getetag/><c:calendar-data/></d:prop>${hrefs}</c:calendar-multiget>`;
  const r = await davRequest(c, calendarUrl, { method: "REPORT", maxBytes: MAX_DATA, headers: { depth: "1", "content-type": "application/xml; charset=utf-8" }, body });
  if (r.status !== 207) throw httpError(502, `The calendar server answered ${r.status}.`);
  return (await multistatus(r)).filter((x) => x.props["calendar-data"] !== undefined && sameOrigin(x.href, r.url))
    .map((x) => ({ url: sameOrigin(x.href, r.url)!, etag: text(x.props.getetag), data: decodeRefs(text(x.props["calendar-data"])) }));
}

/**
 * The contact cards at these addresses, in one request (RFC 6352 addressbook-multiget). Address books are read this way a
 * few dozen cards at a time: one answer with every card (photos included) can take a server longer to build than any
 * sensible time limit. Null when the server does not do multiget, so the caller can read the book in one go instead.
 */
export async function addressbookMultiget(c: DavCreds, bookUrl: string, urls: string[]): Promise<DavObject[] | null> {
  if (!urls.length) return [];
  const body = `<?xml version="1.0" encoding="utf-8"?><card:addressbook-multiget xmlns:d="DAV:" xmlns:card="urn:ietf:params:xml:ns:carddav"><d:prop><d:getetag/><card:address-data/></d:prop>${hrefList(urls)}</card:addressbook-multiget>`;
  const r = await davRequest(c, bookUrl, { method: "REPORT", maxBytes: MAX_DATA, timeoutMs: DATA_TIMEOUT, headers: { depth: "1", "content-type": "application/xml; charset=utf-8" }, body });
  if ([400, 403, 405, 415, 501].includes(r.status)) return null;
  if (r.status !== 207) throw httpError(502, `The contacts server answered ${r.status}.`);
  return (await multistatus(r)).filter((x) => x.props["address-data"] !== undefined && sameOrigin(x.href, r.url))
    .map((x) => ({ url: sameOrigin(x.href, r.url)!, etag: text(x.props.getetag), data: decodeRefs(text(x.props["address-data"])) }));
}
