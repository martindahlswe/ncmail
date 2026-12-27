import type { FastifyInstance } from "fastify";
import { READABLE_SQL } from "./acl.ts";
import { pool } from "./db.ts";
import { SNOOZED } from "./snooze.ts";
import { LIST_COLS, listItem } from "./routes.ts";
import { markMuted } from "./mute.ts";
import { parseTab, tabSql } from "./screener.ts";

/**
 * Lists across every account the user has, newest first:
 *  - All inboxes: the Inbox of each account
 *  - the smart folders (`scope`): Starred, every account's starred mail, and Unread, every account's unread mail
 *  - VIPs (`/api/vips/messages`): mail from the people on the VIP list (vips.ts)
 * Trash, Junk and the Snoozed folder are left out of the smart folders, and for Unread also Sent and Drafts; only your own
 * folders (not those shared with you). Servers' virtual folders that hold the same messages again (Gmail's All Mail and
 * Starred: \All, \Flagged) are left out, so nothing is counted twice.
 */
export type SmartScope = "inbox" | "starred" | "unread";

const NOT_SNOOZED = `not ${SNOOZED}`;
/** The folders a list covers (SQL on `f`). */
export const SCOPE_FOLDERS: Record<SmartScope, string> = {
  inbox: "f.special_use = '\\Inbox'",
  starred: `coalesce(f.namespace, 'personal') = 'personal' and f.selectable and ${NOT_SNOOZED}
    and coalesce(f.special_use, '') not in ('\\Trash', '\\Junk', '\\All', '\\Flagged')`,
  unread: `coalesce(f.namespace, 'personal') = 'personal' and f.selectable and ${NOT_SNOOZED}
    and coalesce(f.special_use, '') not in ('\\Trash', '\\Junk', '\\Sent', '\\Drafts', '\\All', '\\Flagged')`,
};
/** Which of their messages it holds (SQL on `m`, written as the partial indexes in db.ts have it). */
const SCOPE_MESSAGES: Record<SmartScope, string> = {
  inbox: "",
  starred: "and '\\Flagged' = any(m.flags)",
  unread: "and not ('\\Seen' = any(m.flags))",
};
/** The folders the VIP list covers (SQL on `f`): those you may read, but not Trash, Junk, Drafts, Sent or Snoozed. */
export const VIP_FOLDERS = `${READABLE_SQL} and f.selectable and ${NOT_SNOOZED}
  and coalesce(f.special_use, '') not in ('\\Trash', '\\Junk', '\\Drafts', '\\Sent', '\\All', '\\Flagged')`;
/** True when the message `m` is from one of `owner`'s VIPs (the owner as parameter `$n`). */
export const fromVip = (n: number) => `lower(m.from_addr) in (select address from vips where owner = $${n})`;

export const parseScope = (s: unknown): SmartScope | null => (s === "starred" || s === "unread" ? s : s == null || s === "" || s === "inbox" ? "inbox" : null);

type ListQuery = { limit?: string; cursor?: string; filter?: string; sort?: string; category?: string };
const filterOf = (f?: string) => (f === "unread" ? "and not ('\\Seen' = any(m.flags))" : f === "starred" ? "and '\\Flagged' = any(m.flags)" : f === "attachments" ? "and m.has_attachments" : "");
function cursorOf(q: ListQuery): { v: string; id: string } | null {
  if (!q.cursor) return null;
  try {
    const c = JSON.parse(q.cursor);
    return typeof c?.v === "string" && /^\d{1,18}$/.test(String(c.id)) && !Number.isNaN(Date.parse(c.v)) ? { v: c.v, id: String(c.id) } : null;
  } catch { return null; } // start from the top
}

async function page(rows: any[], limit: number, extra: (r: any) => Record<string, unknown>) {
  const items = (await markMuted(rows.slice(0, limit))).map((r) => ({ ...listItem(r), ...extra(r) }));
  const last = rows[limit - 1];
  return { items, next: rows.length > limit ? { v: last.date.toISOString(), id: String(last.id), date: last.date.toISOString() } : null };
}

export async function unifiedRoutes(app: FastifyInstance) {
  app.get<{ Querystring: ListQuery & { scope?: string } }>("/api/unified/messages", async (req, reply) => {
    const q = req.query;
    const scope = parseScope(q.scope);
    if (!scope) { reply.code(404); return { error: "No such list" }; }
    const limit = Math.min(Math.max(Number(q.limit ?? 50) || 50, 1), 300);
    const asc = q.sort === "date_asc";
    const { rows: boxes } = await pool.query(
      `select f.id, f.name, f.account_id, a.name as account_name from folders f join accounts a on a.id = f.account_id
       where a.owner = $1 and ${SCOPE_FOLDERS[scope]} order by a.created_at, f.id`, [req.owner]);
    if (!boxes.length) return { items: [], next: null };
    const args: unknown[] = [limit + 1];
    const cur = cursorOf(q);
    if (cur) args.push(cur.v, cur.id);
    const dir = asc ? "asc" : "desc";
    const cursor = cur ? `and (m.date, m.id) ${asc ? ">" : "<"} ($2::timestamptz, $3::bigint)` : "";
    // All inboxes: one tab of the split inbox (screener.ts)
    const tab = scope === "inbox" ? parseTab(q.category) : null;
    const inTab = tab ? `and ${tabSql("m", tab, `$${args.push(req.owner)}`)}` : "";
    // each folder answers from its own (folder, date, id) index; the few results are then merged
    const parts = boxes.map((b) => `(select ${LIST_COLS}, ${Number(b.id)}::bigint as fid from messages m where m.folder_id = ${Number(b.id)} ${SCOPE_MESSAGES[scope]} ${filterOf(q.filter)} ${cursor} ${inTab} order by m.date ${dir}, m.id ${dir} limit $1)`);
    const { rows } = await pool.query(`select * from (${parts.join(" union all ")}) u order by date ${dir}, id ${dir} limit $1`, args);
    const by = new Map(boxes.map((b) => [String(b.id), b]));
    return page(rows, limit, (r) => { const b = by.get(String(r.fid))!; return { folderId: String(r.fid), folderName: b.name, accountId: b.account_id, accountName: b.account_name }; });
  });

  /** How many messages the smart folders Starred and Unread hold. */
  app.get("/api/unified/counts", async (req) => {
    const count = async (scope: SmartScope) => (await pool.query(
      `select count(*)::int as n from messages m join folders f on f.id = m.folder_id join accounts a on a.id = f.account_id
       where a.owner = $1 and ${SCOPE_FOLDERS[scope]} ${SCOPE_MESSAGES[scope]}`, [req.owner])).rows[0].n as number;
    const [starred, unread] = await Promise.all([count("starred"), count("unread")]);
    return { starred, unread };
  });

  /** The VIP smart folder: mail from VIPs in every account, newest first (or oldest, sort=date_asc). */
  app.get<{ Querystring: ListQuery }>("/api/vips/messages", async (req) => {
    const q = req.query;
    const limit = Math.min(Math.max(Number(q.limit ?? 50) || 50, 1), 300);
    const asc = q.sort === "date_asc";
    const args: unknown[] = [limit + 1, req.owner];
    const cur = cursorOf(q);
    if (cur) args.push(cur.v, cur.id);
    const dir = asc ? "asc" : "desc";
    const cursor = cur ? `and (m.date, m.id) ${asc ? ">" : "<"} ($3::timestamptz, $4::bigint)` : "";
    const { rows } = await pool.query(
      `select ${LIST_COLS}, f.id as fid, f.name as fname, a.id as aid, a.name as aname from messages m
         join folders f on f.id = m.folder_id join accounts a on a.id = f.account_id
       where a.owner = $2 and ${fromVip(2)} and ${VIP_FOLDERS} ${filterOf(q.filter)} ${cursor}
       order by m.date ${dir}, m.id ${dir} limit $1`, args);
    return page(rows, limit, (r) => ({ folderId: String(r.fid), folderName: r.fname, accountId: r.aid, accountName: r.aname }));
  });
}
