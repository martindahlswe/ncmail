import type { ImapFlow } from "imapflow";
import { decodePath, encodePath } from "imapflow/lib/tools";
import { pool } from "./db.ts";
import { isConnectionLost } from "./mail.ts";

/**
 * Shared folders: IMAP namespaces (RFC 2342) and access control lists (RFC 4314).
 * Folders in another user's namespace ("Shared/anna/Projects") or a shared namespace are someone else's: they never act as your
 * Sent or Trash, and what you may do in them depends on the rights the server grants (MYRIGHTS).
 */
export type NamespaceKind = "personal" | "other" | "shared";

export function namespaceOf(client: ImapFlow, path: string): { kind: NamespaceKind; owner: string | null } {
  const ns: any = client.namespaces ?? {};
  // the prefixes come as the server writes them, in modified UTF-7 ("Andras l&AOU-dor/"); paths are decoded
  const prefixOf = (n: any) => decodePath(client, String(n.prefix ?? ""));
  const match = (list: any) => (Array.isArray(list) ? list : []).map(prefixOf).filter((p: string) => p !== "")
    .sort((a: string, b: string) => b.length - a.length)
    .find((p: string) => path === p.replace(/[./]$/, "") || path.startsWith(p));
  const other = match(ns.other);
  if (other) {
    const rest = path.slice(other.length);
    const delim = (Array.isArray(ns.other) ? ns.other.find((n: any) => prefixOf(n) === other)?.delimiter : null) || "/";
    return { kind: "other", owner: path.length > other.length ? rest.split(delim)[0] || null : null };
  }
  if (match(ns.shared)) return { kind: "shared", owner: null };
  return { kind: "personal", owner: null };
}

/** NCMAIL_NO_ACL turns the ACL commands off (for a server that crashes on them): shared folders then work without rights or sharing. */
export const supportsAcl = (client: ImapFlow) => !process.env.NCMAIL_NO_ACL && (client.capabilities?.has("ACL") ?? false);

/**
 * Someone else's folders whose connection dropped while the server was asked about them (MYRIGHTS, GETACL, STATUS, a test open).
 * One drop can be the network; a second within a day means the server itself ends the session there (one has crashed on
 * MYRIGHTS for some shared folders), so those commands are not sent for that folder for a week. Its rights stay the last
 * known ones, or read-only when none are known.
 */
export const QUARANTINE_SQL = "(f.drops >= 2 and f.dropped_at > now() - interval '7 days')";
export const isQuarantined = (f: { drops?: number | null; dropped_at?: Date | string | null }) =>
  (f.drops ?? 0) >= 2 && !!f.dropped_at && Date.now() - new Date(f.dropped_at).getTime() < 7 * 86_400_000;
export const QUARANTINE_RIGHTS = "lr";
/** Record a dropped connection for this folder. Returns whether the folder is now quarantined. */
export async function noteDrop(accountId: string, path: string): Promise<boolean> {
  const { rows: [r] } = await pool.query(
    `update folders set drops = case when dropped_at > now() - interval '1 day' then drops + 1 else 1 end, dropped_at = now()
      where account_id = $1 and path = $2 returning id, drops`, [accountId, path]);
  if (r && r.drops === 2) console.warn(`folder ${r.id}: the mail server closed the connection twice while asked about it; not asking again for a week`);
  return !!r && r.drops >= 2;
}
/** The error a command failed with is the connection itself going away (the server may have crashed on it). */
export const droppedOn = (client: ImapFlow, e: unknown) => isConnectionLost(e) || !client.usable;

/** Rights that do not include reading the messages (null means the server did not say, or a personal folder: readable). */
export const lacksRead = (rights: string | null | undefined) => rights != null && !rights.includes("r");
/**
 * SQL condition on folders (alias `f`): its mail may be shown. Mail of a folder you can no longer read is not served.
 * Unknown rights count as readable only for your own folders and for someone else's that can still be opened: a shared
 * folder the server now lists only as a parent (not selectable) was taken back, even though it reports no rights.
 */
export const READABLE_SQL = "((f.rights is null and (coalesce(f.namespace, 'personal') = 'personal' or f.selectable)) or strpos(f.rights, 'r') > 0)";
/** The server refused because of missing rights (RFC 5530 NOPERM). */
export const isNoPerm = (e: any) => {
  const code = e?.serverResponseCode ?? e?.response?.attributes?.[0]?.section?.[0]?.value;
  return String(code ?? "").toUpperCase() === "NOPERM" || /\bNOPERM\b/.test(`${e?.responseText ?? ""} ${typeof e?.response === "string" ? e.response : ""}`);
};

/** Your rights in a folder ("lrs" = look up, read, keep seen), or null when the server does not say. */
export async function myRights(client: ImapFlow, path: string): Promise<string | null> {
  let rights: string | null = null;
  try {
    const r: any = await (client as any).exec("MYRIGHTS", [{ type: "STRING", value: encodePath(client, path) }], {
      untagged: { MYRIGHTS: async (u: any) => { rights = String(u.attributes?.[1]?.value ?? ""); } },
    });
    r.next();
  } catch (e) {
    // a refusal means unknown rights; the connection going away is the caller's to handle (see noteDrop)
    if (droppedOn(client, e)) throw e;
    return null;
  }
  return rights == null ? null : modernRights(rights);
}

/**
 * Rights as RFC 4314 has them. Servers from before it (RFC 2086) know "c" (create and delete folders) where it has "k" and "x",
 * and "d" (delete messages) where it has "t" and "e". Newer servers may add the old letters next to the new ones.
 */
export function modernRights(rights: string): string {
  if (/[kxte]/.test(rights)) return rights;
  return [...new Set([...rights].flatMap((r) => (r === "c" ? ["k", "x"] : r === "d" ? ["t", "e", "x"] : [r])))].join("");
}
/** The same for a server that only knows the old letters. */
export function legacyRights(rights: string): string {
  return [...new Set([...rights].map((r) => (r === "k" || r === "x" ? "c" : r === "t" || r === "e" ? "d" : r)))].join("");
}
/** RFC 4314 servers list a RIGHTS= capability ("RIGHTS=texk"). */
const hasModernRights = (client: ImapFlow) => [...client.capabilities.keys()].some((c) => c.toUpperCase().startsWith("RIGHTS="));

export interface AclEntry { identifier: string; rights: string }

export async function getAcl(client: ImapFlow, path: string): Promise<AclEntry[]> {
  const out: AclEntry[] = [];
  const r: any = await (client as any).exec("GETACL", [{ type: "STRING", value: encodePath(client, path) }], {
    untagged: {
      ACL: async (u: any) => {
        const a = (u.attributes ?? []).slice(1).map((x: any) => String(x?.value ?? ""));
        for (let i = 0; i + 1 < a.length; i += 2) out.push({ identifier: a[i]!, rights: modernRights(a[i + 1]!) });
      },
    },
  });
  r.next();
  return out;
}

export async function setAcl(client: ImapFlow, path: string, identifier: string, rights: string) {
  const r: any = await (client as any).exec("SETACL", [
    { type: "STRING", value: encodePath(client, path) }, { type: "STRING", value: identifier }, { type: "STRING", value: hasModernRights(client) ? rights : legacyRights(rights) },
  ]);
  r.next();
}

export async function deleteAcl(client: ImapFlow, path: string, identifier: string) {
  const r: any = await (client as any).exec("DELETEACL", [{ type: "STRING", value: encodePath(client, path) }, { type: "STRING", value: identifier }]);
  r.next();
}

/** What sharing a folder grants: reading it, or also changing it (flags, adding, deleting). Never sharing or creating folders. */
export const ACCESS = { read: "lrs", write: "lrswipte" } as const;
export const accessOf = (rights: string): "read" | "write" | "other" =>
  [..."lrswite"].every((c) => rights.includes(c)) ? "write" : [..."lr"].every((c) => rights.includes(c)) ? "read" : "other";
