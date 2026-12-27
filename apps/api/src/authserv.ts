import type { FastifyInstance } from "fastify";
import type { ImapFlow } from "imapflow";
import { z } from "zod";
import { pool } from "./db.ts";
import {
  domainOf, headerValues, newestSeen, parseAuth, parseServerNames, seenOf, SEEN_MAX, senderVerdict, suggestServerName, writesHost,
  type AuthInputs, type AuthResult, type Seen, type Trust,
} from "./phishing.ts";

/**
 * The account's "mail server name": the name its own receiving server writes when it checks a sender (SPF, DKIM, DMARC) in
 * an Authentication-Results header (its authserv-id, RFC 8601). Only results under that name are believed, as anyone can
 * write such a header into a message:
 *  - NCMAIL_AUTHSERV_ID, when set, decides for every account
 *  - else the names set for the account
 *  - else the mail server's host name, a guess: it confirms a sender once nearly all recent Inbox mail has it topmost,
 *    whoever sent it (`accounts.authserv_seen`, kept as mail is mirrored); before that only failed checks count
 * Another name seen on most recent mail (Gmail's servers write mx.google.com) is suggested, and believed only once the
 * person confirms it. Messages are judged from their stored headers each time, so a changed name holds for mail read before.
 */
const environment = () => (process.env.NCMAIL_AUTHSERV_ID ?? "").split(",").map((s) => s.trim().replace(/\.$/, "").toLowerCase()).filter(Boolean);

/** The columns trustFrom reads. */
export const TRUST_COLS = "a.imap_host, a.authserv_ids, a.authserv_seen";
export function trustFrom(a: { imap_host: string; authserv_ids: string[]; authserv_seen: Seen[] | null }): Trust {
  const env = environment();
  return { names: env.length ? env : a.authserv_ids, host: a.imap_host, hostSeen: writesHost(a.authserv_seen ?? [], a.imap_host) };
}
/** Whose results are believed for the account now. */
export async function trustOf(accountId: string): Promise<Trust> {
  const { rows: [a] } = await pool.query(`select ${TRUST_COLS} from accounts a where a.id = $1`, [accountId]);
  return a ? trustFrom(a) : { names: [], host: "", hostSeen: false };
}
/** What the account's receiving server said about a message's sender. */
export async function authOf(accountId: string, h: Partial<AuthInputs> | null | undefined): Promise<AuthResult> {
  return parseAuth(h?.authResults ?? [], h?.receivedSpf, await trustOf(accountId), h?.fromCount ?? 1);
}

/**
 * Looks once at the newest Inbox mail already mirrored, for an account that has mail from before names were kept: which
 * names it came under and, when that shows the server's, whether it confirms senders. So such an account goes on without
 * anybody doing anything. `client` has the folder open.
 */
export async function learnServerName(client: ImapFlow, folder: { id: string; account_id?: string; special_use?: string | null }): Promise<void> {
  if (folder.special_use !== "\\Inbox" || !folder.account_id) return;
  const { rows: [a] } = await pool.query(
    `select ${TRUST_COLS}, array(select lower(i.email) from identities i where i.account_id = a.id) || lower(a.email) as emails from accounts a where a.id = $1 and a.authserv_seen is null`, [folder.account_id]);
  if (!a) return;
  const { rows } = await pool.query("select uid from messages where folder_id = $1 and uid > 0 order by date desc, id desc limit $2", [folder.id, SEEN_MAX]);
  if (!rows.length) return; // (a first sync notes them as it stores them)
  const own = new Set<string>((a.emails as string[]).map(domainOf));
  const mail: { uid: number; at: number; results: string[]; from: string; count: number }[] = [];
  for await (const m of client.fetch(rows.map((r) => r.uid).join(","), { uid: true, envelope: true, internalDate: true, headers: ["authentication-results", "from"] }, { uid: true })) {
    const block = m.headers ? m.headers.toString() : "";
    mail.push({ uid: m.uid, at: +new Date(m.internalDate ?? m.envelope?.date ?? 0), results: headerValues(block, "authentication-results").slice(0, 20),
      from: m.envelope?.from?.[0]?.address ?? "", count: Math.max(m.envelope?.from?.length ?? 0, headerValues(block, "from").length) });
  }
  const seen = newestSeen([], mail.map((m) => seenOf(m.at, m.results, m.from, own)));
  const trust = trustFrom({ ...a, authserv_seen: seen });
  const confirmed = mail.filter((m) => senderVerdict(m.results, m.from, m.count, trust).confirmed).map((m) => m.uid);
  await pool.query("update accounts set authserv_seen = $2, senders_checked = senders_checked or $3 where id = $1", [folder.account_id, JSON.stringify(seen), confirmed.length > 0]);
  if (confirmed.length) await pool.query("update messages set unverified = false where folder_id = $1 and unverified and uid = any($2::bigint[])", [folder.id, confirmed]);
}

export async function authservRoutes(app: FastifyInstance) {
  const view = async (id: string) => {
    const { rows: [a] } = await pool.query(`select ${TRUST_COLS} from accounts a where a.id = $1`, [id]);
    if (!a) throw Object.assign(new Error("Account not found"), { statusCode: 404 });
    const env = environment(), trust = trustFrom(a), host = String(a.imap_host).trim().toLowerCase();
    const trusted = trust.names.length ? trust.names : trust.hostSeen ? [host] : [];
    const suggestion = trust.names.length ? null : suggestServerName(a.authserv_seen ?? []);
    return { ids: a.authserv_ids as string[], host, environment: env, suggestion: suggestion && !trusted.includes(suggestion) ? suggestion : null, trusted };
  };
  app.get<{ Params: { id: string } }>("/api/accounts/:id/authserv", (req) => view(req.params.id));
  /** Sets the names (several separated by commas); blank goes back to the mail server's host name. */
  app.put<{ Params: { id: string } }>("/api/accounts/:id/authserv", async (req) => {
    const ids = parseServerNames(z.object({ ids: z.string().max(2000) }).parse(req.body).ids);
    await pool.query("update accounts set authserv_ids = $2 where id = $1", [req.params.id, ids]);
    return view(req.params.id);
  });
}
