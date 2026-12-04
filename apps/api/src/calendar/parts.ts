import type { ParsedMail } from "mailparser";
import { fromVCalendar, isVCalendar1 } from "./vcal.ts";
import { tnefToIcs } from "./tnef.ts";

/**
 * Which parts of a message can hold a calendar invitation, and the invitation in each as iCalendar:
 * - iCalendar: text/calendar, application/ics (and the x- and other spellings seen in the wild), .ics / .ical / .icalendar files
 * - vCalendar 1.0: text/x-vcalendar, .vcs files (older Outlook, Lotus Notes, phones), converted by vcal.ts
 * - Outlook's winmail.dat (application/ms-tnef): a meeting request in TNEF, converted by tnef.ts
 */
const CAL_TYPES = /^(text\/(calendar|x-vcalendar|vcalendar|x-calendar)|application\/(ics|x-ics|calendar|ical|x-ical|x-vcalendar|vcalendar|x-vcal))$/i;
const CAL_NAMES = /\.(ics|ical|icalendar|ical\.txt|vcs)$/i;
const TNEF_TYPES = /^application\/(vnd\.)?ms-tnef$/i;

const bare = (type: string) => (type ?? "").split(";")[0]!.trim();
export const isCalendarPart = (type: string, name = "") => CAL_TYPES.test(bare(type)) || CAL_NAMES.test(name.trim());
export const isTnefPart = (type: string, name = "") => TNEF_TYPES.test(bare(type)) || /^winmail\.dat$/i.test(name.trim());
/** A part that may hold an invitation (a winmail.dat only may: it is read to find out). */
export const mayHoldInvite = (type: string, name = "") => isCalendarPart(type, name) || isTnefPart(type, name);

type Addr = { email: string; name: string };
const addrs = (a: ParsedMail["to"]): Addr[] =>
  (Array.isArray(a) ? a : a ? [a] : []).flatMap((x) => x.value).filter((v) => v.address).map((v) => ({ email: v.address!, name: v.name ?? "" }));

/** The invitations in a parsed message, each as an iCalendar text. */
export function calendarPartsOf(p: ParsedMail): string[] {
  const from = addrs(p.from)[0];
  const out: string[] = [];
  for (const a of p.attachments) {
    const name = a.filename ?? "";
    if (isCalendarPart(a.contentType, name)) {
      const text = a.content.toString("utf8");
      const ics = isVCalendar1(text) ? fromVCalendar(text, from) : text;
      if (ics) out.push(ics);
    } else if (isTnefPart(a.contentType, name)) {
      try {
        const ics = tnefToIcs(a.content, { from, to: addrs(p.to), cc: addrs(p.cc) });
        if (ics) out.push(ics);
      } catch { /* not a TNEF stream we can read: no invitation in it */ }
    }
  }
  return out;
}
