import { createHash } from "node:crypto";
/**
 * Contact cards (vCard 3.0, RFC 2426, and 4.0, RFC 6350) read into their fields: what the copy of an address book keeps of
 * each card for recipient suggestions and contact groups.
 */

export interface Typed { type: string; value: string }
export interface Address { type: string; street: string; city: string; region: string; postcode: string; country: string }
export interface ContactFields {
  name: string;          // FN: the name as shown
  given: string; family: string; // N
  nickname: string;
  org: string; title: string;
  emails: Typed[]; phones: Typed[]; addresses: Address[]; urls: Typed[];
  birthday: string;      // YYYY-MM-DD, or --MM-DD without a year; "" when none
  note: string;
  /** CATEGORIES: the groups the contact is in (Nextcloud Contacts' "Contact groups"). Left out: the card's stay as they are. */
  categories?: string[];
}
export interface Card extends ContactFields {
  uid: string; version: string; photo: string | null;
  categories: string[];
  /** The address marked as preferred (PREF), else the first one. */
  preferredEmail: string;
  /** "group" for a group card as Apple's Contacts makes them (KIND:group, or X-ADDRESSBOOKSERVER-KIND:group in vCard 3.0). */
  kind: "" | "group";
  /** A group card's members: the UIDs of their cards (urn:uuid: taken off), or another address as it was written. */
  members: string[];
}

interface Line { group: string; name: string; params: Record<string, string[]>; value: string; raw: string }

const unfold = (t: string) => t.replace(/\r?\n[ \t]/g, "");

function parseLine(raw: string): Line | null {
  // the value starts at the first colon outside a quoted parameter value
  let i = 0, q = false;
  for (; i < raw.length; i++) { const c = raw[i]; if (c === '"') q = !q; else if (c === ":" && !q) break; }
  if (i >= raw.length) return null;
  const head = raw.slice(0, i), value = raw.slice(i + 1);
  const parts: string[] = [];
  let cur = ""; q = false;
  for (const c of head) { if (c === '"') q = !q; if (c === ";" && !q) { parts.push(cur); cur = ""; } else cur += c; }
  parts.push(cur);
  let name = parts.shift()!.trim(), group = "";
  const dot = name.lastIndexOf(".");
  if (dot > 0) { group = name.slice(0, dot); name = name.slice(dot + 1); }
  const params: Record<string, string[]> = {};
  for (const p of parts) {
    const eq = p.indexOf("=");
    // vCard 2.1 and some 3.0 writers leave the TYPE= out: "TEL;WORK;VOICE:..."
    const k = (eq < 0 ? "TYPE" : p.slice(0, eq)).trim().toUpperCase();
    const v = eq < 0 ? p : p.slice(eq + 1);
    const vals = v.split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/).map((x) => x.trim().replace(/^"|"$/g, "")).filter(Boolean);
    (params[k] ??= []).push(...vals);
  }
  return { group, name: name.toUpperCase(), params, value, raw };
}

/** Text value: \n is a line end, \, \; and \\ are themselves. */
const unesc = (s: string) => s.replace(/\\([nN,;\\])/g, (_, c) => (c === "n" || c === "N" ? "\n" : c));
/** A structured value (N, ADR, ORG) split at the semicolons that are not escaped. */
const fieldsOf = (v: string) => v.split(/(?<!\\);/).map(unesc);
/**
 * A list value (CATEGORIES): the parts between the commas that are not escaped, each unescaped. "Board\, Inc,Family" is
 * two groups, "Board, Inc" and "Family"; a backslash before a backslash is one backslash ("a\\,b" is "a\" and "b").
 */
export function splitList(v: string): string[] {
  const out: string[] = [];
  let cur = "";
  for (let i = 0; i < v.length; i++) {
    const c = v[i]!;
    if (c === "\\" && i + 1 < v.length) { const n = v[++i]!; cur += n === "n" || n === "N" ? "\n" : n; }
    else if (c === ",") { out.push(cur); cur = ""; }
    else cur += c;
  }
  out.push(cur);
  return out.map((x) => x.trim()).filter(Boolean);
}
const uidOf = (member: string) => member.trim().replace(/^urn:uuid:/i, "");

/** The type as people say it: home, work, cell, ... ("pref", "internet", "voice" say nothing about which one it is). */
const NOISE = new Set(["PREF", "INTERNET", "VOICE", "X400", "MSG", "POSTAL", "PARCEL", "DOM", "INTL"]);
function typeOf(l: Line, labels: Map<string, string>): string {
  const label = l.group ? labels.get(l.group) : undefined;
  if (label) {
    const builtIn = label.match(/^_\$!<(.*)>!\$_$/); // Apple's own labels look like _$!<Mobile>!$_; ones people make are plain text
    return builtIn ? builtIn[1]!.toLowerCase() : label.trim();
  }
  const t = (l.params.TYPE ?? []).flatMap((x) => x.split(",")).map((x) => x.toUpperCase()).filter((x) => !NOISE.has(x));
  if (t.includes("CELL") || t.includes("MOBILE")) return "mobile";
  return (t[0] ?? "").toLowerCase();
}

function birthdayOf(v: string): string {
  const s = v.trim();
  let m = s.match(/^(\d{4})-?(\d{2})-?(\d{2})/);
  if (m) return m[1] === "1604" ? `--${m[2]}-${m[3]}` : `${m[1]}-${m[2]}-${m[3]}`; // Apple writes 1604 for "no year"
  m = s.match(/^--(\d{2})-?(\d{2})/);
  return m ? `--${m[1]}-${m[2]}` : "";
}

const MAX_PHOTO = 512 * 1024;
function photoOf(l: Line): string | null {
  const v = l.value.trim();
  if (/^data:image\/(png|jpeg|gif|webp);base64,[a-z0-9+/=\s]+$/i.test(v)) return v.length <= MAX_PHOTO ? v.replace(/\s+/g, "") : null;
  const enc = (l.params.ENCODING ?? []).map((x) => x.toUpperCase());
  if (enc.includes("B") || enc.includes("BASE64")) {
    const t = (l.params.TYPE ?? [])[0]?.toLowerCase() ?? "jpeg";
    const mime = t.startsWith("image/") ? t : `image/${t === "jpg" ? "jpeg" : t}`;
    if (!/^image\/(png|jpeg|gif|webp)$/.test(mime) || v.length > MAX_PHOTO) return null;
    return `data:${mime};base64,${v.replace(/\s+/g, "")}`;
  }
  return null; // a photo at a web address is not fetched: it would tell that server when the card is looked at
}

function lines(text: string): Line[] {
  return unfold(text.replace(/^\uFEFF/, "")).split(/\r?\n/).filter((l) => l.trim()).map(parseLine).filter((l): l is Line => !!l);
}

export function parseCard(text: string): Card {
  const ls = lines(text);
  const labels = new Map(ls.filter((l) => l.name === "X-ABLABEL" && l.group).map((l) => [l.group, unesc(l.value)]));
  const c: Card = { uid: "", version: "3.0", name: "", given: "", family: "", nickname: "", org: "", title: "", emails: [], phones: [], addresses: [], urls: [], birthday: "", note: "", photo: null,
    categories: [], preferredEmail: "", kind: "", members: [] };
  let preferred = "";
  for (const l of ls) {
    switch (l.name) {
      case "UID": c.uid = l.value.trim(); break;
      case "VERSION": c.version = l.value.trim(); break;
      case "FN": c.name = unesc(l.value).trim(); break;
      case "N": { const [family = "", given = ""] = fieldsOf(l.value); c.family = family.trim(); c.given = given.trim(); break; }
      case "NICKNAME": c.nickname = unesc(l.value).trim(); break;
      case "ORG": c.org = fieldsOf(l.value).map((x) => x.trim()).filter(Boolean).join(", "); break;
      case "TITLE": c.title = unesc(l.value).trim(); break;
      case "EMAIL": {
        const v = unesc(l.value).trim().replace(/^mailto:/i, "");
        if (!v) break;
        c.emails.push({ type: typeOf(l, labels), value: v });
        // vCard 3.0: TYPE=pref; 4.0: PREF=1 (the lower, the more preferred; 1 is the one)
        if (!preferred && ((l.params.TYPE ?? []).some((t) => t.split(",").some((x) => x.toUpperCase() === "PREF")) || (l.params.PREF ?? []).includes("1"))) preferred = v;
        break;
      }
      case "TEL": { const v = unesc(l.value).trim().replace(/^tel:/i, ""); if (v) c.phones.push({ type: typeOf(l, labels), value: v }); break; }
      case "URL": { const v = unesc(l.value).trim(); if (v) c.urls.push({ type: typeOf(l, labels), value: v }); break; }
      case "ADR": {
        const [, ext = "", street = "", city = "", region = "", postcode = "", country = ""] = fieldsOf(l.value);
        const a = { type: typeOf(l, labels), street: [street, ext].map((x) => x.trim()).filter(Boolean).join("\n"), city: city.trim(), region: region.trim(), postcode: postcode.trim(), country: country.trim() };
        if (a.street || a.city || a.region || a.postcode || a.country) c.addresses.push(a);
        break;
      }
      case "BDAY": c.birthday = birthdayOf(l.value); break;
      case "NOTE": c.note = unesc(l.value).replace(/\r\n/g, "\n").trim(); break;
      case "PHOTO": c.photo ??= photoOf(l); break;
      case "CATEGORIES": for (const g of splitList(l.value)) if (!c.categories.includes(g)) c.categories.push(g); break;
      case "KIND": case "X-ADDRESSBOOKSERVER-KIND": if (l.value.trim().toLowerCase() === "group") c.kind = "group"; break;
      case "MEMBER": case "X-ADDRESSBOOKSERVER-MEMBER": { const m = uidOf(unesc(l.value)); if (m && !c.members.includes(m)) c.members.push(m); break; }
    }
  }
  c.preferredEmail = preferred || c.emails[0]?.value || "";
  if (!c.name) c.name = [c.given, c.family].filter(Boolean).join(" ") || c.org || c.emails[0]?.value || "";
  return c;
}

export interface Summary { name: string; emails: string[]; org: string; phones: string[]; uid: string; categories: string[]; kind: string; members: string[]; /** a fingerprint of the photo; "" without one */ photo: string }
/** What the copy of an address book keeps of a card besides the card itself: for the list, suggestions and groups. */
export function summaryOf(text: string): Summary {
  const c = parseCard(text);
  // the preferred address first: it is the one "Write to group" uses
  const emails = [c.preferredEmail, ...c.emails.map((e) => e.value)].map((e) => e.toLowerCase()).filter((e) => e.includes("@"));
  return { name: c.name, emails: [...new Set(emails)], org: c.org, phones: c.phones.map((p) => p.value), uid: c.uid, categories: c.categories, kind: c.kind, members: c.members,
    photo: c.photo && c.kind !== "group" ? createHash("sha256").update(c.photo).digest("hex").slice(0, 16) : "" };
}
