import ICAL from "ical.js";

/**
 * Calendar objects (iCalendar, RFC 5545) as events for the calendar view, and the changes the view makes to them.
 * Parsing, time zones and repeating events (RRULE, RDATE, EXDATE and changed occurrences) are ical.js's; a change keeps
 * every property it does not touch, so what other clients wrote (alarms, attendees, categories) survives an edit here.
 */

export interface Attendee { email: string; name: string; status: string }
export interface Occurrence {
  uid: string;
  /** The original start of this occurrence of a repeating event; "" for a single event. */
  recurrenceId: string;
  title: string;
  /** ISO times, or dates (YYYY-MM-DD) for all-day events, whose end is the day after the last day. */
  start: string;
  end: string;
  allDay: boolean;
  location: string;
  description: string;
  status: string;
  recurring: boolean;
  repeat: string;
  organizer: string;
  attendees: Attendee[];
}
export type Repeat = "none" | "daily" | "weekly" | "monthly" | "yearly";
export interface EventFields { title?: string; start?: string; end?: string; allDay?: boolean; location?: string; description?: string; repeat?: Repeat }

const UTC = () => ICAL.Timezone.utcTimezone;
const MAX_STEPS = 20_000; // a daily event over decades; past this a series is not expanded further

function parse(data: string) {
  const root = new ICAL.Component(ICAL.parse(data));
  for (const z of root.getAllSubcomponents("vtimezone")) {
    const tz = new ICAL.Timezone(z);
    if (tz.tzid && !ICAL.TimezoneService.has(tz.tzid)) ICAL.TimezoneService.register(tz);
  }
  return root;
}
const events = (root: any) => root.getAllSubcomponents("vevent") as any[];
const isMaster = (c: any) => !c.hasProperty("recurrence-id");
const str = (v: unknown) => (v === undefined || v === null ? "" : String(v));

function timeOut(t: any): string {
  if (t.isDate) return t.toString().slice(0, 10);
  return t.toJSDate().toISOString();
}
function repeatOf(comp: any): string {
  const r = comp.getFirstPropertyValue("rrule");
  if (!r) return "none";
  const simple = r.interval === 1 && !r.count && !r.until && Object.keys(r.parts ?? {}).length === 0;
  return simple && ["DAILY", "WEEKLY", "MONTHLY", "YEARLY"].includes(r.freq) ? String(r.freq).toLowerCase() : "custom";
}
function attendees(comp: any): Attendee[] {
  return comp.getAllProperties("attendee").map((p: any) => ({
    email: str(p.getFirstValue()).replace(/^mailto:/i, ""),
    name: str(p.getParameter("cn")),
    status: str(p.getParameter("partstat") || "NEEDS-ACTION").toUpperCase(),
  }));
}
function occurrence(item: any, start: any, end: any, recurrenceId: string, recurring: boolean, master: any): Occurrence {
  const c = item.component;
  const endTime = end ?? (start.isDate ? (() => { const e = start.clone(); e.day += 1; return e; })() : start);
  return {
    uid: str(item.uid), recurrenceId, title: str(item.summary) || "(no title)",
    start: timeOut(start), end: timeOut(endTime), allDay: !!start.isDate,
    location: str(item.location), description: str(item.description), status: str(c.getFirstPropertyValue("status")).toUpperCase(),
    recurring, repeat: repeatOf(master ?? c),
    organizer: str(c.getFirstPropertyValue("organizer")).replace(/^mailto:/i, ""), attendees: attendees(c),
  };
}

/** A time as a Date; an all-day date as its day at midnight UTC (all-day events have no time zone). */
const when = (t: any): Date => (t.isDate ? new Date(Date.UTC(t.year, t.month - 1, t.day)) : t.toJSDate());

/** The events of one calendar object that overlap [from, to), repeating ones expanded. */
export function expand(data: string, from: Date, to: Date): Occurrence[] {
  const root = parse(data);
  const all = events(root);
  const out: Occurrence[] = [];
  const overlaps = (s: Date, e: Date) => s < to && (e > from || (+e === +s && s >= from));
  const masters = all.filter(isMaster);
  for (const m of masters) {
    const ev = new ICAL.Event(m);
    for (const x of all) if (!isMaster(x) && str(x.getFirstPropertyValue("uid")) === str(ev.uid)) ev.relateException(x);
    if (!ev.isRecurring()) {
      if (overlaps(when(ev.startDate), when(ev.endDate ?? ev.startDate))) out.push(occurrence(ev, ev.startDate, ev.endDate, "", false, m));
      continue;
    }
    const it = ev.iterator();
    for (let n = 0, next = it.next(); next && n < MAX_STEPS; n++, next = it.next()) {
      const d = ev.getOccurrenceDetails(next);
      const s = when(d.startDate);
      if (s >= to && when(next) >= to) break; // a moved occurrence may start later than its slot: stop only when both are past
      if (!overlaps(s, when(d.endDate))) continue;
      out.push(occurrence(d.item, d.startDate, d.endDate, d.recurrenceId.toString(), true, m));
    }
  }
  // an occurrence changed by someone who was invited to just that one, without the series it belongs to
  for (const x of all.filter((c) => !isMaster(c) && !masters.some((m) => str(m.getFirstPropertyValue("uid")) === str(c.getFirstPropertyValue("uid"))))) {
    const ev = new ICAL.Event(x);
    if (overlaps(when(ev.startDate), when(ev.endDate ?? ev.startDate))) out.push(occurrence(ev, ev.startDate, ev.endDate, ev.recurrenceId?.toString() ?? "", true, null));
  }
  return out;
}

const timeIn = (value: string, allDay: boolean): any => {
  if (allDay) return ICAL.Time.fromDateString(value.slice(0, 10));
  const d = new Date(value);
  if (Number.isNaN(+d)) throw Object.assign(new Error(`Not a valid time: ${value}`), { statusCode: 400 });
  return ICAL.Time.fromJSDate(d, true);
};
/** RECURRENCE-ID and EXDATE are written in UTC (or as a date): valid whatever time zone the series uses. */
const portable = (t: any) => (t.isDate || !t.zone || t.zone.tzid === "floating" || t.zone === UTC() ? t : t.convertToZone(UTC()));

function stamp(comp: any, bump: boolean) {
  const now = ICAL.Time.fromJSDate(new Date(), true);
  comp.updatePropertyWithValue("dtstamp", now);
  comp.updatePropertyWithValue("last-modified", now);
  if (bump) comp.updatePropertyWithValue("sequence", Number(comp.getFirstPropertyValue("sequence") ?? 0) + 1);
}
function setText(comp: any, name: string, value: string | undefined) {
  if (value === undefined) return;
  if (value.trim()) comp.updatePropertyWithValue(name, value); else comp.removeAllProperties(name);
}
function setTimes(comp: any, start: string, end: string, allDay: boolean) {
  const s = timeIn(start, allDay);
  let e = timeIn(end, allDay);
  if (e.compare(s) <= 0) { e = s.clone(); if (allDay) e.day += 1; else e.hour += 1; } // an end before the start: one day, or one hour
  comp.updatePropertyWithValue("dtstart", s);
  comp.removeAllProperties("duration");
  comp.updatePropertyWithValue("dtend", e);
}
function setRepeat(comp: any, repeat: Repeat | undefined) {
  if (repeat === undefined) return;
  if (repeat === "none") { comp.removeAllProperties("rrule"); return; }
  const current = repeatOf(comp);
  if (current === repeat) return;
  comp.updatePropertyWithValue("rrule", ICAL.Recur.fromData({ freq: repeat.toUpperCase() as any }));
}
function apply(comp: any, f: EventFields) {
  setText(comp, "summary", f.title);
  setText(comp, "location", f.location);
  setText(comp, "description", f.description);
  if (f.start !== undefined && f.end !== undefined) setTimes(comp, f.start, f.end, !!f.allDay);
}

/** A new calendar object holding one event. */
export function newObject(uid: string, f: EventFields): string {
  if (!f.start || !f.end) throw Object.assign(new Error("An event needs a start and an end."), { statusCode: 400 });
  const root = new ICAL.Component(["vcalendar", [], []]);
  root.updatePropertyWithValue("prodid", "-//NCMail//NCMail//EN");
  root.updatePropertyWithValue("version", "2.0");
  const ev = new ICAL.Component("vevent");
  ev.updatePropertyWithValue("uid", uid);
  ev.updatePropertyWithValue("created", ICAL.Time.fromJSDate(new Date(), true));
  apply(ev, { ...f, title: f.title?.trim() || "New event" });
  setRepeat(ev, f.repeat);
  stamp(ev, false);
  root.addSubcomponent(ev);
  return root.toString();
}

function master(root: any) {
  const m = events(root).find(isMaster);
  if (!m) throw Object.assign(new Error("This event could not be found in its calendar object."), { statusCode: 404 });
  return m;
}
/** The occurrence of a series with this recurrence id, with the time of its slot (in the series' own time zone). */
function slot(root: any, m: any, rid: string) {
  const ev = new ICAL.Event(m);
  for (const x of events(root)) if (!isMaster(x)) ev.relateException(x);
  const it = ev.iterator();
  for (let n = 0, next = it.next(); next && n < MAX_STEPS; n++, next = it.next()) {
    if (next.toString() === rid) return { time: next, details: ev.getOccurrenceDetails(next) };
  }
  throw Object.assign(new Error("That occurrence is no longer part of the series."), { statusCode: 404 });
}
const exceptionFor = (root: any, m: any, rid: string) => events(root).find((x) => !isMaster(x)
  && str(x.getFirstPropertyValue("uid")) === str(m.getFirstPropertyValue("uid"))
  && x.getFirstPropertyValue("recurrence-id")?.toString() === rid);

/**
 * Change an event. A single event, or a whole series ("series"), changes its own properties; when a series is changed from one
 * of its occurrences, a new start or end moves every occurrence by the same amount. "occurrence" changes only that one
 * (an exception, RFC 5545 RECURRENCE-ID).
 */
export function update(data: string, rid: string, scope: "series" | "occurrence", f: EventFields, occurrenceStart?: string): string {
  const root = parse(data);
  const m = master(root);
  const recurring = new ICAL.Event(m).isRecurring();
  if (!rid || !recurring || scope === "series") {
    const times = f.start !== undefined && f.end !== undefined;
    if (rid && recurring && times && occurrenceStart) {
      // move the series by as much as this occurrence moved, and give it the new length
      const was = timeIn(occurrenceStart, !!f.allDay), now = timeIn(f.start!, !!f.allDay);
      const delta = now.toJSDate().getTime() - was.toJSDate().getTime();
      const length = timeIn(f.end!, !!f.allDay).toJSDate().getTime() - now.toJSDate().getTime();
      const s0 = new ICAL.Event(m).startDate.toJSDate().getTime() + delta;
      const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
      apply(m, { ...f, start: f.allDay ? day(s0) : new Date(s0).toISOString(), end: f.allDay ? day(s0 + length) : new Date(s0 + length).toISOString() });
      if (delta) shiftSlots(root, m, delta);
    } else apply(m, f);
    setRepeat(m, f.repeat);
    stamp(m, true);
    return root.toString();
  }
  const { time, details } = slot(root, m, rid);
  let x = exceptionFor(root, m, rid);
  if (!x) {
    x = new ICAL.Component("vevent");
    for (const name of ["uid", "summary", "location", "description", "organizer", "status", "class", "transp"]) {
      for (const p of m.getAllProperties(name)) x.addProperty(ICAL.Property.fromString(p.toICALString()));
    }
    for (const p of m.getAllProperties("attendee")) x.addProperty(ICAL.Property.fromString(p.toICALString()));
    x.updatePropertyWithValue("recurrence-id", portable(time));
    x.updatePropertyWithValue("dtstart", details.startDate);
    x.updatePropertyWithValue("dtend", details.endDate);
    x.updatePropertyWithValue("sequence", Number(m.getFirstPropertyValue("sequence") ?? 0));
    root.addSubcomponent(x);
  }
  apply(x, f);
  stamp(x, true);
  return root.toString();
}

/**
 * The series moved: the occurrences changed or left out on their own (RECURRENCE-ID, EXDATE) name slots by their old times, so
 * they move along, or they would no longer match any occurrence.
 */
function shiftSlots(root: any, m: any, delta: number) {
  const moved = (t: any) => {
    if (t.isDate) { const d = t.clone(); d.day += Math.round(delta / 86_400_000); return d; }
    return ICAL.Time.fromJSDate(new Date(t.toJSDate().getTime() + delta), true);
  };
  const uid = str(m.getFirstPropertyValue("uid"));
  for (const x of events(root)) {
    if (isMaster(x) || str(x.getFirstPropertyValue("uid")) !== uid) continue;
    const rid = x.getFirstPropertyValue("recurrence-id");
    if (rid) x.updatePropertyWithValue("recurrence-id", moved(rid));
  }
  for (const p of m.getAllProperties("exdate")) p.setValues(p.getValues().map(moved));
}

/** Leave one occurrence out of a series (EXDATE), dropping a change made to just that occurrence. */
export function removeOccurrence(data: string, rid: string): string {
  const root = parse(data);
  const m = master(root);
  const { time } = slot(root, m, rid);
  const x = exceptionFor(root, m, rid);
  if (x) root.removeSubcomponent(x);
  m.addPropertyWithValue("exdate", portable(time));
  stamp(m, true);
  return root.toString();
}

/** The UID of the (first) event in a calendar object. */
export const uidOf = (data: string) => str(events(parse(data))[0]?.getFirstPropertyValue("uid"));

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
    if (changed) stamp(ev, false);
  }
  if (!found) throw Object.assign(new Error("You are not on the guest list of this event, so there is nothing to answer."), { statusCode: 400 });
  return root.toString();
}

/**
 * When the events of a calendar object can happen: from the earliest start to the latest end, with `end` null for a
 * series that repeats without end (or by a count, which is not worked out here). Lets a time range read only what it needs.
 */
export function bounds(data: string): { start: Date | null; end: Date | null } {
  let start: Date | null = null, end: Date | null = null, open = false;
  for (const c of events(parse(data))) {
    const ev = new ICAL.Event(c);
    const s = when(ev.startDate), e = when(ev.endDate ?? ev.startDate);
    if (!start || s < start) start = s;
    if (isMaster(c) && ev.isRecurring()) {
      const rule = c.getFirstPropertyValue("rrule");
      const until = rule?.until ? when(rule.until) : null;
      const rdates = c.getAllProperties("rdate").flatMap((p: any) => p.getValues()).map((t: any) => (t?.toJSDate ? when(t) : null)).filter(Boolean) as Date[];
      if (!rule || rule.count || !until) { if (rule) open = true; }
      const lastStart = [until, ...rdates].filter(Boolean).reduce((a: Date | null, b) => (!a || b! > a ? b! : a), null);
      if (lastStart) { const span = e.getTime() - s.getTime(); const last = new Date(lastStart.getTime() + span); if (!end || last > end) end = last; }
    }
    if (!end || e > end) end = e;
  }
  return { start, end: open ? null : end };
}
