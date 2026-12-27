import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { pool } from "./db.ts";
import { loadAccount } from "./accounts.ts";
import { downloadRaw, withDeadline, withImap } from "./mail.ts";
import { syncFolder } from "./sync.ts";
import { deleteUids, inKeptFolder } from "./uids.ts";
import { publish } from "./events.ts";

/**
 * Follow-up reminders ("Remind me if no reply"): a message you sent is remembered with a time. A reply in its
 * conversation from someone else cancels the reminder by itself; when the time comes without one, a copy of the sent
 * message is put at the top of the Inbox, unread, so you see it again (in every browser and mail app: the copy is on the
 * mail server). The original stays in Sent, so archiving or deleting the copy is all it takes to put it away again.
 *  - a reply is a message of the conversation (by its thread keys, threads.ts), not from one of your own addresses and
 *    not in Junk, that names the sent message in In-Reply-To or References, or is dated after it; never a copy of the
 *    sent message itself (its Message-ID), as a mailing list sends it back
 *  - the copy is added with today's Date, so it is at the top of the Inbox
 *  - only your own message is brought back: the copy in Sent, or one from one of your addresses (anyone who got the
 *    message knows its Message-ID and could send something else with it)
 *  - due reminders are looked at with the snoozes (snooze.ts); one that can't be brought back yet (the mail server out of
 *    reach, the sent message not mirrored yet) is tried again in 10 minutes, and given up after a day of such tries
 */

type Log = { warn: (...a: any[]) => void };
const RETRY_MINUTES = 10;
const MAX_ATTEMPTS = 144;
const PER_PASS = 50;
/** At most this far ahead, as send later. */
const MAX_AHEAD_MS = 366 * 86_400_000;
const httpError = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });

/** A Message-ID as thread keys keep it. */
export const keyOf = (messageId: string) => messageId.trim().toLowerCase();

/** The account's own addresses (SQL, for the follow-up row `f`). */
const OWN = "(select lower(email) from identities where account_id = f.account_id union select lower(email) from accounts where id = f.account_id)";

/** SQL that is true when the sent message of the follow-up row `f` has an answer from someone else. */
const REPLIED = `exists (
  select 1 from thread_keys k join messages m on m.thread_id = k.thread_id join folders mf on mf.id = m.folder_id
  where k.account_id = f.account_id and k.msgid = f.msgid and mf.account_id = f.account_id
    and coalesce(mf.special_use, '') <> '\\Junk'
    and lower(trim(coalesce(m.message_id, ''))) <> f.msgid
    and lower(m.from_addr) not in ${OWN}
    and (m.date > f.sent_at or lower(trim(coalesce(m.in_reply_to, ''))) = f.msgid
         or exists (select 1 from unnest(m.refs) r where lower(trim(r)) = f.msgid)))`;

/** Removes the reminders of `accountId` (or of every account of `owner`) that have been answered; returns how many. */
export async function cancelReplied(where: { accountId: string } | { owner: string }): Promise<number> {
  const { rowCount } = "accountId" in where
    ? await pool.query(`delete from follow_ups f where f.account_id = $1 and ${REPLIED}`, [where.accountId])
    : await pool.query(`delete from follow_ups f using accounts a where a.id = f.account_id and a.owner = $1 and ${REPLIED}`, [where.owner]);
  return rowCount ?? 0;
}

/** The Message-ID header of a raw message (with its <>), or "". */
export function messageIdOf(raw: Buffer): string {
  const text = raw.subarray(0, Math.min(raw.length, 64 * 1024)).toString("latin1");
  const end = text.search(/\r?\n\r?\n/);
  const head = (end < 0 ? text : text.slice(0, end)).replace(/\r?\n[ \t]+/g, " ");
  return head.match(/^message-id:\s*(<[^>\s]+>)/im)?.[1] ?? "";
}

/**
 * The raw message with its top-level Date header set to `date` (added when it has none). Only the message's own headers are
 * touched, never what follows them, so a signature or encryption (which covers what is inside) stays valid.
 */
export function withDate(raw: Buffer, date: Date): Buffer {
  const ends = [raw.indexOf("\r\n\r\n"), raw.indexOf("\n\n")].filter((i) => i >= 0);
  const cut = ends.length ? Math.min(...ends) : raw.length;
  const eol = raw.subarray(cut, cut + 1).toString() === "\n" ? "\n" : "\r\n";
  const head = raw.subarray(0, cut).toString("latin1");
  const line = `Date: ${date.toUTCString().replace("GMT", "+0000")}`;
  // the header and any folded lines that belong to it
  const re = /^date:[^\r\n]*(\r?\n[ \t][^\r\n]*)*/im;
  const out = re.test(head) ? head.replace(re, line) : `${line}${eol}${head}`;
  return Buffer.concat([Buffer.from(out, "latin1"), raw.subarray(cut)]);
}

/**
 * Remembers a message just sent, to bring back at `due` if nobody answers. A failure is only logged: the message itself
 * has gone. A time before the message went (it was sent later than planned) becomes a day after it.
 */
export async function rememberFollowUp(o: { accountId: string; messageId: string; subject: string; to: string[]; sentAt: Date; due: Date }, log?: Log) {
  if (!o.messageId) return;
  const due = o.due.getTime() > o.sentAt.getTime() ? o.due : new Date(o.sentAt.getTime() + 86_400_000);
  try {
    await pool.query(
      `insert into follow_ups (account_id, msgid, subject, to_addrs, sent_at, due) values ($1, $2, $3, $4, $5, $6)
       on conflict (account_id, msgid) do update set due = excluded.due, attempts = 0`,
      [o.accountId, keyOf(o.messageId), o.subject, JSON.stringify(o.to), o.sentAt, due]);
    publish({ type: "outbox", accountId: o.accountId });
  } catch (e: any) { log?.warn({ err: e?.message }, "could not remember the follow-up reminder"); }
}

/** The reminders still waiting for a reply, soonest first (each with its sent message here, once that is mirrored). */
async function listFor(owner: string) {
  await cancelReplied({ owner });
  const { rows } = await pool.query(
    `select f.id, f.account_id, f.subject, f.to_addrs, f.sent_at, f.due,
       (select m.id from thread_keys k join messages m on m.thread_id = k.thread_id join folders mf on mf.id = m.folder_id
        where k.account_id = f.account_id and k.msgid = f.msgid and mf.account_id = f.account_id and lower(trim(m.message_id)) = f.msgid
        order by coalesce(mf.special_use, '') = '\\Sent' desc, m.id limit 1) as message_id
     from follow_ups f join accounts a on a.id = f.account_id where a.owner = $1 order by f.due, f.id`, [owner]);
  return rows.map((r) => ({
    id: String(r.id), accountId: r.account_id as string, messageId: r.message_id != null ? String(r.message_id) : null,
    subject: r.subject as string, to: r.to_addrs as string[], sentAt: (r.sent_at as Date).toISOString(), due: (r.due as Date).toISOString(),
  }));
}

/** New mail came into an account: reminders that have been answered go. */
export async function followUpsAfterNewMail(accountId: string) {
  if ((await cancelReplied({ accountId })) > 0) publish({ type: "outbox", accountId });
}

/** Where the account's own copy of the sent message `key` is: Sent first, then the Inbox (a message sent to yourself). */
async function copyOf(accountId: string, key: string) {
  const { rows: [r] } = await pool.query(
    `select f.id, f.path, f.uidvalidity, m.uid, coalesce(f.special_use, '') = '\\Inbox' as in_inbox
     from thread_keys k join messages m on m.thread_id = k.thread_id join folders f on f.id = m.folder_id
     where k.account_id = $1 and k.msgid = $2 and f.account_id = $1 and lower(trim(m.message_id)) = $2 and m.uid > 0
       and coalesce(f.special_use, '') not in ('\\Trash', '\\Junk', '\\Drafts')
       and (coalesce(f.special_use, '') = '\\Sent'
            or lower(m.from_addr) in (select lower(email) from identities where account_id = $1 union select lower(email) from accounts where id = $1))
     order by coalesce(f.special_use, '') = '\\Sent' desc, coalesce(f.special_use, '') = '\\Inbox' desc, m.id limit 1`, [accountId, key]);
  return r ? { id: String(r.id), uidvalidity: r.uidvalidity as string | null, path: r.path as string, uid: Number(r.uid), inInbox: !!r.in_inbox } : null;
}

/** Puts the sent message `key` back at the top of the account's Inbox, unread, as a copy dated now. */
async function bringBack(accountId: string, key: string) {
  const copy = await copyOf(accountId, key);
  if (!copy) throw new Error("The sent message is not here (yet)");
  const { rows: [inbox] } = await pool.query("select id, path from folders where account_id = $1 and special_use = '\\Inbox'", [accountId]);
  if (!inbox) throw new Error("This account has no Inbox");
  const cfg = await loadAccount(accountId);
  await withImap(cfg.imap, (c) => withDeadline(c, 60_000, async () => {
    const raw = await inKeptFolder(c, copy, [copy.uid], () => downloadRaw(c, copy.uid));
    await c.append(inbox.path, withDate(raw, new Date()), []);
    if (copy.inInbox) { // sent to yourself with no copy in Sent: the new one takes its place
      await inKeptFolder(c, copy, [copy.uid], () => deleteUids(c, String(copy.uid)));
    }
  }, "Bringing back the message took too long"));
  syncFolder(String(inbox.id)).catch(() => {});
}

/** With the snoozes: reminders whose time has come without an answer put their message back in the Inbox, unread. */
export async function wakeFollowUps(log: Log) {
  const { rows: accounts } = await pool.query("select distinct account_id from follow_ups where due <= now()");
  for (const a of accounts) await cancelReplied({ accountId: a.account_id });
  const { rows } = await pool.query("select id, account_id, msgid, attempts from follow_ups where due <= now() order by due, id limit $1", [PER_PASS]);
  for (const r of rows) {
    try {
      await bringBack(r.account_id, r.msgid);
      await pool.query("delete from follow_ups where id = $1", [r.id]);
      publish({ type: "outbox", accountId: r.account_id });
      publish({ type: "sync", accountId: r.account_id });
    } catch (e: any) {
      if (r.attempts + 1 >= MAX_ATTEMPTS) {
        log.warn({ err: e?.message, accountId: r.account_id }, "gave up a follow-up reminder");
        await pool.query("delete from follow_ups where id = $1", [r.id]).catch(() => {});
        publish({ type: "outbox", accountId: r.account_id });
      } else {
        log.warn({ err: e?.message, accountId: r.account_id }, "follow-up reminder not brought back yet; trying again later");
        await pool.query("update follow_ups set due = now() + make_interval(mins => $2), attempts = attempts + 1 where id = $1", [r.id, RETRY_MINUTES]).catch(() => {});
      }
    }
  }
}

const addSchema = z.object({ messageId: z.string().regex(/^\d{1,18}$/), due: z.string().datetime() });
const addrs = (list: unknown) => (Array.isArray(list) ? list : []).map((a: any) => String(a?.address ?? "")).filter(Boolean);

export async function followUpRoutes(app: FastifyInstance) {
  app.get("/api/follow-ups", async (req) => listFor(req.owner));

  /** "Remind me if no reply" for a message already sent (or a new time for one that has a reminder). */
  app.post("/api/follow-ups", async (req) => {
    const b = addSchema.parse(req.body);
    const due = new Date(b.due);
    if (due.getTime() <= Date.now()) throw httpError(400, "Choose a time in the future");
    if (due.getTime() > Date.now() + MAX_AHEAD_MS) throw httpError(400, "A reminder can be at most a year ahead");
    const { rows: [m] } = await pool.query(
      `select f.account_id, m.message_id, m.subject, m.to_addrs, m.cc_addrs, m.date from messages m join folders f on f.id = m.folder_id
       join accounts a on a.id = f.account_id where m.id = $1 and a.owner = $2`, [b.messageId, req.owner]);
    if (!m) throw httpError(404, "Message not found");
    if (!m.message_id?.trim()) throw httpError(400, "This message has no Message-ID, so a reply to it can't be recognised");
    const key = keyOf(m.message_id);
    const { rows: [row] } = await pool.query(
      `insert into follow_ups (account_id, msgid, subject, to_addrs, sent_at, due) values ($1, $2, $3, $4, $5, $6)
       on conflict (account_id, msgid) do update set due = excluded.due, attempts = 0 returning id`,
      [m.account_id, key, m.subject, JSON.stringify([...addrs(m.to_addrs), ...addrs(m.cc_addrs)]), m.date, due]);
    if ((await cancelReplied({ accountId: m.account_id })) > 0 && !(await pool.query("select 1 from follow_ups where id = $1", [row.id])).rowCount)
      throw httpError(409, "Someone has already replied to this message");
    publish({ type: "outbox", accountId: m.account_id });
    return (await listFor(req.owner)).find((f) => f.id === String(row.id)) ?? fail();
  });

  app.delete<{ Params: { id: string } }>("/api/follow-ups/:id", async (req) => {
    if (!/^\d{1,18}$/.test(req.params.id)) throw httpError(404, "Reminder not found");
    const { rows: [r] } = await pool.query(
      "delete from follow_ups f using accounts a where f.id = $1 and a.id = f.account_id and a.owner = $2 returning f.account_id", [req.params.id, req.owner]);
    if (!r) throw httpError(404, "Reminder not found");
    publish({ type: "outbox", accountId: r.account_id });
    return { cancelled: true };
  });
}

const fail = (): never => { throw httpError(404, "Reminder not found"); };
