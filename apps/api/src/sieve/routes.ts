import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { pool } from "../db.ts";
import { loadAccount } from "../accounts.ts";
import { decrypt, encrypt } from "../crypto.ts";
import { safePresets } from "../presets.ts";
import { withSieve, type SieveConn } from "./managesieve.ts";
import { MAX_ACTION_VALUE, SCRIPT_NAME, buildScript, configSchema, emptyConfig, readConfig, unsupported, type SieveConfig } from "./script.ts";

/** Filters and the out-of-office reply, kept as a Sieve script on the mail server (so they work while this app is closed). */

/** The Sieve server the administrator listed for this mail server, if any. */
const listedSieve = (imapHost: string) => safePresets().servers.find((x) => x.imap.host.toLowerCase() === imapHost.toLowerCase() && x.sieve)?.sieve;

/** Where and how to reach the Sieve service: the IMAP login by default, or a separate login when one is saved. */
async function conn(accountId: string, owner: string): Promise<SieveConn & { custom: boolean; separate: boolean }> {
  const cfg = await loadAccount(accountId, owner);
  const { rows: [s] } = await pool.query("select host, port, security, username, password_enc from sieve_settings where account_id = $1", [accountId]);
  const separate = !!(s?.username && s?.password_enc);
  // an administrator's mail-server list can say where Sieve is for these servers
  const listed = listedSieve(cfg.imap.host);
  const host = s?.host || listed?.host || cfg.imap.host;
  // the mail login goes only to the mail server it is for, or to the Sieve server listed for it: a server saved before the
  // account moved to another one is not used with it (a separate login keeps the server it was saved with)
  const known = [cfg.imap.host, listed?.host].some((h) => h?.trim().toLowerCase() === host.trim().toLowerCase());
  return {
    ...(separate || known ? {} : { refused: `Filters are set up on ${host}, but this account's mail server is now ${cfg.imap.host}, and your mail password only goes to your own mail server. Under Connection to the Sieve service, leave the server empty to use ${listed?.host ?? cfg.imap.host}, or enter a separate login for ${host}.` }),
    host, port: s?.port ?? listed?.port ?? 4190,
    security: s?.security ?? listed?.security ?? (cfg.imap.security === "none" ? "none" : "starttls"),
    username: separate ? s.username : cfg.imap.username, password: separate ? decrypt(s.password_enc) : cfg.imap.password, custom: !!s, separate,
  };
}
/** Before a script is saved: says in plain words what the server's filters can't do, rather than its own "unknown extension". */
function refuseUnsupported(script: string, extensions: string[]) {
  const message = unsupported(script, extensions);
  if (message) throw Object.assign(new Error(message), { statusCode: 400 });
}
const ownAddresses = async (accountId: string) => (await pool.query("select email from identities where account_id = $1", [accountId])).rows.map((r) => r.email as string);

/**
 * Changes to one account's filter script, one at a time: saving filters and pointing them at a renamed folder each read,
 * change and write the whole script, so two at once would lose one of the changes.
 */
const sieveQueue = new Map<string, Promise<unknown>>();
function oneAtATime<T>(accountId: string, fn: () => Promise<T>): Promise<T> {
  const run = (sieveQueue.get(accountId) ?? Promise.resolve()).catch(() => {}).then(fn);
  const tail = run.catch(() => {});
  sieveQueue.set(accountId, tail);
  void tail.then(() => { if (sieveQueue.get(accountId) === tail) sieveQueue.delete(accountId); });
  return run;
}

/**
 * Changes one account's filters by `change` (which says whether it changed anything), for rules the app adds itself (the
 * Screener's, screener.ts). Only this app's own script: when another script is active,
 * or this app's was switched off, the filters are left alone (false); with no script at all, this app's is made and switched on. Throws when the Sieve service can't be reached.
 */
export async function changeFilters(accountId: string, owner: string, change: (cfg: SieveConfig) => boolean): Promise<boolean> {
  const c = await conn(accountId, owner);
  return oneAtATime(accountId, () => withSieve(c, async (s) => {
    const scripts = await s.list();
    const ours = scripts.some((x) => x.name === SCRIPT_NAME);
    const active = scripts.find((x) => x.active)?.name ?? "";
    let cfg: SieveConfig | null;
    if (ours && active === SCRIPT_NAME) cfg = readConfig(await s.get(SCRIPT_NAME));
    else if (!ours && !active) cfg = emptyConfig();
    else return false; // another script is in charge, or the filters were switched off
    if (!cfg || !change(cfg)) return false;
    const script = buildScript(cfg, await ownAddresses(accountId));
    refuseUnsupported(script, s.extensions);
    await s.check(script);
    await s.put(SCRIPT_NAME, script);
    if (!active) await s.setActive(SCRIPT_NAME);
    return true;
  }));
}

export async function sieveRoutes(app: FastifyInstance) {
  app.get<{ Params: { id: string } }>("/api/accounts/:id/sieve", async (req) => {
    const c = await conn(req.params.id, req.owner);
    const connection = { host: c.host, port: c.port, security: c.security, separate: c.separate, custom: c.custom, username: c.separate ? c.username : "" };
    try {
      return await withSieve(c, async (s) => {
        const scripts = await s.list();
        const ours = scripts.find((x) => x.name === SCRIPT_NAME);
        const active = scripts.find((x) => x.active)?.name ?? "";
        const stored = ours ? readConfig(await s.get(SCRIPT_NAME)) : null;
        // whether the rules may look at the message text: a server that lists no extensions is not ruled out
        const body = !s.extensions.length || s.extensions.includes("body");
        return { available: true, connection, config: stored ?? emptyConfig(), active, body, oursActive: active === SCRIPT_NAME, hasOurs: !!ours, otherActive: active && active !== SCRIPT_NAME ? active : "", ownAddresses: await ownAddresses(req.params.id) };
      });
    } catch (e: any) { return { available: false, error: e.message, connection }; }
  });

  // Upload and switch on. The server checks the script first, so a mistake is reported instead of silently breaking mail delivery.
  app.put<{ Params: { id: string } }>("/api/accounts/:id/sieve", async (req) => {
    const cfg = configSchema.parse(req.body);
    const script = buildScript(cfg, await ownAddresses(req.params.id));
    const c = await conn(req.params.id, req.owner);
    const warnings = await oneAtATime(req.params.id, () => withSieve(c, async (s) => {
      refuseUnsupported(script, s.extensions);
      // the script is saved all the same, but may not do all it seems to: said to the person, each thing once
      const said = [await s.check(script), await s.put(SCRIPT_NAME, script)].filter((w) => w !== null);
      await s.setActive(SCRIPT_NAME);
      return [...new Set(said)];
    }));
    return { ok: true, script, ...(warnings.length ? { warnings } : {}) };
  });

  app.post<{ Params: { id: string } }>("/api/accounts/:id/sieve/disable", async (req) => {
    await withSieve(await conn(req.params.id, req.owner), (s) => s.setActive(""));
    return { ok: true };
  });

  app.put<{ Params: { id: string } }>("/api/accounts/:id/sieve/connection", async (req) => {
    const b = z.object({
      host: z.string().default(""), port: z.number().int().min(1).max(65535), security: z.enum(["none", "starttls", "tls"]),
      /** true: log in to Sieve with the mail (IMAP) login. false: with `username` and `password` (a blank password keeps the saved one). */
      useImapLogin: z.boolean().default(true), username: z.string().default(""), password: z.string().optional(),
    }).parse(req.body);
    const { rows: [old] } = await pool.query("select host, port, username, password_enc from sieve_settings where account_id = $1", [req.params.id]);
    const cfg = await loadAccount(req.params.id, req.owner);
    const host = b.host.trim().toLowerCase();
    let user = "", pw: string | null = null;
    if (b.useImapLogin) {
      // the mail password goes only to the mail server itself or to the Sieve server an administrator listed for it;
      // any other server gets a login of its own (entered here), so the mail password is never sent somewhere new
      const listed = listedSieve(cfg.imap.host)?.host.toLowerCase();
      if (host && host !== cfg.imap.host.toLowerCase() && host !== listed)
        throw Object.assign(new Error("To use another server for filters, enter its own user name and password."), { statusCode: 400 });
    } else {
      if (!b.username.trim()) throw Object.assign(new Error("Enter the user name for the Sieve service."), { statusCode: 400 });
      user = b.username.trim();
      // a blank password keeps the saved one only for the same server, port and login
      const server = (h: unknown) => (String(h ?? "") || cfg.imap.host).toLowerCase(); // (left empty: the mail server)
      const same = old && old.username === user && server(old.host) === server(host) && Number(old.port) === b.port;
      pw = b.password ? encrypt(b.password) : same ? old.password_enc : null;
      if (!pw) throw Object.assign(new Error("Enter the password for the Sieve service."), { statusCode: 400 });
    }
    await pool.query(
      `insert into sieve_settings (account_id, host, port, security, username, password_enc) values ($1,$2,$3,$4,$5,$6)
       on conflict (account_id) do update set host = excluded.host, port = excluded.port, security = excluded.security, username = excluded.username, password_enc = excluded.password_enc`,
      [req.params.id, b.useImapLogin ? b.host.trim() : b.host.trim() || cfg.imap.host, b.port, b.security, user, pw]);
    return { ok: true };
  });

  app.get<{ Params: { id: string } }>("/api/accounts/:id/sieve/script", async (req) => {
    const cfg = readConfig(await withSieve(await conn(req.params.id, req.owner), (s) => s.get(SCRIPT_NAME)));
    return { script: cfg ? buildScript(cfg, await ownAddresses(req.params.id)) : "" };
  });
}

/** True when `value` is the folder `path` or one inside it. */
const within = (value: string, path: string, delim: string) => value === path || (!!delim && value.startsWith(path + delim));

/**
 * After a folder was renamed or moved, point the filters that file mail into it (or into its subfolders) at the new place.
 * Filters use `fileinto :create`, so a stale rule would quietly bring the old folder back. Returns how many rules changed;
 * 0 when the account has no filters or the Sieve service cannot be reached (the rename itself has already happened).
 */
export async function renameInFilters(accountId: string, owner: string, from: string, to: string, delim: string): Promise<{ updated: number; skipped: number; failed?: boolean }> {
  const none = { updated: 0, skipped: 0 };
  const attempt = async () => {
    const c = await conn(accountId, owner);
    return oneAtATime(accountId, () => withSieve(c, async (s) => {
      if (!(await s.list()).some((x) => x.name === SCRIPT_NAME)) return none;
      const cfg = readConfig(await s.get(SCRIPT_NAME));
      if (!cfg) return none;
      let updated = 0, skipped = 0;
      for (const r of cfg.rules) for (const a of r.actions) {
        if ((a.type !== "move" && a.type !== "copy") || !within(a.value, from, delim)) continue;
        const next = to + a.value.slice(from.length);
        // a folder path longer than a filter may hold would make the saved filters unreadable: leave that rule as it is
        if (next.length > MAX_ACTION_VALUE) { skipped++; continue; }
        a.value = next; updated++;
      }
      if (updated) { const script = buildScript(cfg, await ownAddresses(accountId)); await s.check(script); await s.put(SCRIPT_NAME, script); }
      return { updated, skipped };
    }));
  };
  // A Sieve server that does not answer this once (busy, a dropped connection) gets a second try; after that the rename
  // says the filters could not be updated, so they are not left filing into a folder name that is gone without a word.
  try { return await attempt(); } catch { /* try once more */ }
  await new Promise((r) => setTimeout(r, 500));
  try { return await attempt(); } catch (e: any) {
    // no Sieve server for this account (nothing answers, or it does not take this login): there are no filters to update
    if (/Could not reach the Sieve server|Timed out connecting|Could not secure the connection|did not accept the login/.test(String(e?.message ?? ""))) return none;
    return { ...none, failed: true };
  }
}

/** How many filter rules file mail (or a copy) into `path` or a folder inside it (0 when the Sieve service cannot be reached). */
export async function filtersUsing(accountId: string, owner: string, path: string, delim: string): Promise<number> {
  try {
    return await withSieve(await conn(accountId, owner), async (s) => {
      if (!(await s.list()).some((x) => x.name === SCRIPT_NAME)) return 0;
      const cfg = readConfig(await s.get(SCRIPT_NAME));
      return (cfg?.rules ?? []).filter((r) => r.enabled && r.actions.some((a) => (a.type === "move" || a.type === "copy") && within(a.value, path, delim))).length;
    });
  } catch { return 0; }
}
