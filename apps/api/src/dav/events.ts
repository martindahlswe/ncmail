import ICAL from "ical.js";

/**
 * Your answer to an invitation in the calendar object it was put into. A change keeps every property it does not touch,
 * so what other clients wrote (alarms, categories) survives.
 *
 * Time zones come only from the object's own VTIMEZONEs (ical.js looks them up in the object it parses), never from a
 * process-wide list: one user's calendar must not change how another user's times are read.
 */

const parse = (data: string) => new ICAL.Component(ICAL.parse(data));
const events = (root: any) => root.getAllSubcomponents("vevent") as any[];
const str = (v: unknown) => (v === undefined || v === null ? "" : String(v));

function stamp(comp: any) {
  const now = ICAL.Time.fromJSDate(new Date(), true);
  comp.updatePropertyWithValue("dtstamp", now);
  comp.updatePropertyWithValue("last-modified", now);
}

/**
 * Your answer to an invitation (RFC 5546 PARTSTAT) on your own attendee line, in the series and every changed occurrence.
 * Servers that handle scheduling (Nextcloud, Fastmail, iCloud) then send the reply to the organizer themselves.
 */
export function setAnswer(data: string, mine: string[], partstat: "ACCEPTED" | "TENTATIVE" | "DECLINED"): string {
  const root = parse(data);
  const me = new Set(mine.map((e) => e.toLowerCase()));
  let found = false;
  for (const ev of events(root)) {
    let changed = false;
    for (const p of ev.getAllProperties("attendee")) {
      if (!me.has(str(p.getFirstValue()).replace(/^mailto:/i, "").toLowerCase())) continue;
      p.setParameter("partstat", partstat);
      p.removeParameter("rsvp");
      changed = found = true;
    }
    if (changed) stamp(ev);
  }
  if (!found) throw Object.assign(new Error("You are not on the guest list of this event, so there is nothing to answer."), { statusCode: 400 });
  return root.toString();
}
