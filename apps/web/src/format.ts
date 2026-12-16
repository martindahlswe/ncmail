import { getPref, onPrefChange } from "./prefs.ts";
import { dateGroup } from "./listColumns.ts";

/**
 * Every date and time the app shows goes through here, so one screen never mixes 12- and 24-hour times or
 * "7 December" with "December 7". The "dateStyle" setting picks the convention: "auto" follows this browser,
 * "24h" is day-month with a 24-hour clock, "12h" is month-day with a 12-hour clock.
 */
export type DateStyle = "auto" | "24h" | "12h";
const LOCALE: Record<DateStyle, string | undefined> = { auto: undefined, "24h": "en-GB", "12h": "en-US" };

let cache = new Map<string, Intl.DateTimeFormat>();
onPrefChange(() => { cache = new Map(); });

/** The locale the formatters use (undefined: the browser's own). */
export const locale = (): string | undefined => LOCALE[(getPref("dateStyle") as DateStyle) ?? "auto"] ?? undefined;

function dtf(opts: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const style = getPref("dateStyle") as DateStyle;
  const key = style + JSON.stringify(opts);
  let f = cache.get(key);
  if (!f) {
    const o = { ...opts };
    if (o.hour !== undefined || o.timeStyle !== undefined) {
      if (style === "24h") o.hourCycle = "h23";
      else if (style === "12h") o.hourCycle = "h12";
    }
    f = new Intl.DateTimeFormat(LOCALE[style] ?? [], o);
    cache.set(key, f);
  }
  return f;
}

const TIME: Intl.DateTimeFormatOptions = { hour: "numeric", minute: "2-digit" };
/** "14:00" or "2:00 PM". */
export const fmtTime = (d: Date) => dtf(TIME).format(d);
/** "7 Dec" or "Dec 7". */
export const fmtShortDate = (d: Date) => dtf({ day: "numeric", month: "short" }).format(d);
/** "7 Dec 2026" or "Dec 7, 2026". */
export const fmtMediumDate = (d: Date) => dtf({ day: "numeric", month: "short", year: "numeric" }).format(d);
/** "Mon". */
export const fmtWeekday = (d: Date) => dtf({ weekday: "short" }).format(d);
/** "Monday 7 December 2026" (dateStyle full). */
export const fmtFullDate = (d: Date) => dtf({ dateStyle: "full" }).format(d);
/** "7 Dec 2026, 14:00" or "Dec 7, 2026, 2:00 PM". */
export const fmtDateTime = (d: Date) => dtf({ day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit" }).format(d);
/** Any other shape, through the same convention. */
export const fmtWith = (d: Date, opts: Intl.DateTimeFormatOptions) => dtf(opts).format(d);

/** A list's date heading ("Today", "Last week", "November", "November 2025"): listColumns.ts dateGroup, in words. */
export function fmtDateGroup(iso: string, now = new Date()): string {
  const g = dateGroup(iso, now);
  switch (g.kind) {
    case "today": return "Today";
    case "yesterday": return "Yesterday";
    case "week": return "Earlier this week";
    case "lastWeek": return "Last week";
    case "month": return "Earlier this month";
    case "none": return "";
    case "older": {
      const d = new Date(g.year, g.month, 1);
      const s = fmtWith(d, g.year === now.getFullYear() ? { month: "long" } : { month: "long", year: "numeric" });
      return s.charAt(0).toLocaleUpperCase() + s.slice(1);
    }
  }
}
