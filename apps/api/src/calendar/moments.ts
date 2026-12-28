/**
 * When an invitation's event starts and ends, as moments (ms since 1970), so the reader can show it in its own time zone.
 * A zone is read by its IANA name, else by the VTIMEZONE that came along, else by its Windows name (Outlook, Exchange).
 * Null for an all-day event, a floating time or what cannot be read: there the time as written is all there is.
 */

/** Windows zone names without a VTIMEZONE of their own (Exchange nearly always sends one): the common ones. */
const WINDOWS: Record<string, string> = {
  "utc": "UTC", "gmt standard time": "Europe/London", "greenwich standard time": "Atlantic/Reykjavik", "w. europe standard time": "Europe/Berlin",
  "central europe standard time": "Europe/Budapest", "romance standard time": "Europe/Paris", "central european standard time": "Europe/Warsaw",
  "e. europe standard time": "Europe/Chisinau", "fle standard time": "Europe/Helsinki", "gtb standard time": "Europe/Bucharest",
  "turkey standard time": "Europe/Istanbul", "russian standard time": "Europe/Moscow", "israel standard time": "Asia/Jerusalem",
  "south africa standard time": "Africa/Johannesburg", "egypt standard time": "Africa/Cairo", "arab standard time": "Asia/Riyadh",
  "arabian standard time": "Asia/Dubai", "india standard time": "Asia/Kolkata", "se asia standard time": "Asia/Bangkok",
  "china standard time": "Asia/Shanghai", "singapore standard time": "Asia/Singapore", "tokyo standard time": "Asia/Tokyo",
  "korea standard time": "Asia/Seoul", "aus eastern standard time": "Australia/Sydney", "e. australia standard time": "Australia/Brisbane",
  "w. australia standard time": "Australia/Perth", "new zealand standard time": "Pacific/Auckland", "eastern standard time": "America/New_York",
  "central standard time": "America/Chicago", "mountain standard time": "America/Denver", "us mountain standard time": "America/Phoenix",
  "pacific standard time": "America/Los_Angeles", "alaskan standard time": "America/Anchorage", "hawaiian standard time": "Pacific/Honolulu",
  "atlantic standard time": "America/Halifax", "newfoundland standard time": "America/St_Johns", "e. south america standard time": "America/Sao_Paulo",
  "argentina standard time": "America/Argentina/Buenos_Aires", "sa pacific standard time": "America/Bogota",
};

/** A wall-clock time written as if it were UTC (ms), or null. */
function wall(v: string): number | null {
  const m = v.trim().match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z?$/);
  return m ? Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!) : null;
}

/** The IANA zone a TZID names: "Europe/Stockholm", or with a maker's prefix ("/example.org/Europe/Stockholm"). */
function ianaZone(id: string): string | null {
  const parts = id.trim().split("/").filter(Boolean);
  for (const name of [id.trim(), parts.slice(-3).join("/"), parts.slice(-2).join("/")]) {
    // only a Region/City name: Intl also takes "EST" or "+01:00", which a VTIMEZONE of the same name may mean differently
    if (!/^[A-Za-z_]+(\/[A-Za-z0-9_+-]+)+$/.test(name) && name !== "UTC") continue;
    try { new Intl.DateTimeFormat("en", { timeZone: name }); return name; } catch { /* not a zone */ }
  }
  return null;
}

/** The moment a wall-clock time is in an IANA zone. */
function inIana(t: number, zone: string): number {
  const f = new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" });
  const offset = (at: number) => {
    const p = Object.fromEntries(f.formatToParts(at).map((x) => [x.type, Number(x.value)]));
    return Date.UTC(p.year!, p.month! - 1, p.day!, p.hour!, p.minute!, p.second!) - at;
  };
  // the offset just before a change counts for a time that is skipped or comes twice
  const first = t - offset(t - 86_400_000);
  return first + offset(first) === t ? first : t - offset(first);
}

interface Rule { start: number; from: number; to: number; yearly: { month: number; day: number; nth: number } | null; until: number }
const DAYS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
const offsetOf = (v: string) => {
  const m = v.trim().match(/^([+-])(\d{2})(\d{2})(\d{2})?$/);
  return m ? (m[1] === "-" ? -1 : 1) * (+m[2]! * 3600 + +m[3]! * 60 + +(m[4] ?? 0)) * 1000 : null;
};

/** The rules of the VTIMEZONE called `id`: when each offset begins. */
function rulesOf(ls: string[], id: string): Rule[] {
  const out: Rule[] = [];
  let zone: { id: string; rules: Rule[] } | null = null;
  let cur: Record<string, string> | null = null;
  for (const l of ls) {
    const u = l.toUpperCase();
    if (u === "BEGIN:VTIMEZONE") zone = { id: "", rules: [] };
    else if (u === "END:VTIMEZONE") { if (zone && zone.id === id) out.push(...zone.rules); zone = null; }
    else if (!zone) continue;
    else if (u === "BEGIN:STANDARD" || u === "BEGIN:DAYLIGHT") cur = {};
    else if (u === "END:STANDARD" || u === "END:DAYLIGHT") {
      const start = wall(cur?.DTSTART ?? ""), from = offsetOf(cur?.TZOFFSETFROM ?? ""), to = offsetOf(cur?.TZOFFSETTO ?? "");
      const r = cur?.RRULE?.toUpperCase() ?? "";
      const by = /BYDAY=(-?\d)([A-Z]{2})/.exec(r), month = /BYMONTH=(\d+)/.exec(r);
      if (start != null && to != null && zone.rules.length < 200) {
        zone.rules.push({ start, from: from ?? to, to, until: wall(/UNTIL=(\w+)/.exec(r)?.[1] ?? "") ?? Infinity,
          yearly: by && month && DAYS.includes(by[2]!) ? { month: +month[1]! - 1, nth: +by[1]!, day: DAYS.indexOf(by[2]!) } : null });
      }
      cur = null;
    } else {
      const i = l.indexOf(":");
      const name = u.slice(0, i).split(";")[0]!;
      if (cur) cur[name] = l.slice(i + 1); else if (name === "TZID") zone.id = l.slice(i + 1).trim();
    }
  }
  return out;
}

/** The moment a wall-clock time is by a VTIMEZONE's rules: by the offset that began last before it. */
function byRules(t: number, rules: Rule[]): number | null {
  if (!rules.length) return null;
  const year = new Date(t).getUTCFullYear();
  let last: { at: number; to: number } | null = null;
  for (const r of rules) {
    const begins = [r.start];
    if (r.yearly) for (const y of [year - 1, year]) {
      const { month, nth, day } = r.yearly;
      const time = r.start % 86_400_000 + (r.start < 0 && r.start % 86_400_000 ? 86_400_000 : 0);
      const edge = nth > 0 ? Date.UTC(y, month, 1) : Date.UTC(y, month + 1, 0);
      const wd = new Date(edge).getUTCDay();
      const d = nth > 0 ? (day - wd + 7) % 7 + (nth - 1) * 7 : -((wd - day + 7) % 7) + (nth + 1) * 7;
      const at = edge + d * 86_400_000 + time;
      if (at >= r.start && at <= r.until + 86_400_000) begins.push(at);
    }
    for (const at of begins) if (at <= t && (!last || at > last.at)) last = { at, to: r.to };
  }
  // before the first rule: the offset it changed from
  const offset = last ? last.to : [...rules].sort((a, b) => a.start - b.start)[0]!.from;
  return t - offset;
}

/** "PT1H30M", "P1D"… in ms, or null. */
function duration(v: string): number | null {
  const m = v.trim().match(/^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/i);
  if (!m) return null;
  return (m[1] === "-" ? -1 : 1) * ((+(m[2] ?? 0) * 7 + +(m[3] ?? 0)) * 86_400 + +(m[4] ?? 0) * 3600 + +(m[5] ?? 0) * 60 + +(m[6] ?? 0)) * 1000;
}

/** The first event's start and end in an iCalendar text. */
export function moments(text: string): { startAt: number | null; endAt: number | null } {
  const ls = text.replace(/\r?\n[ \t]/g, "").split(/\r?\n/).filter(Boolean);
  const from = ls.findIndex((l) => l.toUpperCase() === "BEGIN:VEVENT");
  if (from < 0) return { startAt: null, endAt: null };
  const found: Record<string, string> = {};
  let depth = 0;
  for (const l of ls.slice(from + 1)) {
    const u = l.toUpperCase();
    if (u.startsWith("BEGIN:")) depth++;
    else if (u === "END:VEVENT") break;
    else if (u.startsWith("END:")) depth--;
    else if (!depth) { const m = /^(DTSTART|DTEND|DURATION)(?=[;:])/.exec(u); if (m) found[m[1]!] ??= l; }
  }
  const at = (l: string | undefined): number | null => {
    const m = l && /^[^;:]+((?:;[^=]+=(?:"[^"]*"|[^;:"]*))*):(.*)$/.exec(l);
    if (!m) return null;
    const t = wall(m[2]!);
    if (t == null || Number.isNaN(t)) return null;
    if (m[2]!.trim().endsWith("Z")) return t;
    const id = /;TZID=(?:"([^"]*)"|([^;]*))/i.exec(m[1]!);
    const tz = (id?.[1] ?? id?.[2] ?? "").trim();
    if (!tz) return null;
    const known = ianaZone(tz);
    if (known) return inIana(t, known);
    const own = byRules(t, rulesOf(ls, tz));
    if (own != null) return own;
    const win = WINDOWS[tz.toLowerCase()];
    return win ? inIana(t, win) : null;
  };
  const startAt = at(found.DTSTART);
  const lasts = found.DURATION ? duration(found.DURATION.slice(found.DURATION.lastIndexOf(":") + 1)) : null;
  return { startAt, endAt: at(found.DTEND) ?? (startAt != null && lasts != null ? startAt + lasts : null) };
}
