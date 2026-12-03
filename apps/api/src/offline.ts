import type { FastifyInstance } from "fastify";
import { pool } from "./db.ts";
import { loadAccount } from "./accounts.ts";
import { withImap } from "./mail.ts";
import { idleStatus } from "./idle.ts";

/**
 * Changes made while the mail server cannot be reached (NCMAIL_OFFLINE_CHANGES=1; the desktop app sets it). They are applied
 * to the mirror at once, so the app shows them, and kept in pending_changes until they can be made on the server: before each
 * sync of the account they are sent, in the order they were made, so a sync never puts the old state back.
 *
 * A moved message keeps its row: it moves to the target folder with a placeholder UID (minus its id) until the server has
 * moved it, and then takes the UID the server gave it there (UIDPLUS), so what is cached of it (the body) stays with it.
 */
export const offlineChanges = () => process.env.NCMAIL_OFFLINE_CHANGES === "1";

// ---- can the mail server be reached? ----
const NET_CODES = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH", "ENETDOWN", "ECONNRESET", "EPIPE",
  "NoConnection", "EConnectionClosed", "ETIMEOUT", "CONNECT_TIMEOUT", "GREETING_TIMEOUT", "ImapBackoff"]); // (ImapBackoff: see reconnectDelay)
/** The work did not reach the mail server because the network or the server is not there (not: the server said no). */
export function unreachable(e: any): boolean {
  if (!e) return false;
  if (NET_CODES.has(e.code) || NET_CODES.has(e.cause?.code)) return true;
  return /greeting from server in required time|connection timed? ?out|socket timeout|getaddrinfo|connect ECONN|network is unreachable|could not reach/i.test(String(e.message ?? ""));
}
const down = new Map<string, number>(); // account -> when it was last found unreachable
const DOWN_MS = 60_000;
export const markDown = (accountId: string) => { down.set(accountId, Date.now()); };
export const markUp = (accountId: string) => { down.delete(accountId); };
/** Found unreachable in the last minute, or its live connection is failing: changes go straight to the queue (no waiting for a timeout). */
export function isDown(accountId: string): boolean {
  const t = down.get(accountId);
  if (t && Date.now() - t < DOWN_MS) return true;
  const w = idleStatus().find((x) => x.accountId === accountId);
  return !!w && w.state.startsWith("error") && unreachable({ message: w.state });
}

/**
 * Runs `online` against the mail server; when offline changes are on and the server cannot be reached (now, or a moment ago),
 * runs `queue` instead. Returns whether it was queued.
 */
/**
 * A server that has gone quiet (a dropped network often looks like that: no refusal, just no answer) holds a request until
 * the connection times out, minutes later. With offline changes on, an answer is waited for this long; then the change is
 * queued. The slow attempt may still finish later; the changes are safe to make twice (a flag set again, a move of a
 * message that has already moved is skipped).
 */
const WAIT_MS = () => Number(process.env.NCMAIL_OFFLINE_WAIT_MS) || 8000;
export function withinWait<T>(work: Promise<T>): Promise<T> {
  if (!offlineChanges()) return work;
  let t: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_, fail) => { t = setTimeout(() => fail(Object.assign(new Error("The server did not answer in time"), { code: "ETIMEOUT" })), WAIT_MS()); });
  work.catch(() => {}); // a failure after giving up is not anyone's to handle
  return Promise.race([work, late]).finally(() => clearTimeout(t));
}

export async function onlineOrQueued(accountId: string, online: () => Promise<void>, queue: () => Promise<void>): Promise<boolean> {
  if (offlineChanges() && isDown(accountId)) { await queue(); return true; }
  try { await withinWait(online()); markUp(accountId); return false; }
  catch (e) {
    if (!offlineChanges() || !unreachable(e)) throw e;
    markDown(accountId);
    await queue();
    return true;
  }
}

interface Row { id: string; uid: string | number; folder_id: string; flags: string[] }

async function recount(folderIds: string[]) {
  await pool.query(
    `update folders f set total = (select count(*) from messages where folder_id = f.id),
       unseen = (select count(*) from messages where folder_id = f.id and not ('\\Seen' = any(flags)))
     where id = any($1::bigint[])`, [[...new Set(folderIds.map(String))]]);
}

/** Flags added or removed, here now and on the server later. */
export async function queueFlags(accountId: string, rows: Row[], add: string[], remove: string[]) {
  for (const r of rows) {
    for (const f of add) await pool.query("update messages set flags = array_append(array_remove(flags, $2), $2) where id = $1", [r.id, f]);
    for (const f of remove) await pool.query("update messages set flags = array_remove(flags, $2) where id = $1", [r.id, f]);
    await pool.query("insert into pending_changes (account_id, message_id, folder_id, uid, action, add_flags, remove_flags) values ($1, $2, $3, $4, 'flags', $5, $6)",
      [accountId, r.id, r.folder_id, r.uid, add, remove]);
  }
  await recount(rows.map((r) => r.folder_id));
}

/** Moved to another folder: the row moves now (placeholder UID), the message on the server later. */
export async function queueMove(accountId: string, rows: Row[], destFolderId: string) {
  const touched = [String(destFolderId)];
  for (const r of rows) {
    touched.push(String(r.folder_id));
    const { rows: [prior] } = await pool.query("select id, folder_id, uid from pending_changes where message_id = $1 and action = 'move' order by id desc limit 1", [r.id]);
    if (Number(r.uid) < 0 && prior) {
      // moved again before the first move reached the server: one move, from where it really is, to here
      if (String(prior.folder_id) === String(destFolderId)) {
        await pool.query("delete from pending_changes where id = $1", [prior.id]);
        await pool.query("update messages set folder_id = $2, uid = $3 where id = $1", [r.id, prior.folder_id, prior.uid]); // back where it was
      } else {
        await pool.query("update pending_changes set dest_folder_id = $2 where id = $1", [prior.id, destFolderId]);
        await pool.query("update messages set folder_id = $2 where id = $1", [r.id, destFolderId]);
      }
      continue;
    }
    await pool.query("insert into pending_changes (account_id, message_id, folder_id, uid, action, dest_folder_id) values ($1, $2, $3, $4, 'move', $5)",
      [accountId, r.id, r.folder_id, r.uid, destFolderId]);
    await pool.query("update messages set folder_id = $2, uid = -id where id = $1", [r.id, destFolderId]);
  }
  await recount(touched);
}

/** Deleted for good (from Trash, or where there is none): gone here now, on the server later. */
export async function queueExpunge(accountId: string, rows: Row[]) {
  for (const r of rows) {
    const { rows: [prior] } = await pool.query("select id from pending_changes where message_id = $1 and action = 'move' order by id desc limit 1", [r.id]);
    if (Number(r.uid) < 0 && prior) await pool.query("update pending_changes set action = 'expunge', dest_folder_id = null where id = $1", [prior.id]); // never moved yet: deleted where it is
    else await pool.query("insert into pending_changes (account_id, message_id, folder_id, uid, action) values ($1, $2, $3, $4, 'expunge')", [accountId, r.id, r.folder_id, r.uid]);
    await pool.query("delete from pending_changes where message_id = $1 and action = 'flags'", [r.id]); // no point setting flags on it
    await pool.query("delete from messages where id = $1", [r.id]);
  }
  await recount(rows.map((r) => r.folder_id));
}

// ---- sending what was queued ----
const replaying = new Map<string, Promise<void>>();
const MAX_ATTEMPTS = 5;

/**
 * Makes the queued changes on the server, oldest first, on one connection. Stops at the first sign that the server cannot be
 * reached (the rest waits for the next try). A change the server refuses is tried a few times and then given up: a move
 * that cannot be made puts the message back where it is on the server.
 */
export function replayPending(accountId: string): Promise<void> {
  const running = replaying.get(accountId);
  if (running) return running;
  const p = (async () => {
    const { rows: list } = await pool.query("select * from pending_changes where account_id = $1 order by id", [accountId]);
    if (!list.length) return;
    const cfg = await loadAccount(accountId);
    const { rows: folders } = await pool.query("select id, path from folders where account_id = $1", [accountId]);
    const pathOf = new Map(folders.map((f) => [String(f.id), f.path as string]));
    try {
      await withImap(cfg.imap, async (c) => {
        for (const ch of list) {
          // a change to a message that was itself moved while offline: where the server has it now
          let folderId = String(ch.folder_id), uid = Number(ch.uid);
          if (uid < 0 && ch.message_id) {
            const { rows: [m] } = await pool.query("select folder_id, uid from messages where id = $1", [ch.message_id]);
            if (!m || Number(m.uid) < 0) { await pool.query("delete from pending_changes where id = $1", [ch.id]); continue; } // its move failed or it is gone
            folderId = String(m.folder_id); uid = Number(m.uid);
          }
          const path = pathOf.get(folderId);
          try {
            if (!path) throw Object.assign(new Error("The folder no longer exists"), { refused: true });
            const lock = await c.getMailboxLock(path);
            try {
              if (ch.action === "flags") {
                if (ch.add_flags.length) await c.messageFlagsAdd(String(uid), ch.add_flags, { uid: true });
                if (ch.remove_flags.length) await c.messageFlagsRemove(String(uid), ch.remove_flags, { uid: true });
              } else if (ch.action === "move") {
                const dest = pathOf.get(String(ch.dest_folder_id));
                if (!dest) throw Object.assign(new Error("The target folder no longer exists"), { refused: true });
                const res: any = await c.messageMove(String(uid), dest, { uid: true });
                const newUid = res?.uidMap?.get?.(uid);
                if (newUid && ch.message_id) {
                  await pool.query("update messages set uid = $2 where id = $1 and uid < 0", [ch.message_id, newUid]).catch(async () => {
                    await pool.query("delete from messages where id = $1", [ch.message_id]); // already mirrored there by now
                  });
                } else if (ch.message_id) {
                  await pool.query("delete from messages where id = $1 and uid < 0", [ch.message_id]); // learnt again by the next sync of that folder
                }
              } else if (ch.action === "expunge") {
                await c.messageDelete(String(uid), { uid: true });
              }
            } finally { lock.release(); }
            await pool.query("delete from pending_changes where id = $1", [ch.id]);
          } catch (e: any) {
            if (unreachable(e)) throw e;
            const attempts = Number(ch.attempts) + 1;
            if (attempts >= MAX_ATTEMPTS || e?.refused) {
              await pool.query("delete from pending_changes where id = $1", [ch.id]);
              await pool.query("insert into pending_failures (account_id, action, error) values ($1, $2, $3)", [accountId, ch.action, String(e?.message ?? e).slice(0, 300)]);
              if (ch.action === "move" && ch.message_id) await pool.query("update messages set folder_id = $2, uid = $3 where id = $1 and uid < 0", [ch.message_id, ch.folder_id, ch.uid]).catch(() => {});
            } else await pool.query("update pending_changes set attempts = $2, last_error = $3 where id = $1", [ch.id, attempts, String(e?.message ?? e).slice(0, 300)]);
          }
        }
      });
      markUp(accountId);
    } catch (e) {
      if (unreachable(e)) { markDown(accountId); throw e; }
      throw e;
    } finally {
      await recount(folders.map((f) => String(f.id))).catch(() => {});
    }
  })().finally(() => replaying.delete(accountId));
  replaying.set(accountId, p);
  return p;
}

/** How many changes are waiting, and the ones given up on since they were last shown (shown once). */
export async function pendingSummary(owner: string) {
  const { rows: [{ n }] } = await pool.query("select count(*)::int as n from pending_changes p join accounts a on a.id = p.account_id where a.owner = $1", [owner]);
  const { rows: failed } = await pool.query(
    "delete from pending_failures f using accounts a where a.id = f.account_id and a.owner = $1 returning f.action, f.error", [owner]);
  return { mail: n as number, failed: failed.map((f) => ({ action: f.action as string, error: f.error as string })) };
}

/** Every few seconds while changes wait: send them as soon as the server can be reached again. */
export function startReplay(log: { warn: (...a: any[]) => void }) {
  if (!offlineChanges()) return;
  setInterval(async () => {
    const { rows } = await pool.query("select distinct account_id from pending_changes").catch(() => ({ rows: [] as any[] }));
    for (const r of rows) {
      if (isDown(r.account_id) && (down.get(r.account_id) ?? 0) > Date.now() - 20_000) continue; // just failed: give it a moment
      await replayPending(r.account_id).catch((e) => { if (!unreachable(e)) log.warn({ err: e?.message }, "sending queued changes failed"); });
    }
  }, 15_000).unref();
}

export async function pendingRoutes(app: FastifyInstance) {
  app.get("/api/pending", async (req) => ({ enabled: offlineChanges(), ...(await pendingSummary(req.owner)) }));
}
