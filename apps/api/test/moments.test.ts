import { describe, expect, it } from "vitest";
import { moments } from "../src/calendar/moments.ts";
import { classify, signalsOf } from "../src/category.ts";
import { ownPrefix } from "../src/acl.ts";

const iso = (t: number | null) => t == null ? null : new Date(t).toISOString().slice(0, 16);
const event = (lines: string[], zone: string[] = []) => ["BEGIN:VCALENDAR", ...zone, "BEGIN:VEVENT", "UID:a", ...lines, "END:VEVENT", "END:VCALENDAR", ""].join("\r\n");
const at = (lines: string[], zone?: string[]) => { const m = moments(event(lines, zone)); return [iso(m.startAt), iso(m.endAt)]; };
/** Central European time as Outlook writes it, under a name of its own. */
const own = (id: string) => ["BEGIN:VTIMEZONE", `TZID:${id}`, "BEGIN:STANDARD", "DTSTART:16010101T030000", "TZOFFSETFROM:+0200", "TZOFFSETTO:+0100", "RRULE:FREQ=YEARLY;INTERVAL=1;BYDAY=-1SU;BYMONTH=10", "END:STANDARD",
  "BEGIN:DAYLIGHT", "DTSTART:16010101T020000", "TZOFFSETFROM:+0100", "TZOFFSETTO:+0200", "RRULE:FREQ=YEARLY;INTERVAL=1;BYDAY=-1SU;BYMONTH=3", "END:DAYLIGHT", "END:VTIMEZONE"];

describe("when an invitation is (src/calendar/moments.ts)", () => {
  it("reads UTC and named zones, in summer and winter", () => {
    expect(at(["DTSTART:20261201T100000Z", "DTEND:20261201T110000Z"])).toEqual(["2026-12-01T10:00", "2026-12-01T11:00"]);
    expect(at(["DTSTART;TZID=Europe/Stockholm:20261217T100000", "DTEND;TZID=Europe/Stockholm:20261217T103000"])).toEqual(["2026-12-17T09:00", "2026-12-17T09:30"]);
    expect(at(["DTSTART;TZID=Europe/Stockholm:20260617T100000", "DURATION:PT1H"])).toEqual(["2026-06-17T08:00", "2026-06-17T09:00"]);
    expect(at(['DTSTART;TZID="/example.org/Europe/Stockholm":20260617T100000'])).toEqual(["2026-06-17T08:00", null]);
  });
  it("reads the invitation's own zone and Windows names", () => {
    for (const id of ["W. Europe Standard Time", "Customized Time Zone"]) {
      expect(at([`DTSTART;TZID=${id}:20261217T100000`], own(id))[0]).toBe("2026-12-17T09:00");
      expect(at([`DTSTART;TZID=${id}:20260617T100000`], own(id))[0]).toBe("2026-06-17T08:00");
      // the day before and after the change (Sunday 25 October 2026)
      expect(at([`DTSTART;TZID=${id}:20261024T100000`], own(id))[0]).toBe("2026-10-24T08:00");
      expect(at([`DTSTART;TZID=${id}:20261025T100000`], own(id))[0]).toBe("2026-10-25T09:00");
    }
    expect(at(["DTSTART;TZID=W. Europe Standard Time:20260617T100000"])[0]).toBe("2026-06-17T08:00");
    expect(at(["DTSTART;TZID=Eastern Standard Time:20261217T100000"])[0]).toBe("2026-12-17T15:00");
  });
  it("says nothing of all-day events, floating times and unknown zones", () => {
    expect(at(["DTSTART;VALUE=DATE:20261217", "DTEND;VALUE=DATE:20261218"])).toEqual([null, null]);
    expect(at(["DTSTART:20261217T100000"])).toEqual([null, null]);
    expect(at(["DTSTART;TZID=Nowhere at all:20261217T100000"])).toEqual([null, null]);
    expect(moments("not a calendar")).toEqual({ startAt: null, endAt: null });
  });
  it("does not take an alarm's duration for the event's", () => {
    expect(at(["DTSTART:20261201T100000Z", "BEGIN:VALARM", "DURATION:PT5M", "END:VALARM"])).toEqual(["2026-12-01T10:00", null]);
  });
});

describe("mail an Exchange rule forwarded (src/category.ts)", () => {
  const block = (...h: string[]) => signalsOf(h.join("\r\n") + "\r\n\r\n");
  const rule = ["Auto-Submitted: auto-generated", "Resent-From: <boss@example.org>", "X-MS-Exchange-Generated-Message-Source: Mailbox Rules Agent"];
  it("is as its sender wrote it", () => {
    expect(classify("anna@example.test", block(...rule))).toBe("people");
    expect(classify("news@example.test", block(...rule, "List-Unsubscribe: <https://x.test/u>"))).toBe("newsletter");
    expect(classify("noreply@example.test", block(...rule))).toBe("notification");
  });
  it("needs both marks: anything else sent by itself stays a notification", () => {
    expect(classify("anna@example.test", block(rule[0]!, rule[1]!))).toBe("notification");
    expect(classify("anna@example.test", block(rule[0]!, rule[2]!))).toBe("notification");
    expect(classify("anna@example.test", block(rule[0]!, rule[1]!, "X-MS-Exchange-Generated-Message-Source: Antispam"))).toBe("notification");
  });
});

it("reads the prefix a server keeps your own folders under", () => {
  expect(ownPrefix({ namespace: { prefix: "INBOX.", delimiter: "." } } as any)).toBe("INBOX.");
  expect(ownPrefix({ namespace: { prefix: "", delimiter: "/" } } as any)).toBe("");
  expect(ownPrefix({} as any)).toBe("");
});
