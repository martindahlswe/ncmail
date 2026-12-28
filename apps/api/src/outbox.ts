import { isSealed, seal, unseal } from "./crypto.ts";
import type { FastifyInstance } from "fastify";
import { pool } from "./db.ts";
import type { PoolClient } from "pg";
import { loadAccount, type AccountConfig } from "./accounts.ts";
import { deliverParts, saveSentCopy, type Prepared } from "./send.ts";
import { MAYBE_SENT, SendError } from "./smtp.ts";
import { deleteDraft, draftNumbering } from "./drafts.ts";
import { publish } from "./events.ts";
import { rememberFollowUp, withDate } from "./followups.ts";

/**
 * Messages are queued for a few seconds before they are sent, which is what makes "Undo send" possible, and safe:
 * the finished message is stored in the database, so closing the tab (or restarting the server) cannot lose it or
 * stop it from being sent. Cancelling within the window simply removes it from the queue.
 *
 * A message that failed for a reason that may pass (a busy server, no network) stays in the queue and is tried again, for a
 * day; `retry` says so. One that was refused, or that may have been delivered, stops and waits for the user. A message in
 * parts (separately encrypted Bcc copies) keeps which of them went, so another try sends only the rest. Each delivery holds
 * its row with a claim of its own, so with several processes on one database a message is still sent once.
 */

type Log = { error: (...a: any[]) => void; info: (...a: any[]) => void };

/** Messages one person may have waiting (undo window and send later together). */
const MAX_QUEUED = () => Number(process.env.NCMAIL_OUTBOX_MAX) || 100;
/** Deliveries running at once. Each account has at most one, so a slow mail server only holds up its own account. */
const MAX_IN_FLIGHT = 8;
/** A row still 'sending' this long after its last sign of life was being sent by a process that stopped (one transaction takes at most about 3 minutes, smtp.ts). It is never sent again automatically. */
const STALE_SENDING = "5 minutes";

/** Queued messages wait encrypted, bound to their account (crypto.ts); ones queued before that are read as they are. */
export const sealOutgoing = (raw: Buffer, accountId: string) => seal("outbox", raw, accountId);
export const openOutgoing = (raw: Buffer, accountId: string) => (isSealed(raw) ? unseal("outbox", raw, accountId) : raw);

interface FollowUp { at: Date; messageId: string; to: string[] }
interface Queue { accountId: string; prepared: Prepared; subject: string; delaySeconds: number; sendAt?: Date; draftUid?: number;
  /** "Remind me if no reply": remembered once the message has gone (followups.ts) */
  followUp?: FollowUp }

/** The numbering a draft's UID belongs to (uids.ts), so that no other message is removed for it later. */
const numberingOf = (accountId: string, draftUid?: number) => (draftUid ? draftNumbering(accountId, draftUid).catch(() => null) : Promise.resolve(null));

/** Adds a message to the queue; `held`: as one being sent right now by the caller (nobody else takes it), whose first part may have gone. */
async function insertRow(db: Pick<PoolClient, "query">, o: Queue, draftValidity: string | null, held?: { mainSent: boolean }) {
  const { rows: [r] } = await db.query(
    `insert into outbox (account_id, from_addr, to_addrs, subject, raw, send_at, draft_uid, copies, follow_up_at, message_id, follow_up_to, status, main_sent, claim, claimed_at, draft_uidvalidity)
     values ($1, $2, $3, $4, $5, coalesce($8::timestamptz, now() + make_interval(secs => $6)), $7, $9, $10, $11, $12,
       case when $13 then 'sending' else 'pending' end, $14, case when $13 then gen_random_uuid() end, case when $13 then now() end, $15) returning *`,
    [o.accountId, o.prepared.envelopeFrom, o.prepared.envelopeTo, o.subject, sealOutgoing(o.prepared.raw, o.accountId), o.delaySeconds, o.draftUid ?? null, o.sendAt ?? null,
     o.prepared.copies?.length ? JSON.stringify(o.prepared.copies.map((c) => ({ to: c.to, raw: sealOutgoing(c.raw, o.accountId).toString("base64") }))) : null,
     o.followUp?.at ?? null, o.followUp?.messageId || null, o.followUp ? JSON.stringify(o.followUp.to) : null, !!held, !!held?.mainSent, draftValidity]);
  return r;
}

export async function queueOutbox(o: Queue) {
  const draftValidity = await numberingOf(o.accountId, o.draftUid);
  const client = await pool.connect();
  try {
    await client.query("begin");
    const { rows: [acc] } = await client.query("select owner from accounts where id = $1", [o.accountId]);
    const owner = acc?.owner ?? "";
    // one person's sends are counted one at a time, so parallel requests cannot pass the limit together
    await client.query("select pg_advisory_xact_lock(hashtext('outbox:' || $1))", [owner]);
    const { rows: [q] } = await client.query(
      "select count(*)::int as n from outbox o join accounts a on a.id = o.account_id where a.owner = $1 and o.status in ('pending','sending')", [owner]);
    if (q.n >= MAX_QUEUED()) throw Object.assign(new Error(`At most ${MAX_QUEUED()} messages can wait to be sent. Wait for some to go out, or cancel some first.`), { statusCode: 429 });
    const r = await insertRow(client, o, draftValidity);
    await client.query("commit");
    return { id: String(r.id), sendAt: r.send_at.toISOString() };
  } catch (e) {
    await client.query("rollback").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

const inFlight = new Set<string>(); // accounts with a delivery running in this process

/** The waits between tries of a message that failed for a reason that may pass; after these, half an hour each time. */
const RETRY_MINUTES = [1, 2, 5, 10, 30];
/** How long a message is tried again before it is given up. */
const RETRY_FOR_MS = 24 * 3_600_000;
/** How soon a message waiting for the network looks again (not counted as a try). */
const OFFLINE_LOOK_MS = 30_000;
/** When to try again after `attempts` failed tries (the one just now included) that began failing at `since`; null: long enough. */
export function nextTry(attempts: number, since: number, now: number): number | null {
  const at = now + (RETRY_MINUTES[attempts - 1] ?? RETRY_MINUTES.at(-1)!) * 60_000;
  return at - since <= RETRY_FOR_MS ? at : null;
}

const PARTLY = "It went to some of the recipients, but not all.";
/** This delivery is no longer ours: the message was given up as interrupted, and may be sent by someone else by now. */
class Superseded extends Error {}

/** A try that failed: waits again (for the network, or until the next try), or stops with the reason. `partly`: some recipients have it. */
async function failedTry(r: { id: unknown; claim: string; attempts: number; failing_since: Date | null }, e: unknown, partly: boolean, unnoted = false) {
  let failure = e instanceof SendError ? e.failure : "temporary";
  let msg = e instanceof SendError ? e.message : "The message could not be sent because of a problem on the server.";
  // a part went but that could not be written down: another try would send it again, so there is none by itself
  if (unnoted && failure !== "maybe") { failure = "maybe"; msg = `${msg} Part of it had already gone, so it is not tried again by itself. ${MAYBE_SENT}`; }
  else if (partly) msg = `${msg} ${PARTLY} Trying again sends it only to the rest.`;
  const now = Date.now(), since = r.failing_since?.getTime() ?? now;
  const set = (sql: string, ...v: unknown[]) => pool.query(`update outbox set ${sql}, error = $3 where id = $1 and claim = $2 and status = 'sending'`, [r.id, r.claim, ...v]);
  if (failure === "offline") return set("status = 'pending', retry = 'offline', send_at = $4, claimed_at = null", msg, new Date(now + OFFLINE_LOOK_MS));
  if (failure === "temporary") {
    const at = nextTry(r.attempts + 1, since, now);
    if (at !== null) return set("status = 'pending', retry = 'later', send_at = $4, attempts = $5, failing_since = $6, claimed_at = null", msg, new Date(at), r.attempts + 1, new Date(since));
    return set("status = 'failed', retry = null, attempts = $4", `NCMail tried for a day and gave up. The last try failed: ${msg}`, r.attempts + 1);
  }
  return set("status = 'failed', retry = null", msg);
}

/**
 * Once a message has gone to everyone: its reminder, the copy in Sent, and its draft, which goes only when there is a copy
 * (else the draft stays as one). Nothing here can make the send a failure; what went wrong with the copy is told instead.
 */
async function afterSent(cfg: AccountConfig, o: { from: string; raw: Buffer; subject: string; draftUid?: number | null; draftValidity?: string | null; followUp?: FollowUp }, log: Log) {
  if (o.followUp) await rememberFollowUp({ accountId: cfg.id, messageId: o.followUp.messageId, subject: o.subject, to: o.followUp.to, sentAt: new Date(), due: o.followUp.at }, { warn: (x, m) => log.error(x, m) });
  const note = await saveSentCopy(cfg, o.from, o.raw);
  if (note) log.error({ accountId: cfg.id, reason: note.reason, savedInSent: note.saved, err: note.error }, "a sent message's copy was not saved where it belongs");
  const keepDraft = !!note && !note.saved;
  if (o.draftUid && !keepDraft) await deleteDraft(cfg.id, o.draftUid, o.draftValidity).catch((e) => log.error(e, "could not remove sent draft"));
  if (note) publish({ type: "sentCopy", accountId: cfg.id, ...note, draftKept: keepDraft && !!o.draftUid });
}

async function deliverRow(r: any, log: Log) {
  let partly: boolean = r.main_sent, unnoted = false;
  try {
    const cfg = await loadAccount(r.account_id);
    let p: Prepared;
    try {
      // the Date says when it goes (send later, a try after a failure), not when it was written
      const now = new Date(), open = (b: Buffer) => withDate(openOutgoing(b, r.account_id), now);
      p = { raw: open(r.raw), envelopeFrom: r.from_addr, envelopeTo: r.to_addrs, copies: (r.copies ?? []).map((c: { to: string; raw: string }) => ({ to: c.to, raw: open(Buffer.from(c.raw, "base64")) })) };
    } catch { throw new SendError("The waiting message could not be read.", "permanent"); }
    await deliverParts(cfg, p, {
      mainSent: r.main_sent,
      before: async () => { // still ours, and still being sent (see STALE_SENDING)
        if (!(await pool.query("update outbox set claimed_at = now() where id = $1 and claim = $2 and status = 'sending'", [r.id, r.claim])).rowCount) throw new Superseded();
      },
      went: async (part) => {
        partly = true;
        // what went is kept whatever became of the row, so that no later try sends it again
        try {
          if ("main" in part) await pool.query("update outbox set main_sent = true where id = $1", [r.id]);
          else await pool.query("update outbox set copies = (select jsonb_agg(c) from jsonb_array_elements(copies) c where c->>'to' <> $2) where id = $1 and copies is not null", [r.id, part.copyTo]);
        } catch (e: any) { unnoted = true; log.error({ err: e?.message, id: r.id }, "could not keep which part of a queued message went"); }
      },
    });
    await pool.query("update outbox set status = 'sent', raw = null, copies = null, error = null, retry = null where id = $1", [r.id])
      .catch((e) => log.error({ err: e?.message, id: r.id }, "could not mark a queued message as sent"));
    await afterSent(cfg, { from: r.from_addr, raw: p.raw, subject: r.subject, draftUid: r.draft_uid, draftValidity: r.draft_uidvalidity,
      followUp: r.follow_up_at && r.message_id ? { at: r.follow_up_at, messageId: r.message_id, to: r.follow_up_to ?? [] } : undefined }, log);
  } catch (e: any) {
    if (!(e instanceof Superseded)) {
      log.error({ err: e?.message, id: r.id }, "queued message could not be sent");
      await failedTry(r, e, partly, unnoted).catch((e2) => log.error(e2, "could not mark queued message as failed"));
    }
  } finally {
    inFlight.delete(r.account_id);
    publish({ type: "outbox", accountId: r.account_id });
  }
}

/**
 * Sends right away (undo send switched off). Resolves once it went to everyone, or with the outbox entry that holds what is
 * left when only a part went (Bcc copies of encrypted mail go one by one), so nobody is led to send the whole again. Throws
 * when nothing went, or nobody can tell, in words that say which.
 */
export async function sendNow(cfg: AccountConfig, o: { prepared: Prepared; subject: string; draftUid?: number; followUp?: FollowUp }, log: Log): Promise<{ outboxId?: string }> {
  const p = o.prepared, left = [...(p.copies ?? [])];
  let mainSent = false, partly = false;
  try {
    await deliverParts(cfg, p, { went: async (part) => {
      partly = true;
      if ("main" in part) mainSent = true; else left.splice(left.findIndex((c) => c.to === part.copyTo), 1);
    } });
  } catch (e) {
    log.error({ err: (e as Error)?.message, accountId: cfg.id }, "message could not be sent");
    if (partly) {
      const id = await keepRest(cfg.id, { ...o, prepared: { ...p, copies: left } }, mainSent, e).catch((e2) => { log.error(e2, "could not keep the rest of a message"); return null; });
      if (id) return { outboxId: id };
    }
    if (!(e instanceof SendError) || e.failure === "maybe") throw e;
    throw new SendError(`${e.message} ${partly ? `${PARTLY} Check Sent before sending it again.` : "The message was not sent."}`, e.failure);
  }
  await afterSent(cfg, { from: p.envelopeFrom, raw: p.raw, subject: o.subject, draftUid: o.draftUid, followUp: o.followUp }, log);
  return {};
}

/** Puts what is left of a message in the outbox, as a try that failed with `e`. */
async function keepRest(accountId: string, o: { prepared: Prepared; subject: string; draftUid?: number; followUp?: FollowUp }, mainSent: boolean, e: unknown): Promise<string> {
  const r = await insertRow(pool, { ...o, accountId, delaySeconds: 0 }, await numberingOf(accountId, o.draftUid), { mainSent });
  await failedTry(r, e, true);
  publish({ type: "outbox", accountId });
  return String(r.id);
}

async function processDue(log: Log) {
  await pool.query(
    `update outbox set status = 'failed', retry = null, error = $1 where status = 'sending' and (claimed_at is null or claimed_at < now() - interval '${STALE_SENDING}')`,
    [`Sending was interrupted. ${MAYBE_SENT}`]);
  const free = MAX_IN_FLIGHT - inFlight.size;
  if (free > 0) {
    // the oldest due message of each account that is not already sending one, oldest first
    const { rows } = await pool.query(
      `update outbox set status = 'sending', claimed_at = now(), claim = gen_random_uuid() where id in (
         select id from outbox where status = 'pending' and id in (
           select distinct on (account_id) id from outbox o
           where status = 'pending' and send_at <= now() and not (account_id = any($1::uuid[]))
             and not exists (select 1 from outbox s where s.account_id = o.account_id and s.status = 'sending')
           order by account_id, send_at, id)
         order by send_at limit $2 for update skip locked)
       returning *`, [[...inFlight], free]);
    for (const r of rows) { inFlight.add(r.account_id); void deliverRow(r, log); } // not awaited: deliveries run side by side
  }
  await pool.query("delete from outbox where status in ('sent','cancelled') and created_at < now() - interval '1 hour'");
}

export function startOutbox(log: Log) {
  let busy = false;
  const tick = async () => { if (busy) return; busy = true; try { await processDue(log); } catch (e) { log.error(e, "outbox failed"); } finally { busy = false; } };
  tick(); // anything that came due while the server was down
  setInterval(tick, 1000).unref();
}

export async function outboxRoutes(app: FastifyInstance) {
  // What is waiting, or failed (so a failure is never silent).
  app.get("/api/outbox", async (req) => {
    const { rows } = await pool.query(
      `select o.id, o.account_id, o.subject, o.to_addrs, o.send_at, o.status, o.error, o.retry, o.attempts,
         (o.retry is null and o.send_at - o.created_at > interval '2 minutes') as scheduled
       from outbox o join accounts a on a.id = o.account_id where a.owner = $1 and o.status in ('pending','sending','failed') order by o.send_at, o.id`, [req.owner]);
    return rows.map((r) => ({ id: String(r.id), accountId: r.account_id, subject: r.subject, to: r.to_addrs, sendAt: r.send_at.toISOString(), status: r.status, error: r.error, scheduled: r.scheduled,
      // failed before and waiting: "later" (tried again at sendAt) or "offline" (once the network is back)
      retry: r.retry, attempts: r.attempts }));
  });

  // Undo send: only works while it is still waiting.
  app.post<{ Params: { id: string } }>("/api/outbox/:id/cancel", async (req) => {
    const { rowCount } = await pool.query("update outbox o set status = 'cancelled', raw = null, copies = null from accounts a where o.id = $1 and o.status = 'pending' and a.id = o.account_id and a.owner = $2", [req.params.id, req.owner]);
    if (!rowCount) throw Object.assign(new Error("It has already been sent"), { statusCode: 409 });
    return { cancelled: true };
  });

  // Send a waiting message right now (skip the remaining delay, or the wait before the next try); a failed one is tried again.
  app.post<{ Params: { id: string } }>("/api/outbox/:id/send-now", async (req) => {
    const { rowCount } = await pool.query(
      `update outbox o set send_at = now(), status = 'pending',
         retry = case when o.status = 'failed' then null else o.retry end, error = case when o.status = 'failed' then null else o.error end,
         attempts = case when o.status = 'failed' then 0 else o.attempts end, failing_since = case when o.status = 'failed' then null else o.failing_since end
       from accounts a where o.id = $1 and (o.status = 'pending' or (o.status = 'failed' and o.raw is not null)) and a.id = o.account_id and a.owner = $2`, [req.params.id, req.owner]);
    if (!rowCount) throw Object.assign(new Error("It is being sent already, or it can no longer be sent."), { statusCode: 409 });
    return { ok: true };
  });

  app.delete<{ Params: { id: string } }>("/api/outbox/:id", async (req, reply) => {
    await pool.query("delete from outbox o using accounts a where o.id = $1 and o.status = 'failed' and a.id = o.account_id and a.owner = $2", [req.params.id, req.owner]);
    reply.code(204);
  });
}
