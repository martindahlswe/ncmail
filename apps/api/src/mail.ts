import { describeImapError, isImapRefusal } from "./imapError.ts";
import { createHmac, randomBytes } from "node:crypto";
import net, { type LookupFunction } from "node:net";
import { AsyncLocalStorage } from "node:async_hooks";
import { ImapFlow } from "imapflow";
import nodemailer from "nodemailer";
import type { ServerConfig, TestResult } from "@ncmail/shared";
import { guardedLookup, guardHost, requireTls } from "./netguard.ts";
import { SERVICE_VERSION } from "./compat.ts";

/**
 * An IMAP client for a server that passed the address check. `lookup` (from guardedLookup) makes the socket connect only to the
 * checked addresses; ImapFlow hands its `tls` options to net/tls.connect, and keeps the host name for SNI and certificate checks.
 */
export function imapClient(c: ServerConfig, lookup: LookupFunction | undefined, extra: Record<string, unknown> = {}) {
  const client = new ImapFlow({
    host: c.host,
    ...(lookup ? { tls: { lookup } } : {}),
    port: c.port,
    secure: c.security === "tls",
    doSTARTTLS: c.security === "starttls" ? true : c.security === "none" ? false : undefined,
    auth: { user: c.username, pass: c.password },
    logger: false,
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 30_000,
    // the ID command (RFC 2971): server logs name this program, not the IMAP library it is built on
    clientInfo: { name: "NCMail", version: SERVICE_VERSION, vendor: false, "support-url": "https://github.com/martindahlswe/ncmail/issues" },
    ...extra,
  });
  watchDrops(client, loginKey(c));
  return client;
}

/**
 * Connections the server ends soon after they were opened, again and again (a server process that crashes on something this
 * service asks), must not be opened again at once each time: that turns one problem into thousands of crashes a day. A drop
 * counts when the server, not this service, closed a connection that had been signed in for less than SHORT_LIVED_MS. From the
 * third such drop in a row, new connections for that login wait: 10 seconds, then twice as long each time, at most 10 minutes.
 * A quiet DROP_RESET_MS starts over. (A connection a firewall drops after long silence is not short-lived, and does not count.)
 * Only background work waits (runInBackground: the background sync, the IDLE watcher's syncs); what a person asks for connects
 * as before. Background work refused while waiting fails as a lost connection ("ImapBackoff"), and is tried again later like one.
 */
const SHORT_LIVED_MS = 120_000;
const DROP_RESET_MS = 15 * 60_000;
const DROP_BASE_MS = () => Number(process.env.NCMAIL_RECONNECT_BACKOFF_MS) || 10_000;
const DROP_MAX_MS = 10 * 60_000;
const drops = new Map<string, { streak: number; last: number }>();
const loginKey = (c: ServerConfig) => `${c.host.toLowerCase()}:${c.port}:${c.username.toLowerCase()}`;
function watchDrops(client: ImapFlow, key: string) {
  let opened = 0;
  const connect = client.connect.bind(client);
  client.connect = async () => { await connect(); opened = Date.now(); };
  client.once("close", () => {
    const now = Date.now();
    if (!opened || client.closedByClient || now - opened > SHORT_LIVED_MS) return;
    const d = drops.get(key);
    drops.set(key, { streak: d && now - d.last < DROP_RESET_MS ? d.streak + 1 : 1, last: now });
  });
}
const backgroundWork = new AsyncLocalStorage<boolean>();
/** Run work that nobody is waiting for: it holds back while the server keeps closing connections (see reconnectDelay). */
export const runInBackground = <T>(fn: () => Promise<T>) => backgroundWork.run(true, fn);
/** How long to wait before opening another connection for this login, in milliseconds (0: now). */
export function reconnectDelay(c: ServerConfig): number {
  const key = loginKey(c), d = drops.get(key);
  if (!d) return 0;
  if (Date.now() - d.last >= DROP_RESET_MS) { drops.delete(key); return 0; }
  if (d.streak < 3) return 0;
  return Math.max(0, d.last + Math.min(DROP_BASE_MS() * 2 ** (d.streak - 3), DROP_MAX_MS) - Date.now());
}

/**
 * An SMTP transport for a server that passed the address check. Nodemailer resolves names itself and has no lookup hook, so it
 * is given one checked address to connect to, with the host name as the TLS server name (SNI and certificate checks).
 */
export async function smtpTransport(c: ServerConfig, what = "outgoing mail server") {
  const addrs = await guardHost(c.host, what, undefined, { kind: "smtp", port: c.port });
  return nodemailer.createTransport({
    host: addrs?.[0]?.address ?? c.host,
    ...(addrs && !net.isIP(c.host.replace(/^\[|\]$/g, "")) ? { servername: c.host } : {}),
    port: c.port,
    secure: c.security === "tls",
    requireTLS: c.security === "starttls",
    ignoreTLS: c.security === "none",
    auth: { user: c.username, pass: c.password },
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 30_000,
  });
}

const msg = (e: unknown) => {
  if (isImapRefusal(e)) return describeImapError(e, "sign in");
  const x = e as { responseText?: string; message?: string };
  return x?.responseText || x?.message || String(e);
};

export async function testConnections(imap: ServerConfig, smtp: ServerConfig): Promise<TestResult> {
  const result: TestResult = { imap: { ok: false }, smtp: { ok: false } };
  // refused before anything is contacted (a blocked address, or unencrypted where encryption is required)
  requireTls(imap.security, "mail server"); requireTls(smtp.security, "outgoing mail server");
  const imapLookup = await guardedLookup(imap.host, "mail server", undefined, { kind: "imap", port: imap.port });
  const transport = await smtpTransport(smtp);

  const client = imapClient(imap, imapLookup);
  client.on("error", () => {});
  try {
    await client.connect();
    const caps = client.capabilities;
    result.imap = {
      ok: true,
      capabilities: {
        condstore: caps.has("CONDSTORE") || caps.has("QRESYNC"),
        qresync: caps.has("QRESYNC"),
        idle: caps.has("IDLE"),
        move: caps.has("MOVE"),
      },
    };
    await client.logout();
  } catch (e) {
    result.imap = { ok: false, error: msg(e) };
  }

  try {
    await transport.verify();
    result.smtp = { ok: true };
  } catch (e) {
    result.smtp = { ok: false, error: msg(e) };
  }
  return result;
}

/**
 * Like withImap, but when the connection turns out to be gone, run `fn` once more on a new one. Only for work that is safe to
 * repeat (syncing reads the server and writes the mirror idempotently); not for appends or sends.
 */
export async function withImapRetry<T>(cfg: ServerConfig, fn: (c: ImapFlow, lastTry: boolean) => Promise<T>): Promise<T> {
  try { return await withImap(cfg, (c) => fn(c, false)); }
  catch (e) {
    if (!isConnectionLost(e)) throw e;
    return withImap(cfg, (c) => fn(c, true), { fresh: true });
  }
}

/**
 * Run `fn` on a pooled IMAP connection. Opening a connection (TCP + TLS + login) is the slowest part of most
 * single actions, so up to MAX_IDLE are kept warm per server login for IDLE_MS. A connection that threw is closed, not reused.
 * Long-running work (the body indexer) simply holds one connection while others are created for concurrent actions.
 */
interface Idle { c: ImapFlow; timer: ReturnType<typeof setTimeout> }
const idlePool = new Map<string, Idle[]>();
let imapInUse = 0;
/** Pooled IMAP connections, for the metrics endpoint: in use right now, and waiting idle for the next request. */
export const imapPoolStats = () => ({ inUse: imapInUse, idle: [...idlePool.values()].reduce((n, l) => n + l.length, 0) });
const MAX_IDLE = 2;
const IDLE_MS = 60_000;
// A connection is replaced after this long even while it keeps being used: servers cache some things per session (for example
// which users shared folders with you), so a session that lives forever would never see them change.
const MAX_AGE_MS = () => Number(process.env.NCMAIL_IMAP_MAX_AGE_MS) || 120_000;
const born = new WeakMap<ImapFlow, number>();
// keyed with a secret of this process, full length: a pooled, signed-in connection is only reused with the exact password
const POOL_SECRET = randomBytes(32);
const poolKey = (c: ServerConfig) => `${c.host}:${c.port}:${c.security}:${c.username}:${createHmac("sha256", POOL_SECRET).update(c.password).digest("base64url")}`;
const closeQuietly = (c: ImapFlow) => c.logout().catch(() => c.close());

/** The connection itself is gone (dropped by the server, a firewall or the network): the work never reached the server. */
const LOST = new Set(["NoConnection", "EConnectionClosed", "StateLogout", "ECONNRESET", "EPIPE", "ImapBackoff"]);
export const isConnectionLost = (e: any) => LOST.has(e?.code);

// Mail servers refuse logins past a per-user limit (Dovecot: 10 per user and address, Gmail: 15), and the refused ones fail
// whatever asked for them. Pooled connections per login are capped below that: past the cap a request waits for one to be
// handed back, and after SLOT_WAIT_MS gives up with an error rather than open one more. The one exception is work that
// already holds a connection for this login and asks for another while it still holds it (waiting there could wait for
// itself): `holding` follows each connection through the code it runs, so such a request opens one past the cap.
const MAX_CONNECTIONS = () => Number(process.env.NCMAIL_IMAP_MAX_CONNECTIONS) || 6;
const SLOT_WAIT_MS = 60_000;
interface Held { key: string; active: boolean }
const holding = new AsyncLocalStorage<readonly Held[]>();
const holdsAlready = (key: string) => (holding.getStore() ?? []).some((h) => h.active && h.key === key);
const openCount = new Map<string, number>();
const slotWaiters = new Map<string, (() => void)[]>();
const wakeOne = (key: string) => slotWaiters.get(key)?.shift()?.();
const waitForSlot = (key: string, ms: number) => new Promise<void>((resolve) => {
  const list = slotWaiters.get(key) ?? [];
  const done = () => { clearTimeout(t); const i = list.indexOf(done); if (i >= 0) list.splice(i, 1); resolve(); };
  const t = setTimeout(done, ms);
  list.push(done); slotWaiters.set(key, list);
});

export async function withImap<T>(cfg: ServerConfig, fn: (c: ImapFlow) => Promise<T>, opts: { fresh?: boolean } = {}): Promise<T> {
  const key = poolKey(cfg);
  let c: ImapFlow | undefined;
  for (const deadline = Date.now() + SLOT_WAIT_MS; ;) {
    c = opts.fresh ? undefined : await takeIdle(key);
    if (c || (openCount.get(key) ?? 0) < MAX_CONNECTIONS() || holdsAlready(key)) break;
    if (Date.now() >= deadline) throw Object.assign(new Error("The mail server is busy with this account's other requests. Try again in a moment."), { code: "ImapBusy", statusCode: 503 });
    await waitForSlot(key, deadline - Date.now());
  }
  if (!c) {
    const wait = backgroundWork.getStore() ? reconnectDelay(cfg) : 0;
    if (wait > 0) throw Object.assign(new Error(`The mail server keeps closing the connection. NCMail tries again in ${Math.ceil(wait / 1000)} seconds.`), { code: "ImapBackoff", statusCode: 503 });
    // the slot is taken before anything is awaited, or requests arriving together would all see room for themselves
    openCount.set(key, (openCount.get(key) ?? 0) + 1);
    let released = false;
    const release = () => { if (released) return; released = true; openCount.set(key, Math.max(0, (openCount.get(key) ?? 1) - 1)); wakeOne(key); };
    try {
      c = imapClient(cfg, await guardedLookup(cfg.host, "mail server", undefined, { kind: "imap", port: cfg.port }));
      c.on("error", () => {});
      c.once("close", release);
      await c.connect();
    } catch (e) { release(); c?.close(); throw e; }
    born.set(c, Date.now());
  }
  let healthy = true;
  imapInUse++;
  const held: Held = { key, active: true };
  try {
    const conn = c;
    return await holding.run([...(holding.getStore() ?? []), held], () => fn(conn));
  } catch (e) {
    healthy = false;
    throw e;
  } finally {
    held.active = false; // work it started and left running no longer counts as holding it
    imapInUse--;
    const list = idlePool.get(key) ?? [];
    if (healthy && c.usable && list.length < MAX_IDLE) {
      const entry: Idle = { c, timer: setTimeout(() => { list.splice(list.indexOf(entry), 1); closeQuietly(entry.c); }, IDLE_MS) };
      entry.timer.unref();
      c.once("close", () => { clearTimeout(entry.timer); const i = list.indexOf(entry); if (i >= 0) list.splice(i, 1); });
      list.push(entry);
      idlePool.set(key, list);
      wakeOne(key); // someone waiting can take it
    } else {
      closeQuietly(c); // its "close" wakes a waiter
    }
  }
}

/** A warm connection from the pool that still works, or undefined. */
async function takeIdle(key: string): Promise<ImapFlow | undefined> {
  const idle = idlePool.get(key) ?? [];
  for (let p = idle.pop(); p; p = idle.pop()) {
    clearTimeout(p.timer);
    if (!p.c.usable || Date.now() - (born.get(p.c) ?? 0) > MAX_AGE_MS()) { closeQuietly(p.c); continue; }
    try {
      // NOOP (about 1 ms) proves the connection still works: servers and firewalls drop quiet connections without telling
      // the client, and the next command would fail. With a mailbox open it also brings the session's view of it up to date
      // (the server only reports changes when a command runs, so a message added elsewhere would be unknown to it).
      await p.c.noop();
      if (!p.c.usable) throw new Error("closed");
      return p.c;
    } catch { p.c.close(); }
  }
  return undefined;
}

/**
 * Run IMAP work with an absolute deadline. Connection timeouts only notice a silent server: one that keeps sending a line now
 * and then can keep a command open forever. Past the deadline the connection is closed (so the running command fails and
 * withImap drops the client) and the promise rejects, so shared background work never waits on one server for long.
 */
export async function withDeadline<T>(c: ImapFlow, ms: number, work: () => Promise<T>, what = "The mail server took too long"): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { c.close(); reject(Object.assign(new Error(what), { code: "Deadline" })); }, ms);
    timer.unref();
  });
  try { return await Promise.race([work(), expired]); } finally { clearTimeout(timer); }
}

/** The raw message with this UID in the selected mailbox. A message that is no longer on the server is "not found". */
/**
 * The largest raw message NCMail reads into memory (NCMAIL_MAX_MESSAGE_MB, default 100 MB, the same limit as the attachments
 * of a message being sent). The mail server is chosen by the user, so the size it reports cannot be trusted either.
 */
export const MAX_MESSAGE_BYTES = () => (Number(process.env.NCMAIL_MAX_MESSAGE_MB) || 100) * 1024 * 1024;
const messageTooLarge = () => Object.assign(new Error(`This message is larger than ${Math.round(MAX_MESSAGE_BYTES() / 1024 / 1024)} MB, too large to open here. Open it in another mail app.`), { statusCode: 413 });

/** Reads a stream into memory, stopping with `tooBig()` as soon as it passes `maxBytes`, without keeping the rest. */
export async function readLimited(content: AsyncIterable<Buffer | string>, maxBytes: number, tooBig: () => Error = messageTooLarge): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const ch of content) {
    n += ch.length;
    if (n > maxBytes) { (content as any).destroy?.(); throw tooBig(); }
    chunks.push(Buffer.from(ch));
  }
  return Buffer.concat(chunks);
}

/** The raw message. Stops and throws `tooBig()` as soon as it is larger than `maxBytes` (MAX_MESSAGE_BYTES by default), without keeping the rest. */
export async function downloadRaw(c: ImapFlow, uid: number | string, maxBytes = MAX_MESSAGE_BYTES(), tooBig: () => Error = messageTooLarge): Promise<Buffer> {
  const dl = await c.download(String(uid), undefined, { uid: true });
  if (!dl.content) throw Object.assign(new Error("The message is no longer on the mail server"), { statusCode: 404 });
  return readLimited(dl.content, maxBytes, tooBig);
}
