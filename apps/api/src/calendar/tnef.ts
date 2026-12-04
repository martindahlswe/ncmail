/**
 * Meeting requests inside Outlook's winmail.dat (TNEF, application/ms-tnef: [MS-OXTNEF]), turned into iCalendar so they can be
 * added like any other invitation. Exchange and Outlook send these instead of a text/calendar part when a message is sent in
 * "rich text". Only what an invitation needs is read: the meeting's class (request or cancellation), its times, subject,
 * location, text, organizer and attendees, its identifier (as the UID Exchange itself would give it in iCalendar,
 * [MS-OXCICAL] 2.1.3.1.1.20.26, so a later update sent as iCalendar matches) and its repeat pattern ([MS-OXOCAL] 2.2.1.44.1),
 * with deleted occurrences. Changed single occurrences are not read: those occurrences show as in the series.
 */

const SIGNATURE = 0x223e9f78;
const ATT_MESSAGE_CLASS = 0x00078008, ATT_SUBJECT = 0x00018004, ATT_BODY = 0x0002800c, ATT_MAPI_PROPS = 0x00069003, ATT_RECIP_TABLE = 0x00069004;
export const PSETID_APPOINTMENT = "00062002-0000-0000-c000-000000000046";
export const PSETID_MEETING = "6ed8da90-450b-101b-98da-00aa003f1305";

type Value = string | number | boolean | bigint | Date | Buffer | null | Value[];
export type Props = Map<string, Value>; // "0x0037" for tagged properties, "<guid>:0x820d" / "<guid>:name" for named ones

class Reader {
  constructor(readonly b: Buffer, public o = 0) {}
  need(n: number) { if (this.o + n > this.b.length) throw new Error("truncated TNEF"); }
  u8() { this.need(1); return this.b[this.o++]!; }
  u16() { this.need(2); const v = this.b.readUInt16LE(this.o); this.o += 2; return v; }
  u32() { this.need(4); const v = this.b.readUInt32LE(this.o); this.o += 4; return v; }
  bytes(n: number) { this.need(n); const v = this.b.subarray(this.o, this.o + n); this.o += n; return v; }
  pad() { this.o += (4 - (this.o % 4)) % 4; }
}

export function guidString(b: Buffer): string {
  const h = (x: Buffer) => x.toString("hex");
  return `${b.readUInt32LE(0).toString(16).padStart(8, "0")}-${b.readUInt16LE(4).toString(16).padStart(4, "0")}-${b.readUInt16LE(6).toString(16).padStart(4, "0")}-${h(b.subarray(8, 10))}-${h(b.subarray(10, 16))}`;
}

const FILETIME_EPOCH_MS = 11644473600000n;
const fromFiletime = (lo: number, hi: number) => new Date(Number((BigInt(hi) << 32n | BigInt(lo)) / 10000n - FILETIME_EPOCH_MS));
const cstr = (b: Buffer, enc: BufferEncoding) => b.toString(enc).replace(/\0+$/, "");

function readValue(r: Reader, base: number): Value {
  switch (base) {
    case 0x0001: r.u32(); return null; // PtypNull
    case 0x0002: { const v = r.b.readInt16LE(r.o); r.o += 4; return v; } // PtypInteger16, padded to 4
    case 0x0003: { r.need(4); const v = r.b.readInt32LE(r.o); r.o += 4; return v; }
    case 0x0004: { r.need(4); const v = r.b.readFloatLE(r.o); r.o += 4; return v; }
    case 0x000a: return r.u32(); // PtypErrorCode
    case 0x000b: return (r.u32() & 0xffff) !== 0; // PtypBoolean, padded to 4
    case 0x0005: case 0x0007: { r.need(8); const v = r.b.readDoubleLE(r.o); r.o += 8; return v; }
    case 0x0006: case 0x0014: { r.need(8); const v = r.b.readBigInt64LE(r.o); r.o += 8; return v; }
    case 0x0040: { const lo = r.u32(), hi = r.u32(); return fromFiletime(lo, hi); }
    case 0x0048: return r.bytes(16); // PtypGuid
    default: throw new Error(`unknown TNEF property type 0x${base.toString(16)}`);
  }
}

const VARIABLE = new Set([0x001e, 0x001f, 0x0102, 0x000d]);

/** A single variable-length value: a count of values (always 1), then the length, the data and padding to 4 bytes. */
function readVariable(r: Reader, base: number): Value {
  r.u32();
  const data = r.bytes(r.u32());
  r.pad();
  if (base === 0x001f) return cstr(data, "utf16le");
  if (base === 0x001e) return cstr(data, "latin1");
  return Buffer.from(data);
}

/** A property list ([MS-OXTNEF] 2.1.3.4: attMsgProps, and each row of attRecipTable). */
export function readProps(r: Reader | Buffer): Props {
  const rd = r instanceof Reader ? r : new Reader(r);
  const props: Props = new Map();
  const count = rd.u32();
  for (let i = 0; i < count; i++) {
    const type = rd.u16(), id = rd.u16();
    let key = `0x${id.toString(16).padStart(4, "0")}`;
    if (id >= 0x8000) {
      const guid = guidString(rd.bytes(16));
      const kind = rd.u32();
      if (kind === 0) key = `${guid}:0x${rd.u32().toString(16).padStart(4, "0")}`;
      else { const n = rd.u32(); key = `${guid}:${cstr(rd.bytes(n), "utf16le")}`; rd.pad(); }
    }
    const multi = (type & 0x1000) !== 0, base = type & 0x0fff;
    let value: Value;
    if (multi) {
      const n = rd.u32();
      const list: Value[] = [];
      for (let j = 0; j < n; j++) {
        if (VARIABLE.has(base)) { const len = rd.u32(); const d = rd.bytes(len); rd.pad(); list.push(base === 0x001f ? cstr(d, "utf16le") : base === 0x001e ? cstr(d, "latin1") : Buffer.from(d)); }
        else list.push(readValue(rd, base));
      }
      value = list;
    } else value = VARIABLE.has(base) ? readVariable(rd, base) : readValue(rd, base);
    props.set(key, value);
  }
  return props;
}

export interface Tnef { messageClass: string; subject: string; body: string; props: Props; recipients: Props[] }

/** The message-level attributes of a TNEF stream; null when it is not one. */
export function readTnef(buf: Buffer): Tnef | null {
  if (buf.length < 6 || buf.readUInt32LE(0) !== SIGNATURE) return null;
  const r = new Reader(buf, 6);
  const out: Tnef = { messageClass: "", subject: "", body: "", props: new Map(), recipients: [] };
  while (r.o + 11 <= buf.length) {
    const level = r.u8(), id = r.u32(), len = r.u32();
    const data = r.bytes(len);
    r.u16(); // checksum
    if (level !== 1) continue; // attachments: not needed
    if (id === ATT_MESSAGE_CLASS) out.messageClass = cstr(data, "latin1");
    else if (id === ATT_SUBJECT) out.subject = cstr(data, "latin1");
    else if (id === ATT_BODY) out.body = cstr(data, "latin1");
    else if (id === ATT_MAPI_PROPS) for (const [k, v] of readProps(data)) out.props.set(k, v);
    else if (id === ATT_RECIP_TABLE) {
      const t = new Reader(data);
      const rows = t.u32();
      for (let i = 0; i < rows; i++) out.recipients.push(readProps(t));
    }
  }
  return out;
}

// ---- the meeting ----
const str = (v: Value | undefined) => (typeof v === "string" ? v : "");
const date = (v: Value | undefined) => (v instanceof Date && !Number.isNaN(+v) ? v : null);
const ap = (id: number) => `${PSETID_APPOINTMENT}:0x${id.toString(16).padStart(4, "0")}`;
const mt = (id: number) => `${PSETID_MEETING}:0x${id.toString(16).padStart(4, "0")}`;

const stamp = (d: Date) => d.toISOString().replace(/[-:]|\.\d+/g, "");
const day = (d: Date) => d.toISOString().slice(0, 10).replace(/-/g, "");
const escapeText = (s: string) => s.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
const cn = (s: string) => (s ? `;CN=${/[;:,"]/.test(s) ? `"${s.replace(/"/g, "'")}"` : s}` : "");

/** [MS-OXCICAL]: the UID of a meeting from its (clean) global object id. */
export function uidFromGoid(goid: Buffer): string {
  const clean = Buffer.from(goid);
  if (clean.length >= 20) clean.fill(0, 16, 20); // the instance date: zero for the whole series
  if (clean.length >= 52 && clean.subarray(40, 52).toString("latin1") === "vCal-Uid\x01\x00\x00\x00") return cstr(clean.subarray(52), "latin1");
  return clean.toString("hex").toUpperCase();
}

const MINUTES_EPOCH = Date.UTC(1601, 0, 1);
const fromMinutes = (m: number) => new Date(MINUTES_EPOCH + m * 60_000);
const DAYS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];

/**
 * The repeat pattern ([MS-OXOCAL] 2.2.1.44.1 RecurrencePattern) as an RRULE and the deleted occurrences as EXDATEs. The
 * pattern's dates are local midnights in the organizer's time zone; `start` (UTC) says how far that is from the UTC date.
 */
export function recurrence(blob: Buffer, start: Date, allDay: boolean): { rrule: string; exdates: string[] } | null {
  try {
    const r = new Reader(blob);
    r.u16(); r.u16(); // reader and writer version
    const freq = r.u16(), type = r.u16();
    r.u16(); // calendar type
    r.u32(); // first date-time
    const period = r.u32();
    r.u32(); // sliding flag
    let mask = 0, nth = 0, monthDay = 0;
    if (type === 1) mask = r.u32();
    else if (type === 2 || type === 4 || type === 0xa || type === 0xc) monthDay = r.u32();
    else if (type === 3 || type === 0xb) { mask = r.u32(); nth = r.u32(); }
    const endType = r.u32(), count = r.u32();
    r.u32(); // first day of week
    const deleted: number[] = [];
    for (let i = 0, n = r.u32(); i < n; i++) deleted.push(r.u32());
    for (let i = 0, n = r.u32(); i < n; i++) r.u32(); // modified occurrences: their changes are not read
    const startDate = r.u32(), endDate = r.u32();
    // how many days the UTC date of the first occurrence is from the local date the pattern counts in (-1, 0 or 1)
    const shift = allDay ? 0 : Math.round((Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate()) - +fromMinutes(startDate)) / 86_400_000);
    const days = (m: number) => DAYS.filter((_, i) => m & (1 << i)).map((d) => DAYS[(DAYS.indexOf(d) + shift + 7) % 7]!);
    const parts: string[] = [];
    if (freq === 0x200a && type === 0) { parts.push("FREQ=DAILY"); if (period > 1440) parts.push(`INTERVAL=${Math.round(period / 1440)}`); }
    else if (freq === 0x200a && type === 1) parts.push("FREQ=WEEKLY", `BYDAY=${days(mask || 0x3e).join(",")}`); // every weekday
    else if (freq === 0x200b && type === 1) { parts.push("FREQ=WEEKLY"); if (period > 1) parts.push(`INTERVAL=${period}`); parts.push(`BYDAY=${days(mask).join(",")}`); }
    else if ((freq === 0x200c || freq === 0x200d) && (type === 2 || type === 4)) {
      const yearly = freq === 0x200d;
      parts.push(`FREQ=${yearly ? "YEARLY" : "MONTHLY"}`);
      const interval = yearly ? Math.round(period / 12) : period;
      if (interval > 1) parts.push(`INTERVAL=${interval}`);
      if (shift === 0) parts.push(`BYMONTHDAY=${type === 4 || monthDay === 31 ? -1 : monthDay}`);
    } else if ((freq === 0x200c || freq === 0x200d) && type === 3) {
      const yearly = freq === 0x200d;
      parts.push(`FREQ=${yearly ? "YEARLY" : "MONTHLY"}`);
      const interval = yearly ? Math.round(period / 12) : period;
      if (interval > 1) parts.push(`INTERVAL=${interval}`);
      if (yearly) parts.push(`BYMONTH=${start.getUTCMonth() + 1}`);
      parts.push(`BYDAY=${days(mask).map((d) => `${nth === 5 ? -1 : nth}${d}`).join(",")}`);
    } else return null;
    if (endType === 0x2022 && count > 0) parts.push(`COUNT=${count}`);
    else if (endType === 0x2021 && endDate < 0x5ae980df) parts.push(`UNTIL=${allDay ? day(fromMinutes(endDate)) : stamp(new Date(+fromMinutes(endDate) + 86_400_000 - 1000))}`);
    const timeOfDay = allDay ? 0 : start.getUTCHours() * 3_600_000 + start.getUTCMinutes() * 60_000 + start.getUTCSeconds() * 1000;
    const exdates = deleted.map((m) => { const d = new Date(+fromMinutes(m) + shift * 86_400_000 + timeOfDay); return allDay ? day(d) : stamp(d); });
    return { rrule: parts.join(";"), exdates };
  } catch { return null; }
}

/**
 * A meeting request or cancellation in a TNEF stream, as iCalendar; "" when the stream holds none. `mail` gives the message's
 * own sender and recipients, used when the stream does not name the organizer or attendees (it often leaves them to the mail).
 */
export function tnefToIcs(buf: Buffer, mail: { from?: { email: string; name: string }; to?: { email: string; name: string }[]; cc?: { email: string; name: string }[] } = {}): string {
  const t = readTnef(buf);
  if (!t) return "";
  const p = t.props;
  const cls = (str(p.get("0x001a")) || t.messageClass).toLowerCase();
  const method = cls.startsWith("ipm.schedule.meeting.request") || cls === "ipm.microsoft schedule.mtgreq" ? "REQUEST"
    : cls.startsWith("ipm.schedule.meeting.canceled") || cls === "ipm.microsoft schedule.mtgcncl" ? "CANCEL" : "";
  if (!method) return "";
  const start = date(p.get(ap(0x820d))) ?? date(p.get("0x0060")), end = date(p.get(ap(0x820e))) ?? date(p.get("0x0061"));
  const goid = p.get(mt(0x0023)) ?? p.get(mt(0x0003));
  if (!start || !end || !Buffer.isBuffer(goid)) return "";
  const allDay = p.get(ap(0x8215)) === true;
  const sequence = typeof p.get(ap(0x8201)) === "number" ? (p.get(ap(0x8201)) as number) : 0;
  const summary = str(p.get("0x0070")) || str(p.get("0x0037")) || t.subject;
  const location = str(p.get(ap(0x8208)));
  const body = str(p.get("0x1000")) || t.body;
  const orgEmail = str(p.get("0x5d02")) || (str(p.get("0x0064")).toUpperCase() === "SMTP" ? str(p.get("0x0065")) : "") || str(p.get("0x5d01")) || mail.from?.email || "";
  const orgName = str(p.get("0x0042")) || str(p.get("0x0c1a")) || (orgEmail === mail.from?.email ? mail.from?.name ?? "" : "");
  let attendees = t.recipients.map((r) => ({
    email: str(r.get("0x39fe")) || (str(r.get("0x3002")).toUpperCase() === "SMTP" ? str(r.get("0x3003")) : ""),
    name: str(r.get("0x3001")),
    optional: r.get("0x0c15") === 2,
  })).filter((a) => /@/.test(a.email));
  if (!attendees.length) attendees = [...(mail.to ?? []).map((a) => ({ ...a, optional: false })), ...(mail.cc ?? []).map((a) => ({ ...a, optional: true }))];
  attendees = attendees.filter((a) => a.email.toLowerCase() !== orgEmail.toLowerCase());
  const rec = p.get(ap(0x8216));
  const rule = p.get(ap(0x8223)) === true && Buffer.isBuffer(rec) ? recurrence(rec, start, allDay) : null;
  const ev = [
    "BEGIN:VEVENT", `UID:${uidFromGoid(goid)}`, `SEQUENCE:${sequence}`, `DTSTAMP:${stamp(new Date())}`,
    // an all-day meeting starts at local midnight: the nearest midnight in UTC is that day
    ...(allDay
      ? [`DTSTART;VALUE=DATE:${day(new Date(Math.round(+start / 86_400_000) * 86_400_000))}`, `DTEND;VALUE=DATE:${day(new Date(Math.round(+end / 86_400_000) * 86_400_000))}`]
      : [`DTSTART:${stamp(start)}`, `DTEND:${stamp(end)}`]),
    ...(rule?.rrule ? [`RRULE:${rule.rrule}`] : []),
    ...(rule?.exdates.length ? [allDay ? `EXDATE;VALUE=DATE:${rule.exdates.join(",")}` : `EXDATE:${rule.exdates.join(",")}`] : []),
    `SUMMARY:${escapeText(summary)}`,
    ...(location ? [`LOCATION:${escapeText(location)}`] : []),
    ...(body.trim() ? [`DESCRIPTION:${escapeText(body.trim())}`] : []),
    ...(orgEmail ? [`ORGANIZER${cn(orgName)}:mailto:${orgEmail}`] : []),
    ...attendees.map((a) => `ATTENDEE${cn(a.name)};ROLE=${a.optional ? "OPT-PARTICIPANT" : "REQ-PARTICIPANT"};PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${a.email}`),
    ...(method === "CANCEL" ? ["STATUS:CANCELLED"] : []),
    "END:VEVENT",
  ];
  return ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//NCMail//TNEF//EN", `METHOD:${method}`, ...ev, "END:VCALENDAR", ""].join("\r\n");
}
