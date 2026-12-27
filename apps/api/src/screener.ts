import type { FastifyInstance } from "fastify";
import type { ImapFlow } from "imapflow";
import { z } from "zod";
import { pool } from "./db.ts";
import { runBulk } from "./bulk.ts";
import { publish } from "./events.ts";
import { CATEGORY_HEADERS, classify, offersUnsubscribe, signalsOf } from "./category.ts";
import { changeFilters } from "./sieve/routes.ts";
import { syncFolder } from "./sync.ts";
import type { SieveConfig } from "./sieve/script.ts";

/**
 * The split inbox and the Screener. Each message has a kind, kept when it is mirrored (`messages.category`, from its
 * headers: category.ts): from a person, a newsletter or a notification. With the split inbox on (`user_prefs.split_inbox`,
 * off unless switched on), the Inbox shows it as tabs:
 *  - Important: mail from people you know
 *  - Newsletters, Notifications: by kind
 *  - the Screener: mail from a person who never wrote to you before, one row per sender, until you decide: Yes (a known
 *    sender from then on), Newsletter (their mail is a newsletter from then on) or No (their mail goes to Junk: what is in
 *    the Inbox now, by the usual bulk move, and new mail by a filter on the mail server where filters can be changed, and
 *    by the sync otherwise). Every decision can be undone.
 *
 * A sender is known when you wrote to them (they are in a Sent folder's To or Cc: `contacts.to_count`), they are in one of
 * your own address books (not one someone shares with you, even when you may change it), you starred or answered mail from them, they are you, or you said Yes. Decisions are by address, the
 * same for every account. No is refused for a sender known by what you did (or a VIP), and a No is forgotten when its
 * sender becomes one (forgiveKnown). A VIP's mail is always Important. Your own mail, and replies in a conversation you took
 * part in, are always from a person: settled when the mail is stored (settle). Mail mirrored before kinds were kept has
 * none (it counts as from a person you know); while the split inbox is on, the newest of each Inbox get theirs a batch at a
 * time as the Inbox syncs (backfillCategories).
 *
 * Mail whose sender the receiving server could not confirm (`unverified`) is not sent to the Screener: decisions there are
 * by address, so they can't settle a doubt about one message.
 */

export type Tab = "important" | "newsletters" | "notifications" | "screener";
export const TABS: Tab[] = ["important", "newsletters", "notifications", "screener"];
export const parseTab = (s: unknown): Tab | null => (TABS.includes(s as Tab) ? (s as Tab) : null);
export type Decision = "yes" | "no" | "newsletter";

/** Of each Inbox, the newest this many messages get a kind when they had none, at most a batch per sync. */
const BACKFILL_WINDOW = 2000, BACKFILL_BATCH = 200;
/** The Screener lists at most this many senders. */
const MAX_SENDERS = 200;
/** How long a decision waits for the mail server's filters to follow before it answers (they go on in the background). */
export const FILTER_WAIT_MS = Number(process.env.NCMAIL_SCREENER_FILTER_WAIT_MS) || 3000;

const httpError = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });

// ---- SQL. `o` is the owner (a parameter like "$2", or a column); `a` a lower-case address; `m` a messages alias ----

/** True when the address `a` is known by what you did, whatever the Screener says. Mail from them never goes to Junk by a No. */
export const knownByYouSql = (a: string, o: string) => `(${a} in (select c.email from contacts c join accounts ca on ca.id = c.account_id where ca.owner = ${o} and c.to_count > 0)
  or ${a} in (select lower(i.email) from identities i join accounts ia on ia.id = i.account_id where ia.owner = ${o} union all select lower(email) from accounts where owner = ${o})
  or ${a} in (select lower(e) from nc_contacts nc cross join unnest(nc.emails) e where nc.owner = ${o})
  or ${a} in (select lower(e) from dav_contacts dc join dav_collections col on col.id = dc.collection_id join dav_accounts da on da.id = col.dav_account_id
              cross join unnest(dc.emails) e where da.owner = ${o} and col.enabled and not col.read_only and not coalesce(col.shared, false))
  or ${a} in (select lower(km.from_addr) from messages km join folders kf on kf.id = km.folder_id join accounts ka on ka.id = kf.account_id
              where ka.owner = ${o} and kf.namespace = 'personal' and ('\\Flagged' = any(km.flags) or '\\Answered' = any(km.flags))))`;
const vipSql = (a: string, o: string) => `(${a} in (select address from vips where owner = ${o}))`;
const decidedSql = (a: string, o: string, decision?: Decision) =>
  `(${a} in (select address from screener where owner = ${o}${decision ? ` and decision = '${decision}'` : ""}))`;
/** True when the address `a` is a known sender: known by what you did, or you said Yes. */
const knownSql = (a: string, o: string) => `(${decidedSql(a, o, "yes")} or ${knownByYouSql(a, o)})`;
const sender = (m: string) => `lower(${m}.from_addr)`;
/** The kind of the message `m`: its own, unless you filed its sender as a newsletter; none counts as from a person. */
const kindSql = (m: string, o: string) => `(case when ${decidedSql(sender(m), o, "newsletter")} then 'newsletter' else coalesce(${m}.category, 'people') end)`;
/** True when the message `m` waits in the Screener: from a person, unknown, not decided about, not a VIP, its sender confirmed. */
export const screenedSql = (m: string, o: string) => {
  const a = sender(m);
  return `(${m}.category = 'people' and not ${m}.unverified and position('@' in ${m}.from_addr) > 0 and not ${decidedSql(a, o)} and not ${knownSql(a, o)} and not ${vipSql(a, o)})`;
};
/** True when the message `m` is in the tab. A VIP's mail is always Important. */
export function tabSql(m: string, tab: Tab, o: string): string {
  const vip = vipSql(sender(m), o);
  switch (tab) {
    case "important": return `(${vip} or (${kindSql(m, o)} = 'people' and not ${screenedSql(m, o)}))`;
    case "newsletters": return `(${kindSql(m, o)} = 'newsletter' and not ${vip})`;
    case "notifications": return `(${kindSql(m, o)} = 'notification' and not ${vip})`;
    case "screener": return screenedSql(m, o);
  }
}

// ---- kinds, kept as mail is stored ----

/**
 * Of the messages `ids` of `accountId`, marks the ones a person wrote after all, whatever their headers say: your own (in
 * Sent or Drafts, or from one of your addresses) and replies in a conversation you took part in (one with a message in
 * Sent). Mail whose sender could not be confirmed is only settled in Sent or Drafts: anyone can write your address into
 * From, or name your conversation in References.
 */
export async function settle(accountId: string, ids: string[]): Promise<number> {
  if (!ids.length) return 0;
  const { rowCount } = await pool.query(
    `update messages m set category = 'people'
      where m.id = any($2::bigint[]) and m.category is not null and m.category <> 'people'
        and (m.folder_id in (select id from folders where account_id = $1 and special_use in ('\\Sent', '\\Drafts'))
          or (not m.unverified and lower(m.from_addr) in (select lower(email) from identities where account_id = $1 union all select lower(email) from accounts where id = $1))
          or (not m.unverified and m.thread_id is not null and exists (select 1 from messages s join folders sf on sf.id = s.folder_id
                where s.thread_id = m.thread_id and sf.account_id = $1 and sf.special_use = '\\Sent')))`, [accountId, ids]);
  return rowCount ?? 0;
}

/** Whether `owner`'s split inbox is on. */
export async function splitOn(owner: string): Promise<boolean> {
  const { rows: [p] } = await pool.query("select split_inbox from user_prefs where owner = $1", [owner]);
  return !!p?.split_inbox;
}

/**
 * While the split inbox is on: the next batch of the Inbox `folder`'s newest mail that has no kind gets one (the folder is
 * selected in `client`). How many got one; a failure only waits for the next sync.
 */
export async function backfillCategories(client: ImapFlow, folder: { id: string; account_id?: string; special_use?: string | null }): Promise<number> {
  if (folder.special_use !== "\\Inbox" || !folder.account_id) return 0;
  const { rows: [on] } = await pool.query("select coalesce(p.split_inbox, false) as on from accounts a left join user_prefs p on p.owner = a.owner where a.id = $1", [folder.account_id]);
  if (!on?.on) return 0;
  const { rows } = await pool.query(
    `select uid from (select uid, category, date, id from messages where folder_id = $1 and uid > 0 order by date desc, id desc limit $2) w
      where category is null order by date desc, id desc limit $3`, [folder.id, BACKFILL_WINDOW, BACKFILL_BATCH]);
  if (!rows.length) return 0;
  const found: { uid: number; category: string; unsub: boolean }[] = [];
  try {
    for await (const m of client.fetch(rows.map((r) => r.uid).join(","), { uid: true, envelope: true, headers: CATEGORY_HEADERS }, { uid: true })) {
      const block = m.headers ? m.headers.toString() : "";
      const s = signalsOf(block);
      found.push({ uid: m.uid, category: classify(m.envelope?.from?.[0]?.address ?? "", s), unsub: offersUnsubscribe(s.listUnsubscribe) });
    }
  } catch (e: any) {
    console.warn(`sync: could not fetch the kind of older Inbox mail: ${e?.message ?? e}`);
    return 0;
  }
  const { rows: set } = await pool.query(
    `update messages m set category = t.category, can_unsubscribe = t.unsub
       from jsonb_to_recordset($2::jsonb) as t(uid bigint, category text, unsub boolean)
      where m.folder_id = $1 and m.uid = t.uid and m.category is null returning m.id`, [folder.id, JSON.stringify(found)]);
  await settle(folder.account_id, set.map((r) => String(r.id)));
  return set.length;
}

// ---- the mail server's filters ----

/** The filter rule's id for a sender you said No to (at most 40 characters, as the filters allow; the same everywhere). */
export function ruleId(address: string): string {
  let h = 0xcbf29ce484222325n;
  for (const b of Buffer.from(address)) h = ((h ^ BigInt(b)) * 0x100000001b3n) & 0xffffffffffffffffn;
  return `screener-${h.toString(16).padStart(16, "0")}`;
}
type Rule = SieveConfig["rules"][number];
/** Whether a filter rule is the sender's Screener rule: by its id, or by what it is (named "Screener: …", testing exactly that sender). */
const isRefusal = (r: Rule, address: string) => r.id === ruleId(address)
  || (r.name.startsWith("Screener:") && r.conditions.length === 1 && r.conditions[0]!.field === "from" && r.conditions[0]!.op === "address-is"
    && r.conditions[0]!.value.toLowerCase() === address);

/** Adds the rule that files the sender's mail into `junk` (first, so no other rule files it elsewhere). False when it is there already, or the filters are full. */
export function addRefusal(cfg: SieveConfig, address: string, junk: string): boolean {
  if (cfg.rules.some((r) => isRefusal(r, address)) || cfg.rules.length >= 50 || address.length > 200 || junk.length > 200) return false;
  cfg.rules.unshift({
    id: ruleId(address), name: `Screener: ${address}`.slice(0, 80), enabled: true, match: "all",
    // the sender's address exactly (any case): not a header that merely contains it (jumbo@x.test)
    conditions: [{ field: "from", op: "address-is", value: address }],
    actions: [{ type: "move", value: junk }, { type: "stop", value: "" }],
  });
  return true;
}

/** Takes the sender's rule out again. False when there was none. */
export function removeRefusal(cfg: SieveConfig, address: string): boolean {
  const before = cfg.rules.length;
  cfg.rules = cfg.rules.filter((r) => !isRefusal(r, address));
  return cfg.rules.length !== before;
}

/** Changes one account's filters: adds the sender's rule (filing into the Junk folder given) or takes it out. */
export type FilterChange = (accountId: string, owner: string, address: string, junk: string | null) => Promise<boolean>;
const serverFilters: FilterChange = (accountId, owner, address, junk) =>
  changeFilters(accountId, owner, (cfg) => (junk == null ? removeRefusal(cfg, address) : addRefusal(cfg, address, junk)));

/** One sender's filter changes, one at a time. */
const turns = new Map<string, Promise<unknown>>();
function inTurn<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const run = (turns.get(key) ?? Promise.resolve()).catch(() => {}).then(fn);
  const tail = run.catch(() => {});
  turns.set(key, tail);
  void tail.then(() => { if (turns.get(key) === tail) turns.delete(key); });
  return run;
}
const accountsOf = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : []);

type Follow = { refuse: boolean } | { forgotten: string[] };
/**
 * Brings the filters in line with a decision: for a No (`refuse`), a rule filing the sender's mail into Junk on each of
 * `targets`; otherwise the rules made for an earlier No go. Each change follows the decision as it is when its turn comes:
 * a No still adding its rule when a Yes comes leaves the Yes to take it out again, and an Undo while the rules were being
 * added takes them out after all. Waits at most FILTER_WAIT_MS: "added", "none" or "pending" (still going on).
 */
export async function filtersFollow(owner: string, address: string, targets: { accountId: string; junk: string }[], follow: Follow,
  change: FilterChange = serverFilters): Promise<"added" | "none" | "pending"> {
  const tryChange = (acc: string, junk: string | null) => change(acc, owner, address, junk).catch((e) => {
    console.warn(`screener: could not change the filters of account ${acc}: ${e?.message ?? e}`);
    throw e;
  });
  const task = inTurn(`${owner}\u0000${address}`, async (): Promise<"added" | "none"> => {
    const { rows: [now] } = await pool.query("select decision, sieve_accounts from screener where owner = $1 and address = $2", [owner, address]);
    if ("forgotten" in follow) {
      // the rules it had go, but not one a No made since holds
      const held = now?.decision === "no" ? accountsOf(now.sieve_accounts) : [];
      for (const acc of follow.forgotten.filter((a) => !held.includes(a))) await tryChange(acc, null).catch(() => {});
      return "none";
    }
    const refuse = follow.refuse;
    if (!now || (now.decision === "no") !== refuse) return "none"; // decided otherwise since, or forgotten: that change follows it
    const before = accountsOf(now.sieve_accounts);
    const have: string[] = [];
    if (refuse) {
      for (const t of targets) if (before.includes(t.accountId) || await tryChange(t.accountId, t.junk).catch(() => false)) have.push(t.accountId);
      have.push(...before.filter((b) => !have.includes(b)));
    } else {
      // every rule made for the No goes (one that can't be reached now stays on the list, for the next change)
      for (const acc of before) await tryChange(acc, null).catch(() => { have.push(acc); });
    }
    const { rowCount } = await pool.query("update screener set sieve_accounts = $3 where owner = $1 and address = $2", [owner, address, JSON.stringify(have)]);
    if (refuse && !rowCount) {
      // forgotten (Undo) while the rules were being added: the forgetting read no rules to take out, so they go now
      for (const acc of have) await tryChange(acc, null).catch(() => {});
      return "none";
    }
    return have.length ? "added" : "none";
  });
  task.catch(() => {});
  return Promise.race([task.catch(() => "none" as const), new Promise<"pending">((r) => setTimeout(() => r("pending"), FILTER_WAIT_MS).unref?.())]);
}

// ---- decisions ----

/** Why a No is refused: the sender is someone you know. */
export const KNOWN_SENDER = "You know this sender (a contact, a VIP, someone you wrote to or one of your own addresses), so their mail is not sent to Junk.";

/** A decision's address as kept: trimmed, lower case; null when it isn't an address. */
export function addressOf(s: string): string | null {
  const a = s.trim().toLowerCase();
  const at = a.indexOf("@");
  return a.length <= 320 && at > 0 && at < a.length - 1 && a.indexOf("@", at + 1) < 0 && !/\s/.test(a) ? a : null;
}

export interface Decided {
  address: string; decision: Decision;
  /** No: messages moved to Junk, and the Undo tokens of those moves (POST /api/undo/:token), one per account. */
  moved: number; undo: string[];
  /** No: whether a filter on the mail server now files their new mail into Junk ("added"), the filters could not be changed ("none": the sync moves it), or they are still being changed ("pending"). */
  filter?: "added" | "none" | "pending";
  /** No: the accounts whose mail from them could not be moved to Junk (it stays in their Inbox). */
  failed?: string[];
}

export async function decide(owner: string, address: string, decision: Decision, change: FilterChange = serverFilters): Promise<Decided> {
  if (decision === "no") {
    const { rows: [k] } = await pool.query(`select ${knownByYouSql("$1::text", "$2")} or ${vipSql("$1::text", "$2")} as known`, [address, owner]);
    if (k.known) throw httpError(409, KNOWN_SENDER);
  }
  await pool.query(
    `insert into screener (owner, address, decision, decided_at, decided_id) values ($1, $2, $3, now(), (select coalesce(max(id), 0) from messages))
     on conflict (owner, address) do update set decision = excluded.decision, decided_at = excluded.decided_at, decided_id = excluded.decided_id`,
    [owner, address, decision]);
  // the accounts with mail from them in the Inbox, with their Junk folder
  const { rows: found } = await pool.query(
    `select f.account_id, (select j.id from folders j where j.account_id = f.account_id and j.special_use = '\\Junk' order by j.id limit 1) as junk_id,
            (select j.path from folders j where j.account_id = f.account_id and j.special_use = '\\Junk' order by j.id limit 1) as junk_path,
            array_agg(m.id order by m.id) as ids
       from messages m join folders f on f.id = m.folder_id join accounts a on a.id = f.account_id
      where a.owner = $1 and f.special_use = '\\Inbox' and lower(m.from_addr) = $2 group by f.account_id`, [owner, address]);
  const out: Decided = { address, decision, moved: 0, undo: [] };
  if (decision === "no") {
    const failed: string[] = [];
    // each account on its own: one that fails keeps the others' moves, and their Undo
    for (const f of found) {
      if (!f.junk_id) continue;
      try {
        const r = await runBulk({ action: "move", messageIds: (f.ids as string[]).slice(0, 5000).map(String), targetFolderId: String(f.junk_id) });
        out.moved += r.affected;
        if (r.undo) out.undo.push(r.undo);
      } catch (e: any) {
        console.warn(`screener: could not move mail of a refused sender to Junk: ${e?.message ?? e}`);
        failed.push(String(f.account_id));
      }
    }
    if (failed.length) out.failed = failed;
    // the accounts their mail came to get the rule, where they have a Junk folder
    const targets = found.filter((f) => f.junk_path).map((f) => ({ accountId: String(f.account_id), junk: f.junk_path as string }));
    out.filter = await filtersFollow(owner, address, targets, { refuse: true }, change);
  } else {
    await filtersFollow(owner, address, [], { refuse: false }, change); // a No before this: its rules go
  }
  for (const f of found) publish({ type: "sync", accountId: String(f.account_id) });
  return out;
}

/** Forgets the decision about a sender (and a No's filter rules): they wait in the Screener again. Mail moved to Junk stays there. */
export async function undecide(owner: string, address: string, change: FilterChange = serverFilters): Promise<{ address: string; removed: boolean }> {
  const { rows: [gone] } = await pool.query("delete from screener where owner = $1 and address = $2 returning sieve_accounts", [owner, address]);
  const had = accountsOf(gone?.sieve_accounts);
  if (had.length) await filtersFollow(owner, address, [], { forgotten: had }, change);
  const { rows } = await pool.query("select id from accounts where owner = $1", [owner]);
  for (const r of rows) publish({ type: "sync", accountId: String(r.id) });
  return { address, removed: !!gone };
}

/** Forgets the No about each sender you have come to know since (or made a VIP): their mail comes to the Inbox again. */
export async function forgiveKnown(owner: string): Promise<number> {
  const { rows } = await pool.query(
    `select s.address from screener s where s.owner = $1 and s.decision = 'no' and (${knownByYouSql("s.address", "$1")} or ${vipSql("s.address", "$1")})`, [owner]);
  for (const r of rows) await undecide(owner, r.address).catch((e) => console.warn(`screener: could not forget a No: ${e?.message ?? e}`));
  return rows.length;
}

/**
 * After new mail came into an Inbox (UIDs above `afterUid`): what came from a sender you said No to after you did goes to
 * Junk (a filter on the mail server usually got there first). "After" is told by when the server received it
 * (`received`, by UID: the Date header is the sender's to write) and by the message being mirrored after the decision: a
 * message taken out of Junk again keeps when it was received, and stays. Senders you have come to know since are left alone.
 */
export async function screenNewMail(folderId: string, afterUid: number, received: Map<number, string>): Promise<number> {
  const { rows } = await pool.query(
    `select m.id, m.uid, f.account_id, s.decided_at,
            (select j.id from folders j where j.account_id = f.account_id and j.special_use = '\\Junk' order by j.id limit 1) as junk
       from messages m join folders f on f.id = m.folder_id join accounts a on a.id = f.account_id
       join screener s on s.owner = a.owner and s.address = lower(m.from_addr)
      where m.folder_id = $1 and m.uid > $2 and f.special_use = '\\Inbox' and s.decision = 'no' and m.id > s.decided_id
        and not ${knownByYouSql("s.address", "a.owner")} and not ${vipSql("s.address", "a.owner")}`, [folderId, afterUid]);
  const ids = rows.filter((r) => {
    const at = received.get(Number(r.uid));
    // (a server tells when it received a message to the second: the second of the decision counts as after it)
    return r.junk && (!at || +new Date(at) >= Math.floor(+r.decided_at / 1000) * 1000);
  });
  if (!ids.length) return 0;
  const accountId = String(ids[0].account_id);
  await runBulk({ action: "move", messageIds: ids.map((r) => String(r.id)), targetFolderId: String(ids[0].junk) });
  publish({ type: "sync", accountId });
  return ids.length;
}

// ---- what the Inbox shows ----

/** The Inbox folders a view covers (SQL on f and a): one account's, or every account's of the owner ($1). */
const scope = (accountId: string | null) => `a.owner = $1 and f.special_use = '\\Inbox'${accountId ? " and f.account_id = $2" : ""}`;

/** The unread mail in each tab, and the senders waiting in the Screener. */
async function counts(owner: string, accountId: string | null) {
  const args = accountId ? [owner, accountId] : [owner];
  const from = "from messages m join folders f on f.id = m.folder_id join accounts a on a.id = f.account_id";
  const [{ rows: [u] }, { rows: [w] }] = await Promise.all([
    pool.query(
      `select count(*) filter (where ${tabSql("m", "important", "$1")})::int as important, count(*) filter (where ${tabSql("m", "newsletters", "$1")})::int as newsletters,
              count(*) filter (where ${tabSql("m", "notifications", "$1")})::int as notifications
       ${from} where ${scope(accountId)} and not ('\\Seen' = any(m.flags))`, args),
    pool.query(`select count(distinct lower(m.from_addr))::int as n ${from} where ${scope(accountId)} and ${screenedSql("m", "$1")}`, args),
  ]);
  return { important: u.important as number, newsletters: u.newsletters as number, notifications: u.notifications as number, screener: w.n as number };
}

/** The senders waiting in the Screener, newest first, each with their newest message here. */
async function waiting(owner: string, accountId: string | null) {
  const { rows } = await pool.query(
    `select address, from_name, subject, date, id, account_id, folder_id, n, unread from (
       select lower(m.from_addr) as address, m.from_name, m.subject, m.date, m.id, f.account_id, m.folder_id,
              row_number() over (partition by lower(m.from_addr) order by m.date desc, m.id desc) as rn,
              count(*) over (partition by lower(m.from_addr))::int as n,
              count(*) filter (where not ('\\Seen' = any(m.flags))) over (partition by lower(m.from_addr))::int as unread
         from messages m join folders f on f.id = m.folder_id join accounts a on a.id = f.account_id
        where ${scope(accountId)} and ${screenedSql("m", "$1")}) w
      where rn = 1 order by date desc, id desc limit ${MAX_SENDERS}`, accountId ? [owner, accountId] : [owner]);
  return rows.map((r) => ({
    address: r.address as string, name: r.from_name as string, subject: r.subject as string, date: (r.date as Date).toISOString(),
    messageId: String(r.id), accountId: String(r.account_id), folderId: String(r.folder_id), count: r.n as number, unread: r.unread as number,
  }));
}

async function view(owner: string, accountId: string | null) {
  const on = await splitOn(owner);
  if (!on) return { splitInbox: false, counts: { important: 0, newsletters: 0, notifications: 0, screener: 0 }, senders: [] };
  const [c, senders] = await Promise.all([counts(owner, accountId), waiting(owner, accountId)]);
  return { splitInbox: true, counts: c, senders };
}

const decideSchema = z.object({ address: z.string().max(400), decision: z.enum(["yes", "no", "newsletter"]) });

export async function screenerRoutes(app: FastifyInstance) {
  /** Whether the split inbox is on, its counts, and the senders waiting in the Screener: one account's Inbox, or every Inbox. */
  app.get<{ Querystring: { accountId?: string } }>("/api/screener", async (req) => {
    const accountId = req.query.accountId || null;
    if (accountId && !(await pool.query("select 1 from accounts where id::text = $1 and owner = $2", [accountId, req.owner])).rowCount) throw httpError(404, "Account not found");
    return view(req.owner, accountId);
  });

  /** Turns the split inbox on or off. Turning it on gets the kinds of each Inbox's older mail going. */
  app.patch("/api/screener", async (req) => {
    const b = z.object({ splitInbox: z.boolean() }).parse(req.body);
    await pool.query(
      `insert into user_prefs (owner, split_inbox) values ($1, $2) on conflict (owner) do update set split_inbox = excluded.split_inbox`, [req.owner, b.splitInbox]);
    if (b.splitInbox) {
      const { rows } = await pool.query("select f.id from folders f join accounts a on a.id = f.account_id where a.owner = $1 and f.special_use = '\\Inbox'", [req.owner]);
      for (const r of rows) syncFolder(String(r.id)).catch(() => {});
    }
    return view(req.owner, null);
  });

  /** Decides about a sender (again): yes, newsletter or no. */
  app.post("/api/screener", async (req) => {
    const b = decideSchema.parse(req.body);
    const address = addressOf(b.address);
    if (!address) throw httpError(400, "That is not an email address");
    return decide(req.owner, address, b.decision);
  });

  /** The decisions made, newest first, so any can be forgotten again. */
  app.get("/api/screener/decisions", async (req) => {
    const { rows } = await pool.query("select address, decision, decided_at from screener where owner = $1 order by decided_at desc, address", [req.owner]);
    return rows.map((r) => ({ address: r.address as string, decision: r.decision as Decision, decidedAt: (r.decided_at as Date).toISOString() }));
  });

  /** Forgets the decision about a sender (and a No's filter rules). */
  app.delete<{ Params: { address: string } }>("/api/screener/:address", async (req) => {
    const address = addressOf(req.params.address);
    if (!address) throw httpError(404, "Not found");
    return undecide(req.owner, address);
  });
}
