import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { pool } from "./db.ts";

/**
 * Which new mail becomes a Nextcloud notification (internal.ts hands it to the Nextcloud app's background job). Kept per
 * person on the server, so the rules hold with no Mail tab open:
 *  - per account (`accounts.notify`): all new mail, only mail from VIPs, or none
 *  - per folder (`folders.notify`, null for the default): a personal Inbox notifies, any other folder (one a filter files
 *    into, one shared with you) when it is switched on
 *  - with the split inbox on, only the Inbox's Important mail notifies; a VIP's mail always does
 *  - quiet hours (`user_prefs.quiet_hours`): no notification for new mail at these times (Nextcloud has no way to show one
 *    without a banner, so none is made; the unread count still shows the mail), unless it is from a VIP and they still get
 *    through
 * A VIP is a VIP only when the receiving server confirmed the sender (`unverified` false): anyone can write a From address.
 */

export type AccountMode = "all" | "vips" | "none";
export const ACCOUNT_MODES: AccountMode[] = ["all", "vips", "none"];

/**
 * Quiet hours: every evening from `from` to `to` (past midnight when `to` comes first) of the `days` they start on, and
 * all of each of `allDay`. Days are 0 (Sunday) to 6 (Saturday), times "HH:MM" in `timeZone` (an IANA zone).
 */
export interface Quiet { on: boolean; from: string; to: string; days: number[]; allDay: number[]; vipsThrough: boolean; timeZone: string }
export const DEFAULT_QUIET: Quiet = { on: false, from: "18:00", to: "08:00", days: [0, 1, 2, 3, 4, 5, 6], allDay: [0, 6], vipsThrough: true, timeZone: "UTC" };

/** "HH:MM" → minutes after midnight, or null when it is not a time. */
export function minutes(s: string): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(s);
  if (!m) return null;
  const h = Number(m[1]), min = Number(m[2]);
  return h < 24 && min < 60 ? h * 60 + min : null;
}

/**
 * Whether it is quiet on `weekday` (0 Sunday … 6 Saturday) at `minute` after midnight. Hours past midnight belong to the
 * day they started on: with 22:00–07:00 on Fridays only, Saturday 03:00 is quiet and Friday 03:00 is not.
 */
export function isQuiet(q: Quiet, weekday: number, minute: number): boolean {
  if (!q.on) return false;
  if (q.allDay.includes(weekday)) return true;
  const from = minutes(q.from), to = minutes(q.to);
  if (from === null || to === null || from === to) return false;
  if (from < to) return q.days.includes(weekday) && minute >= from && minute < to;
  const yesterday = (weekday + 6) % 7;
  return (minute >= from && q.days.includes(weekday)) || (minute < to && q.days.includes(yesterday));
}

/** Whether `tz` is a time zone this runtime knows. */
export function validZone(tz: string): boolean {
  try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); return true; } catch { return false; }
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
/** The day of the week (0 Sunday) and minute of the day at `at` in `timeZone` (UTC when the zone is unknown). */
export function clockIn(timeZone: string, at: Date): { weekday: number; minute: number } {
  const f = new Intl.DateTimeFormat("en-US", { timeZone: validZone(timeZone) ? timeZone : "UTC", weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const parts = Object.fromEntries(f.formatToParts(at).map((p) => [p.type, p.value]));
  return { weekday: WEEKDAYS.indexOf(parts.weekday ?? "Sun"), minute: (Number(parts.hour) % 24) * 60 + Number(parts.minute) };
}

/** Whether the quiet hours `q` hold at `at`, on their own clock. */
export function quietAt(q: Quiet, at = new Date()): boolean {
  if (!q.on) return false;
  const c = clockIn(q.timeZone, at);
  return isQuiet(q, c.weekday, c.minute);
}

/** Stored quiet hours (or none) with the defaults filled in. */
export function quietOf(stored: unknown): Quiet {
  const s = stored && typeof stored === "object" ? (stored as Partial<Quiet>) : {};
  return { ...DEFAULT_QUIET, ...s };
}

/** What decides whether one new message notifies. */
export interface Candidate {
  /** the account's choice */
  mode: AccountMode;
  /** its folder notifies (switched on, or a personal Inbox left as it is) */
  folderOn: boolean;
  /** it is in the Inbox, and the split inbox is on */
  splitInbox: boolean;
  /** in the split inbox's Important tab (a VIP's mail always is) */
  important: boolean;
  /** from a VIP (the sender confirmed) */
  vip: boolean;
  /** it is quiet hours now */
  quiet: boolean;
  /** VIPs still get through quiet hours */
  vipsThrough: boolean;
}

/** Whether the message notifies. */
export function announces(c: Candidate): boolean {
  if (!c.folderOn || c.mode === "none") return false;
  if (c.mode === "vips" && !c.vip) return false;
  if (c.splitInbox && !(c.important || c.vip)) return false;
  if (c.quiet && !(c.vip && c.vipsThrough)) return false;
  return true;
}

// ------------------------------------------------------------------ settings

const TIME = z.string().refine((s) => minutes(s) !== null, "Expected a time as HH:MM");
const DAYS = z.array(z.number().int().min(0).max(6)).max(7);
const quietPatch = z.object({
  on: z.boolean(), from: TIME, to: TIME, days: DAYS, allDay: DAYS, vipsThrough: z.boolean(),
  timeZone: z.string().max(64).refine(validZone, "Unknown time zone"),
}).partial().strict();
const patchSchema = z.object({
  accounts: z.record(z.string().uuid(), z.enum(["all", "vips", "none"])),
  /** folder id → on or off; null goes back to the default */
  folders: z.record(z.string().regex(/^\d{1,18}$/), z.boolean().nullable()),
  quiet: quietPatch,
}).partial().strict();

const tidyDays = (d: number[]) => [...new Set(d)].sort((a, b) => a - b);

/** The rules as Settings shows them. */
async function view(owner: string) {
  const [{ rows: accounts }, { rows: folders }, { rows: [p] }] = await Promise.all([
    pool.query("select id, notify from accounts where owner = $1 order by id", [owner]),
    pool.query("select f.id, f.notify from folders f join accounts a on a.id = f.account_id where a.owner = $1 and f.notify is not null order by f.id", [owner]),
    pool.query("select quiet_hours from user_prefs where owner = $1", [owner]),
  ]);
  return {
    accounts: Object.fromEntries(accounts.map((a) => [a.id, ACCOUNT_MODES.includes(a.notify) ? a.notify : "all"])) as Record<string, AccountMode>,
    folders: Object.fromEntries(folders.map((f) => [String(f.id), !!f.notify])) as Record<string, boolean>,
    quiet: quietOf(p?.quiet_hours),
  };
}

export async function notifyRulesRoutes(app: FastifyInstance) {
  app.get("/api/notify-rules", async (req) => view(req.owner));

  // only what is sent changes; accounts and folders of someone else are left alone
  app.patch("/api/notify-rules", async (req) => {
    const b = patchSchema.parse(req.body);
    for (const [id, mode] of Object.entries(b.accounts ?? {})) {
      await pool.query("update accounts set notify = $3 where id = $1 and owner = $2", [id, req.owner, mode]);
    }
    for (const [id, on] of Object.entries(b.folders ?? {})) {
      await pool.query("update folders f set notify = $3 from accounts a where f.id = $1 and a.id = f.account_id and a.owner = $2", [id, req.owner, on]);
    }
    if (b.quiet) {
      const { rows: [p] } = await pool.query("select quiet_hours from user_prefs where owner = $1", [req.owner]);
      const q = { ...quietOf(p?.quiet_hours), ...b.quiet };
      const next: Quiet = { ...q, days: tidyDays(q.days), allDay: tidyDays(q.allDay) };
      await pool.query(
        `insert into user_prefs (owner, quiet_hours) values ($1, $2) on conflict (owner) do update set quiet_hours = $2`, [req.owner, JSON.stringify(next)]);
    }
    return view(req.owner);
  });
}
