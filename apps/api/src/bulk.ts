import { READABLE_SQL } from "./acl.ts";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { pool } from "./db.ts";
import { loadAccount } from "./accounts.ts";
import { personalNamespace, withImap } from "./mail.ts";
import { copyUids, deleteUids, inKeptFolder, moveUids, storeFlags, validityOf } from "./uids.ts";
import { SNOOZED } from "./snooze.ts";
import { syncAccount, syncFolder, withAccountLock, withFolderFlags } from "./sync.ts";
import { LABEL_PREFIX } from "./labels.ts";
import { describeImapError } from "./imapError.ts";
import type { ImapFlow } from "imapflow";
import { rememberUndo, type UndoEntry } from "./undo.ts";

/**
 * Bulk actions. One IMAP connection, and one command per folder per chunk of UIDs, instead of one per message.
 * Targets can be explicit message ids, whole conversations (their messages in the given folder), or everything in a folder.
 * Moves report where the messages landed, so they can be undone.
 */

const httpError = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });
/** Moves, copies and deletes at once (each is kept for Undo); flag changes have no limit. */
const MAX_ROWS = 20_000;
const FLAG_ACTIONS = new Set(["read", "unread", "star", "unstar", "label", "unlabel"]);
const CHUNK = 500; // UIDs per IMAP command

const bodySchema = z.object({
  action: z.enum(["read", "unread", "star", "unstar", "move", "copy", "delete", "spam", "notspam", "snooze", "label", "unlabel"]),
  /** snooze: when to bring the messages back (ISO time) */
  until: z.string().datetime().optional(),
  /** label / unlabel: the label's slug */
  label: z.string().regex(/^[a-z0-9-]{1,40}$/).optional(),
  messageIds: z.array(z.string()).max(5000).default([]),
  threadIds: z.array(z.string()).max(5000).default([]),
  /** Context folder: where `threadIds` are resolved, and the target of scope "folder". */
  folderId: z.string().optional(),
  scope: z.enum(["selected", "folder"]).default("selected"),
  unreadOnly: z.boolean().optional(),
  targetFolderId: z.string().optional(),
});

const chunks = <T>(a: T[], n: number) => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n));
const uidSet = (rows: { uid: string }[]) => rows.map((r) => r.uid).join(",");

export async function bulkRoutes(app: FastifyInstance) {
  app.post("/api/messages/bulk", async (req) => runBulk(req.body));
}

/**
 * Runs a bulk action (`body` as POST /api/messages/bulk takes it). The caller has checked that the messages and folders
 * are the person's own (the route's ownership check, or the server acting on mail it found itself).
 */
export async function runBulk(body: unknown): Promise<{ affected: number; undo?: string | null }> {
  const b = bodySchema.parse(body);
  const flagOnly = FLAG_ACTIONS.has(b.action);
  // everything in a folder: only the messages the change is for ("Mark all as read" in a big folder touches its unread ones)
  const flagName = b.action === "read" || b.action === "unread" ? "\\Seen" : b.action === "star" || b.action === "unstar" ? "\\Flagged" : `${LABEL_PREFIX}${b.label ?? ""}`;
  const needs = !flagOnly ? "" : b.action === "read" || b.action === "star" || b.action === "label" ? "and not ($2 = any(m.flags))" : "and $2 = any(m.flags)";
  const cap = flagOnly ? "" : `limit ${MAX_ROWS + 1}`;

  // ---- resolve the target rows ----
  let rows: { id: string; uid: string; folder_id: string; flags: string[]; path: string; account_id: string; special_use: string | null; uidvalidity: string | null; message_id: string | null }[];
  const cols = `m.id, m.uid, m.folder_id, m.flags, m.message_id, f.path, f.account_id, f.special_use, f.uidvalidity`;
  if (b.scope === "folder") {
    if (!b.folderId) throw httpError(400, "folderId is required for scope=folder");
    ({ rows } = await pool.query(
      `select ${cols} from messages m join folders f on f.id = m.folder_id
       where m.folder_id = $1 and ${READABLE_SQL} ${b.unreadOnly ? "and not ('\\Seen' = any(m.flags))" : ""} ${needs} ${cap}`, flagOnly ? [b.folderId, flagName] : [b.folderId]));
  } else {
    if (b.threadIds.length && !b.folderId) throw httpError(400, "folderId is required with threadIds");
    ({ rows } = await pool.query(
      `select ${cols} from messages m join folders f on f.id = m.folder_id
       where (m.id = any($1::bigint[]) or (m.folder_id = $2 and m.thread_id = any($3::bigint[]))) and ${READABLE_SQL} ${cap}`,
      [b.messageIds, b.folderId ?? null, b.threadIds]));
  }
  if (!flagOnly && rows.length > MAX_ROWS) {
    throw httpError(400, `That is more than ${MAX_ROWS.toLocaleString("en-US")} messages, more than can be ${b.action === "copy" ? "copied" : b.action === "delete" ? "deleted" : "moved"} at once. Select fewer, and do the rest after.`);
  }
  if (!rows.length) return { affected: 0 };
  const accountId = rows[0]!.account_id;
  if (rows.some((r) => r.account_id !== accountId)) throw httpError(400, "All messages must belong to the same account");
  const cfg = await loadAccount(accountId);

  // ---- destination for move / copy / delete / spam ----
  const folderBy = async (sql: string, args: unknown[]) => {
    const { rows: [d] } = await pool.query(sql, args);
    return d ? { id: String(d.id), path: d.path as string } : null;
  };
  let dest: { id: string; path: string } | null = null;
  if (b.action === "move" || b.action === "copy") {
    if (!b.targetFolderId) throw httpError(400, "targetFolderId is required");
    dest = await folderBy("select id, path from folders where id = $1 and account_id = $2", [b.targetFolderId, accountId]);
    if (!dest) throw httpError(400, "Bad destination folder");
  } else if (b.action === "delete") {
    dest = await folderBy("select id, path from folders where account_id = $1 and special_use = '\\Trash'", [accountId]); // moved to Trash unless already there
  } else if (b.action === "spam") {
    dest = await folderBy("select id, path from folders where account_id = $1 and special_use = '\\Junk'", [accountId]);
    if (!dest) throw httpError(400, "This account has no Junk folder");
  } else if (b.action === "notspam") {
    dest = await folderBy("select id, path from folders where account_id = $1 and special_use = '\\Inbox'", [accountId]);
  } else if (b.action === "snooze") {
    if (!b.until || new Date(b.until) <= new Date()) throw httpError(400, "Choose a time in the future");
    const find = () => folderBy(`select f.id, f.path from folders f where f.account_id = $1 and f.special_use is null and ${SNOOZED}`, [accountId]);
    dest = await find();
    if (!dest) { // first time: make the folder on the server, then learn about it
      await withImap(cfg.imap, (c) => c.mailboxCreate(`${personalNamespace(c).prefix}Snoozed`)).catch(() => {});
      await syncAccount(accountId).catch(() => {});
      dest = await find();
      if (!dest) throw httpError(502, "Could not create the Snoozed folder on the mail server");
    }
  }
  if ((b.action === "label" || b.action === "unlabel") && !b.label) throw httpError(400, "label is required");

  const byFolder = new Map<string, typeof rows>();
  for (const r of rows) byFolder.set(String(r.folder_id), [...(byFolder.get(String(r.folder_id)) ?? []), r]);

  const unplaced: { ids: string[]; back: string }[] = []; // snoozed on a server that didn't say where they went
  const touched = new Set<string>();
  const undo: UndoEntry[] = [];
  let done = 0, failed: any = null; // refused part-way: what was done before counts, and the rest stays where it is
  await withImap(cfg.imap, async (c) => {
    for (const [folderId, list] of byFolder) {
      const path = list[0]!.path;
      const inTrash = list[0]!.special_use === "\\Trash";
      await inKeptFolder(c, { id: folderId, path, uidvalidity: list[0]!.uidvalidity }, list.map((r) => r.uid), async () => {
        touched.add(folderId);
        for (const part of chunks(list, CHUNK)) {
          const uids = uidSet(part);
          const ids = part.map((r) => r.id);
          if (b.action === "read" || b.action === "unread" || b.action === "star" || b.action === "unstar" || b.action === "label" || b.action === "unlabel") {
            const flag = b.action === "read" || b.action === "unread" ? "\\Seen" : b.action === "label" || b.action === "unlabel" ? `${LABEL_PREFIX}${b.label}` : "\\Flagged";
            const add = b.action === "read" || b.action === "star" || b.action === "label";
            await withFolderFlags(folderId, async () => { // see withFolderFlags: a sync must not put the old flags back
              await storeFlags(c, uids, add ? "add" : "remove", [flag]);
              await pool.query(
                add
                  ? "update messages set flags = array_append(array_remove(flags, $2), $2) where id = any($1::bigint[])"
                  : "update messages set flags = array_remove(flags, $2) where id = any($1::bigint[])",
                [ids, flag]);
            });
          } else if (b.action === "copy") {
            if (dest!.id !== folderId) { await copyUids(c, uids, dest!.path); touched.add(dest!.id); }
          } else if (b.action === "snooze" && dest && dest.id === folderId) {
            // already in Snoozed: just change when it comes back
            await pool.query("update snoozes set until = $3 where account_id = $1 and dest_folder_id = $4 and dest_uid = any($2::bigint[])", [accountId, part.map((r) => Number(r.uid)), b.until, folderId]);
          } else if (b.action === "move" || b.action === "spam" || b.action === "notspam" || b.action === "snooze" || (b.action === "delete" && dest && !inTrash)) {
            if (dest && dest.id !== folderId) {
              if (b.action === "spam") await c.messageFlagsAdd(uids, ["$Junk"], { uid: true });
              if (b.action === "notspam") { await c.messageFlagsRemove(uids, ["$Junk"], { uid: true }); await c.messageFlagsAdd(uids, ["$NotJunk"], { uid: true }); }
              const at = await moveUids(c, uids, dest.path);
              await pool.query("delete from messages where id = any($1::bigint[])", [ids]);
              touched.add(dest.id);
              const destUids = [...at.uids.values()];
              undo.push({ srcFolderId: folderId, srcPath: path, destFolderId: dest.id, destPath: dest.path, destUids, destUidvalidity: at.uidvalidity, unflag: b.action === "spam" ? ["$Junk"] : undefined, unsnooze: b.action === "snooze" });
              if (b.action === "snooze" && destUids.length) await rememberSnoozes(accountId, dest, destUids, at.uidvalidity, inTrash ? "INBOX" : path, b.until!);
              else if (b.action === "snooze") unplaced.push({ ids: part.map((r) => r.message_id).filter((x): x is string => !!x), back: inTrash ? "INBOX" : path });
            }
          } else { // delete, and there is no Trash or we are already in it: expunge (cannot be undone)
            await deleteUids(c, uids);
            await pool.query("delete from messages where id = any($1::bigint[])", [ids]);
          }
          done += part.length;
        }
      });
    }
    if (unplaced.length && dest) await findSnoozed(c, accountId, dest, unplaced, b.until!);
  }).catch((e) => { failed = e; });
  if (failed && !done) throw failed;

  // keep folder counters honest, and pick up moved/copied messages in their new folder
  const folderIds = [...touched];
  // under the account's lock, so a folder-list sync that read the counts before this change cannot write them back after it
  await withAccountLock(accountId, () => pool.query(
    `update folders f set total = (select count(*) from messages where folder_id = f.id),
       unseen = (select count(*) from messages where folder_id = f.id and not ('\\Seen' = any(flags)))
     where id = any($1::bigint[])`, [folderIds]));
  if (dest) syncFolder(dest.id).catch(() => {});
  if (failed) throw Object.assign(new Error(`${failed.statusCode ? failed.message : describeImapError(failed)} (${done.toLocaleString("en-US")} of ${rows.length.toLocaleString("en-US")} messages were done before that.)`), { statusCode: failed.statusCode ?? 502, expose: true });
  const token = undo.length ? rememberUndo(accountId, undo) : null;
  return { affected: rows.length, undo: token };
}

type Dest = { id: string; path: string };
const rememberSnoozes = (accountId: string, dest: Dest, uids: number[], uidvalidity: string | null, back: string, until: string) => pool.query(
  `insert into snoozes (account_id, dest_folder_id, dest_path, dest_uid, return_path, until, uidvalidity)
   select $1, $2, $3, u, $5, $6, $7 from unnest($4::bigint[]) as u`, [accountId, dest.id, dest.path, uids, back, until, uidvalidity]);

/**
 * A server without UIDPLUS doesn't say which UIDs the snoozed messages got: they are looked up by Message-ID, or they would
 * stay in Snoozed for good.
 */
async function findSnoozed(c: ImapFlow, accountId: string, dest: Dest, groups: { ids: string[]; back: string }[], until: string) {
  const lock = await c.getMailboxLock(dest.path);
  try {
    const validity = validityOf((c.mailbox as any)?.uidValidity);
    for (const g of groups) {
      const uids: number[] = [];
      for (const id of g.ids) { const hit = (await c.search({ header: { "message-id": id } }, { uid: true })) || []; if (hit.length) uids.push(hit[hit.length - 1]!); }
      if (uids.length) await rememberSnoozes(accountId, dest, uids, validity, g.back, until);
    }
  } finally { lock.release(); }
}
