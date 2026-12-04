import { createHash } from "node:crypto";

/**
 * vCalendar 1.0 (.vcs, text/x-vcalendar: what older Outlook, Lotus Notes and some phones still send) turned into iCalendar
 * (RFC 5545), so it can be read and stored like any other invitation. Only events are kept; alarms are dropped (as for any
 * invitation). Times written with the file's TZ (and DAYLIGHT) offset become UTC. Repeat rules in the 1.0 syntax (D1, W1 MO TH,
 * MD1 15, MP1 1+ MO, YM1 6, YD1) become RRULEs; one that cannot be read leaves the first occurrence only.
 * `fallbackOrganizer` (the mail's sender) stands in when the file names none, as is usual for .vcs files.
 */

interface Line { name: string; params: Record<string, string>; bare: string[]; value: string }

const DAYS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];

function rawLines(text: string): string[] {
  const out: string[] = [];
  for (const l of text.replace(/\r\n?/g, "\n").split("\n")) {
    const prev = out.length ? out[out.length - 1]! : "";
    // quoted-printable soft line break: the value goes on at the start of the next line
    if (prev && /ENCODING=QUOTED-PRINTABLE|;QUOTED-PRINTABLE[;:]/i.test(prev.slice(0, prev.indexOf(":") + 1)) && prev.endsWith("=")) { out[out.length - 1] = prev.slice(0, -1) + l; continue; }
    if (/^[ \t]/.test(l) && out.length) { out[out.length - 1] = prev + l.slice(1); continue; }
    if (l.trim()) out.push(l);
  }
  return out;
}

function decodeQp(s: string, charset: string): string {
  const bytes: number[] = [];
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "=" && /^[0-9A-Fa-f]{2}$/.test(s.slice(i + 1, i + 3))) { bytes.push(parseInt(s.slice(i + 1, i + 3), 16)); i += 2; }
    else bytes.push(s.charCodeAt(i) & 0xff);
  }
  try { return new TextDecoder(charset || "utf-8").decode(Uint8Array.from(bytes)); } catch { return new TextDecoder("utf-8").decode(Uint8Array.from(bytes)); }
}

function parseLine(l: string): Line | null {
  const colon = l.indexOf(":");
  if (colon < 1) return null;
  const [name = "", ...ps] = l.slice(0, colon).split(";");
  const params: Record<string, string> = {}, bare: string[] = [];
  for (const p of ps) { const i = p.indexOf("="); if (i > 0) params[p.slice(0, i).toUpperCase()] = p.slice(i + 1); else if (p) bare.push(p.toUpperCase()); }
  let value = l.slice(colon + 1);
  const enc = (params.ENCODING ?? bare.find((b) => b === "QUOTED-PRINTABLE" || b === "BASE64") ?? "").toUpperCase();
  if (enc === "QUOTED-PRINTABLE") value = decodeQp(value, params.CHARSET ?? "");
  else if (enc === "BASE64") { try { value = new TextDecoder(params.CHARSET || "utf-8").decode(Buffer.from(value, "base64")); } catch { /* left as it is */ } }
  return { name: name.toUpperCase(), params, bare, value };
}

/** "+01:00", "-0500", "+1" -> minutes east of UTC */
function offsetMinutes(v: string): number | null {
  const m = v.trim().match(/^([+-])(\d{1,2})(?::?(\d{2}))?$/);
  if (!m) return null;
  return (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3] ?? 0));
}

const stamp = (d: Date) => d.toISOString().replace(/[-:]|\.\d+/g, "");

interface Zone { std: number | null; dst: { offset: number; from: number; to: number }[] }

/** A 1.0 date-time -> an iCalendar value: UTC when it is UTC or the file gives an offset, otherwise floating; dates stay dates. */
function dateValue(v: string, zone: Zone): { value: string; date: boolean } | null {
  const m = v.trim().match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?(Z)?)?$/);
  if (!m) return null;
  if (!m[4]) return { value: `${m[1]}${m[2]}${m[3]}`, date: true };
  const local = `${m[1]}${m[2]}${m[3]}T${m[4]}${m[5]}${m[6] ?? "00"}`;
  if (m[7]) return { value: `${local}Z`, date: false };
  if (zone.std === null && !zone.dst.length) return { value: local, date: false };
  const asUtc = Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +(m[6] ?? 0));
  const dst = zone.dst.find((d) => asUtc - d.offset * 60_000 >= d.from && asUtc - d.offset * 60_000 < d.to);
  const off = dst ? dst.offset : zone.std ?? 0;
  return { value: stamp(new Date(asUtc - off * 60_000)), date: false };
}

const escapeText = (s: string) => s.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
const quoteParam = (s: string) => (/[;:,"]/.test(s) ? `"${s.replace(/"/g, "'")}"` : s);

/** "Jane Doe <jane@example.org>", "MAILTO:jane@example.org", "jane@example.org" */
function address(v: string, cn?: string): { email: string; name: string } | null {
  const angle = v.match(/^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/);
  const email = (angle ? angle[2]! : v).replace(/^mailto:/i, "").trim();
  if (!/^[^@\s]+@[^@\s]+$/.test(email)) return null;
  return { email, name: (cn ?? angle?.[1] ?? "").trim() };
}

const PARTSTAT: Record<string, string> = {
  "NEEDS ACTION": "NEEDS-ACTION", SENT: "NEEDS-ACTION", ACCEPTED: "ACCEPTED", CONFIRMED: "ACCEPTED", DECLINED: "DECLINED",
  TENTATIVE: "TENTATIVE", DELEGATED: "DELEGATED", COMPLETED: "COMPLETED",
};

/** A 1.0 repeat rule -> RRULE value, or null when it cannot be read. `until` converts the end date. */
export function rrule1(rule: string, until: (v: string) => string | null): string | null {
  const t = rule.trim().toUpperCase().split(/\s+/);
  const head = t.shift() ?? "";
  const m = head.match(/^(D|W|MP|MD|YM|YD)(\d+)$/);
  if (!m) return null;
  const freq = { D: "DAILY", W: "WEEKLY", MP: "MONTHLY", MD: "MONTHLY", YM: "YEARLY", YD: "YEARLY" }[m[1]!]!;
  const parts = [`FREQ=${freq}`];
  if (m[2] !== "1") parts.push(`INTERVAL=${Number(m[2])}`);
  const last = t[t.length - 1];
  let end: string | null = null;
  if (last && /^#\d+$/.test(last)) { t.pop(); if (last !== "#0") end = `COUNT=${Number(last.slice(1))}`; }
  else if (last && /^\d{8}(T\d{4,6}Z?)?$/.test(last)) { t.pop(); const u = until(last); if (!u) return null; end = `UNTIL=${u}`; }
  const mods = t.map((x) => x.replace(/\$$/, "")).filter(Boolean); // "$" marks a single-instance modifier: same meaning here
  if (m[1] === "W" && mods.length) {
    if (!mods.every((d) => DAYS.includes(d))) return null;
    parts.push(`BYDAY=${mods.join(",")}`);
  } else if (m[1] === "MD" && mods.length) {
    const days = mods.map((d) => (d === "LD" ? "-1" : /^\d+[+-]?$/.test(d) ? (d.endsWith("-") ? `-${parseInt(d)}` : String(parseInt(d))) : ""));
    if (days.some((d) => !d)) return null;
    parts.push(`BYMONTHDAY=${days.join(",")}`);
  } else if (m[1] === "MP" && mods.length) {
    // "1+ MO WE" (first Monday and Wednesday), "1- FR" (last Friday): an occurrence number, then its days
    const by: string[] = [];
    let n = "";
    for (const x of mods) {
      if (/^\d[+-]?$/.test(x)) n = x.endsWith("-") ? `-${x[0]}` : x[0]!;
      else if (DAYS.includes(x) && n) by.push(`${n}${x}`);
      else return null;
    }
    if (!by.length) return null;
    parts.push(`BYDAY=${by.join(",")}`);
  } else if (m[1] === "YM" && mods.length) {
    if (!mods.every((x) => /^(1[0-2]|[1-9])$/.test(x))) return null;
    parts.push(`BYMONTH=${mods.join(",")}`);
  } else if (m[1] === "YD" && mods.length) {
    if (!mods.every((x) => /^\d{1,3}$/.test(x))) return null;
    parts.push(`BYYEARDAY=${mods.join(",")}`);
  } else if (mods.length) return null;
  if (end) parts.push(end);
  return parts.join(";");
}

export const isVCalendar1 = (text: string) => /^VERSION:1\.0\s*$/im.test(text) && /BEGIN:VCALENDAR/i.test(text);

export function fromVCalendar(text: string, fallbackOrganizer?: { email: string; name: string }): string {
  const zone: Zone = { std: null, dst: [] };
  const lines = rawLines(text).map(parseLine).filter((l): l is Line => !!l);
  // the offsets apply to the whole file: read them first
  for (const l of lines) {
    if (l.name === "TZ") zone.std = offsetMinutes(l.value);
    if (l.name === "DAYLIGHT") {
      const [on, off, from, to] = l.value.split(";");
      const o = offsetMinutes(off ?? "");
      const f = dateValue(from ?? "", { std: zone.std, dst: [] }), e = dateValue(to ?? "", { std: zone.std, dst: [] });
      const ms = (v: { value: string } | null) => { const m = v?.value.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/); return m ? Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!) : NaN; };
      if (/^TRUE$/i.test(on ?? "") && o !== null && !Number.isNaN(ms(f)) && !Number.isNaN(ms(e))) zone.dst.push({ offset: o, from: ms(f), to: ms(e) });
    }
  }
  const at = (v: string) => dateValue(v, zone);
  const out = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//NCMail//vCalendar 1.0//EN"];
  const events: string[][] = [];
  let ev: string[] | null = null, depth = 0;
  let organizer = false, hasUid = false, hasStamp = false, attendees = 0;
  let key = "";
  for (const l of lines) {
    if (l.name === "BEGIN" && /^VEVENT$/i.test(l.value) && !ev) { ev = []; depth = 0; organizer = false; hasUid = false; hasStamp = false; key = ""; continue; }
    if (!ev) continue;
    if (l.name === "BEGIN") { depth++; continue; }
    if (l.name === "END") {
      if (depth > 0) { depth--; continue; }
      if (!/^VEVENT$/i.test(l.value)) continue;
      if (!hasUid) ev.unshift(`UID:vcal-${createHash("sha256").update(key).digest("hex").slice(0, 32)}`);
      if (!hasStamp) ev.push(`DTSTAMP:${stamp(new Date())}`);
      if (!organizer && fallbackOrganizer) { ev.push(`ORGANIZER${fallbackOrganizer.name ? `;CN=${quoteParam(fallbackOrganizer.name)}` : ""}:mailto:${fallbackOrganizer.email}`); organizer = true; }
      events.push(ev); ev = null; continue;
    }
    if (depth > 0) continue;
    const v = l.value;
    switch (l.name) {
      case "UID": if (v.trim()) { ev.push(`UID:${v.trim()}`); hasUid = true; } break;
      case "DTSTART": case "DTEND": case "DUE": case "RECURRENCE-ID": {
        const d = at(v);
        if (!d) break;
        if (l.name === "DTSTART" || l.name === "DTEND") key += `${l.name}=${d.value};`;
        ev.push(d.date ? `${l.name};VALUE=DATE:${d.value}` : `${l.name}:${d.value}`);
        break;
      }
      case "DCREATED": case "LAST-MODIFIED": case "DTSTAMP": {
        const d = at(v);
        if (!d || d.date) break;
        const utc = d.value.endsWith("Z") ? d.value : `${d.value}Z`; // these are always UTC in iCalendar
        ev.push(`${l.name === "DCREATED" ? "CREATED" : l.name}:${utc}`);
        if (l.name === "DTSTAMP") hasStamp = true;
        break;
      }
      case "SUMMARY": case "DESCRIPTION": case "LOCATION": case "URL": case "CLASS":
        if (l.name === "SUMMARY") key += `SUMMARY=${v};`;
        ev.push(`${l.name}:${l.name === "URL" || l.name === "CLASS" ? v.trim() : escapeText(v)}`);
        break;
      case "CATEGORIES": ev.push(`CATEGORIES:${v.split(";").map((c) => escapeText(c.trim())).filter(Boolean).join(",")}`); break;
      case "PRIORITY": case "SEQUENCE": if (/^\d+$/.test(v.trim())) ev.push(`${l.name}:${v.trim()}`); break;
      case "TRANSP": ev.push(`TRANSP:${v.trim() === "0" || /^OPAQUE$/i.test(v.trim()) ? "OPAQUE" : "TRANSPARENT"}`); break;
      case "STATUS": if (/^(TENTATIVE|CONFIRMED|CANCELLED)$/i.test(v.trim())) ev.push(`STATUS:${v.trim().toUpperCase()}`); break;
      case "RRULE": {
        const r = rrule1(v, (u) => { const d = at(u); return d ? (d.date ? d.value : d.value.endsWith("Z") ? d.value : `${d.value}Z`) : null; });
        if (r) ev.push(`RRULE:${r}`);
        break;
      }
      case "EXDATE": {
        const ds = v.split(/[;,]/).map((x) => at(x)).filter((d): d is NonNullable<typeof d> => !!d);
        if (ds.length) ev.push(ds[0]!.date ? `EXDATE;VALUE=DATE:${ds.map((d) => d.value).join(",")}` : `EXDATE:${ds.map((d) => d.value).join(",")}`);
        break;
      }
      case "ORGANIZER": {
        const a = address(v, l.params.CN);
        if (a && !organizer) { ev.push(`ORGANIZER${a.name ? `;CN=${quoteParam(a.name)}` : ""}:mailto:${a.email}`); organizer = true; key += `ORG=${a.email};`; }
        break;
      }
      case "ATTENDEE": {
        const a = address(v, l.params.CN);
        if (!a) break;
        const role = (l.params.ROLE ?? l.bare.find((b) => ["ATTENDEE", "OWNER", "ORGANIZER", "DELEGATE"].includes(b)) ?? "ATTENDEE").toUpperCase();
        if (role === "OWNER" || role === "ORGANIZER") {
          if (!organizer) { ev.push(`ORGANIZER${a.name ? `;CN=${quoteParam(a.name)}` : ""}:mailto:${a.email}`); organizer = true; key += `ORG=${a.email};`; }
          break;
        }
        const status = (l.params.STATUS ?? l.bare.find((b) => b in PARTSTAT || b === "NEEDS") ?? "NEEDS ACTION").toUpperCase();
        const expect = (l.params.EXPECT ?? "").toUpperCase();
        const rsvp = (l.params.RSVP ?? "").toUpperCase();
        const ps = [
          ...(a.name ? [`CN=${quoteParam(a.name)}`] : []),
          `ROLE=${expect === "FYI" ? "NON-PARTICIPANT" : expect === "REQUEST" ? "OPT-PARTICIPANT" : "REQ-PARTICIPANT"}`,
          `PARTSTAT=${PARTSTAT[status] ?? "NEEDS-ACTION"}`,
          ...(rsvp ? [`RSVP=${rsvp === "YES" || rsvp === "TRUE" ? "TRUE" : "FALSE"}`] : []),
        ];
        ev.push(`ATTENDEE;${ps.join(";")}:mailto:${a.email}`);
        attendees++;
        break;
      }
      // alarms, 1.0-only properties and vendor extensions are left out
    }
  }
  if (!events.length) return "";
  // with someone to answer to and people invited it is an invitation; otherwise an event to add as it is
  out.push(`METHOD:${attendees && events.some((e) => e.some((x) => x.startsWith("ORGANIZER"))) ? "REQUEST" : "PUBLISH"}`);
  for (const e of events) out.push("BEGIN:VEVENT", ...e, "END:VEVENT");
  out.push("END:VCALENDAR");
  return out.join("\r\n") + "\r\n";
}
