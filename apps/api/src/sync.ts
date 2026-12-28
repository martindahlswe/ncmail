import type { ImapFlow } from "imapflow";
import { bgPool as pool, retryOnDeadlock } from "./db.ts"; // background work: not bound by the request statement_timeout
import { loadAccount } from "./accounts.ts";
import { isConnectionLost, personalNamespace, reconnectDelay, withDeadline, withImap, withImapRetry } from "./mail.ts";
import { mirrorMatches, validityOf } from "./uids.ts";
import { describeImapError } from "./imapError.ts";
import { publish } from "./events.ts";
import { assignThreads } from "./threads.ts";
import { muteNewMail } from "./mute.ts";
import { backfillCategories, forgiveKnown, screenNewMail, settle } from "./screener.ts";
import { classify, offersUnsubscribe, signalsOf, CATEGORY_HEADERS } from "./category.ts";
import { followUpsAfterNewMail } from "./followups.ts";
import { forgetIndexCounts, kickIndexer } from "./bodyindex.ts";
import { prefetchRecentBodies } from "./bodies.ts";
import { recordContacts } from "./contacts.ts";
import { queueInvites } from "./calendar/auto.ts";
import { domainOf, headerValues, isUnverified, newestSeen, seenOf, senderVerdict } from "./phishing.ts";
import { learnServerName, TRUST_COLS, trustFrom } from "./authserv.ts";
import { shownName, shownSubject } from "./shown.ts";
import { mayHoldInvite } from "./calendar/parts.ts";
import { QUARANTINE_RIGHTS, QUARANTINE_SQL, droppedOn, isNoPerm, isQuarantined, lacksRead, myRights, namespaceOf, noteDrop, supportsAcl } from "./acl.ts";

/**
 * IMAP -> Postgres mirror.
 *  - folder list + counts on every account sync
 *  - per folder: new UIDs (newest first, in chunks), flag changes (CHANGEDSINCE when the server
 *    supports CONDSTORE, otherwise a full flags pass), and deletions (count mismatch -> UID diff)
 *  - UIDVALIDITY change drops the folder's local copy
 */

/**
 * Never run two syncs of the same thing at once. A request that arrives while one is running is not dropped: the
 * running one cannot have seen what changed after it started, so it runs once more, and the caller's promise resolves
 * only after that final run (so "sync, then read" is always at least as fresh as the request).
 */
const running = new Map<string, { again: boolean; done: Promise<void> }>();
export const isSyncing = (key: string) => running.has(key);
function once(key: string, fn: () => Promise<void>): Promise<void> {
  const existing = running.get(key);
  if (existing) { existing.again = true; return existing.done; }
  const entry = { again: false, done: undefined as unknown as Promise<void> };
  entry.done = (async () => {
    try { do { entry.again = false; await fn(); } while (entry.again); }
    finally { running.delete(key); }
  })();
  running.set(key, entry);
  return entry.done;
}

/**
 * Big imports (thousands of new messages) are the only expensive thing the sync does. They take turns: at most
 * NCMAIL_MAX_HEAVY_SYNCS run at once, the rest wait their turn (and the folder says so), so fifty people connecting
 * at the same time do not hit the database and the mail server together.
 * Turns are fair between owners: while someone else waits, one owner holds at most one slot (a person adding five big
 * accounts does not make everybody else wait for all five). With nobody else waiting, one owner may use every slot.
 */
export class Gate {
  private held = new Map<string, number>(); // slots per owner
  private queue: { owner: string; go: () => void }[] = [];
  constructor(private max: () => number) {}
  peak = 0;
  get waiting() { return this.queue.length; }
  get running() { let n = 0; for (const v of this.held.values()) n += v; return n; }
  private take(owner: string) { this.held.set(owner, (this.held.get(owner) ?? 0) + 1); this.peak = Math.max(this.peak, this.running); }
  async acquire(owner = "") {
    const othersWaiting = this.queue.some((w) => w.owner !== owner);
    if (this.running < this.max() && (!othersWaiting || !this.held.get(owner))) { this.take(owner); return; }
    await new Promise<void>((go) => this.queue.push({ owner, go }));
  }
  release(owner = "") {
    const n = (this.held.get(owner) ?? 1) - 1;
    if (n > 0) this.held.set(owner, n); else this.held.delete(owner);
    // Hand free slots on: first to the longest-waiting owner who holds none, otherwise to whoever waited longest.
    while (this.queue.length && this.running < this.max()) {
      const i = Math.max(0, this.queue.findIndex((w) => !this.held.get(w.owner)));
      const [next] = this.queue.splice(i, 1);
      this.take(next!.owner);
      next!.go();
    }
  }
}
export const heavyGate = new Gate(() => Math.max(1, Number(process.env.NCMAIL_MAX_HEAVY_SYNCS) || 2));
const HEAVY_ROWS = Number(process.env.NCMAIL_HEAVY_ROWS) || 1000;
const queuedFolders = new Set<string>();
export const isQueued = (folderId: string) => queuedFolders.has(folderId);
/**
 * How long one big import may hold a shared slot. A server that trickles its answer (a line now and then) never trips the
 * connection's inactivity timeout, so without this it could hold the slots everyone shares for good. Past the deadline the
 * connection is closed and the slot freed; what was imported stays, and the next sync goes on from there.
 */
const HEAVY_DEADLINE_MS = () => Number(process.env.NCMAIL_HEAVY_DEADLINE_MS) || 10 * 60_000;
async function heavy<T>(folderId: string, accountId: string, client: ImapFlow, fn: () => Promise<T>): Promise<T> {
  queuedFolders.add(folderId);
  const owner = await pool.query("select owner from accounts where id = $1", [accountId]).then((r) => String(r.rows[0]?.owner ?? ""), () => "");
  try { await heavyGate.acquire(owner); } finally { queuedFolders.delete(folderId); }
  try { return await withDeadline(client, HEAVY_DEADLINE_MS(), fn, "Importing this folder took too long; it continues with the next sync"); } finally { heavyGate.release(owner); }
}

/** How far back the first sync of a folder goes. */
const DEFAULT_MONTHS = () => { const n = Number(process.env.NCMAIL_INITIAL_SYNC_MONTHS); return Number.isFinite(n) && process.env.NCMAIL_INITIAL_SYNC_MONTHS !== undefined && process.env.NCMAIL_INITIAL_SYNC_MONTHS !== "" ? n : 24; };
export const defaultSyncMonths = DEFAULT_MONTHS;
async function monthsFor(accountId: string): Promise<number> {
  const { rows: [a] } = await pool.query("select sync_months from accounts where id = $1", [accountId]);
  return a?.sync_months ?? DEFAULT_MONTHS();
}

const clean = (s: unknown) => String(s ?? "").replace(/\u0000/g, "");

/** Cut a string to at most `max` UTF-8 bytes, on a character boundary. */
export function capBytes(s: string, max: number): string {
  if (Buffer.byteLength(s) <= max) return s;
  let out = "", n = 0;
  for (const ch of s) { n += Buffer.byteLength(ch); if (n > max) break; out += ch; }
  return out;
}
// Indexed header values must stay well below Postgres' btree entry limit (about 2.7 kB, and lower() can grow a value).
const MAX_HEADER_BYTES = 1500;
export const headerText = (s: unknown) => capBytes(clean(s), MAX_HEADER_BYTES);
const header = headerText;
/** Message-ID-like tokens longer than this are not real ids; they are left out of threading. */
export const MAX_MSGID_BYTES = 500;
const MAX_REFS = 100;
const msgId = (s: unknown) => { const v = clean(s); return v && Buffer.byteLength(v) <= MAX_MSGID_BYTES ? v : null; };

interface FolderRow {
  uidnext?: string | null;
  window_start?: Date | null;
  unsynced_older?: number;
  id: string;
  account_id?: string;
  special_use?: string | null;
  /** new mail here notifies (notifyRules.ts); null: only in an Inbox */
  notify?: boolean | null;
  path: string;
  uidvalidity: string | null;
  highestmodseq: string | null;
}

function hasAttachment(node: any): boolean {
  if (!node) return false;
  if (node.disposition === "attachment") return true;
  return (node.childNodes ?? []).some(hasAttachment);
}

/** A part that may hold a calendar invitation (calendar/parts.ts: iCalendar, vCalendar 1.0, Outlook's winmail.dat). */
function hasInvite(node: any): boolean {
  if (!node) return false;
  const name = String(node.dispositionParameters?.filename ?? node.parameters?.name ?? "");
  if (mayHoldInvite(node.type ?? "", name)) return true;
  return (node.childNodes ?? []).some(hasInvite);
}

/** The header fields fetched with each message (besides the envelope): threading, the receiving server's sender checks, and its kind (category.ts). */
const ROW_HEADERS = ["references", "from", "authentication-results", ...CATEGORY_HEADERS];

export function toRow(m: any) {
  const env = m.envelope ?? {};
  const from = env.from?.[0] ?? {};
  const date = env.date instanceof Date && !isNaN(+env.date) ? env.date : m.internalDate;
  const block = m.headers ? m.headers.toString() : "";
  const refs: string[] = headerValues(block, "references").join(" ").match(/<[^>]+>/g) ?? [];
  const addr = (l?: any[]) => (l ?? []).map((a) => ({ name: shownName(clean(a.name)), address: shownName(clean(a.address)) }));
  const signals = signalsOf(block);
  return {
    uid: m.uid,
    message_id: msgId(env.messageId),
    in_reply_to: msgId(env.inReplyTo),
    refs: refs.map(msgId).filter((r): r is string => !!r).slice(-MAX_REFS),
    subject: header(shownSubject(clean(env.subject))),
    from_name: header(shownName(clean(from.name))),
    from_addr: header(shownName(clean(from.address))),
    to_addrs: addr(env.to),
    cc_addrs: addr(env.cc),
    date: (date ?? new Date()).toISOString(),
    flags: [...(m.flags ?? [])].map(clean),
    size: m.size ?? 0,
    has_attachments: hasAttachment(m.bodyStructure),
    invite: hasInvite(m.bodyStructure),
    // the receiving server's checks of the sender, and how many senders it names (judgeSenders turns them into `unverified`)
    auth_results: headerValues(block, "authentication-results").slice(0, 20),
    from_count: Math.max((env.from ?? []).length, headerValues(block, "from").length),
    unverified: false,
    // the split inbox's kind (screener.ts), and whether List-Unsubscribe offers a way out
    category: classify(clean(from.address), signals),
    can_unsubscribe: offersUnsubscribe(signals.listUnsubscribe),
    /** when the server received it (not stored: screener.ts tells new mail from a refused sender by it) */
    received: m.internalDate instanceof Date && !isNaN(+m.internalDate) ? m.internalDate.toISOString() : null,
    search_text: capBytes([header(shownSubject(clean(env.subject))), header(shownName(clean(from.name))), header(shownName(clean(from.address))), // subject and sender first: from: and subject: search filter on this column
      ...addr(env.to).flatMap((a) => [a.name, a.address]), ...addr(env.cc).flatMap((a) => [a.name, a.address])]
      .filter(Boolean).join(" ").toLowerCase(), 16_000),
  };
}

/**
 * Refresh planner statistics. After a bulk load the table has none, and until autovacuum's analyzer catches up
 * (about a minute) Postgres picks poor plans: the conversation list took ~400 ms instead of ~3 ms.
 */
let analyzing: Promise<void> | null = null;
const analyzeTables = () => (analyzing ??= pool.query("analyze messages, thread_keys").then(() => {}).catch(() => {}).finally(() => { analyzing = null; }));

type Row = ReturnType<typeof toRow>;
/** A row reduced to what cannot fail to store, for a message whose headers the database refused. */
const minimalRow = (r: Row): Row => ({ ...r, message_id: null, in_reply_to: null, refs: [], subject: capBytes(r.subject, 200), from_name: "", from_addr: capBytes(r.from_addr, 200), to_addrs: [], cc_addrs: [], search_text: capBytes(r.search_text, 200) + " " + capBytes(r.from_addr, 200).toLowerCase() });
/** Errors caused by the values themselves (data exception, program limit exceeded), not by the connection or a conflict. */
const isDataError = (e: any) => typeof e?.code === "string" && (e.code.startsWith("22") || e.code.startsWith("54"));

/**
 * Store a chunk in one statement. If the database refuses the values, store the rows one by one, so a single message
 * with unstorable headers is kept in reduced form (or, failing that, skipped) instead of blocking the folder's sync.
 */
async function storeRows(folderId: string, rows: Row[]): Promise<{ id: string; thread_id: string | null; uid: string; inserted: boolean }[]> {
  try { return await storeChunk(folderId, rows); }
  catch (e) { if (!isDataError(e) || rows.length === 1) throw e; }
  const out = [];
  for (const r of rows) {
    try { out.push(...await storeChunk(folderId, [r])); continue; } catch (e) { if (!isDataError(e)) throw e; }
    try { out.push(...await storeChunk(folderId, [minimalRow(r)])); }
    catch (e) { if (!isDataError(e)) throw e; console.warn(`sync: skipped message uid ${r.uid} in folder ${folderId}: ${(e as Error).message}`); }
  }
  return out;
}

/**
 * Sets each row's `unverified` (phishing.ts: isUnverified) from the account's facts: whose results are believed
 * (authserv.ts; the names Inbox mail came under are noted here), its own domains, whether its server has confirmed a sender
 * before (noted here the first time one of these rows is confirmed), and whether the folder is your own Sent or Drafts.
 */
async function judgeSenders(folderId: string, accountId: string, rows: Row[]) {
  const { rows: [a] } = await pool.query(
    `select ${TRUST_COLS}, a.senders_checked, f.special_use, array(select lower(i.email) from identities i where i.account_id = a.id) || lower(a.email) as emails
     from accounts a join folders f on f.account_id = a.id where a.id = $1 and f.id = $2`, [accountId, folderId]);
  if (!a) return;
  const ownFolder = a.special_use === "\\Sent" || a.special_use === "\\Drafts";
  const ownDomains = new Set<string>((a.emails as string[]).map(domainOf));
  if (a.special_use === "\\Inbox") {
    a.authserv_seen = newestSeen(a.authserv_seen ?? [], rows.map((r) => seenOf(Date.parse(r.received ?? r.date), r.auth_results, r.from_addr, ownDomains)));
    await pool.query("update accounts set authserv_seen = $2 where id = $1", [accountId, JSON.stringify(a.authserv_seen)]);
  }
  const trust = trustFrom(a), known = trust.names.length > 0 || trust.hostSeen;
  const verdicts = rows.map((r) => senderVerdict(r.auth_results, r.from_addr, r.from_count, trust));
  let checked: boolean = a.senders_checked;
  if (!checked && !ownFolder && verdicts.some((v) => v.confirmed)) {
    checked = true;
    await pool.query("update accounts set senders_checked = true where id = $1 and not senders_checked", [accountId]);
  }
  // (while the server's name isn't known, missing results are no reason to doubt anyone; a failed check is)
  rows.forEach((r, i) => { r.unverified = isUnverified(verdicts[i]!, r.from_addr, { ownFolder, checked: checked && (known || verdicts[i]!.present), ownDomains }); });
}

async function insertRows(folderId: string, accountId: string, rows: Row[], inSent = false): Promise<number> {
  if (!rows.length) return 0;
  await judgeSenders(folderId, accountId, rows).catch((e) => console.warn(`sync: sender checks failed for folder ${folderId}: ${e?.message ?? e}`));
  const inserted = await storeRows(folderId, rows);
  const unthreaded = inserted.filter((r) => r.thread_id == null).map((r) => String(r.id));
  // threading problems must not stop the sync; unthreaded rows are picked up again at the next start (backfillThreads)
  await assignThreads(accountId, unthreaded).catch((e) => console.warn(`sync: threading failed for account ${accountId}: ${e?.message ?? e}`));
  const fresh = new Set(inserted.filter((r) => r.inserted).map((r) => Number(r.uid)));
  // your own mail, and replies in your conversations, are from a person whatever their headers say (screener.ts)
  await settle(accountId, inserted.filter((r) => r.inserted).map((r) => String(r.id))).catch((e) => console.warn(`sync: kinds of mail: ${e?.message ?? e}`));
  if (fresh.size) forgetIndexCounts(accountId); // the body index has more to do
  const invites = rows.filter((r) => r.invite && fresh.has(Number(r.uid))).map((r) => Number(r.uid));
  if (invites.length) queueInvites(accountId, folderId, invites, console);
  // suggestions come from your own folders only: someone else's shared folder would leave its senders behind after the share ends
  if (fresh.size && (await pool.query("select 1 from folders where id = $1 and namespace = 'personal'", [folderId])).rowCount)
    await recordContacts(accountId, inSent, rows.filter((r) => fresh.has(Number(r.uid)))).catch(() => {});
  return rows.length;
}

async function storeChunk(folderId: string, rows: Row[]) {
  const { rows: inserted } = await pool.query(
    `insert into messages (folder_id, uid, message_id, in_reply_to, refs, subject, from_name, from_addr,
                           to_addrs, cc_addrs, date, flags, size, has_attachments, search_text, unverified, category, can_unsubscribe)
     select $1, t.uid, t.message_id, t.in_reply_to, array(select jsonb_array_elements_text(t.refs)),
            t.subject, t.from_name, t.from_addr, t.to_addrs, t.cc_addrs, t.date,
            array(select jsonb_array_elements_text(t.flags)), t.size, t.has_attachments, t.search_text, coalesce(t.unverified, false),
            t.category, coalesce(t.can_unsubscribe, false)
     from jsonb_to_recordset($2::jsonb) as t(uid bigint, message_id text, in_reply_to text, refs jsonb,
            subject text, from_name text, from_addr text, to_addrs jsonb, cc_addrs jsonb, date timestamptz,
            flags jsonb, size int, has_attachments boolean, search_text text, unverified boolean, category text, can_unsubscribe boolean)
     on conflict (folder_id, uid) do update set flags = excluded.flags
     returning id, thread_id, uid, (xmax = 0) as inserted`,
    [folderId, JSON.stringify(rows.map(({ auth_results: _a, from_count: _c, ...r }) => r))],
  );
  return inserted;
}

async function recordArrivals(folderId: string, afterUid: number) {
  await pool.query(
    `insert into new_mail (message_id, owner)
     select m.id, a.owner from messages m join folders f on f.id = m.folder_id join accounts a on a.id = f.account_id
       left join user_prefs p on p.owner = a.owner
      where m.folder_id = $1 and m.uid > $2 and not ('\\Seen' = any(m.flags)) and m.date > now() - interval '3 days'
        and a.owner <> '' and coalesce(p.notify_new_mail, true)
     on conflict do nothing`, [folderId, afterUid]); // only for Nextcloud users: single-user mode has no Nextcloud to notify
}

/** Write flags the server reported; returns how many messages really changed (a full flags pass reports every message). */
async function updateFlags(folderId: string, rows: { uid: number; flags: string[] }[]): Promise<number> {
  if (!rows.length) return 0;
  const { rowCount } = await pool.query(
    `update messages m set flags = array(select jsonb_array_elements_text(t.flags))
     from jsonb_to_recordset($2::jsonb) as t(uid bigint, flags jsonb)
     where m.folder_id = $1 and m.uid = t.uid and m.flags is distinct from array(select jsonb_array_elements_text(t.flags))
     `,
    [folderId, JSON.stringify(rows)],
  );
  return rowCount ?? 0;
}

const CHUNK = 500;
const EARLY_ANALYZE = 2000;      // analyze once this many rows arrived during one sync...
const FINAL_ANALYZE = 1000;      // ...and again at the end of any sync that added at least this many

/**
 * Leave the selected mailbox without removing anything: UNSELECT where the server has it. (CLOSE also expunges every message
 * marked \Deleted, which could remove a message another connection has just marked, before that one finishes its move or
 * delete; the IDLE connection syncs right after such a flag change.)
 */
export async function deselect(client: ImapFlow) {
  const box = client.mailbox as any;
  if (!box) return;
  if (client.capabilities.has("UNSELECT")) { await (client as any).run("CLOSE", { unselect: true }).catch(() => {}); return; }
  // Without UNSELECT, CLOSE would be the expunge this avoids: opening the same mailbox again read-only (EXAMINE) brings its
  // counts up to date and removes nothing (selecting a mailbox leaves the previous one without expunging it).
  await client.mailboxOpen(box.path, { readOnly: true }).catch(() => {});
}

async function syncFolderWith(client: ImapFlow, f: FolderRow) {
  // A pooled connection may still have this mailbox selected from an earlier use. An idle IMAP connection is not told about
  // new mail until a command runs, so its cached counts (and Dovecot's STATUS for a selected mailbox) can be stale and new
  // mail would look like "nothing changed". Closing the mailbox first makes the SELECT below return the current numbers.
  if ((client.mailbox as any)?.path === f.path) await deselect(client);
  const lock = await client.getMailboxLock(f.path);
  try {
    const mb = client.mailbox as any;
    const uidValidity = validityOf(mb.uidValidity); // null: this server gives none
    // Where the mailbox stood when it was opened. client.mailbox keeps changing while this sync runs (imapflow raises uidNext
    // for any UID it sees, also in unsolicited FETCH responses for mail that arrived after the search below), so it must not
    // be what this sync records as done: mail between the search and the end of the sync would then never be fetched.
    let uidNextAtOpen = Number(mb.uidNext);
    // the unread count is counted again at the end only when the mirror changed (it is kept up to date otherwise)
    let changed = false;
    const kept = validityOf(f.uidvalidity);
    // renumbered: the server says so, or (when it gives no UIDVALIDITY) the messages under the known UIDs are other ones
    if (kept && uidValidity ? kept !== uidValidity : !(await mirrorMatches(client, f.id))) {
      await pool.query("delete from messages where folder_id = $1", [f.id]);
      f.highestmodseq = null; f.window_start = null; f.unsynced_older = 0; f.uidnext = null;
      changed = true;
    }
    // recorded before the first message is mirrored, so whoever acts on one meanwhile can tell which numbering it has (uids.ts)
    if (kept !== uidValidity) await pool.query("update folders set uidvalidity = $2 where id = $1", [f.id, uidValidity]);
    const modseqNow: string | null = mb.highestModseq != null ? String(mb.highestModseq) : null;
    const count = async () => (await pool.query("select count(*)::int as n from messages where folder_id = $1", [f.id])).rows[0].n as number;
    const had = await count();
    // New mail is everything from the UID the last sync ended at. (Not the highest mirrored UID: older mail that was left on
    // the server can have higher UIDs than recent mail, and must stay there.) That one only for a folder never synced so far.
    const maxUid = f.uidnext ? Number(f.uidnext) - 1
      : Number((await pool.query("select coalesce(max(uid),0)::bigint as maxuid from messages where folder_id = $1", [f.id])).rows[0].maxuid);
    const hadMessages = had > 0;
    if (!(uidNextAtOpen > 0)) { // a server that doesn't say UIDNEXT: one past the highest UID there is
      const top = mb.exists > 0 ? Math.max(0, ...((await client.search({ uid: "*" }, { uid: true })) || [])) : 0;
      uidNextAtOpen = Math.max(top, maxUid) + 1;
    }

    // mail from before the server's name was looked for: once, and before new mail is judged by it
    await learnServerName(client, f).catch((e) => console.warn(`sync: the mail server's name: ${e?.message ?? e}`));

    let inserted = 0, analyzedEarly = false;
    const received = new Map<number, string>(); // new mail: when the server received it (screener.ts)
    let windowStart: Date | null = f.window_start ?? null, older = f.unsynced_older ?? 0;
    // 1) New messages, newest first so the top of the list fills in immediately.
    //    The first sync of a big folder only takes the recent part (see monthsFor); older mail is loaded on demand.
    let nextUid = uidNextAtOpen; // what this sync has covered: no further than it looked, or than it fetched
    if (mb.exists > 0 && uidNextAtOpen > maxUid + 1) {
      let fresh: number[];
      if (!hadMessages) {
        const months = await monthsFor(f.account_id!);
        if (months > 0 && mb.exists > (Number(process.env.NCMAIL_CAP_MIN_MESSAGES) || 500)) {
          const since = new Date(); since.setMonth(since.getMonth() - months);
          const recent = ((await client.search({ since }, { uid: true })) || []).sort((a, b) => b - a);
          fresh = recent;
          older = Math.max(0, mb.exists - recent.length);
          windowStart = older > 0 ? since : null;
        } else { fresh = ((await client.search({ uid: `${maxUid + 1}:*` }, { uid: true })) || []).filter((u) => u > maxUid).sort((a, b) => b - a); windowStart = null; older = 0; }
      } else fresh = ((await client.search({ uid: `${maxUid + 1}:*` }, { uid: true })) || []).filter((u) => u > maxUid).sort((a, b) => b - a);
      const importAll = async () => {
        for (let i = 0; i < fresh.length; i += CHUNK) {
          const chunk = fresh.slice(i, i + CHUNK);
          const range = `${chunk[chunk.length - 1]}:${chunk[0]}`;
          const rows: ReturnType<typeof toRow>[] = [];
          for await (const m of client.fetch(
            range,
            { uid: true, flags: true, envelope: true, size: true, bodyStructure: true, internalDate: true, headers: ROW_HEADERS },
            { uid: true },
          )) rows.push(toRow(m));
          if (f.special_use === "\\Inbox" && hadMessages) for (const r of rows) if (r.received) received.set(r.uid, r.received);
          inserted += await insertRows(f.id, f.account_id!, rows, f.special_use === "\\Sent");
          if (inserted >= EARLY_ANALYZE && !analyzedEarly) { analyzedEarly = true; await analyzeTables(); } // so the list is fast while a big first sync is still running
        }
      };
      if (fresh.length > HEAVY_ROWS) await heavy(f.id, f.account_id!, client, importAll); else await importAll();
      for (const u of fresh) if (u + 1 > nextUid) nextUid = u + 1;
    }

    // 2) Flag changes on messages we already had.
    if (hadMessages) {
      const changes: { uid: number; flags: string[] }[] = [];
      const useModseq = modseqNow && f.highestmodseq;
      if (!useModseq || modseqNow !== f.highestmodseq) await withFolderFlags(f.id, async () => {
        const opts: any = { uid: true };
        if (useModseq) opts.changedSince = BigInt(f.highestmodseq!);
        // CHANGEDSINCE lists only messages whose flags changed on the server (perhaps by this app, whose other tabs still need
        // to hear of it); a full pass lists every message, so there only the ones that differ from the mirror count
        for await (const m of client.fetch("1:*", { uid: true, flags: true }, opts)) {
          changes.push({ uid: m.uid, flags: [...(m.flags ?? [])].map(clean) });
          if (useModseq) changed = true;
          if (changes.length >= 1000 && await updateFlags(f.id, changes.splice(0))) changed = true;
        }
        if (await updateFlags(f.id, changes)) changed = true;
      });
    }

    // 2b) The split inbox: older Inbox mail without a kind gets one, a batch per sync (screener.ts)
    await backfillCategories(client, f).catch((e) => console.warn(`sync: kinds of older mail: ${e?.message ?? e}`));

    // 3) Deletions: cheap count check, UID diff only when it disagrees. Mail older than the sync window is not mirrored, so it is not counted.
    //    (Counted again only when this sync stored messages: otherwise the count from the start still holds.)
    const afterN = inserted ? await count() : had;
    if (afterN !== mb.exists - older) {
      const all = (await client.search({ all: true }, { uid: true })) || [];
      const { rowCount: gone } = await pool.query("delete from messages where folder_id = $1 and uid > 0 and not (uid = any($2::bigint[]))", [f.id, all]);
      if (gone) changed = true;
      if (windowStart) { // what is still only on the server is whatever the mirror does not hold
        older = Math.max(0, all.length - (afterN - (gone ?? 0)));
        if (older === 0) windowStart = null;
      }
    }

    if (inserted >= FINAL_ANALYZE) await analyzeTables();
    // New mail for Nextcloud's notifications: only what arrived in a folder that notifies (an Inbox unless switched off, any
    // other folder switched on: notifyRules.ts) and was synced before (never a first sync or older mail loaded on demand),
    // still unread, and recent. The rules for who and when are applied when it is handed out (internal.ts).
    if (inserted > 0 && (f.notify ?? f.special_use === "\\Inbox") && f.uidnext && hadMessages) await recordArrivals(f.id, maxUid);
    // New mail may answer a sent message waiting for a reply (followups.ts), or belong to a muted conversation (mute.ts):
    // looked at once this sync has let go of the folder (muting moves mail, on a connection of its own)
    if (inserted > 0) {
      const after = maxUid, inbox = f.special_use === "\\Inbox" && hadMessages, accountId = f.account_id!;
      setImmediate(() => {
        followUpsAfterNewMail(accountId).catch((e) => console.warn(`sync: follow-up reminders: ${e?.message ?? e}`));
        if (inbox) muteNewMail(f.id, after).catch((e) => console.warn(`sync: muted conversations: ${e?.message ?? e}`));
        // the Screener: a No forgotten for a sender you came to know (you wrote to them, say), and new mail from one you said No to goes to Junk
        void (async () => {
          const { rows: [a] } = await pool.query("select owner from accounts where id = $1", [accountId]);
          if (a) await forgiveKnown(a.owner);
          if (inbox) await screenNewMail(f.id, after, received);
        })().catch((e) => console.warn(`sync: screener: ${e?.message ?? e}`));
      });
    }
    // The unread count is the mirror's. Counted again when this sync changed the mirror, and always while older mail is left
    // on the server: the folder-list sync puts the server's count (which includes that mail) there in between.
    // (and whether anything the folder list shows moved: counts, the sync position, an error that is now gone)
    const { rows: [moved] } = await pool.query(
      `with o as (select uidvalidity, uidnext, total, unseen, window_start, unsynced_older, sync_error from folders where id = $1)
       update folders f set uidvalidity = $2, uidnext = $3, highestmodseq = $4, last_synced_at = now(), sync_error = null,
         total = $5, window_start = $6, unsynced_older = $7,
         unseen = case when $8 then (select count(*) from messages where folder_id = $1 and not ('\\Seen' = any(flags))) else f.unseen end
       from o where f.id = $1
       returning (o.uidvalidity, o.uidnext, o.total, o.unseen, o.window_start, o.unsynced_older, o.sync_error)
         is distinct from (f.uidvalidity, f.uidnext, f.total, f.unseen, f.window_start, f.unsynced_older, f.sync_error) as moved`,
      [f.id, uidValidity, String(nextUid), modseqNow, mb.exists, windowStart, older, changed || inserted > 0 || windowStart != null],
    );
    return changed || inserted > 0 || !!moved?.moved;
  } finally {
    lock.release();
  }
}

/**
 * Someone else's folders (shared with you, or public) that the server lists but will not open. Some servers keep listing a
 * share after the mailbox behind it was renamed or broke, and every attempt to open it fails. Such a folder is marked and,
 * while it holds no mirrored mail, left out of the folder list (other mail apps hide it too); it is checked again on every
 * folder-list sync and comes back as soon as it opens.
 */
const PROBE_BUDGET = 20; // STATUS commands per folder-list sync for these checks
/** (Both return whether the folder's state changed: it may appear in or drop out of the folder list.) */
async function markAvailable(folderId: string) {
  return !!(await pool.query("update folders set unavailable_at = null where id = $1 and unavailable_at is not null", [folderId])).rowCount;
}
async function markUnavailable(folderId: string) {
  return !!(await pool.query("update folders set unavailable_at = now() where id = $1 and unavailable_at is null", [folderId])).rowCount;
}
/** Opened (a sync worked): clears both marks, the STATUS one and a refused open. */
async function markOpened(folderId: string) {
  return !!(await pool.query("update folders set unavailable_at = null, open_refused_at = null where id = $1 and (unavailable_at is not null or open_refused_at is not null)", [folderId])).rowCount;
}
/** The server lists it and may even answer STATUS for it, but refuses to open it: STATUS answers do not clear this mark. */
async function markOpenRefused(folderId: string) {
  return !!(await pool.query("update folders set open_refused_at = now(), open_checked_at = now() where id = $1 and namespace <> 'personal' and open_refused_at is null", [folderId])).rowCount;
}
/** The server refused (a NO or BAD answer), as opposed to a lost connection or a timeout. */
const refused = (e: any) => !isConnectionLost(e) && (!!e?.responseStatus || !!e?.serverResponseCode || /Command failed/i.test(String(e?.message ?? "")));
async function probeShared(client: ImapFlow, accountId: string, folders: { id: string; path: string }[]) {
  let changed = false;
  for (const f of folders.slice(0, PROBE_BUDGET)) {
    try {
      // imapflow answers a refused STATUS with false (it throws only for a folder that is gone or a lost connection)
      const st = await client.status(f.path, { messages: true });
      if (st) changed = await markAvailable(f.id) || changed;
      else if (client.usable) changed = await markUnavailable(f.id) || changed;
      else throw Object.assign(new Error("The mail server closed the connection"), { code: "EConnectionClosed" });
    } catch (e) {
      if (droppedOn(client, e)) { await noteDrop(accountId, f.path); throw lost(e); }
      if (refused(e)) changed = await markUnavailable(f.id) || changed;
    }
  }
  return changed;
}

/**
 * Someone else's folders that answer STATUS but cannot be opened: some servers list a share twice, once under a name whose
 * mailbox is broken, and still give counts for it. Such a folder is only noticed by opening it, so the folder-list sync
 * tries to open (read-only) the ones never synced yet, each at most once a day, and again every time those it could not
 * open, so they come back once they work. Hidden while they hold no mirrored mail, like the ones STATUS already refuses.
 */
const OPEN_PROBE_BUDGET = 10;
async function probeOpening(client: ImapFlow, accountId: string) {
  let changed = false;
  const { rows } = await pool.query(
    `select id, path from folders f where account_id = $1 and namespace <> 'personal' and selectable and not ${QUARANTINE_SQL}
       and (open_refused_at is not null or (last_synced_at is null and (open_checked_at is null or open_checked_at < now() - interval '1 day')))
     order by open_checked_at asc nulls first limit ${OPEN_PROBE_BUDGET}`, [accountId]);
  for (const f of rows) {
    try {
      const lock = await client.getMailboxLock(f.path, { readOnly: true });
      lock.release();
      await deselect(client);
      await pool.query("update folders set open_checked_at = now() where id = $1", [f.id]);
      changed = await markOpened(f.id) || changed;
    } catch (e) {
      if (droppedOn(client, e)) { await noteDrop(accountId, f.path); throw lost(e); }
      if (refused(e)) changed = await markOpenRefused(f.id) || changed;
      else await pool.query("update folders set open_checked_at = now() where id = $1", [f.id]);
    }
  }
  return changed;
}

/** The connection went away during a command: passed on as a lost connection, so the work is tried again on a new one. */
const lost = (e: unknown) => isConnectionLost(e) ? e : Object.assign(new Error("The mail server closed the connection"), { code: "EConnectionClosed", cause: e });

/** Servers without LIST-STATUS (RFC 5819) need one STATUS command per folder, so those are refreshed in a bounded, tiered way. */
const STATUS_BUDGET = Number(process.env.NCMAIL_STATUS_BUDGET) || 60; // at most this many STATUS commands per sync cycle
const STATUS_RECHECK_MIN = 15;            // quiet folders are re-checked at most this often (minutes)
const hasListStatus = (client: ImapFlow) => client.capabilities.has("LIST-STATUS") && !process.env.NCMAIL_NO_LIST_STATUS;

/** Returns whether anything the folder list shows changed. */
async function refreshStatusTiered(client: ImapFlow, accountId: string): Promise<boolean> {
  let changed = false;
  // Hot folders (special-use, or opened/synced in the last day) every cycle; the rest oldest-first within the budget.
  const { rows } = await pool.query(
    `select id, path, namespace from folders
     where account_id = $1 and selectable
       and (special_use is not null or last_synced_at > now() - interval '1 day'
            or status_checked_at is null or status_checked_at < now() - make_interval(mins => ${STATUS_RECHECK_MIN}))
     order by coalesce(special_use is not null or last_synced_at > now() - interval '1 day', false) desc,  -- coalesce: NULL would sort first
              status_checked_at asc nulls first
     limit ${STATUS_BUDGET}`, [accountId]);
  for (const f of rows) {
    try {
      const st = await client.status(f.path, { messages: true, unseen: true });
      if (!st) { // the server refused (imapflow answers false); the next list tries again
        if (f.namespace !== "personal" && client.usable) changed = await markUnavailable(f.id) || changed;
        continue;
      }
      const { rows: [r] } = await pool.query(
        `with o as (select total, unseen from folders where id = $1)
         update folders f set total = $2, unseen = $3, status_checked_at = now() from o where f.id = $1
         returning (o.total, o.unseen) is distinct from (f.total, f.unseen) as moved`, [f.id, st.messages ?? 0, st.unseen ?? 0]);
      if (r?.moved) changed = true;
      if (f.namespace !== "personal") changed = await markAvailable(f.id) || changed;
    } catch (e) {
      // a folder that vanished is picked up by the next list; someone else's that will not open is marked (see probeShared)
      if (f.namespace !== "personal" && refused(e)) changed = await markUnavailable(f.id) || changed;
    }
  }
  return changed;
}

/**
 * One change to an account's folder list or counters at a time. A folder-list sync reads the server's list and counts, then
 * writes them: a rename, delete or bulk change landing in between would otherwise be undone by those older values.
 * Not re-entrant: code holding the lock calls syncFolderListNow, not syncFolderList.
 */
const accountLocks = new Map<string, Promise<unknown>>();
export function withAccountLock<T>(accountId: string, fn: () => Promise<T>): Promise<T> {
  const prev = accountLocks.get(accountId) ?? Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  const tail = run.catch(() => {});
  accountLocks.set(accountId, tail);
  void tail.then(() => { if (accountLocks.get(accountId) === tail) accountLocks.delete(accountId); });
  return run;
}

/**
 * One flag change to a folder's mirror at a time. A sync reads flags from the server and then writes them; a star or a
 * mark-as-read from the app changes the server and then the mirror, on another connection. Without this, a sync that read
 * just before such a change and wrote just after it puts the old flags back (seen in CI as a star that came back).
 */
const flagLocks = new Map<string, Promise<unknown>>();
export function withFolderFlags<T>(folderId: string, fn: () => Promise<T>): Promise<T> {
  const key = String(folderId);
  const prev = flagLocks.get(key) ?? Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  const tail = run.catch(() => {});
  flagLocks.set(key, tail);
  void tail.then(() => { if (flagLocks.get(key) === tail) flagLocks.delete(key); });
  return run;
}

/** Mirror the server's folder list (names, special use, rights, counts) and drop folders that are gone. */
export function syncFolderList(client: ImapFlow, accountId: string) {
  return withAccountLock(accountId, () => syncFolderListNow(client, accountId));
}

/** syncFolderList for code that already holds the account's lock. Returns whether anything the folder list shows changed. */
export async function syncFolderListNow(client: ImapFlow, accountId: string): Promise<boolean> {
  const inline = hasListStatus(client); // one LIST command that also returns every folder's counts
  // A pooled connection may still have a mailbox selected, and the server's STATUS for a selected mailbox can be stale (it is
  // only brought up to date when a command runs on it): close it first, or old counts would overwrite fresh ones.
  if (inline && client.mailbox) await deselect(client);
  const list = await client.list(inline
    ? { statusQuery: { messages: true, unseen: true, uidNext: true, uidValidity: true, highestModseq: true } }
    : {});
  const probe: { id: string; path: string }[] = []; // someone else's folders to check can be opened
  const acl = supportsAcl(client);
  await pool.query("update accounts set supports_acl = $2 where id = $1 and supports_acl is distinct from $2", [accountId, acl]);
  const { rowCount: prefixChanged } = await pool.query("update accounts set folder_prefix = $2 where id = $1 and folder_prefix <> $2", [accountId, personalNamespace(client).prefix]);
  const { rows: known } = await pool.query(
    "select path, rights, open_refused_at, unavailable_at, drops, dropped_at from folders where account_id = $1 and namespace <> 'personal'", [accountId]);
  const before = new Map(known.map((r) => [r.path as string, r]));
  let droppedAt: { path: string; err: unknown } | null = null; // the connection went away while asking: no more commands on it
  const rightsOf = async (path: string): Promise<string | null> => {
    const k = before.get(path);
    if (k && isQuarantined(k)) return k.rights ?? QUARANTINE_RIGHTS;
    // asked on every folder-list sync (a right the owner takes back must count at once), but not for a folder that will not
    // open; null: not asked this time, the last known rights stay (see new_rights below)
    if (droppedAt || k?.open_refused_at || k?.unavailable_at) return null;
    try {
      return await myRights(client, path);
    } catch (err) { droppedAt = { path, err }; return null; }
  };
  const entries: { path: string; name: string; delimiter: string | undefined; special_use: string | null; selectable: boolean; total: number | null;
    unseen: number | null; namespace: string; shared_owner: string | null; rights: string | null; listed: boolean }[] = [];
  for (const e of list) {
    const selectable = !e.flags.has("\\Noselect") && !e.flags.has("\\NonExistent");
    const ns = namespaceOf(client, e.path);
    // someone else's folders never act as your Inbox, Sent, Trash...
    const special = ns.kind !== "personal" ? null : e.path.toUpperCase() === "INBOX" ? "\\Inbox" : (e.specialUse ?? null);
    // what you may do there (personal folders: everything)
    const rights = ns.kind !== "personal" && selectable && acl ? await rightsOf(e.path) : null;
    entries.push({ path: e.path, name: e.name, delimiter: e.delimiter, special_use: special, selectable, total: e.status?.messages ?? null,
      unseen: e.status?.unseen ?? null, namespace: ns.kind, shared_owner: ns.owner, rights, listed: !!e.status });
  }
  // All folders in one statement. A folder whose values are all the same as before is not written at all (with LIST-STATUS
  // its status_checked_at then stays as it was: only servers without it use that). New folders are added.
  const { rows: saved } = await retryOnDeadlock(() => pool.query(
    `with t as (select * from jsonb_to_recordset($2::jsonb) as t(path text, name text, delimiter text, special_use text, selectable boolean,
                  total int, unseen int, namespace text, shared_owner text, rights text)),
     n as (select t.*, -- a shared folder whose rights could not be read this time keeps the last known ones (unknown would mean readable)
             case when t.namespace <> 'personal' and t.selectable and t.rights is null then f.rights else t.rights end as new_rights,
             coalesce(t.total, f.total) as new_total, coalesce(t.unseen, f.unseen) as new_unseen, f.id
           from t join folders f on f.account_id = $1 and f.path = t.path),
     upd as (update folders f set name = n.name, delimiter = n.delimiter, special_use = n.special_use, selectable = n.selectable,
               total = n.new_total, unseen = n.new_unseen,
               status_checked_at = case when n.total is null then f.status_checked_at else now() end,
               namespace = n.namespace, shared_owner = n.shared_owner, rights = n.new_rights
             from n where f.id = n.id
               and (f.name, f.delimiter, f.special_use, f.selectable, f.total, f.unseen, f.namespace, f.shared_owner, f.rights)
                   is distinct from (n.name, n.delimiter, n.special_use, n.selectable, n.new_total, n.new_unseen, n.namespace, n.shared_owner, n.new_rights)
             returning f.id),
     ins as (insert into folders (account_id, path, name, delimiter, special_use, selectable, total, unseen, status_checked_at, namespace, shared_owner, rights)
             select $1, t.path, t.name, t.delimiter, t.special_use, t.selectable, coalesce(t.total, 0), coalesce(t.unseen, 0),
                    case when t.total is null then null else now() end, t.namespace, t.shared_owner, t.rights
             from t where not exists (select 1 from n where n.path = t.path)
             on conflict (account_id, path) do nothing
             returning id, path),
     touched as (select (select count(*) from upd) + (select count(*) from ins) as n) -- folders written or added
     select id, path, (select n from touched) as touched from n union all select id, path, (select n from touched) from ins`,
    [accountId, JSON.stringify(entries)]));
  if (droppedAt) {
    // what was read is saved; the rest of this sync needs the connection, so it is tried again on a new one
    const { path, err } = droppedAt as { path: string; err: unknown };
    await noteDrop(accountId, path);
    throw lost(err);
  }
  const idOf = new Map(saved.map((r) => [r.path as string, String(r.id)]));
  let changed = Number(saved[0]?.touched ?? 0) > 0 || !!prefixChanged;
  for (const e of entries) {
    const id = idOf.get(e.path);
    if (!id) continue;
    const k = before.get(e.path);
    if (k && isQuarantined(k)) continue; // nothing more is asked about it (see noteDrop)
    // still listed, but no longer readable (or now only a parent of other shared folders): the mirror must not keep what
    // the owner took back
    if (e.namespace !== "personal" && (lacksRead(e.rights) || !e.selectable)) changed = await forgetFolderMail(id) || changed;
    if (e.namespace !== "personal" && e.selectable && !lacksRead(e.rights)) {
      // with LIST-STATUS a folder the server gave no counts for is checked here; without it, refreshStatusTiered checks them
      if (inline && e.listed) changed = await markAvailable(id) || changed;
      else if (inline) probe.push({ id, path: e.path });
    }
  }
  if (await probeShared(client, accountId, probe)) changed = true;
  if (await probeOpening(client, accountId)) changed = true;
  const { rowCount: gone } = await pool.query("delete from folders where account_id = $1 and not (path = any($2::text[]))", [accountId, entries.map((e) => e.path)]);
  if (gone) changed = true;
  if (!inline && await refreshStatusTiered(client, accountId)) changed = true;
  return changed;
}

/** Folder list + INBOX. Other folders sync when opened. */
export function syncAccount(accountId: string) {
  return once(`a:${accountId}`, async () => {
    const cfg = await loadAccount(accountId);
    await withImapRetry(cfg.imap, async (client, lastTry) => {
      const listChanged = await syncFolderList(client, accountId);
      const { rows } = await pool.query(
        "select id, path, account_id, special_use, notify, uidvalidity, highestmodseq, uidnext, window_start, unsynced_older from folders where account_id = $1 and special_use = '\\Inbox'", [accountId]);
      const inboxChanged = rows[0] ? await syncFolderSafe(client, rows[0], lastTry) : false;
      // browsers reload the folder list (and the open list) on this: only when there is something new to see
      if (listChanged || inboxChanged) publish({ type: "sync", accountId, folderId: rows[0]?.id });
      kickIndexer(accountId);
      prefetchRecentBodies(accountId);
    });
  });
}

/**
 * `on`: a connection the caller holds, signed in and ready (the IDLE watcher's own, which has the folder selected), used
 * instead of a pooled one: a push minutes after the last action then needs no new connection and login. If that connection
 * turns out to be gone, the sync runs on a pooled one after all.
 */
export function syncFolder(folderId: string, on?: ImapFlow) {
  return once(`f:${folderId}`, async () => {
    const { rows } = await pool.query("select id, path, account_id, special_use, notify, uidvalidity, highestmodseq, uidnext, window_start, unsynced_older from folders where id = $1", [folderId]);
    const f = rows[0];
    if (!f) return;
    const cfg = await loadAccount(f.account_id);
    const pooled = () => withImapRetry(cfg.imap, (client, lastTry) => syncFolderSafe(client, f, lastTry));
    const changed = on?.usable
      ? await syncFolderSafe(on, f, false).catch((e) => { if (isConnectionLost(e)) return pooled(); throw e; })
      : await pooled();
    // browsers reload the folder list and the open list on this: only when there is something new to see
    if (changed) publish({ type: "sync", accountId: f.account_id, folderId: String(f.id) });
    kickIndexer(f.account_id);
    prefetchRecentBodies(f.account_id);
  });
}

/**
 * A connection that is lost (the server or a firewall dropped it, the laptop slept, the network changed) is usually back a
 * moment later. Such a failure is retried a little later, LOST_RETRIES times, before it is shown as the folder's error.
 */
const LOST_RETRIES = 2;
const LOST_RETRY_MS = () => Number(process.env.NCMAIL_LOST_RETRY_MS) || 15_000;
const lostStreak = new Map<string, number>();
/** Folders whose lost sync is about to be tried again: they count as syncing, so "sync, then read" waits for the retry. */
const retrying = new Set<string>();
export const isRetrying = (folderId: string) => retrying.has(folderId);

/**
 * One sync of a folder at a time, whichever way it was started (the account's sync covers the inbox, a folder sync, the
 * background cycle). Two at once read the mailbox at different moments and could each write what the other had not seen.
 */
const folderSyncs = new Map<string, Promise<unknown>>();
function oneSyncPerFolder<T>(folderId: string, fn: () => Promise<T>): Promise<T> {
  const key = String(folderId);
  const run = (folderSyncs.get(key) ?? Promise.resolve()).catch(() => {}).then(fn);
  const tail = run.catch(() => {});
  folderSyncs.set(key, tail);
  void tail.then(() => { if (folderSyncs.get(key) === tail) folderSyncs.delete(key); });
  return run;
}

/**
 * `lastTry` false: a lost connection is not recorded as the folder's error, because the sync is about to run again.
 * Returns whether anything a browser shows changed (messages, flags, counts, the folder's error or availability).
 */
async function syncFolderSafe(client: ImapFlow, f: FolderRow, lastTry = true): Promise<boolean> {
  try {
    // the folder's sync position is read again once it is this sync's turn: the one before may have moved it
    const changed = await oneSyncPerFolder(f.id, async () => {
      const { rows: [cur] } = await pool.query("select uidvalidity, highestmodseq, uidnext, window_start, unsynced_older from folders where id = $1", [f.id]);
      return syncFolderWith(client, cur ? { ...f, ...cur } : f);
    });
    lostStreak.delete(String(f.id));
    return await markOpened(f.id) || changed;
  } catch (e: any) {
    if (refused(e) && (await pool.query("select 1 from folders where id = $1 and namespace <> 'personal'", [f.id])).rowCount) { await markUnavailable(f.id); await markOpenRefused(f.id); }
    if (!lastTry && isConnectionLost(e)) throw e;
    if (isConnectionLost(e)) {
      const n = (lostStreak.get(String(f.id)) ?? 0) + 1;
      lostStreak.set(String(f.id), n);
      if (n <= LOST_RETRIES) {
        retrying.add(String(f.id));
        setTimeout(() => { const run = syncFolder(String(f.id)); retrying.delete(String(f.id)); run.catch(() => {}); }, LOST_RETRY_MS() * n).unref();
        throw e; // not recorded: tried again shortly
      }
    }
    await pool.query("update folders set sync_error = $2 where id = $1", [f.id, describeImapError(e, "open this folder")]);
    // someone else's folder we may no longer open: drop its mirrored mail
    if (isNoPerm(e)) await forgetFolderMail(f.id, true);
    throw e;
  }
}

/**
 * Remove a folder's mirrored mail (headers, cached bodies and body index cascade) and its sync position, so it is
 * mirrored afresh if access comes back. `sharedOnly` limits this to folders outside your personal namespace.
 */
async function forgetFolderMail(folderId: string, sharedOnly = false): Promise<boolean> {
  const { rowCount } = await pool.query(
    `update folders set uidvalidity = null, uidnext = null, highestmodseq = null, window_start = null, unsynced_older = 0, unseen = 0
      where id = $1 ${sharedOnly ? "and namespace <> 'personal'" : ""}`, [folderId]);
  // (returns whether mirrored mail went: the folder's list and counts changed)
  return !!rowCount && !!(await retryOnDeadlock(() => pool.query("delete from messages where folder_id = $1", [folderId]))).rowCount;
}

/** How often the background refresh runs per account: rarely while IDLE is healthy (it already delivers INBOX changes), often otherwise. */
export interface BgConfig { tickMs: number; healthyMs: number; degradedMs: number }
export const bgConfig = (): BgConfig => {
  const n = (v: string | undefined, d: number) => (v && Number(v) > 0 ? Number(v) : d);
  return { tickMs: n(process.env.NCMAIL_BG_TICK_MS, 30_000), healthyMs: n(process.env.NCMAIL_BG_HEALTHY_MS, 180_000), degradedMs: n(process.env.NCMAIL_BG_DEGRADED_MS, 60_000) };
};
export const bgDue = (healthy: boolean, lastRunAt: number | undefined, now: number, cfg: BgConfig) =>
  lastRunAt === undefined || now - lastRunAt >= (healthy ? cfg.healthyMs : cfg.degradedMs);

/**
 * Background refresh: folder list + counts + INBOX, then Sent and Drafts (IDLE only watches the INBOX), and the folders
 * switched on for new-mail notifications (notifyRules.ts).
 * `isHealthy(accountId)` says whether that account's IDLE connection is up.
 */
export function startBackgroundSync(log: { error: (...a: any[]) => void }, opts: { isHealthy?: (accountId: string) => boolean } = {}) {
  const cfg = bgConfig();
  const last = new Map<string, number>();
  setInterval(async () => {
    const { rows } = await pool.query("select id from accounts");
    for (const r of rows) {
      if (!bgDue(!!opts.isHealthy?.(r.id), last.get(r.id), Date.now(), cfg)) continue;
      // the server keeps closing this login's new connections (see reconnectDelay): skipped until the wait is over
      const acct = await loadAccount(r.id).catch(() => null);
      if (acct && reconnectDelay(acct.imap) > 0) continue;
      last.set(r.id, Date.now());
      syncAccount(r.id)
        .then(async () => {
          const { rows: special } = await pool.query("select id from folders where account_id = $1 and (special_use in ('\\Sent', '\\Drafts') or (notify and special_use is distinct from '\\Inbox' and selectable and unavailable_at is null)) order by id", [r.id]);
          for (const f of special) await syncFolder(String(f.id));
        })
        .catch((e) => log.error(e, "background sync failed"));
    }
  }, cfg.tickMs).unref();
}

/** Fetch these messages (already selected in `client`) and add them to the mirror. Returns how many were new. */
export async function importUids(client: ImapFlow, f: { id: string; account_id: string; special_use: string | null }, uids: number[]): Promise<number> {
  let added = 0;
  for (let i = 0; i < uids.length; i += CHUNK) {
    const chunk = uids.slice(i, i + CHUNK);
    const rows: ReturnType<typeof toRow>[] = [];
    for await (const m of client.fetch(chunk.join(","), { uid: true, flags: true, envelope: true, size: true, bodyStructure: true, internalDate: true, headers: ROW_HEADERS }, { uid: true })) rows.push(toRow(m));
    added += await insertRows(f.id, f.account_id, rows, f.special_use === "\\Sent");
  }
  return added;
}

/**
 * Bring older mail of a folder into the mirror: the next `count` messages below what is already there (or everything).
 * Returns how many were added.
 */
export function loadOlder(folderId: string, count: number | "all" = 5000): Promise<number> {
  let added = 0;
  return once(`o:${folderId}`, async () => {
    const { rows: [f] } = await pool.query("select id, path, account_id, special_use, window_start, unsynced_older from folders where id = $1", [folderId]);
    if (!f?.window_start) return;
    const cfg = await loadAccount(f.account_id);
    await withImapRetry(cfg.imap, async (client) => {
      const lock = await client.getMailboxLock(f.path);
      try {
        const have = new Set((await pool.query("select uid from messages where folder_id = $1", [f.id])).rows.map((r) => Number(r.uid)));
        const below = ((await client.search({ before: f.window_start }, { uid: true })) || []).filter((u) => !have.has(u)).sort((a, b) => b - a);
        const take = count === "all" ? below : below.slice(0, count);
        const run = async () => { added += await importUids(client, f, take); };
        if (take.length > HEAVY_ROWS) await heavy(f.id, f.account_id, client, run); else await run();
        const remaining = below.length - take.length;
        await pool.query("update folders set window_start = case when $2 > 0 then window_start else null end, unsynced_older = $2 where id = $1", [f.id, remaining]);
        if (added >= FINAL_ANALYZE) await analyzeTables();
      } finally { lock.release(); }
    });
    publish({ type: "sync", accountId: f.account_id, folderId: String(f.id) });
    kickIndexer(f.account_id);
  }).then(() => added);
}

/** Heavy-sync gate numbers, for the status endpoint and tests. */
export const syncStatus = () => ({ limit: Math.max(1, Number(process.env.NCMAIL_MAX_HEAVY_SYNCS) || 2), running: heavyGate.running, waiting: heavyGate.waiting, peak: heavyGate.peak });
