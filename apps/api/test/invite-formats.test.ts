import { describe, expect, it } from "vitest";
import { simpleParser } from "mailparser";
import MailComposer from "nodemailer/lib/mail-composer/index.js";
import { fromVCalendar, isVCalendar1, rrule1 } from "../src/calendar/vcal.ts";
import { PSETID_APPOINTMENT, readTnef, recurrence, tnefToIcs, uidFromGoid } from "../src/calendar/tnef.ts";
import { goid, meeting, tnef, u16, u32, type P } from "./tnef-writer.ts";
import { calendarPartsOf, isCalendarPart, isTnefPart, mayHoldInvite } from "../src/calendar/parts.ts";
import { parseIcs } from "../src/calendar/ics.ts";

/**
 * The invitation formats other than iCalendar, converted to iCalendar (calendar/vcal.ts, calendar/tnef.ts), and which
 * message parts are looked at (calendar/parts.ts). No servers: the TNEF streams are written here, by the rules of
 * [MS-OXTNEF], as Outlook writes them.
 */

describe("Outlook's winmail.dat (TNEF)", () => {
  it("reads a meeting request with its organizer and attendees", () => {
    const buf = tnef(meeting(), [
      [{ tag: 0x3001, type: 0x001f, value: "Me" }, { tag: 0x39fe, type: 0x001f, value: "me@example.test" }, { tag: 0x0c15, type: 0x0003, value: 1 }],
      [{ tag: 0x3001, type: 0x001f, value: "Sam" }, { tag: 0x3002, type: 0x001e, value: "SMTP" }, { tag: 0x3003, type: 0x001e, value: "sam@example.org" }, { tag: 0x0c15, type: 0x0003, value: 2 }],
    ]);
    expect(readTnef(buf)?.recipients).toHaveLength(2);
    const ics = tnefToIcs(buf);
    expect(ics).toContain("METHOD:REQUEST");
    const p = parseIcs(ics);
    expect(p.events[0]).toMatchObject({
      summary: "Quarterly review", location: "Room 4, floor 2", description: "Agenda: numbers, plans; questions", sequence: 3,
      start: "2026-12-10T09:00:00Z", end: "2026-12-10T10:30:00Z", allDay: false,
      organizer: { email: "olivia@example.org", name: "Olivia Organizer" },
    });
    expect(p.events[0]!.attendees.map((a) => [a.email, a.partstat])).toEqual([["me@example.test", "NEEDS-ACTION"], ["sam@example.org", "NEEDS-ACTION"]]);
    expect(ics).toContain("ROLE=OPT-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:sam@example.org");
  });

  it("gives the meeting the UID Exchange gives it in iCalendar, the same for every occurrence", () => {
    const uid = parseIcs(tnefToIcs(tnef(meeting()))).events[0]!.uid;
    const clean = Buffer.from(goid); clean.fill(0, 16, 20);
    expect(uid).toBe(clean.toString("hex").toUpperCase());
    // one that came from iCalendar in the first place keeps its original UID
    const vcal = Buffer.concat([goid.subarray(0, 36), u32(12 + 9), Buffer.from("vCal-Uid\x01\x00\x00\x00evt-42@ext\0", "latin1")]);
    expect(uidFromGoid(vcal)).toBe("evt-42@ext");
  });

  it("takes the organizer and attendees from the mail when the stream leaves them out", () => {
    const bare = meeting().filter((p) => ![0x0042, 0x5d02].includes(p.tag) || p.set);
    const ics = tnefToIcs(tnef(bare), { from: { email: "olivia@example.org", name: "Olivia" }, to: [{ email: "me@example.test", name: "Me" }], cc: [{ email: "sam@example.org", name: "" }] });
    const e = parseIcs(ics).events[0]!;
    expect(e.organizer?.email).toBe("olivia@example.org");
    expect(e.attendees.map((a) => a.email)).toEqual(["me@example.test", "sam@example.org"]);
  });

  it("reads a cancellation, and ignores other messages and responses", () => {
    const ics = tnefToIcs(tnef(meeting([{ tag: 0x001a, type: 0x001f, value: "IPM.Schedule.Meeting.Canceled" }]), [], "IPM.Schedule.Meeting.Canceled"));
    expect(ics).toContain("METHOD:CANCEL");
    expect(ics).toContain("STATUS:CANCELLED");
    expect(tnefToIcs(tnef(meeting([{ tag: 0x001a, type: 0x001f, value: "IPM.Schedule.Meeting.Resp.Pos" }]), [], "IPM.Schedule.Meeting.Resp.Pos"))).toBe("");
    expect(tnefToIcs(tnef([{ tag: 0x0037, type: 0x001f, value: "Just a rich text mail" }], [], "IPM.Note"))).toBe("");
    expect(tnefToIcs(Buffer.from("not tnef at all"))).toBe("");
    expect(() => tnefToIcs(tnef(meeting()).subarray(0, 60))).toThrow(); // cut short: the caller treats it as no invitation
  });

  it("makes an all-day meeting a date", () => {
    // all day on 10 December for an organizer in UTC+1: local midnight is 23:00 the day before in UTC
    const ics = tnefToIcs(tnef(meeting([
      { tag: 0x820d, type: 0x0040, set: PSETID_APPOINTMENT, value: new Date("2026-12-09T23:00:00Z") },
      { tag: 0x820e, type: 0x0040, set: PSETID_APPOINTMENT, value: new Date("2026-12-10T23:00:00Z") },
      { tag: 0x8215, type: 0x000b, set: PSETID_APPOINTMENT, value: true },
    ])));
    expect(ics).toContain("DTSTART;VALUE=DATE:20261210");
    expect(ics).toContain("DTEND;VALUE=DATE:20261211");
  });

  // [MS-OXOCAL] 2.2.1.44.1: a pattern, as Outlook writes it. Dates are minutes since 1601 (local midnight).
  const minutes = (d: string) => (Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10)) - Date.UTC(1601, 0, 1)) / 60_000;
  const pattern = (o: { freq: number; type: number; period: number; specific: Buffer; end: number; count?: number; deleted?: string[]; start: string; until?: string }) => Buffer.concat([
    u16(0x3004), u16(0x3004), u16(o.freq), u16(o.type), u16(0), u32(0), u32(o.period), u32(0), o.specific,
    u32(o.end), u32(o.count ?? 10), u32(1), u32(o.deleted?.length ?? 0), ...(o.deleted ?? []).map((d) => u32(minutes(d))), u32(0),
    u32(minutes(o.start)), u32(o.until ? minutes(o.until) : 0x5ae980df),
  ]);

  it("reads the repeat pattern of a series, with removed occurrences", () => {
    // every second week on Tuesday and Thursday at 09:00 UTC, ten times, without 17 December
    const weekly = pattern({ freq: 0x200b, type: 1, period: 2, specific: u32(0b0010100), end: 0x2022, count: 10, deleted: ["2026-12-17"], start: "2026-12-10" });
    expect(recurrence(weekly, new Date("2026-12-10T09:00:00Z"), false)).toEqual({ rrule: "FREQ=WEEKLY;INTERVAL=2;BYDAY=TU,TH;COUNT=10", exdates: ["20261217T090000Z"] });
    const ics = tnefToIcs(tnef(meeting([
      { tag: 0x8223, type: 0x000b, set: PSETID_APPOINTMENT, value: true },
      { tag: 0x8216, type: 0x0102, set: PSETID_APPOINTMENT, value: weekly },
    ])));
    expect(ics).toContain("RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=TU,TH;COUNT=10");
    expect(ics).toContain("EXDATE:20261217T090000Z");
    // the second Monday of every month until the end of June
    const nth = pattern({ freq: 0x200c, type: 3, period: 1, specific: Buffer.concat([u32(0b10), u32(2)]), end: 0x2021, start: "2026-12-14", until: "2027-06-30" });
    expect(recurrence(nth, new Date("2026-12-14T08:00:00Z"), false)?.rrule).toBe("FREQ=MONTHLY;BYDAY=2MO;UNTIL=20270630T235959Z");
    // daily, every third day, forever
    expect(recurrence(pattern({ freq: 0x200a, type: 0, period: 3 * 1440, specific: Buffer.alloc(0), end: 0x2023, start: "2026-12-10" }), new Date("2026-12-10T09:00:00Z"), false)?.rrule).toBe("FREQ=DAILY;INTERVAL=3");
    // yearly on 10 December
    expect(recurrence(pattern({ freq: 0x200d, type: 2, period: 12, specific: u32(10), end: 0x2023, start: "2026-12-10" }), new Date("2026-12-10T09:00:00Z"), false)?.rrule).toBe("FREQ=YEARLY;BYMONTHDAY=10");
    // a Monday 00:30 meeting in UTC+1 is Sunday 23:30 in UTC: the days move with it
    const early = pattern({ freq: 0x200b, type: 1, period: 1, specific: u32(0b10), end: 0x2023, start: "2026-12-14" });
    expect(recurrence(early, new Date("2026-12-13T23:30:00Z"), false)?.rrule).toBe("FREQ=WEEKLY;BYDAY=SU");
    expect(recurrence(Buffer.alloc(5), new Date(), false)).toBeNull();
  });
});

describe("vCalendar 1.0 (.vcs)", () => {
  const vcs = (event: string, head = "") => `BEGIN:VCALENDAR\r\nVERSION:1.0\r\nPRODID:-//Microsoft Corporation//Outlook MIMEDIR//EN\r\n${head}BEGIN:VEVENT\r\n${event}END:VEVENT\r\nEND:VCALENDAR\r\n`;

  it("becomes iCalendar, with quoted-printable text decoded and the sender as organizer", () => {
    const text = vcs(
      "DTSTART:20261210T090000Z\r\nDTEND:20261210T100000Z\r\nLOCATION;ENCODING=QUOTED-PRINTABLE:Konferensrum =C3=85\r\n" +
      "SUMMARY;CHARSET=UTF-8;ENCODING=QUOTED-PRINTABLE:Planering, steg 1; =\r\nsteg 2\r\nDESCRIPTION;ENCODING=QUOTED-PRINTABLE:Rad ett=0D=0ARad tv=C3=A5\r\n" +
      "PRIORITY:3\r\nAALARM:20261210T084500Z;;0;\r\n");
    expect(isVCalendar1(text)).toBe(true);
    const ics = fromVCalendar(text, { email: "olivia@example.org", name: "Olivia" });
    expect(ics).toContain("VERSION:2.0");
    expect(ics).toContain("METHOD:PUBLISH");
    expect(ics).not.toMatch(/AALARM|VERSION:1\.0/);
    const e = parseIcs(ics).events[0]!;
    expect(e).toMatchObject({ summary: "Planering, steg 1; steg 2", location: "Konferensrum Å", description: "Rad ett\nRad två", start: "2026-12-10T09:00:00Z", organizer: { email: "olivia@example.org" } });
    expect(e.uid).toMatch(/^vcal-[0-9a-f]{32}$/);
    expect(parseIcs(fromVCalendar(text, { email: "olivia@example.org", name: "" })).events[0]!.uid).toBe(e.uid); // the same file, the same event
  });

  it("turns local times into UTC with the file's offsets, summer time included", () => {
    const text = vcs("DTSTART:20261210T100000\r\nDTEND:20261210T110000\r\nSUMMARY:Winter\r\n", "TZ:+01:00\r\nDAYLIGHT:TRUE;+02;20260329T010000Z;20261025T010000Z;CEST;CET\r\n");
    expect(parseIcs(fromVCalendar(text)).events[0]).toMatchObject({ start: "2026-12-10T09:00:00Z", end: "2026-12-10T10:00:00Z" });
    const summer = text.replace(/202612/g, "202606");
    expect(parseIcs(fromVCalendar(summer)).events[0]!.start).toBe("2026-06-10T08:00:00Z");
    // without an offset the time stays as written (floating); a date stays a date
    expect(parseIcs(fromVCalendar(vcs("DTSTART:20261210T100000\r\nSUMMARY:x\r\n"))).events[0]!.start).toBe("2026-12-10T10:00:00");
    expect(parseIcs(fromVCalendar(vcs("DTSTART:20261210\r\nDTEND:20261211\r\nSUMMARY:x\r\n"))).events[0]).toMatchObject({ start: "2026-12-10", allDay: true });
  });

  it("maps attendees, their roles and answers, and makes it an invitation", () => {
    const ics = fromVCalendar(vcs(
      "UID:abc-1\r\nDTSTART:20261210T090000Z\r\nSUMMARY:Sync\r\nATTENDEE;ROLE=ORGANIZER;STATUS=CONFIRMED:Olivia Organizer <olivia@example.org>\r\n" +
      "ATTENDEE;ROLE=ATTENDEE;STATUS=NEEDS ACTION;RSVP=YES:me@example.test\r\nATTENDEE;EXPECT=FYI;STATUS=DECLINED:MAILTO:sam@example.org\r\nATTENDEE:not an address\r\n"));
    expect(ics).toContain("METHOD:REQUEST");
    const e = parseIcs(ics).events[0]!;
    expect(e.uid).toBe("abc-1");
    expect(e.organizer).toMatchObject({ email: "olivia@example.org", name: "Olivia Organizer" });
    expect(e.attendees.map((a) => [a.email, a.partstat])).toEqual([["me@example.test", "NEEDS-ACTION"], ["sam@example.org", "DECLINED"]]);
    expect(ics).toContain("ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:me@example.test");
    expect(ics).toContain("ROLE=NON-PARTICIPANT");
  });

  it("converts repeat rules, and leaves out one it cannot read", () => {
    const until = (v: string) => `${v}`;
    expect(rrule1("D1 #5", until)).toBe("FREQ=DAILY;COUNT=5");
    expect(rrule1("W2 MO TH #0", until)).toBe("FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,TH");
    expect(rrule1("W1 FR 20270101T000000Z", until)).toBe("FREQ=WEEKLY;BYDAY=FR;UNTIL=20270101T000000Z");
    expect(rrule1("MD1 15 LD #12", until)).toBe("FREQ=MONTHLY;BYMONTHDAY=15,-1;COUNT=12");
    expect(rrule1("MP1 1+ MO 1- FR #0", until)).toBe("FREQ=MONTHLY;BYDAY=1MO,-1FR");
    expect(rrule1("YM1 6 #3", until)).toBe("FREQ=YEARLY;BYMONTH=6;COUNT=3");
    expect(rrule1("YD1 100", until)).toBe("FREQ=YEARLY;BYYEARDAY=100");
    expect(rrule1("Q1 weird", until)).toBeNull();
    expect(rrule1("W1 XX", until)).toBeNull();
    const ics = fromVCalendar(vcs("DTSTART:20261210T090000\r\nSUMMARY:Weekly\r\nRRULE:W1 TH 20270131T090000\r\nEXDATE:20261224T090000;20261231T090000\r\n", "TZ:+01\r\n"));
    expect(ics).toContain("RRULE:FREQ=WEEKLY;BYDAY=TH;UNTIL=20270131T080000Z");
    expect(ics).toContain("EXDATE:20261224T080000Z,20261231T080000Z");
    expect(fromVCalendar(vcs("DTSTART:20261210T090000Z\r\nSUMMARY:Odd\r\nRRULE:Q1 weird\r\n"))).not.toContain("RRULE");
  });

  it("keeps only events", () => {
    expect(fromVCalendar("BEGIN:VCALENDAR\r\nVERSION:1.0\r\nBEGIN:VTODO\r\nSUMMARY:Task\r\nEND:VTODO\r\nEND:VCALENDAR\r\n")).toBe("");
  });
});

describe("which parts of a message are read", () => {
  it("knows the calendar types and file names, and winmail.dat", () => {
    for (const t of ["text/calendar", "text/calendar; method=REQUEST", "application/ics", "text/x-vcalendar", "application/x-ics", "TEXT/CALENDAR"]) expect(isCalendarPart(t), t).toBe(true);
    for (const n of ["invite.ics", "Invite.ICS", "meeting.vcs", "event.ical", "event.icalendar"]) expect(isCalendarPart("application/octet-stream", n), n).toBe(true);
    expect(isTnefPart("application/ms-tnef")).toBe(true);
    expect(isTnefPart("application/vnd.ms-tnef")).toBe(true);
    expect(isTnefPart("application/octet-stream", "winmail.dat")).toBe(true);
    expect(mayHoldInvite("application/pdf", "agenda.pdf")).toBe(false);
    expect(mayHoldInvite("text/plain", "notes.txt")).toBe(false);
  });

  it("finds the invitation in each kind of attachment", async () => {
    const vcsText = "BEGIN:VCALENDAR\r\nVERSION:1.0\r\nBEGIN:VEVENT\r\nDTSTART:20261210T090000Z\r\nSUMMARY:From a phone\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
    const raw = await new MailComposer({
      from: "Olivia <olivia@example.org>", to: "Me <me@example.test>", subject: "Invites", text: "See attached",
      attachments: [
        { filename: "meeting.vcs", content: vcsText, contentType: "text/x-vcalendar" },
        { filename: "winmail.dat", content: tnef(meeting()), contentType: "application/ms-tnef" },
        { filename: "notes.pdf", content: Buffer.from("%PDF-1.4"), contentType: "application/pdf" },
        { filename: "winmail.dat", content: Buffer.from("garbage"), contentType: "application/ms-tnef" },
      ],
    }).compile().build();
    const found = calendarPartsOf(await simpleParser(raw)).map((t) => parseIcs(t).events[0]!);
    expect(found.map((e) => e.summary)).toEqual(["From a phone", "Quarterly review"]);
    expect(found[0]!.organizer?.email).toBe("olivia@example.org"); // the sender, as the file names no organizer
  });
});
