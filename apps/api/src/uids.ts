import type { ImapFlow } from "imapflow";
import { pool } from "./db.ts";
import { describeImapError } from "./imapError.ts";
import { forgetRefusal, isConnectionLost, lastRefusal } from "./mail.ts";
import { syncFolder } from "./sync.ts";

/**
 * Acting on messages by the UIDs the mirror holds: only while those UIDs still mean the same messages, and never reporting a
 * change the mail server refused.
 *  - a folder's UIDs count for as long as its UIDVALIDITY stays the same (RFC 9051 section 2.3.1.1). A folder that was restored,
 *    or deleted and made again, starts over: UID 7 is then another message. SELECT's answer says the current UIDVALIDITY, so
 *    comparing it costs nothing.
 *  - imapflow answers false when the server refuses: here that is an error with the server's reason
 */
export interface KeptFolder { id: string; path: string; uidvalidity: string | number | null }

/** A UIDVALIDITY as kept: 0 or nothing means the server gives none. */
export const validityOf = (v: unknown): string | null => { const s = String(v ?? ""); return /^[1-9]\d*$/.test(s) ? s : null; };

export class Renumbered extends Error {
  statusCode = 409;
  constructor(path: string) {
    super(`The folder “${path}” was renumbered on the mail server, so the messages NCMail knows there may now be others. Nothing was changed. The folder is being brought up to date; try again in a moment.`);
  }
}

const norm = (id: unknown) => String(id ?? "").trim().toLowerCase();
const SAMPLE = 50;
/**
 * For a server that gives no UIDVALIDITY: whether the open mailbox still has the mirror's messages under the same UIDs, told by
 * their Message-IDs. Looks at `uids`, or at up to 50 of the folder's spread evenly. UIDs that are gone prove nothing.
 */
export async function mirrorMatches(c: ImapFlow, folderId: string, uids?: number[]): Promise<boolean> {
  const { rows } = await pool.query(
    `select uid, message_id from (select uid, message_id, row_number() over (order by uid) as n, count(*) over () as total from messages
       where folder_id = $1 and uid > 0 and coalesce(message_id, '') <> '' and ($2::bigint[] is null or uid = any($2::bigint[]))) m
     where (n - 1) % greatest(ceil(total::numeric / ${SAMPLE}), 1) = 0`, [folderId, uids ?? null]);
  if (!rows.length) return true;
  const known = new Map(rows.map((r) => [Number(r.uid), norm(r.message_id)]));
  for await (const m of c.fetch([...known.keys()].join(","), { uid: true, envelope: true }, { uid: true })) {
    const id = norm(m.envelope?.messageId);
    if (id && known.has(m.uid) && known.get(m.uid) !== id) return false;
  }
  return true;
}

/** Whether the open mailbox's UIDs are still those kept for the folder. */
async function sameUids(c: ImapFlow, f: KeptFolder, uids: number[]): Promise<boolean> {
  const now = validityOf((c.mailbox as { uidValidity?: bigint } | false) && (c.mailbox as { uidValidity?: bigint }).uidValidity), kept = validityOf(f.uidvalidity);
  if (now && kept) return now === kept;
  return mirrorMatches(c, f.id, uids);
}

/** Opens a folder and runs `act` in it, unless its UIDs no longer mean the messages the mirror knows (Renumbered; nothing is done). */
export async function inKeptFolder<T>(c: ImapFlow, f: KeptFolder, uids: (number | string)[], act: () => Promise<T>): Promise<T> {
  const lock = await c.getMailboxLock(f.path);
  try {
    if (!(await sameUids(c, f, uids.map(Number)))) {
      setImmediate(() => syncFolder(String(f.id)).catch(() => {})); // (after this connection let go of the folder)
      throw new Renumbered(f.path);
    }
    return await act();
  } finally { lock.release(); }
}

/** The server said no to `what` ("move these messages"), with its reason. */
function refusal(c: ImapFlow, what: string): Error {
  const why = lastRefusal(c);
  if (why && isConnectionLost(why)) return why as Error;
  if (!why && !c.usable) return Object.assign(new Error("The connection to the mail server was lost"), { code: "EConnectionClosed" });
  return Object.assign(new Error(why ? describeImapError(why, what) : `The mail server did not ${what}.`), { statusCode: 502, expose: true, cause: why });
}
async function must<T>(c: ImapFlow, what: string, run: () => Promise<T>): Promise<Exclude<T, false | undefined>> {
  forgetRefusal(c);
  const r = await run();
  if (!r) throw refusal(c, what);
  return r as Exclude<T, false | undefined>;
}

/** Where moved or copied messages landed (COPYUID): empty when the server doesn't say. */
export interface Landed { uids: Map<number, number>; uidvalidity: string | null }
const landed = (r: { uidMap?: Map<number, number>; uidValidity?: bigint }): Landed => ({ uids: r.uidMap ?? new Map(), uidvalidity: validityOf(r.uidValidity) });

export const moveUids = async (c: ImapFlow, uids: string, dest: string): Promise<Landed> => landed(await must(c, "move this", () => c.messageMove(uids, dest, { uid: true })) as never);
export const copyUids = async (c: ImapFlow, uids: string, dest: string): Promise<Landed> => landed(await must(c, "copy this", () => c.messageCopy(uids, dest, { uid: true })) as never);
/** Deletes for good (see expungeOnlyThese in mail.ts for servers without UIDPLUS). */
export const deleteUids = async (c: ImapFlow, uids: string): Promise<void> => { await must(c, "delete this", () => c.messageDelete(uids, { uid: true })); };
/** Adds or removes flags. A flag the folder can't hold is left out without a word (imapflow does not send it); a refusal is an error. */
export async function storeFlags(c: ImapFlow, uids: string, op: "add" | "remove", flags: string[]): Promise<void> {
  forgetRefusal(c);
  const ok = op === "add" ? await c.messageFlagsAdd(uids, flags, { uid: true }) : await c.messageFlagsRemove(uids, flags, { uid: true });
  if (!ok && (lastRefusal(c) || !c.usable)) throw refusal(c, "mark this");
}
