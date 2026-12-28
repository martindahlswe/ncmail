import type { FastifyInstance } from "fastify";
import { publish } from "../events.ts";
import { internalHeaders, ownerOf } from "../auth.ts";
import { getNcLink, ncEmail } from "../nextcloud/link.ts";
import { simpleParser } from "mailparser";
import { z } from "zod";
import { pool } from "../db.ts";
import { encrypt, decrypt } from "../crypto.ts";
import { loadAccount } from "../accounts.ts";
import { downloadRaw, withImap } from "../mail.ts";
import { loadMessage } from "../routes.ts";
import { discoverCalendars, getObject, getObjectTagged, homeUrl, normalizeBase, putObject, type DavCfg } from "./caldav.ts";
import { myAnswer, parseIcs, toCalendarObject, type IcsEvent } from "./ics.ts";
import { authInputs, domainOf, senderAuthenticated } from "../phishing.ts";
import { authOf } from "../authserv.ts";
import { moments } from "./moments.ts";
import { calendarPartsOf } from "./parts.ts";
import { creds as davCreds } from "../dav/routes.ts";
import { setAnswer } from "../dav/events.ts";

/** Invitations are small; a bigger message in the inbox is not downloaded just to look for one (it can still be added by hand). */
const INVITE_MAX_BYTES = 10 * 1024 * 1024;

/**
 * Invitations that arrive by mail are put into the user's calendar as tentative entries, with the answer left open, so the
 * calendar app offers Accept / Tentative / Decline (and a server that handles invitations sends the reply to the organizer).
 * The calendar is the one chosen for the mail account in Settings; with none chosen, the user's own default calendar
 * (defaultCalendar()). Invitations that could not be added (the calendar or mail server out of reach)
 * are tried again later (invite_queue).
 */

export interface Link extends DavCfg { accountId: string; calendarUrl: string; calendarName: string; autoImport: boolean; collectionId: string | null; isDefault: boolean; nextcloud?: boolean }
const httpError = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });

/**
 * The calendar invitations go to when none is chosen: one of the owner's own calendars that is shown and can be written to.
 * A calendar someone shared with them comes last (Nextcloud names those "…_shared_by_<owner>"), and Nextcloud's default
 * calendar ("personal") first, so an invitation never lands in a colleague's calendar just because its name sorts first.
 */
export async function defaultCalendar(owner: string): Promise<{ id: string; name: string } | null> {
  const { rows: [c] } = await pool.query(
    `select c.id, c.name from dav_collections c join dav_accounts a on a.id = c.dav_account_id
     where a.owner = $1 and c.kind = 'calendar' and c.enabled and not c.read_only
     order by (c.url like '%\\_shared\\_by\\_%') , (rtrim(c.url, '/') like '%/personal') desc, a.use_nextcloud desc, a.created_at, lower(c.name) limit 1`, [owner]);
  return c ?? null;
}

/** Nextcloud's Calendar app for a calendar kept in Nextcloud (null for other CalDAV servers). */
function calendarAppUrl(link: Link | null): string | null {
  if (!link) return null;
  if (!link.collectionId) return `${link.baseUrl}/apps/calendar/`; // an older Nextcloud link
  if (!link.nextcloud) return null;
  return `${link.baseUrl.replace(/\/remote\.php\/dav\/?$/, "").replace(/\/+$/, "")}/apps/calendar/`;
}

/** A calendar from Calendars and contacts: its address and name as they are now, signed in with its connection. */
async function collectionLink(accountId: string, owner: string, collectionId: string, autoImport: boolean, isDefault: boolean): Promise<(Link & { useConnection: boolean }) | null> {
  const { rows: [c] } = await pool.query(
    `select c.url, c.name, row_to_json(d.*) as dav from dav_collections c join dav_accounts d on d.id = c.dav_account_id
     where c.id = $1 and c.kind = 'calendar' and d.owner = $2`, [collectionId, owner]);
  if (!c) return null;
  const cr = await davCreds(c.dav).catch(() => null);
  if (!cr) return null; // its Nextcloud connection was removed: nothing to sign in with
  return { accountId, calendarUrl: c.url, calendarName: c.name, autoImport, useConnection: false, collectionId, isDefault, baseUrl: c.dav.base_url, username: cr.username, password: cr.password, nextcloud: !!c.dav.use_nextcloud };
}

export async function getLink(accountId: string): Promise<(Link & { useConnection: boolean }) | null> {
  const { rows: [r] } = await pool.query("select l.*, a.owner from calendar_links l join accounts a on a.id = l.account_id where l.account_id = $1", [accountId]);
  if (!r) {
    const { rows: [a] } = await pool.query("select owner from accounts where id = $1", [accountId]);
    const d = a ? await defaultCalendar(a.owner) : null;
    return d ? collectionLink(accountId, a.owner, d.id, true, true) : null;
  }
  if (r.collection_id) return collectionLink(accountId, r.owner, r.collection_id, r.auto_import, false);
  const base = { accountId, calendarUrl: r.calendar_href, calendarName: r.calendar_name, autoImport: r.auto_import, useConnection: !!r.use_connection, collectionId: null, isDefault: false };
  if (r.use_connection) { // the user's Nextcloud connection, looked up now: its address is always NEXTCLOUD_URL
    const nl = await getNcLink(r.owner);
    if (!nl) return null; // the connection to Nextcloud was removed: nothing to sign in with
    return { ...base, baseUrl: nl.baseUrl, username: nl.username, password: nl.password };
  }
  return { ...base, baseUrl: r.base_url, username: r.username, password: decrypt(r.password_enc) };
}
/** Credentials go only to the calendar server they belong to: an href recorded for another server is not contacted. */
const sameOrigin = (a: string, b: string) => { try { return new URL(a).origin === new URL(b).origin; } catch { return false; } };
/** The account's sender addresses, and the owner's email address in Nextcloud (an invitation may be sent to that one). */
const myEmails = async (accountId: string) => {
  const { rows } = await pool.query("select i.email, a.owner from accounts a left join identities i on i.account_id = a.id where a.id = $1", [accountId]);
  const nc = rows[0] ? await ncEmail(rows[0].owner).catch(() => "") : "";
  return [...new Set([...rows.filter((r) => r.email).map((r) => r.email.toLowerCase() as string), ...(nc ? [nc] : [])])];
};

export type ImportResult = { action: "added" | "updated" | "cancelled" | "skipped"; reason?: string; uid?: string };

/** The invitations in a message (iCalendar, vCalendar 1.0 or Outlook's winmail.dat: parts.ts), each as iCalendar. */
export async function icsParts(raw: Buffer): Promise<string[]> {
  return calendarPartsOf(await simpleParser(raw));
}

/**
 * Put one invitation (a whole .ics) into the calendar. `force` is for the manual button: it also re-adds what the user deleted and
 * accepts changes from anyone. `sender` is the message's From address: automatic changes to an event already in the calendar are
 * only applied when they come from that event's organizer (RFC 5546).
 */
export async function importIcs(link: Link, text: string, mine: string[], messageId: string | null, force = false, sender = "", senderVerified = false): Promise<ImportResult> {
  const parsed = parseIcs(text);
  const method = parsed.method || "PUBLISH";
  const ev = parsed.events[0];
  if (!ev) return { action: "skipped", reason: "no event" };
  // every part (recurrence overrides) must be the same event from the same organizer as the one that is checked below
  if (parsed.events.some((e: IcsEvent) => e.uid !== ev.uid || (e.organizer?.email ?? "") !== (ev.organizer?.email ?? ""))) return { action: "skipped", reason: "the invitation mixes different events", uid: ev.uid };
  if (!["REQUEST", "PUBLISH", "CANCEL"].includes(method)) return { action: "skipped", reason: `${method.toLowerCase()} messages are not added`, uid: ev.uid };
  if (ev.organizer && mine.includes(ev.organizer.email)) return { action: "skipped", reason: "you organized this", uid: ev.uid };
  const seq = Math.min(Math.max(0, ...parsed.events.map((e: IcsEvent) => e.sequence)), 1_000_000); // a sane range for the stored column
  const url = new URL(`${encodeURIComponent(ev.uid)}.ics`, link.calendarUrl.endsWith("/") ? link.calendarUrl : link.calendarUrl + "/").toString();
  const { rows: [prior] } = await pool.query("select sequence from calendar_imports where account_id = $1 and uid = $2 and recurrence_id = ''", [link.accountId, ev.uid]);
  if (!force && prior && (method === "CANCEL" ? seq < prior.sequence : seq <= prior.sequence)) return { action: "skipped", reason: "already added", uid: ev.uid };

  const tagged = await getObjectTagged(link, url);
  const existing = tagged?.ics ?? null;
  if (!existing && prior && !force) return { action: "skipped", reason: "you removed it from your calendar", uid: ev.uid };
  if (!existing && method === "CANCEL") return { action: "skipped", reason: "cancelled, and it was never in your calendar", uid: ev.uid };
  const keep = existing ? myAnswer(existing, mine) : undefined;
  if (existing && !force) {
    const org = parseIcs(existing).events[0]?.organizer?.email ?? "";
    // the From address alone proves nothing (anyone can write it): the receiving server must have confirmed its domain
    if (!org || ev.organizer?.email !== org || sender.toLowerCase() !== org || !senderVerified) return { action: "skipped", reason: "not sent by the organizer; use Add to calendar to apply it", uid: ev.uid };
    if (method === "CANCEL" ? keep!.sequence > seq : keep!.sequence >= seq) return { action: "skipped", reason: "your calendar already has this version", uid: ev.uid };
  }

  const obj = toCalendarObject(text, mine, { cancel: method === "CANCEL", keep });
  const r = await putObject(link, url, obj, !existing, tagged?.etag || undefined);
  if (r === "exists") return { action: "skipped", reason: "already in your calendar", uid: ev.uid };
  if (r === "changed") return { action: "skipped", reason: "the calendar entry changed meanwhile", uid: ev.uid };
  await pool.query(
    `insert into calendar_imports (account_id, uid, recurrence_id, sequence, href, status, message_id) values ($1,$2,'',$3,$4,$5,$6)
     on conflict (account_id, uid, recurrence_id) do update set sequence = excluded.sequence, status = excluded.status, imported_at = now(), message_id = excluded.message_id,
       answer = case when calendar_imports.answer = 'removed' then '' else calendar_imports.answer end`,
    [link.accountId, ev.uid, seq, url, method === "CANCEL" ? "cancelled" : "tentative", messageId]);
  return { action: method === "CANCEL" ? "cancelled" : existing ? "updated" : "added", uid: ev.uid };
}

export async function importMessage(link: Link, raw: Buffer, messageId: string | null, force = false): Promise<ImportResult[]> {
  const mine = await myEmails(link.accountId);
  const p = await simpleParser(raw);
  const sender = p.from?.value[0]?.address ?? "";
  const verified = senderAuthenticated(await authOf(link.accountId, authInputs(p as any)), domainOf(sender));
  const out: ImportResult[] = [];
  for (const t of calendarPartsOf(p)) out.push(await importIcs(link, t, mine, messageId, force, sender, verified));
  return out;
}

// ---- your answer in the calendar, carried back to the mail ----
const ANSWER: Record<string, string> = { ACCEPTED: "accepted", DECLINED: "declined", TENTATIVE: "tentative" };
interface ImportRow { uid: string; href: string; answer: string; message_id: string | null }

/**
 * Look at the calendar's copy of an event to see how you answered. The first answer marks the invitation mail as read;
 * declining also files it in Archive (it is still there, and a decline is undone by answering again in the calendar).
 */
export async function syncAnswer(app: FastifyInstance, link: Link, row: ImportRow, mine: string[]): Promise<string> {
  if (!sameOrigin(row.href, link.calendarUrl)) return row.answer; // recorded for another calendar server: not asked with these credentials
  const obj = await getObject(link, row.href);
  const answer = obj === null ? "removed" : ANSWER[myAnswer(obj, mine).partstat ?? ""] ?? "";
  if (answer === row.answer) return answer;
  await pool.query("update calendar_imports set answer = $3 where account_id = $1 and uid = $2 and recurrence_id = ''", [link.accountId, row.uid, answer]);
  if (row.message_id && answer && answer !== "removed") {
    const { rows: [m] } = await pool.query("select m.id, f.special_use, (select id from folders where account_id = f.account_id and special_use = '\\Archive') as archive from messages m join folders f on f.id = m.folder_id where m.id = $1", [row.message_id]);
    if (m) {
      await app.inject({ method: "POST", url: "/api/messages/bulk", headers: internalHeaders(await ownerOf(link.accountId)), payload: { action: "read", messageIds: [String(m.id)] } });
      if (answer === "declined" && m.archive && m.special_use === "\\Inbox") await app.inject({ method: "POST", url: "/api/messages/bulk", headers: internalHeaders(await ownerOf(link.accountId)), payload: { action: "move", messageIds: [String(m.id)], targetFolderId: String(m.archive) } });
    }
    publish({ type: "sync", accountId: link.accountId });
  }
  return answer;
}

/** Check every recent invitation that was put in a calendar. Run regularly and on demand. */
export async function pollAnswers(app: FastifyInstance, accountId?: string) {
  const { rows } = await pool.query(
    `select i.account_id, i.uid, i.href, i.answer, i.message_id from calendar_imports i
     where i.status = 'tentative' and i.answer <> 'removed' and i.imported_at > now() - interval '45 days' and ($1::uuid is null or i.account_id = $1)
     order by i.imported_at desc limit 200`, [accountId ?? null]);
  const byAccount = new Map<string, any[]>();
  for (const r of rows) byAccount.set(r.account_id, [...(byAccount.get(r.account_id) ?? []), r]);
  const checkAccount = async (acc: string, list: any[]) => {
    const link = await getLink(acc);
    if (!link) return;
    const mine = await myEmails(acc);
    for (const r of list) { try { await syncAnswer(app, link, r, mine); } catch (e: any) { app.log.warn({ err: e.message }, "calendar answer check failed"); break; } }
  };
  // a few accounts at a time, each on its own, so one slow calendar server only delays its own account
  const queue = [...byAccount];
  const failed: unknown[] = [];
  const worker = async () => { for (let next = queue.shift(); next; next = queue.shift()) await checkAccount(...next).catch((e) => failed.push(e)); };
  await Promise.all(Array.from({ length: Math.min(4, queue.length) }, worker));
  if (failed.length) throw failed[0];
}

export function startCalendarSync(app: FastifyInstance) {
  let busy = false, retrying = false;
  setInterval(() => { if (busy) return; busy = true; pollAnswers(app).catch((e) => app.log.warn({ err: e.message }, "calendar poll failed")).finally(() => { busy = false; }); }, Number(process.env.NCMAIL_CALENDAR_POLL_MS ?? 60_000)).unref();
  // invitations that could not be added yet
  setInterval(() => { if (retrying) return; retrying = true; processInvites(app.log).catch((e) => app.log.warn({ err: e.message }, "invitation retry failed")).finally(() => { retrying = false; }); }, Math.min(RETRY_MS(), 60_000)).unref();
}

// ---- new mail: called from sync with the UIDs of messages that may carry an invitation ----
/** Folders whose new mail is not looked at: what you sent or are writing, mail you did not want, and Gmail's All Mail (a copy). */
const SKIP_FOLDERS = new Set(["\\Sent", "\\Drafts", "\\Junk", "\\Trash", "\\All"]);
/** How long the first retry waits; each further one waits twice as long, at most an hour (NCMAIL_INVITE_RETRY_MS in tests). */
const RETRY_MS = () => Number(process.env.NCMAIL_INVITE_RETRY_MS ?? 60_000);
const MAX_ATTEMPTS = 12; // about half a day of trying with the production waits; the message stays, with its Add to calendar button
type Log = { warn: (...a: any[]) => void; info: (...a: any[]) => void };

/**
 * New mail in any of the account's own folders except those above (a server-side filter may file an invitation anywhere),
 * from the last two weeks, is put in invite_queue and handled from there: an invitation that cannot be added now (the
 * calendar or the mail server is out of reach) stays and is tried again later.
 */
export function queueInvites(accountId: string, folderId: string, uids: number[], log: Log) {
  void (async () => {
    const link = await getLink(accountId);
    if (!link?.autoImport) return;
    const { rows: [f] } = await pool.query("select special_use, namespace from folders where id = $1", [folderId]);
    if (!f || f.namespace !== "personal" || SKIP_FOLDERS.has(f.special_use)) return;
    const { rowCount } = await pool.query(
      `insert into invite_queue (message_id, account_id)
       select id, $3 from messages where folder_id = $1 and uid = any($2::bigint[]) and date > now() - interval '14 days' order by date desc limit 25
       on conflict do nothing`, [folderId, uids, accountId]);
    if (rowCount) await processInvites(log, accountId);
  })().catch((e) => log.warn({ err: e.message }, "invitation import failed"));
}

/** A failure that trying again will not fix: the message is gone or too big to be an invitation. */
const permanent = (e: any) => typeof e?.statusCode === "number" && e.statusCode >= 400 && e.statusCode < 500;

/** Add the queued invitations that are due (of one account, or all). Each is claimed first, so two runs never take the same one. */
export async function processInvites(log: Log, accountId?: string) {
  const { rows } = await pool.query(
    `update invite_queue set next_at = now() + interval '10 minutes'
     where message_id in (select message_id from invite_queue where next_at <= now() and ($1::uuid is null or account_id = $1) order by next_at limit 50 for update skip locked)
     returning message_id, account_id, attempts`, [accountId ?? null]);
  if (!rows.length) return;
  const { rows: msgs } = await pool.query(
    "select m.id, m.uid, f.path, f.account_id from messages m join folders f on f.id = m.folder_id where m.id = any($1::bigint[])", [rows.map((r) => r.message_id)]);
  const attempts = new Map(rows.map((r) => [String(r.message_id), r.attempts as number]));
  const done = (id: string) => pool.query("delete from invite_queue where message_id = $1", [id]);
  const failed = async (id: string, e: any) => {
    const n = (attempts.get(id) ?? 0) + 1;
    if (permanent(e) || n >= MAX_ATTEMPTS) { log.warn({ err: e?.message, messageId: id, attempts: n }, "could not add an invitation to the calendar; giving up"); await done(id); return; }
    log.info({ err: e?.message, messageId: id, attempts: n }, "could not add an invitation to the calendar yet; trying again later");
    await pool.query("update invite_queue set attempts = $2, next_at = now() + make_interval(secs => $3), last_error = $4 where message_id = $1",
      [id, n, Math.min(RETRY_MS() * 2 ** (n - 1), 3_600_000) / 1000, String(e?.message ?? e).slice(0, 500)]);
  };
  // rows whose message is gone were removed with it; the rest by account, then folder
  const byAccount = new Map<string, Map<string, any[]>>();
  for (const m of msgs) {
    const folders = byAccount.get(m.account_id) ?? byAccount.set(m.account_id, new Map()).get(m.account_id)!;
    (folders.get(m.path) ?? folders.set(m.path, []).get(m.path)!).push(m);
  }
  for (const [acc, folders] of byAccount) {
    const all = [...folders.values()].flat();
    try {
      const link = await getLink(acc);
      if (!link?.autoImport) { for (const m of all) await done(String(m.id)); continue; } // switched off, or no calendar any more
      const cfg = await loadAccount(acc);
      const left = new Set(all.map((m) => String(m.id)));
      try {
        await withImap(cfg.imap, async (c) => {
          for (const [path, list] of folders) {
            const lock = await c.getMailboxLock(path, { readOnly: true });
            try {
              for (const m of list) {
                try {
                  for (const r of await importMessage(link, await downloadRaw(c, m.uid, INVITE_MAX_BYTES), String(m.id))) {
                    if (r.action === "skipped" && r.reason?.startsWith("not sent by the organizer")) log.info({ uid: r.uid, messageId: m.id, reason: r.reason }, "calendar update not applied automatically");
                  }
                  await done(String(m.id));
                } catch (e: any) { await failed(String(m.id), e); }
                left.delete(String(m.id));
              }
            } finally { lock.release(); }
          }
        });
      } catch (e: any) { for (const id of left) await failed(id, { message: e?.message }); } // the mail server: every one left waits
    } catch (e: any) { for (const m of all) await failed(String(m.id), { message: e?.message }); }
  }
}

/**
 * Who an invitation names, for the banner: the organizer first, then everyone invited, each once (Exchange also lists the
 * organizer as an attendee) and with their answer. At most 200.
 */
export function invitedOf(e: IcsEvent): { email: string; name: string; answer: string; organizer: boolean }[] {
  const out = new Map(e.organizer ? [[e.organizer.email, { email: e.organizer.email, name: e.organizer.name, answer: "", organizer: true }]] : []);
  for (const a of e.attendees) {
    if (out.size >= 200) break;
    if (!out.has(a.email)) out.set(a.email, { email: a.email, name: a.name, answer: a.partstat.toLowerCase(), organizer: false });
  }
  return [...out.values()];
}

// ---- routes ----
const cfgBody = z.object({ baseUrl: z.string().default(""), username: z.string().default(""), password: z.string().optional(), useConnection: z.boolean().optional() });
const saveBody = cfgBody.extend({ calendarUrl: z.string().min(1), calendarName: z.string().default(""), autoImport: z.boolean().default(true) });

export async function calendarRoutes(app: FastifyInstance) {
  const cred = async (accountId: string, b: z.infer<typeof cfgBody>, owner: string): Promise<DavCfg> => {
    if (b.useConnection) { // the user's connection to Nextcloud (Settings > Nextcloud) already holds the credentials
      const nl = await getNcLink(owner);
      if (!nl) throw httpError(400, "Connect your Nextcloud first under Settings > Nextcloud.");
      return { baseUrl: nl.baseUrl, username: nl.username, password: nl.password };
    }
    if (!b.baseUrl || !b.username) throw httpError(400, "Enter the Nextcloud address and user name.");
    const base = normalizeBase(b.baseUrl);
    const old = (await ownerOf(accountId)) === owner ? await getLink(accountId) : null; // a stored password is only reused for its owner
    // ...and only for the server and user it was entered for: any other address needs the password again
    const sameTarget = !!old && !old.useConnection && old.username === b.username && normalizeBase(old.baseUrl) === base;
    const password = b.password || (sameTarget ? old!.password : "");
    if (!password) throw httpError(400, "Enter the password (an app password if you use two-factor sign-in).");
    return { baseUrl: base, username: b.username, password };
  };

  app.get<{ Params: { id: string } }>("/api/accounts/:id/calendar", async (req) => {
    const l = await getLink(req.params.id);
    // isDefault: no calendar was chosen for this account, so invitations go to the user's first one that can be written to
    return { linked: !!l, isDefault: !!l?.isDefault, collectionId: l?.collectionId ?? null, legacy: !!l && !l.collectionId, baseUrl: l?.baseUrl ?? "", username: l?.collectionId ? "" : l?.username ?? "", calendarUrl: l?.calendarUrl ?? "", calendarName: l?.calendarName ?? "", autoImport: l?.autoImport ?? true, suggestedUrl: process.env.NEXTCLOUD_URL ?? "" };
  });

  // Invitations into one of the calendars connected under Calendars and contacts.
  app.put<{ Params: { id: string } }>("/api/accounts/:id/calendar/collection", async (req) => {
    const b = z.object({ collectionId: z.string().uuid(), autoImport: z.boolean().default(true) }).parse(req.body);
    const owner = await ownerOf(req.params.id);
    if (owner !== req.owner) throw httpError(404, "Account not found");
    const { rows: [c] } = await pool.query(
      `select c.id, c.url, c.name, c.read_only, d.base_url from dav_collections c join dav_accounts d on d.id = c.dav_account_id
       where c.id = $1 and c.kind = 'calendar' and d.owner = $2`, [b.collectionId, owner]);
    if (!c) throw httpError(404, "That calendar was not found.");
    if (c.read_only) throw httpError(400, `"${c.name}" is read-only, so invitations cannot be added to it.`);
    await pool.query(
      `insert into calendar_links (account_id, base_url, username, password_enc, calendar_href, calendar_name, auto_import, use_connection, collection_id) values ($1,$2,'',null,$3,$4,$5,false,$6)
       on conflict (account_id) do update set base_url = excluded.base_url, username = '', password_enc = null, calendar_href = excluded.calendar_href,
         calendar_name = excluded.calendar_name, auto_import = excluded.auto_import, use_connection = false, collection_id = excluded.collection_id`,
      [req.params.id, c.base_url, c.url, c.name, b.autoImport, c.id]);
    await pool.query("delete from calendar_imports where account_id = $1 and left(href, length($2)) <> $2", [req.params.id, c.url]);
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>("/api/accounts/:id/calendar/discover", async (req) => {
    const c = await cred(req.params.id, cfgBody.parse(req.body), req.owner);
    return { calendars: (await discoverCalendars(c)).map((x) => ({ url: x.url, name: x.name })) };
  });

  app.put<{ Params: { id: string } }>("/api/accounts/:id/calendar", async (req) => {
    const b = saveBody.parse(req.body);
    const c = await cred(req.params.id, b, req.owner);
    if (!(await discoverCalendars(c)).some((x) => x.url === b.calendarUrl)) throw httpError(400, "That calendar was not found on the server.");
    const conn = !!b.useConnection;
    await pool.query(
      `insert into calendar_links (account_id, base_url, username, password_enc, calendar_href, calendar_name, auto_import, use_connection) values ($1,$2,$3,$4,$5,$6,$7,$8)
       on conflict (account_id) do update set base_url = excluded.base_url, username = excluded.username, password_enc = excluded.password_enc,
         calendar_href = excluded.calendar_href, calendar_name = excluded.calendar_name, auto_import = excluded.auto_import, use_connection = excluded.use_connection, collection_id = null`,
      [req.params.id, c.baseUrl, c.username, conn ? null : encrypt(c.password), b.calendarUrl, b.calendarName, b.autoImport, conn]);
    // invitations put into another calendar are not followed any more: their answers live with that server
    await pool.query("delete from calendar_imports where account_id = $1 and left(href, length($2)) <> $2", [req.params.id, b.calendarUrl]);
    return { ok: true };
  });

  // Stop adding invitations automatically. The calendar stays (Add to calendar on a message still uses it); with none chosen,
  // the default one is written down, switched off, so that it does not start again by itself.
  app.delete<{ Params: { id: string } }>("/api/accounts/:id/calendar", async (req, reply) => {
    if ((await ownerOf(req.params.id)) !== req.owner) throw httpError(404, "Account not found");
    const { rowCount } = await pool.query("update calendar_links set auto_import = false where account_id = $1", [req.params.id]);
    if (!rowCount) {
      const d = await defaultCalendar(req.owner);
      if (d) await pool.query(
        `insert into calendar_links (account_id, base_url, username, password_enc, calendar_href, calendar_name, auto_import, use_connection, collection_id)
         select $1, a.base_url, '', null, c.url, c.name, false, false, c.id from dav_collections c join dav_accounts a on a.id = c.dav_account_id where c.id = $2
         on conflict (account_id) do update set auto_import = false`, [req.params.id, d.id]);
    }
    await pool.query("delete from invite_queue where account_id = $1", [req.params.id]);
    reply.code(204);
  });

  app.post<{ Params: { id: string } }>("/api/accounts/:id/calendar/sync", async (req) => { await pollAnswers(app, req.params.id); return { ok: true }; });

  // ---- one message's invitation ----
  const raw = async (m: any) => {
    const cfg = await loadAccount(m.account_id);
    return withImap(cfg.imap, async (c) => {
      const lock = await c.getMailboxLock(m.folder_path);
      try { return await downloadRaw(c, m.uid); }
      finally { lock.release(); }
    });
  };
  app.get<{ Params: { id: string } }>("/api/messages/:id/invite", async (req) => {
    const m = await loadMessage(req.params.id, req.owner);
    const parts = await icsParts(await raw(m));
    const found = parts.map((text) => ({ text, parsed: parseIcs(text) })).find((p) => p.parsed.events.length);
    if (!found) return null;
    const { parsed } = found;
    const e = parsed.events[0]!;
    const seq = Math.max(0, ...parsed.events.map((x) => x.sequence));
    const link = await getLink(m.account_id);
    let { rows: [imp] } = await pool.query("select uid, href, status, sequence, answer, message_id from calendar_imports where account_id = $1 and uid = $2 and recurrence_id = ''", [m.account_id, e.uid]);
    if (imp && link) { try { imp.answer = await syncAnswer(app, link, imp, await myEmails(m.account_id)); } catch { /* the calendar is unreachable: show what we last knew */ } }
    return {
      method: parsed.method || "PUBLISH", summary: e.summary, start: e.start, end: e.end, allDay: e.allDay, location: e.location,
      description: e.description.slice(0, 8000), // for a meeting link (Talk, Teams, Google Meet) in the text
      organizer: e.organizer, attendees: e.attendees.length, invited: invitedOf(e), ...moments(found.text), status: e.status,
      // a newer version of an event in your calendar that was not put in by itself (see importIcs): the banner says so and
      // offers to apply it
      newer: !!imp && imp.status !== "cancelled" && imp.answer !== "removed" && seq > imp.sequence && !["CANCEL", "REPLY"].includes(parsed.method),
      linked: !!link, calendarName: link?.calendarName ?? "", imported: imp?.status ?? null, answer: imp?.answer ?? "",
      calendarAppUrl: calendarAppUrl(link),
    };
  });
  app.post<{ Params: { id: string } }>("/api/messages/:id/invite/add", async (req) => {
    const m = await loadMessage(req.params.id, req.owner);
    const link = await getLink(m.account_id);
    if (!link) throw httpError(400, "Choose a calendar for invitations first under Settings > Calendars and contacts > Invitations.");
    const r = await importMessage(link, await raw(m), String(m.id), true);
    return { results: r };
  });
  // Answer an invitation from the message: it is added to the calendar first if it is not there, then answered there, the same
  // way as answering in the calendar (the calendar server sends the reply to the organizer).
  const PARTSTAT = { accepted: "ACCEPTED", tentative: "TENTATIVE", declined: "DECLINED" } as const;
  app.post<{ Params: { id: string } }>("/api/messages/:id/invite/answer", async (req) => {
    const b = z.object({ answer: z.enum(["accepted", "tentative", "declined"]) }).parse(req.body);
    const m = await loadMessage(req.params.id, req.owner);
    const link = await getLink(m.account_id);
    if (!link) throw httpError(400, "Choose a calendar for invitations first under Settings > Calendars and contacts > Invitations.");
    const text = await raw(m);
    const parsed = (await icsParts(text)).map(parseIcs).find((p) => p.events.length);
    if (!parsed) throw httpError(400, "This message has no invitation to answer.");
    const e = parsed.events[0]!;
    if (parsed.method === "CANCEL" || e.status === "CANCELLED") throw httpError(400, "This invitation was cancelled, so there is nothing to answer.");
    const row = async (): Promise<ImportRow | undefined> => (await pool.query(
      "select uid, href, answer, message_id from calendar_imports where account_id = $1 and uid = $2 and recurrence_id = ''", [m.account_id, e.uid])).rows[0];
    let imp = await row();
    let obj = imp && sameOrigin(imp.href, link.calendarUrl) ? await getObjectTagged(link, imp.href) : null;
    if (!obj) { // not in the calendar yet (or removed from it): added first
      const [r] = await importMessage(link, text, String(m.id), true);
      imp = await row();
      obj = imp && sameOrigin(imp.href, link.calendarUrl) ? await getObjectTagged(link, imp.href) : null;
      if (!obj) throw httpError(400, `It could not be added to your calendar${r?.reason ? `: ${r.reason}` : ""}.`);
    }
    if (!imp) throw httpError(400, "It could not be added to your calendar."); // (an entry is only ever found through its row)
    const mine = await myEmails(m.account_id);
    const updated = setAnswer(obj.ics, [...mine, ...(link.username.includes("@") ? [link.username.toLowerCase()] : [])], PARTSTAT[b.answer]);
    if ((await putObject(link, imp.href, updated, false, obj.etag || undefined)) === "changed") throw httpError(409, "The calendar entry changed meanwhile. Try again.");
    // recorded like an answer given in the calendar: this message is marked read, and filed in Archive on a decline
    return { answer: await syncAnswer(app, link, { ...imp, message_id: String(m.id) }, mine) };
  });
}
void homeUrl;
