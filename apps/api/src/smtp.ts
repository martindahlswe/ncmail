import { lookup } from "node:dns/promises";
import { isAscii } from "node:buffer";
import net, { type Socket } from "node:net";
import { Readable } from "node:stream";
import { domainToASCII } from "node:url";
import SMTPConnection from "nodemailer/lib/smtp-connection/index.js";
import type { ServerConfig } from "@ncmail/shared";
import { guardHost, requireLocalForPlain } from "./netguard.ts";
import { parseRecipient } from "./recipients.ts";

/**
 * Handing one finished message to the outgoing mail server, with an answer that says whether it went:
 *  - to everyone or to no one: when the server refuses a recipient, the message is not sent to the others either, and the
 *    error names who was refused. The commands may go to the server together (PIPELINING), DATA among them, so the refusals
 *    are looked at once the server asks for the message: then nothing of it is written and the connection is closed, which
 *    ends the transaction without a message (RFC 5321 §4.1.1.4: only a complete message, up to its final dot, is taken)
 *  - a failure before the message itself went delivered nothing, and may be tried again
 *  - once the message went, only the server's own answer says it was not taken. Anything else (the connection lost, no
 *    answer in time) may have delivered it: that is never tried again by itself
 */

/** offline: no network, wait for it. temporary: it may pass. permanent: trying again won't help. maybe: it may have gone. */
export type SendFailure = "offline" | "temporary" | "permanent" | "maybe";

export const MAYBE_SENT = "It may have been delivered: check Sent before sending it again.";

export class SendError extends Error {
  failure: SendFailure;
  statusCode: number;
  constructor(message: string, failure: SendFailure) {
    super(message);
    this.failure = failure;
    this.statusCode = failure === "offline" || failure === "temporary" ? 503 : 502; // (server.ts shows the words of both)
  }
}

const CONNECT_MS = 10_000;
/** Everything up to the message itself: connecting, signing in, the recipients. */
const BEFORE_DATA_MS = 60_000;
/** The message and the server's answer to it. */
const DATA_MS = 120_000;

// ------------------------------------------------------------------ connecting
type Address = { address: string; family?: number };

/** A connection to the first of `addrs` that answers. Each gets its share of the time left, so one that never answers does not use it all. */
export async function connectFirst(addrs: Address[], port: number, timeoutMs = CONNECT_MS): Promise<Socket> {
  const until = Date.now() + timeoutMs;
  let last: unknown = Object.assign(new Error("No usable address"), { code: "ENOTFOUND" });
  for (const [i, a] of addrs.entries()) {
    const left = until - Date.now();
    if (left <= 0) break;
    try { return await connectTo(a.address, port, Math.max(1, Math.floor(left / (addrs.length - i)))); }
    catch (e) { last = e; }
  }
  throw last;
}
const connectTo = (host: string, port: number, ms: number) => new Promise<Socket>((resolve, reject) => {
  const s = net.connect({ host, port });
  const t = setTimeout(() => done(Object.assign(new Error("Connection timeout"), { code: "ETIMEDOUT" })), ms);
  const done = (e?: Error) => {
    clearTimeout(t);
    s.off("error", done);
    if (!e) return resolve(s);
    s.on("error", () => {}); s.destroy(); reject(e);
  };
  s.once("error", done);
  s.once("connect", () => done());
});

type Endpoint = Pick<ServerConfig, "host" | "port" | "security">;
/**
 * A connection to an outgoing server, trying each address that passed the check (guardHost; null: any will do). Without
 * encryption it is given out only when it goes to the local network, so the password cannot be read on the way.
 */
export async function smtpSocket(c: Endpoint, addrs: Address[] | null, what: string): Promise<Socket> {
  const socket = await connectFirst(addrs ?? await lookup(c.host.replace(/^\[|\]$/g, ""), { all: true }), c.port);
  if (c.security === "none") {
    try { requireLocalForPlain(socket, what, c.host); } catch (e) { socket.on("error", () => {}); socket.destroy(); throw e; }
  }
  return socket;
}
/** The same, with the check of the host's addresses first (netguard.ts). */
export const openSmtpSocket = async (c: Endpoint, what = "outgoing mail server"): Promise<Socket> =>
  smtpSocket(c, await guardHost(c.host, what, undefined, { kind: "smtp", port: c.port }), what);

// ------------------------------------------------------------------ errors in plain words
const NO_NETWORK = new Set(["ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH", "ENETDOWN", "EADDRNOTAVAIL"]);
const NO_SUCH = ["5.1.1", "5.1.0", "unknown", "no such", "does not exist", "doesn't exist", "not found", "invalid recipient", "user unknown", "mailbox unavailable", "recipient address rejected"];

/** A reply's own words without its code: "550-5.1.1 a\n550 5.1.1 b" is "5.1.1 a 5.1.1 b". */
const wordsOf = (response: unknown) => String(response ?? "").split(/\r?\n/).map((l) => l.replace(/^\d{3}[ -]?/, "").trim()).filter(Boolean).join(" ").replace(/\s+/g, " ").slice(0, 500);

/** The server answered `code` with `said`: in plain words, with what to do, and whether trying again can help. `rcpt`: the recipient it answered so about. */
export function refused(code: number, said: string, rcpt?: string): SendError {
  const lower = said.toLowerCase();
  const server = said ? ` (the server said: ${said})` : "";
  if (code === 530 || code === 534 || code === 535)
    return new SendError("The outgoing mail server did not accept the sign-in. Check the password (or app password) in the account settings, then send it again.", "permanent");
  if (code >= 400 && code < 500)
    return new SendError(`The outgoing mail server is busy or can't take the message${rcpt ? ` for ${rcpt}` : ""} right now${server}.`, "temporary");
  if (code === 552 || ["5.3.4", "too large", "too big", "size limit"].some((p) => lower.includes(p)) || (lower.includes("exceeds") && lower.includes("size")))
    return tooLarge();
  const address = rcpt ?? said.split(/[\s<>,;"']+/).map((w) => w.replace(/[:.]+$/, "")).find((w) => w.includes("@") && !w.startsWith("@") && !w.endsWith("@"));
  const noSuch = NO_SUCH.some((p) => lower.includes(p));
  const about = rcpt !== undefined || code === 550 || code === 551 || code === 553;
  if (address && noSuch) return new SendError(`The server refused ${address}: no such address. Check the address, then send it again.`, "permanent");
  if (address && about) return new SendError(`The server refused ${address}${server}. Check the address, then send it again.`, "permanent");
  if (noSuch && about) return new SendError(`The server refused a recipient: no such address${server}. Check the addresses, then send it again.`, "permanent");
  return new SendError(`The outgoing mail server refused the message${server}.`, "permanent");
}
const tooLarge = () => new SendError("The message is too large for the outgoing mail server. Remove or shrink attachments (or share them as a link), then send it again.", "permanent");

interface Rejection { recipient: string; code: number; said: string }
/** One or more recipients were refused, so nobody got the message. Refused for good if any was; only "try later" answers may pass. */
export function refusedRecipients(list: Rejection[]): SendError {
  const one = (r: Rejection) => refused(r.code || 550, r.said, r.recipient);
  if (list.length === 1) return one(list[0]!);
  const final = list.filter((r) => one(r).failure === "permanent");
  if (final.length === 1) return one(final[0]!);
  // (a refused sign-in or size says the same for every recipient)
  const words = new Set((final.length ? final : list).map((r) => one(r).message));
  if (words.size === 1) return one((final.length ? final : list)[0]!);
  const names = (final.length ? final : list).map((r) => `${r.recipient}${r.said ? ` (the server said: ${r.said})` : ""}`).join(", ");
  return final.length
    ? new SendError(`The server refused these recipients: ${names}. Check the addresses, then send it again.`, "permanent")
    : new SendError(`The outgoing mail server can't take the message for these recipients right now: ${names}.`, "temporary");
}

/** A failure that is not an answer to a recipient: connecting, signing in, or once the message went. */
export function describeFailure(server: Pick<ServerConfig, "host" | "port">, e: any, dataStarted: boolean): SendError {
  if (e instanceof SendError) return e;
  const code = Number(e?.responseCode) || 0;
  if (code >= 400 && code < 600) return refused(code, wordsOf(e.response));
  const host = server.host;
  if (dataStarted) {
    if (code) return new SendError(`The outgoing mail server ${host} answered the message unexpectedly (${code}). ${MAYBE_SENT}`, "maybe");
    if (e?.code === "ETIMEDOUT") return new SendError(`The outgoing mail server ${host} did not confirm the message in time. ${MAYBE_SENT}`, "maybe");
    return new SendError(`The connection to the outgoing mail server ${host} was lost while the message was sent. ${MAYBE_SENT}`, "maybe");
  }
  if (e?.code === "EMESSAGE") return tooLarge(); // larger than the size the server announced
  if (Number(e?.statusCode) === 400) { // the address check (netguard.ts), in its own words
    const missing = /could not be found/.test(e.message);
    return new SendError(e.message, missing ? "offline" : "permanent");
  }
  const sys = String(e?.originalCode ?? e?.code ?? "");
  if (sys === "ENOTFOUND" || sys === "EAI_AGAIN") return new SendError(`The outgoing mail server address "${host}" could not be found.`, "offline");
  if (sys === "ECONNREFUSED") return new SendError(`The outgoing mail server ${host} refused the connection on port ${server.port}. Check the port.`, "temporary");
  if (sys === "ETIMEDOUT") return new SendError(`The outgoing mail server ${host} did not answer in time.`, "temporary");
  if (NO_NETWORK.has(sys)) return new SendError(`Could not connect to the outgoing mail server ${host}:${server.port}: ${e.message}`, "offline");
  if (e?.code === "EAUTH") return new SendError(`Could not sign in to the outgoing mail server ${host}: ${e.message}`, "permanent");
  if (e?.code === "EENVELOPE") return new SendError(`Could not use the outgoing mail server ${host}: ${e.message}`, "permanent");
  return new SendError(`Could not use the outgoing mail server ${host}: ${e?.message ?? e}`, "temporary");
}

/**
 * An outgoing server that can't be reached for want of a network is waited for. But when the incoming server's name can be
 * looked up the network is there, and the outgoing server's name may be wrong (a typo would be waited for for ever): then it
 * is a failure that may pass, which is given up after a day.
 */
export async function offlineOrNot(e: SendError, imapHost: string): Promise<SendError> {
  if (e.failure !== "offline") return e;
  const host = imapHost.replace(/^\[|\]$/g, "");
  let t: ReturnType<typeof setTimeout> | undefined;
  const found = net.isIP(host) > 0 ? !NO_ROUTE.test(e.message) : await Promise.race([
    lookup(host).then(() => true, () => false),
    new Promise<boolean>((r) => { t = setTimeout(() => r(false), 5000); }),
  ]);
  clearTimeout(t);
  return found ? new SendError(e.message, "temporary") : e;
}
const NO_ROUTE = /ENETUNREACH|EHOSTUNREACH|ENETDOWN|EADDRNOTAVAIL/;

// ------------------------------------------------------------------ sending
/** A recipient as the envelope has it: the bare address, its domain in ASCII unless the name before it needs more than that. */
export function envelopeAddress(s: string): string {
  const a = parseRecipient(s)?.address ?? s.trim();
  const at = a.lastIndexOf("@");
  if (at < 1 || /[^\x00-\x7f]/.test(a.slice(0, at))) return a;
  return `${a.slice(0, at)}@${domainToASCII(a.slice(at + 1)) || a.slice(at + 1)}`;
}

/** The message, given to nodemailer as a stream: it asks for it (`pipe`) once the server said to go on after DATA. */
class Message extends Readable {
  private sent = false;
  constructor(private raw: Buffer, private onData: () => boolean) { super(); }
  override _read() { if (!this.sent) { this.sent = true; this.push(this.raw); this.push(null); } }
  override pipe<T extends NodeJS.WritableStream>(to: T, opts?: { end?: boolean }): T { return this.onData() ? super.pipe(to, opts) : to; }
}

/** Sends `raw` from `from` to every address in `to` (the envelope: nothing is read from the message's own headers), or throws a SendError. */
export async function sendRaw(server: ServerConfig, from: string, to: string[], raw: Buffer, limits: { beforeDataMs?: number; dataMs?: number } = {}): Promise<void> {
  const rcpts = [...new Map(to.map(envelopeAddress).map((a) => [a.toLowerCase(), a])).values()];
  if (!rcpts.length) throw new SendError("The message has no recipients.", "permanent");
  let socket: Socket;
  try { socket = await openSmtpSocket(server); }
  catch (e) { throw describeFailure(server, e, false); }

  const conn = new SMTPConnection({
    host: server.host.replace(/^\[|\]$/g, ""), port: server.port, connection: socket,
    secure: server.security === "tls", requireTLS: server.security === "starttls", ignoreTLS: server.security === "none",
    connectionTimeout: 20_000, greetingTimeout: 10_000,
    socketTimeout: DATA_MS, // the limits below are shorter, or say more
  } as ConstructorParameters<typeof SMTPConnection>[0]);
  let dataStarted = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      const limit = (ms: number) => { clearTimeout(timer); timer = setTimeout(() => reject(Object.assign(new Error("Timeout"), { code: "ETIMEDOUT" })), ms); };
      limit(limits.beforeDataMs ?? BEFORE_DATA_MS);
      conn.on("error", reject); // (stays for the whole connection: a late error must not end the process)
      conn.on("end", () => reject(Object.assign(new Error("Connection closed unexpectedly"), { code: "ECONNECTION" })));

      const envelope: any = { from: envelopeAddress(from), to: rcpts, size: raw.length, use8BitMime: !isAscii(raw) };
      const rejections = (): Rejection[] => (envelope.rejectedErrors ?? []).map((e: any) => ({ recipient: String(e.recipient ?? ""), code: Number(e.responseCode) || 0, said: wordsOf(e.response) }));
      const send = () => {
        const message = new Message(raw, () => {
          if (rejections().length) { reject(refusedRecipients(rejections())); return false; }
          dataStarted = true;
          limit(limits.dataMs ?? DATA_MS);
          return true;
        });
        conn.send(envelope, message, (err: any) => {
          // the recipients' answers say more than the one to the DATA command that followed them
          if (err && !dataStarted && rejections().length && !envelope.mailError) return reject(refusedRecipients(rejections()));
          if (err) return reject(err);
          resolve();
        });
      };
      conn.connect((err?: any) => {
        if (err) return reject(err);
        if (!(conn as any).allowsAuth || !server.username) return send();
        conn.login({ user: server.username, credentials: { user: server.username, pass: server.password } } as any, (e: any) => (e ? reject(e) : send()));
      });
    });
    conn.quit();
  } catch (e) {
    conn.close(); // an unfinished message is dropped by the server
    throw describeFailure(server, e, dataStarted);
  } finally { clearTimeout(timer); }
}
