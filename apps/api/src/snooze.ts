import { pool } from "./db.ts";
import { loadAccount } from "./accounts.ts";
import { withDeadline, withImap } from "./mail.ts";
import { syncFolder } from "./sync.ts";
import { publish } from "./events.ts";
import { wakeFollowUps } from "./followups.ts";

/**
 * Snoozing moves a message to a "Snoozed" folder (on the mail server, so every client sees it there) and records when to bring it back.
 * When the time comes it returns to the folder it came from as unread, at the top.
 */
type Log = { warn: (...a: any[]) => void };

/** Rows per account per pass, so one account with thousands of due snoozes cannot fill a pass on its own. */
const PER_ACCOUNT = 100;
/** How long one account may take to wake its snoozes before the pass moves on. */
const WAKE_DEADLINE_MS = () => Number(process.env.NCMAIL_SNOOZE_DEADLINE_MS) || 60_000;
/** When an account cannot be reached (wrong password, server down, Snoozed folder deleted), its snoozes wait this long. */
const RETRY_MINUTES = 10;

export async function wakeDue(log: Log) {
  // The oldest due snoozes first, at most PER_ACCOUNT per account: every account gets its turn in each pass.
  const { rows } = await pool.query(
    `select id, account_id, dest_path, dest_folder_id, dest_uid, return_path from (
       select s.*, row_number() over (partition by account_id order by until, id) as n from snoozes s where until <= now()
     ) due where n <= $1 order by until, id limit 500`, [PER_ACCOUNT]);
  const by = new Map<string, typeof rows>();
  for (const r of rows) by.set(r.account_id, [...(by.get(r.account_id) ?? []), r]);
  for (const [accountId, list] of by) {
    try {
      const cfg = await loadAccount(accountId);
      const returned = new Set<string>();
      await withImap(cfg.imap, (c) => withDeadline(c, WAKE_DEADLINE_MS(), async () => {
        const groups = new Map<string, typeof rows>();
        for (const r of list) groups.set(`${r.dest_path}\u0000${r.return_path}`, [...(groups.get(`${r.dest_path}\u0000${r.return_path}`) ?? []), r]);
        for (const g of groups.values()) {
          const lock = await c.getMailboxLock(g[0]!.dest_path);
          try {
            const uids = g.map((r) => r.dest_uid).join(",");
            await c.messageFlagsRemove(uids, ["\\Seen"], { uid: true }).catch(() => {});
            await c.messageMove(uids, g[0]!.return_path, { uid: true }).catch(() => {}); // already gone (deleted by hand): nothing to return
            returned.add(g[0]!.return_path);
          } finally { lock.release(); }
        }
      }, "Waking snoozed messages took too long"));
      await pool.query("delete from snoozes where id = any($1::bigint[])", [list.map((r) => r.id)]);
      const { rows: fs } = await pool.query("select id from folders where account_id = $1 and (path = any($2::text[]) or id = any($3::bigint[]))", [accountId, [...returned], [...new Set(list.map((r) => r.dest_folder_id))]]);
      for (const f of fs) syncFolder(String(f.id)).catch(() => {}); // not awaited: the next account should not wait for this one's sync
      publish({ type: "sync", accountId });
    } catch (e: any) {
      log.warn({ err: e.message, accountId }, "could not wake snoozed messages; trying again later");
      // Not left at the front of the queue: tried again in a while, so other accounts' snoozes keep waking meanwhile.
      await pool.query("update snoozes set until = now() + make_interval(mins => $2) where id = any($1::bigint[])", [list.map((r) => r.id), RETRY_MINUTES]).catch(() => {});
    }
  }
}

export function startSnooze(log: Log) {
  let busy = false;
  // (follow-up reminders that came due go back to the Inbox on the same beat: followups.ts)
  const tick = () => { if (busy) return; busy = true; wakeDue(log).catch((e) => log.warn(e)).then(() => wakeFollowUps(log)).catch((e) => log.warn(e)).finally(() => { busy = false; }); };
  setInterval(tick, Number(process.env.NCMAIL_SNOOZE_TICK_MS ?? 20_000)).unref();
}
