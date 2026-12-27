import { guardedLookup } from "./netguard.ts";
import type { FastifyInstance } from "fastify";
import type { ImapFlow } from "imapflow";
import { z } from "zod";
import { pool } from "./db.ts";
import { loadAccount } from "./accounts.ts";
import { imapClient, reconnectDelay, whenBusy } from "./mail.ts";
import { describeImapError } from "./imapError.ts";
import { SNOOZED } from "./snooze.ts";
import { syncAccount, syncFolder } from "./sync.ts";

/**
 * One long-lived IMAP connection per account sits in IDLE on the INBOX. The server announces changes
 * (EXISTS / EXPUNGE / FLAGS), we run the normal incremental sync, and sync publishes an event to the
 * browsers when something changed. That sync runs on this connection itself (ImapFlow leaves IDLE for the commands and goes
 * back to it afterwards): it is signed in already, whereas a pooled connection is closed after a minute without use, so a
 * push later would first have to connect and log in again. Connections reconnect with backoff and do a catch-up sync each
 * time they (re)establish.
 * Servers without IDLE are covered by the periodic background sync.
 *
 * IDLE hears one folder. New mail that filters put elsewhere is heard on extra connections, on the folders that got the most
 * mail lately (see "busy folders" below).
 */

interface Watcher { state: string; lastEvent?: string; stop: () => void }
const watchers = new Map<string, Watcher>();
type Log = { error: (...a: any[]) => void; info: (...a: any[]) => void };
type Box = { id: string; path: string };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function inboxFolder(accountId: string) {
  const { rows } = await pool.query("select id, path from folders where account_id = $1 and special_use = '\\Inbox'", [accountId]);
  return rows[0] as Box | undefined;
}

/** `folder`: the folder of an extra connection; without it, the account's Inbox. */
function watch(accountId: string, log: Log, folder?: Box): Watcher {
  let stopped = false;
  let client: ImapFlow | null = null;
  const w: Watcher = { state: "starting", stop() { stopped = true; client?.close(); } };

  // Coalesce bursts of events; if more arrive during a sync, run once more afterwards.
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false, again = false;
  const trigger = (folderId: string, why: string) => {
    w.lastEvent = `${why} @ ${new Date().toISOString()}`;
    clearTimeout(timer);
    timer = setTimeout(async () => {
      if (running) { again = true; return; }
      running = true;
      try { do { again = false; await syncFolder(folderId, client ?? undefined); } while (again); }
      catch (e) { log.error(e, "idle-triggered sync failed"); }
      finally { running = false; }
    }, 300);
  };

  (async () => {
    let backoff = 2_000;
    while (!stopped) {
      let c: ImapFlow | undefined;
      try {
        const cfg = await loadAccount(accountId);
        let box = folder ?? await inboxFolder(accountId);
        if (!box) { await syncAccount(accountId); box = await inboxFolder(accountId); }
        if (!box) throw new Error("INBOX not found");

        // the server is busy, refuses the sign-in or has been closing new connections: wait as the pool does (see reconnectDelay)
        const why = w.state.replace(/^error: |^waiting \(|\)$/g, "");
        for (let wait = reconnectDelay(cfg.imap); wait > 0 && !stopped; wait = reconnectDelay(cfg.imap)) { w.state = `waiting (${why})`; await sleep(Math.min(wait, 5_000)); }
        if (stopped) break;
        // autoIdleDelay: enter IDLE almost immediately (default is 15s of inactivity).
        // (an extra connection that is turned away is no reason for the account's own to wait: it goes without, below)
        c = client = imapClient(folder ? { ...cfg.imap, accountId: undefined } : cfg.imap, await guardedLookup(cfg.imap.host, "mail server", undefined, { kind: "imap", port: cfg.imap.port }), { autoIdleDelay: 1000 });
        c.on("error", () => {});
        const closed = new Promise<void>((res) => c!.once("close", () => res()));
        c.on("exists", () => trigger(box!.id, "exists"));
        c.on("expunge", () => trigger(box!.id, "expunge"));
        c.on("flags", () => trigger(box!.id, "flags"));
        try { await c.connect(); } catch (e) { if (folder && !stopped) giveUpExtras(accountId); throw e; }
        if (stopped) break;
        // Open WITHOUT a lock: ImapFlow never starts IDLE while a mailbox lock is held.
        await c.mailboxOpen(box.path, { readOnly: true });
        w.state = c.capabilities.has("IDLE") ? "idle" : "polling (server has no IDLE)";
        backoff = 2_000;
        trigger(box.id, "connected (catch-up)");
        await closed;
        w.state = "disconnected";
      } catch (e) {
        w.state = `error: ${describeImapError(e, "sign in")}`;
        log.error({ accountId, err: describeImapError(e, "sign in") }, folder ? "watching another folder failed" : "IDLE watcher error");
      } finally {
        // signed in but failed later (opening INBOX, say): close it, or every retry would leave one more connection open
        if (c?.usable || stopped) c?.close();
        if (client === c) client = null;
      }
      if (stopped) break;
      await sleep(folder ? Math.max(backoff, 60_000) : backoff);
      backoff = Math.min(backoff * 2, 60_000);
    }
    w.state = "stopped";
  })();
  return w;
}

/**
 * Busy folders. Besides the Inbox, the folders that got the most mail in the last two weeks are watched, each on a connection of
 * its own, so mail a filter files there also shows up at once. This service holds the connections of all its users, so there
 * are few, and they are the first to go:
 *  - at most WATCH_EXTRA per account (NCMAIL_WATCH_EXTRA, default 2, 0 switches it off); the account's setting can ask for fewer.
 *    With the pool's 6 and the Inbox's one that is 9 for a login, below the usual limit of 10 (Dovecot) or 15 (Gmail)
 *  - at most WATCH_EXTRA_PER_SERVER to one mail server for everyone together (NCMAIL_WATCH_EXTRA_PER_SERVER, default 100), for
 *    servers that also count connections by address
 *  - when a server turns one away, or says it is busy, the account does without them for some hours
 */
const count = (v: string | undefined, d: number) => (v !== undefined && v.trim() !== "" && Number(v) >= 0 ? Math.floor(Number(v)) : d);
const WATCH_EXTRA = () => Math.min(count(process.env.NCMAIL_WATCH_EXTRA, 2), 5);
const WATCH_EXTRA_PER_SERVER = () => count(process.env.NCMAIL_WATCH_EXTRA_PER_SERVER, 100);
const BUSY_DAYS = 14;
/** How often the folders are chosen again. */
const CHOOSE_MS = () => Number(process.env.NCMAIL_WATCH_CHOOSE_MS) || 10 * 60_000;
const WITHOUT_MS = 6 * 3600_000;
interface Extras { host: string; chosenAt: number; boxes: Map<string, { path: string; w: Watcher }> }
const extras = new Map<string, Extras>();
const without = new Map<string, number>(); // account -> until when it goes without extra connections
function endExtras(accountId: string) {
  for (const { w } of extras.get(accountId)?.boxes.values() ?? []) w.stop();
  extras.delete(accountId);
}
function giveUpExtras(accountId: string) { without.set(accountId, Date.now() + WITHOUT_MS); endExtras(accountId); }

/** Your own folders that got the most mail lately (those switched on for notifications first), `n` at most. */
async function busiest(accountId: string, n: number): Promise<Box[]> {
  if (n <= 0) return [];
  const { rows } = await pool.query(
    `select f.id, f.path from folders f join messages m on m.folder_id = f.id
      where f.account_id = $1 and f.selectable and f.namespace = 'personal' and f.unavailable_at is null and not ${SNOOZED}
        and coalesce(f.special_use, '') not in ('\\Inbox', '\\Sent', '\\Drafts', '\\Junk', '\\Trash', '\\All', '\\Flagged')
        and m.date > now() - make_interval(days => ${BUSY_DAYS})
      group by f.id order by coalesce(f.notify, false) desc, count(*) desc, f.id limit $2`, [accountId, n]);
  return rows.map((r) => ({ id: String(r.id), path: r.path as string }));
}

async function reconcileExtras(accountId: string, log: Log) {
  if (watchers.get(accountId)?.state !== "idle" || (without.get(accountId) ?? 0) > Date.now()) return endExtras(accountId);
  const cur = extras.get(accountId);
  if (cur && Date.now() - cur.chosenAt < CHOOSE_MS()) return;
  const { rows: [a] } = await pool.query("select lower(imap_host) as host, watch_extra from accounts where id = $1", [accountId]);
  if (!a) return endExtras(accountId);
  const elsewhere = [...extras].reduce((n, [id, x]) => n + (id !== accountId && x.host === a.host ? x.boxes.size : 0), 0);
  const want = await busiest(accountId, Math.min(a.watch_extra ?? Infinity, WATCH_EXTRA(), Math.max(0, WATCH_EXTRA_PER_SERVER() - elsewhere)));
  if (watchers.get(accountId)?.state !== "idle") return; // (went meanwhile)
  const x: Extras = { host: a.host, chosenAt: Date.now(), boxes: extras.get(accountId)?.boxes ?? new Map() };
  extras.set(accountId, x);
  for (const [id, b] of x.boxes) if (!want.some((f) => f.id === id && f.path === b.path)) { b.w.stop(); x.boxes.delete(id); }
  for (const f of want) if (!x.boxes.has(f.id)) x.boxes.set(f.id, { path: f.path, w: watch(accountId, log, f) });
}

/** Start watchers for new accounts, stop them for removed ones. */
export async function reconcileIdle(log: Log) {
  const { rows } = await pool.query("select id from accounts");
  const ids = new Set<string>(rows.map((r) => r.id));
  for (const id of ids) if (!watchers.has(id)) watchers.set(id, watch(id, log));
  for (const [id, w] of watchers) if (!ids.has(id)) { w.stop(); watchers.delete(id); endExtras(id); without.delete(id); }
  for (const id of ids) await reconcileExtras(id, log); // one at a time, so the limit per server holds
}

/** Drop and recreate one account's watcher (e.g. after its server settings or password changed). */
export function restartIdle(accountId: string, log: Log) {
  watchers.get(accountId)?.stop();
  watchers.delete(accountId);
  endExtras(accountId); without.delete(accountId);
  return reconcileIdle(log);
}

export function startIdle(log: Log) {
  whenBusy(giveUpExtras);
  let busy = false;
  const run = () => { if (busy) return Promise.resolve(); busy = true; return reconcileIdle(log).finally(() => { busy = false; }); };
  run().catch((e) => log.error(e, "idle reconcile failed"));
  setInterval(() => run().catch(() => {}), Number(process.env.NCMAIL_IDLE_TICK_MS) || 15_000).unref();
}

/** True while the account has a live IDLE connection. */
export const isIdleHealthy = (accountId: string) => watchers.get(accountId)?.state === "idle";

export const idleStatus = () => [...watchers].map(([accountId, w]) => ({ accountId, state: w.state, lastEvent: w.lastEvent }));

export async function watchRoutes(app: FastifyInstance) {
  /** `extra`: how many busy folders to watch (at most `max`); `mode`: "idle" when the server announces new mail; `folders`: those watched now. */
  const view = async (accountId: string, owner: string) => {
    const { rows: [a] } = await pool.query("select watch_extra from accounts where id = $1 and owner = $2", [accountId, owner]);
    if (!a) throw Object.assign(new Error("Account not found"), { statusCode: 404 });
    const state = watchers.get(accountId)?.state ?? "";
    return { extra: Math.min(a.watch_extra ?? WATCH_EXTRA(), WATCH_EXTRA()), max: WATCH_EXTRA(), mode: state === "idle" ? "idle" : state.startsWith("polling") ? "poll" : "",
      paused: (without.get(accountId) ?? 0) > Date.now(),
      folders: [...(extras.get(accountId)?.boxes.values() ?? [])].filter((b) => b.w.state === "idle").map((b) => b.path) };
  };
  app.get<{ Params: { id: string } }>("/api/accounts/:id/watch", async (req) => view(req.params.id, req.owner));
  app.put<{ Params: { id: string } }>("/api/accounts/:id/watch", async (req) => {
    const { extra } = z.object({ extra: z.number().int().min(0).max(5) }).parse(req.body);
    await view(req.params.id, req.owner);
    // asking for all there is follows the default, also when the administrator changes it
    await pool.query("update accounts set watch_extra = $2 where id = $1", [req.params.id, extra >= WATCH_EXTRA() && extra > 0 ? null : extra]);
    without.delete(req.params.id);
    const x = extras.get(req.params.id);
    if (x) x.chosenAt = 0; // chosen again now
    await reconcileExtras(req.params.id, app.log);
    return view(req.params.id, req.owner);
  });
}
