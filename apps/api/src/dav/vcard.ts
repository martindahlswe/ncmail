/**
 * Contact cards (vCard 3.0, RFC 2426, and 4.0, RFC 6350) read into the fields the Contacts view shows and edits, and written
 * back. A card is changed in place: the properties the view edits are replaced, every other line (photos, custom fields,
 * another app's extensions, the UID, the version) is kept as the server had it, so editing here never loses what another
 * app put there.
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
const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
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
/** Group names as one CATEGORIES value: each escaped, so a comma in a name stays part of it. */
export const joinList = (names: string[]) => names.map(esc).join(",");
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

export interface Summary { name: string; emails: string[]; org: string; phones: string[]; uid: string; categories: string[]; kind: string; members: string[] }
/** What the copy of an address book keeps of a card besides the card itself: for the list, suggestions and groups. */
export function summaryOf(text: string): Summary {
  const c = parseCard(text);
  // the preferred address first: it is the one "Write to group" uses
  const emails = [c.preferredEmail, ...c.emails.map((e) => e.value)].map((e) => e.toLowerCase()).filter((e) => e.includes("@"));
  return { name: c.name, emails: [...new Set(emails)], org: c.org, phones: c.phones.map((p) => p.value), uid: c.uid, categories: c.categories, kind: c.kind, members: c.members };
}

// ---- writing ----
/** Lines are folded at 75 octets (counted in UTF-8, never inside a character). */
function fold(line: string): string {
  const out: string[] = [];
  let cur = "", size = 0;
  for (const ch of line) {
    const n = Buffer.byteLength(ch);
    if (size + n > (out.length ? 74 : 75)) { out.push(cur); cur = ""; size = 0; }
    cur += ch; size += n;
  }
  out.push(cur);
  return out.join("\r\n ");
}

const TYPES: Record<string, Record<string, string>> = {
  EMAIL: { home: "HOME", work: "WORK", other: "OTHER" },
  TEL: { mobile: "CELL", home: "HOME", work: "WORK", fax: "FAX", pager: "PAGER", main: "MAIN", other: "OTHER", iphone: "CELL" },
  ADR: { home: "HOME", work: "WORK", other: "OTHER" },
  URL: { home: "HOME", work: "WORK", other: "OTHER" },
};
/** A label of the user's own ("Summer house"): written as Apple does, a grouped property with an X-ABLabel. */
const isCustom = (prop: string, type: string) => !!type.trim() && !TYPES[prop]?.[type.trim().toLowerCase()];
function typeParam(prop: string, type: string, v4: boolean): string {
  const t = TYPES[prop]?.[type.trim().toLowerCase()];
  if (!t) return "";
  const base = prop === "EMAIL" && !v4 ? `INTERNET,${t}` : prop === "TEL" && t !== "FAX" && t !== "PAGER" && !v4 ? `${t},VOICE` : t;
  return `;TYPE=${v4 ? base.toLowerCase() : base}`;
}

/** The properties the Contacts view edits; on a change they are written anew and the rest of the card is kept. */
const EDITED = new Set(["FN", "N", "NICKNAME", "ORG", "TITLE", "EMAIL", "TEL", "ADR", "URL", "BDAY", "NOTE", "REV"]);

/** Group names as they are kept: no control characters or line ends, trimmed, at most 200 characters, each once. */
export function cleanGroups(names: string[]): string[] {
  const out: string[] = [];
  for (const n of names) {
    const v = n.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 200);
    if (v && !out.includes(v)) out.push(v);
  }
  return out.slice(0, 100);
}

export function clean(f: ContactFields): ContactFields {
  const t = (s: string | undefined, max = 1000) => (s ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "").trim().slice(0, max);
  const typed = (l: Typed[]) => l.map((x) => ({ type: t(x.type, 40), value: t(x.value, 500) })).filter((x) => x.value).slice(0, 50);
  return {
    name: t(f.name, 500), given: t(f.given, 200), family: t(f.family, 200), nickname: t(f.nickname, 200), org: t(f.org, 500), title: t(f.title, 500),
    emails: typed(f.emails), phones: typed(f.phones), urls: typed(f.urls),
    addresses: f.addresses.map((a) => ({ type: t(a.type, 40), street: t(a.street, 500), city: t(a.city, 200), region: t(a.region, 200), postcode: t(a.postcode, 40), country: t(a.country, 200) }))
      .filter((a) => a.street || a.city || a.region || a.postcode || a.country).slice(0, 20),
    birthday: /^(\d{4}|--)-?\d{2}-\d{2}$/.test(t(f.birthday)) ? t(f.birthday) : "",
    note: t(f.note, 20_000),
    ...(f.categories ? { categories: cleanGroups(f.categories) } : {}),
  };
}

/**
 * The card with these fields: `existing` (the card as the server has it) keeps every line the view does not edit, and its
 * version; a new card is vCard 3.0, which every server and phone reads.
 */
export function buildCard(fields: ContactFields, opts: { existing?: string; uid?: string; now?: Date } = {}): string {
  const f = clean(fields);
  const old = opts.existing ? lines(opts.existing) : [];
  const version = old.find((l) => l.name === "VERSION")?.value.trim() || "3.0";
  const v4 = version.startsWith("4");
  // groups (Apple's item1.EMAIL with its item1.X-ABLabel) whose edited property goes: their label goes with it
  const droppedGroups = new Set(old.filter((l) => EDITED.has(l.name) && l.group).map((l) => l.group));
  const edited = (l: Line) => EDITED.has(l.name) || (!!f.categories && l.name === "CATEGORIES");
  const kept = old.filter((l) => !["BEGIN", "END", "VERSION"].includes(l.name) && !edited(l) && !(l.group && droppedGroups.has(l.group)));
  const name = f.name || [f.given, f.family].filter(Boolean).join(" ") || f.org || f.emails[0]?.value || "No name";
  const out: string[] = ["BEGIN:VCARD", `VERSION:${version}`];
  if (!kept.some((l) => l.name === "UID")) out.push(`UID:${opts.uid ?? cryptoUid()}`);
  if (!kept.some((l) => l.name === "PRODID")) out.push("PRODID:-//NCMail//NCMail//EN");
  out.push(...kept.map((l) => l.raw));
  out.push(`FN:${esc(name)}`, `N:${esc(f.family)};${esc(f.given)};;;`);
  if (f.nickname) out.push(`NICKNAME:${esc(f.nickname)}`);
  // ORG may hold a department after the company ("Acme;Sales"), shown here as "Acme, Sales": kept as it was unless changed
  const oldOrg = old.find((l) => l.name === "ORG");
  if (f.org) out.push(oldOrg && fieldsOf(oldOrg.value).map((x) => x.trim()).filter(Boolean).join(", ") === f.org ? oldOrg.raw.replace(/^[^:;]*\./, "") : `ORG:${esc(f.org)}`);
  if (f.title) out.push(`TITLE:${esc(f.title)}`);
  const usedGroups = new Set(kept.map((l) => l.group.toLowerCase()).filter(Boolean));
  let g = 0;
  const put = (prop: string, type: string, value: string) => {
    if (!isCustom(prop, type)) { out.push(`${prop}${typeParam(prop, type, v4)}:${value}`); return; }
    do g++; while (usedGroups.has(`item${g}`));
    out.push(`item${g}.${prop}${prop === "EMAIL" && !v4 ? ";TYPE=INTERNET" : ""}:${value}`, `item${g}.X-ABLabel:${esc(type.trim())}`);
  };
  for (const e of f.emails) put("EMAIL", e.type, e.value);
  for (const p of f.phones) put("TEL", p.type, esc(p.value));
  for (const a of f.addresses) put("ADR", a.type, `;;${esc(a.street)};${esc(a.city)};${esc(a.region)};${esc(a.postcode)};${esc(a.country)}`);
  for (const u of f.urls) put("URL", u.type, u.value.replace(/\r?\n/g, ""));
  if (f.birthday) out.push(f.birthday.startsWith("--") ? (v4 ? `BDAY:${f.birthday.replace(/^--(\d{2})-?(\d{2})$/, "--$1$2")}` : `BDAY;X-APPLE-OMIT-YEAR=1604:1604-${f.birthday.slice(2)}`) : `BDAY:${f.birthday}`);
  if (f.note) out.push(`NOTE:${esc(f.note)}`);
  if (f.categories?.length) out.push(`CATEGORIES:${joinList(f.categories)}`);
  out.push(`REV:${(opts.now ?? new Date()).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "")}`);
  out.push("END:VCARD");
  return out.map(fold).join("\r\n") + "\r\n";
}

const rev = (now = new Date()) => `REV:${now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "")}`;

/**
 * A card with its groups changed and nothing else: `add` and `remove` are applied to the groups it has now (so a group
 * another app added meanwhile stays), and every other line is kept exactly as it was. Several CATEGORIES lines become one.
 */
export function patchGroups(text: string, change: { add?: string[]; remove?: string[] }, now?: Date): { text: string; categories: string[]; changed: boolean } {
  const ls = lines(text);
  const before = parseCard(text).categories;
  const remove = new Set(cleanGroups(change.remove ?? []));
  const after = cleanGroups([...before.filter((g) => !remove.has(g)), ...(change.add ?? [])]);
  if (after.length === before.length && after.every((g, i) => g === before[i])) return { text, categories: before, changed: false };
  const out = ls.filter((l) => l.name !== "CATEGORIES" && l.name !== "REV" && l.name !== "END").map((l) => l.raw);
  if (after.length) out.push(`CATEGORIES:${joinList(after)}`);
  out.push(rev(now), "END:VCARD");
  return { text: out.map(fold).join("\r\n") + "\r\n", categories: after, changed: true };
}

/**
 * A group card (Apple's) with members added or taken out, given as card UIDs, and its name changed: written the way the card
 * already writes them (MEMBER in vCard 4.0, X-ADDRESSBOOKSERVER-MEMBER in 3.0). Every other line is kept as it was.
 */
export function patchGroupCard(text: string, change: { add?: string[]; remove?: string[]; name?: string }, now?: Date): { text: string; members: string[]; changed: boolean } {
  const ls = lines(text);
  const card = parseCard(text);
  if (card.kind !== "group") throw Object.assign(new Error("That card is not a group."), { statusCode: 400 });
  const prop = ls.some((l) => l.name === "MEMBER") || (!ls.some((l) => l.name === "X-ADDRESSBOOKSERVER-MEMBER") && card.version.startsWith("4")) ? "MEMBER" : "X-ADDRESSBOOKSERVER-MEMBER";
  const remove = new Set((change.remove ?? []).map(uidOf));
  const add = (change.add ?? []).map(uidOf).filter((u) => u && !card.members.includes(u) && !remove.has(u));
  const name = change.name?.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 200);
  const renamed = !!name && name !== card.name;
  const dropped = card.members.filter((m) => remove.has(m));
  if (!add.length && !dropped.length && !renamed) return { text, members: card.members, changed: false };
  const out = ls.filter((l) => l.name !== "END" && l.name !== "REV"
    && !((l.name === "MEMBER" || l.name === "X-ADDRESSBOOKSERVER-MEMBER") && remove.has(uidOf(unesc(l.value))))
    && !(renamed && (l.name === "FN" || l.name === "N"))).map((l) => l.raw);
  if (renamed) out.push(`FN:${esc(name)}`, `N:${esc(name)};;;;`);
  for (const u of add) out.push(`${prop}:urn:uuid:${u}`);
  out.push(rev(now), "END:VCARD");
  return { text: out.map(fold).join("\r\n") + "\r\n", members: [...card.members.filter((m) => !remove.has(m)), ...add], changed: true };
}

/**
 * A new group card, in the format Apple's Contacts and Nextcloud's server use for vCard 3.0 (which every server stores): a
 * card of kind group whose members are named by their cards' UIDs.
 */
export function newGroupCard(uid: string, name: string, members: string[], now?: Date): string {
  const out = ["BEGIN:VCARD", "VERSION:3.0", `UID:${uid}`, "PRODID:-//NCMail//NCMail//EN", `FN:${esc(name)}`, `N:${esc(name)};;;;`, "X-ADDRESSBOOKSERVER-KIND:group",
    ...[...new Set(members.map(uidOf).filter(Boolean))].map((m) => `X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:${m}`), rev(now), "END:VCARD"];
  return out.map(fold).join("\r\n") + "\r\n";
}

function cryptoUid(): string { return globalThis.crypto.randomUUID(); }
