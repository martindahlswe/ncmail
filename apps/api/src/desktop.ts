import type { FastifyInstance, FastifyRequest } from "fastify";
import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { pool } from "./db.ts";
import { dropNcLink, getNcLink, httpError, ncBase } from "./nextcloud/link.ts";

/**
 * The desktop app (Brevduva, github.com/martindahlswe/brevduva) runs this service as a private child process for one person on one machine, in single-user mode.
 * It hands the service a random token (NCMAIL_DESKTOP_TOKEN) at every start and adds it to every request its own window makes,
 * so other programs and web pages on the same machine cannot use the API even though it listens on the loopback address.
 */
const TOKEN = process.env.NCMAIL_DESKTOP_TOKEN ?? "";
delete process.env.NCMAIL_DESKTOP_TOKEN;
if (TOKEN && TOKEN.length < 32) throw new Error("NCMAIL_DESKTOP_TOKEN must be at least 32 characters");

export const desktopMode = () => TOKEN !== "";

/** The request carries the desktop app's token (always true outside the desktop app). */
export function desktopAllowed(req: FastifyRequest): boolean {
  if (!TOKEN) return true;
  const got = Buffer.from(String(req.headers["x-ncmail-desktop"] ?? ""));
  const want = Buffer.from(TOKEN);
  return got.length === want.length && timingSafeEqual(got, want);
}

/** For the desktop app's own process: the dock badge and native notifications about new mail. */
export async function desktopRoutes(app: FastifyInstance) {
  if (!desktopMode()) return;

  // The desktop app's own settings. The Nextcloud address is one of them: inside Nextcloud it comes from NEXTCLOUD_URL, set by
  // the administrator; on the desktop the user enters it, and Files, Contacts and invitations work through it as they do there.
  await pool.query("create table if not exists desktop_settings (key text primary key, value text not null)");
  const { rows: [saved] } = await pool.query("select value from desktop_settings where key = 'nextcloud_url'");
  if (saved) process.env.NEXTCLOUD_URL = saved.value; else delete process.env.NEXTCLOUD_URL;

  app.get("/api/desktop/nextcloud", async () => ({ url: ncBase() }));

  app.put("/api/desktop/nextcloud", async (req) => {
    const url = nextcloudAddress(z.object({ url: z.string().min(1).max(500) }).parse(req.body).url);
    const name = await probeNextcloud(url);
    // a connection made to another Nextcloud does not carry over: forget it (and take its app password back) first
    if (url !== ncBase() && (await getNcLink(""))) { const d = dropNcLink(""); await d.removed; await d.revoked; }
    await pool.query("insert into desktop_settings (key, value) values ('nextcloud_url', $1) on conflict (key) do update set value = excluded.value", [url]);
    process.env.NEXTCLOUD_URL = url;
    return { url, name };
  });

  app.delete("/api/desktop/nextcloud", async (_req, reply) => {
    const d = dropNcLink("");
    await d.removed;
    await d.revoked;
    await pool.query("delete from desktop_settings where key = 'nextcloud_url'");
    delete process.env.NEXTCLOUD_URL;
    reply.code(204);
  });

  app.get("/api/desktop/unread", async () => {
    const { rows: [r] } = await pool.query(
      `select coalesce(sum(f.unseen), 0)::int as n from folders f join accounts a on a.id = f.account_id where a.owner = '' and f.special_use = '\\Inbox'`);
    return { unread: r.n };
  });

  // New mail in the inboxes, each message handed out once ("new"); ones handed out before and since read, moved or deleted come
  // back as "done" so their notification can be taken away. The same bookkeeping as Nextcloud's notifications (internal.ts).
  app.post("/api/desktop/notifications", async () => {
    const client = await pool.connect();
    try {
      await client.query("begin");
      await client.query("delete from new_mail where (delivered_at is null and created_at < now() - interval '1 day') or delivered_at < now() - interval '14 days'");
      const { rows: fresh } = await client.query(
        `with picked as (select message_id from new_mail where delivered_at is null and owner = '' order by message_id limit 50 for update skip locked)
         update new_mail n set delivered_at = now() from picked where n.message_id = picked.message_id returning n.message_id`);
      const ids = fresh.map((r) => r.message_id);
      const { rows: info } = ids.length ? await client.query(
        `select m.id, m.subject, m.from_name, m.from_addr, m.date, a.name as account, ('\\Seen' = any(m.flags)) as seen,
                coalesce(p.notify_new_mail, true) as wanted
           from messages m join folders f on f.id = m.folder_id join accounts a on a.id = f.account_id
           left join user_prefs p on p.owner = a.owner
          where m.id = any($1::bigint[])`, [ids]) : { rows: [] as any[] };
      const items = info.filter((m) => !m.seen && m.wanted)
        .map((m) => ({ id: String(m.id), subject: m.subject, from: m.from_name || m.from_addr, account: m.account, date: m.date }));
      const announced = new Set(items.map((i) => i.id));
      const skipped = ids.filter((id) => !announced.has(String(id)));
      if (skipped.length) await client.query("delete from new_mail where message_id = any($1::bigint[])", [skipped]);
      const { rows: done } = await client.query(
        `delete from new_mail n
          where n.owner = '' and n.delivered_at is not null and not (n.message_id = any($1::bigint[])) and (
            not exists (select 1 from messages m join folders f on f.id = m.folder_id
                         where m.id = n.message_id and f.special_use = '\\Inbox' and not ('\\Seen' = any(m.flags)))
            or exists (select 1 from user_prefs p where p.owner = n.owner and not p.notify_new_mail))
          returning n.message_id`, [ids]);
      await client.query("commit");
      return { new: items, done: done.map((r) => String(r.message_id)) };
    } catch (e) {
      await client.query("rollback");
      throw e;
    } finally {
      client.release();
    }
  });
}

/** A host on this machine or the local network, where plain http is accepted (a Nextcloud at home, a test instance). */
const localHost = (h: string) => /^(localhost|127\.\d+\.\d+\.\d+|\[::1\]|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)$/i.test(h) || /\.(local|lan|home\.arpa)$/i.test(h);

/**
 * The address the user typed, as the base address of their Nextcloud: https:// added when left out, and anything after the
 * Nextcloud itself (a page they copied, such as /index.php/apps/files) taken off. Plain http only on the local network.
 */
export function nextcloudAddress(input: string): string {
  let s = input.trim();
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `https://${s}`;
  let u: URL;
  try { u = new URL(s); } catch { throw httpError(400, "That is not a web address. Enter your Nextcloud's address, for example https://cloud.example.com"); }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw httpError(400, "Enter an https:// address.");
  if (u.username || u.password) throw httpError(400, "Leave your user name and password out of the address: you sign in to Nextcloud in the next step.");
  if (u.protocol === "http:" && !localHost(u.hostname)) throw httpError(400, "Use https:// for a Nextcloud on the internet: over plain http your password would travel unencrypted.");
  const path = u.pathname.replace(/\/(index\.php|apps|login|settings|remote\.php|ocs|status\.php)(\/.*)?$/i, "").replace(/\/+$/, "");
  return `${u.protocol}//${u.host}${path}`;
}

/** Checks that the address answers like a Nextcloud (its status.php); returns its product name. */
async function probeNextcloud(url: string): Promise<string> {
  const r = await fetch(`${url}/status.php`, { redirect: "manual", signal: AbortSignal.timeout(10_000) })
    .catch((e) => { throw httpError(400, `Could not reach ${url} (${e?.cause?.code ?? e?.message}).`); });
  if (r.status >= 300 && r.status < 400) {
    const to = r.headers.get("location") ?? "";
    throw httpError(400, `${url} sends visitors on to another address${to ? ` (${to.replace(/\/status\.php.*$/, "")})` : ""}. Enter that one instead.`);
  }
  const j: any = await r.json().catch(() => null);
  if (!r.ok || !j || typeof j.installed !== "boolean") throw httpError(400, `${url} does not answer like a Nextcloud. Check the address.`);
  if (!j.installed) throw httpError(400, "That Nextcloud is not set up yet.");
  if (j.maintenance) throw httpError(400, "That Nextcloud is in maintenance mode. Try again later.");
  return String(j.productname || "Nextcloud");
}
