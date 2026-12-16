import net from "node:net";
import tls from "node:tls";

/** A small ManageSieve (RFC 5804) client: enough to list, read, check, upload and activate scripts. */
export interface SieveConn { host: string; port: number; security: "none" | "starttls" | "tls"; username: string; password: string }
type Token = string;
interface Response { status: "OK" | "NO" | "BYE"; text: string; lines: Token[][] }

const err = (message: string, statusCode = 502) => Object.assign(new Error(message), { statusCode });

/**
 * Limits on what a Sieve server may send. The server is chosen by the user (or is their mail provider), so its replies are
 * untrusted: at most MAX_RESPONSE bytes may be waiting at once (scripts are small; Dovecot's default limit is 1 MB), and one
 * reply must be complete within the read deadline however slowly the server trickles it.
 */
export const MAX_RESPONSE = 2 * 1024 * 1024;
const IDLE_MS = 20_000;
const READ_DEADLINE_MS = () => Number(process.env.NCMAIL_SIEVE_DEADLINE_MS) || 60_000;

import { guardedLookup, requireTls } from "../netguard.ts";

export class ManageSieve {
  private sock!: net.Socket | tls.TLSSocket;
  private buf = Buffer.alloc(0);
  private waiter: (() => void) | null = null;
  private closed: Error | null = null;
  /** The Sieve extensions the server offers ("fileinto", "body"…), from its capabilities (empty when it lists none). */
  extensions: string[] = [];
  private noteCapabilities(lines: Token[][]) {
    const l = lines.find((x) => String(x[0] ?? "").toUpperCase() === "SIEVE");
    if (l) this.extensions = String(l[1] ?? "").split(/\s+/).filter(Boolean).map((x) => x.toLowerCase());
  }

  static async open(c: SieveConn): Promise<ManageSieve> {
    const m = new ManageSieve();
    try { await m.connect(c); } catch (e) { m.sock?.destroy(); throw e; }
    return m;
  }

  private attach(s: net.Socket | tls.TLSSocket) {
    this.sock = s;
    s.on("data", (d: Buffer) => {
      if (this.buf.length + d.length > MAX_RESPONSE) {
        this.closed ??= err("The Sieve server sent more than a reply can hold");
        s.destroy();
      } else this.buf = Buffer.concat([this.buf, d]);
      this.waiter?.();
    });
    s.on("error", (e) => { this.closed = e; this.waiter?.(); });
    s.on("close", () => { this.closed ??= new Error("The connection closed"); this.waiter?.(); });
  }

  private async connect(c: SieveConn) {
    requireTls(c.security, "Sieve service");
    const lookup = await guardedLookup(c.host, "Sieve service", undefined, { kind: "sieve", port: c.port });
    const sock: net.Socket | tls.TLSSocket = await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(err("Timed out connecting to the Sieve server")), 10_000);
      const done = (s: net.Socket) => { clearTimeout(t); resolve(s); };
      const s = c.security === "tls" ? tls.connect({ host: c.host, port: c.port, servername: c.host, lookup }, () => done(s)) : net.connect({ host: c.host, port: c.port, lookup }, () => done(s));
      s.once("error", (e) => { clearTimeout(t); reject(err(`Could not reach the Sieve server on ${c.host}:${c.port} (${(e as any).code ?? e.message})`)); });
    });
    this.attach(sock);
    this.noteCapabilities((await this.read()).lines); // greeting with capabilities
    if (c.security === "starttls") {
      await this.cmd("STARTTLS");
      this.sock.removeAllListeners("data");
      const secure = tls.connect({ socket: this.sock as net.Socket, servername: c.host });
      await new Promise<void>((res, rej) => { secure.once("secureConnect", res); secure.once("error", (e) => rej(err(`Could not secure the connection (${e.message})`))); });
      this.buf = Buffer.alloc(0); this.attach(secure);
      this.noteCapabilities((await this.read()).lines); // capabilities again
    }
    const r = await this.cmd(`AUTHENTICATE "PLAIN" "${Buffer.from(`\u0000${c.username}\u0000${c.password}`).toString("base64")}"`, true);
    if (r.status !== "OK") throw err("The mail server did not accept the login for filters", 400);
  }

  /** Parse one logical line (with any literals) from the buffer; null if it is not complete yet. */
  private parse(): { tokens: Token[]; used: number } | null {
    const b = this.buf; let i = 0; const tokens: Token[] = [];
    while (i < b.length) {
      const ch = b[i]!;
      if (ch === 13) { if (i + 1 >= b.length) return null; return { tokens, used: i + 2 }; } // CRLF ends the line
      if (ch === 32) { i++; continue; }
      if (ch === 34) { // quoted string: find the closing quote (skipping \-escaped characters), then decode once
        let j = i + 1;
        while (j < b.length && b[j] !== 34) j += b[j] === 92 ? 2 : 1;
        if (j >= b.length) return null;
        const raw = b.subarray(i + 1, j).toString("latin1").replace(/\\([\s\S])/g, "$1");
        tokens.push(Buffer.from(raw, "latin1").toString("utf8")); i = j + 1; continue;
      }
      if (ch === 123) { // literal {n} or {n+}: a bounded decimal length, then "}" and CRLF
        const end = b.indexOf(125, i);
        if (end < 0) { if (b.length - i > 12) throw err("The Sieve server sent a malformed literal"); return null; }
        const m = /^(\d{1,7})\+?$/.exec(b.subarray(i + 1, end).toString("latin1"));
        if (!m || Number(m[1]) > MAX_RESPONSE) throw err("The Sieve server sent a malformed literal");
        if (b.length < end + 3) return null;
        if (b[end + 1] !== 13 || b[end + 2] !== 10) throw err("The Sieve server sent a malformed literal");
        const n = Number(m[1]), start = end + 3;
        if (b.length < start + n) return null;
        tokens.push(b.subarray(start, start + n).toString("utf8")); i = start + n; continue;
      }
      let j = i; while (j < b.length && b[j] !== 32 && b[j] !== 13) j++;
      if (j >= b.length) return null;
      tokens.push(b.subarray(i, j).toString()); i = j;
    }
    return null;
  }

  /** Read lines until the final OK / NO / BYE. */
  private async read(): Promise<Response> {
    const lines: Token[][] = [];
    const deadline = Date.now() + READ_DEADLINE_MS();
    for (;;) {
      const p = this.parse();
      if (!p) {
        if (this.closed) throw (this.closed as any).statusCode ? this.closed : err(`Lost the connection to the Sieve server (${this.closed.message})`);
        const left = deadline - Date.now();
        if (left <= 0) { this.sock.destroy(); throw err("The Sieve server took too long to answer"); }
        await new Promise<void>((res, rej) => {
          const t = setTimeout(() => {
            this.waiter = null;
            if (left <= IDLE_MS) { this.sock.destroy(); rej(err("The Sieve server took too long to answer")); } else rej(err("The Sieve server did not answer"));
          }, Math.min(IDLE_MS, left));
          this.waiter = () => { clearTimeout(t); this.waiter = null; res(); };
        });
        continue;
      }
      this.buf = this.buf.subarray(p.used);
      const first = (p.tokens[0] ?? "").toUpperCase();
      if (first === "OK" || first === "NO" || first === "BYE") return { status: first, text: p.tokens.slice(1).filter((t) => !t.startsWith("(")).join(" "), lines };
      lines.push(p.tokens);
    }
  }

  private async cmd(line: string, allowNo = false): Promise<Response> {
    this.sock.write(line + "\r\n");
    const r = await this.read();
    if (r.status !== "OK" && !allowNo) throw err(r.text || `The Sieve server refused ${line.split(" ")[0]}`, r.status === "NO" ? 400 : 502);
    return r;
  }

  async list(): Promise<{ name: string; active: boolean }[]> {
    const r = await this.cmd("LISTSCRIPTS");
    return r.lines.map((l) => ({ name: l[0]!, active: (l[1] ?? "").toUpperCase() === "ACTIVE" }));
  }
  async get(name: string): Promise<string | null> {
    this.sock.write(`GETSCRIPT "${name}"\r\n`);
    const r = await this.read();
    if (r.status === "NO") return null;
    return r.lines[0]?.[0] ?? "";
  }
  private lit(s: string) { return `{${Buffer.byteLength(s)}+}\r\n${s}`; }
  /** The server's own syntax check; throws its message (line and column) when the script is wrong. */
  async check(script: string) { await this.cmd(`CHECKSCRIPT ${this.lit(script)}`); }
  async put(name: string, script: string) { await this.cmd(`PUTSCRIPT "${name}" ${this.lit(script)}`); }
  /** Make a script the active one; "" switches filtering off. */
  async setActive(name: string) { await this.cmd(`SETACTIVE "${name}"`); }
  async delete(name: string) { await this.cmd(`DELETESCRIPT "${name}"`); }
  async close() { try { this.sock.write("LOGOUT\r\n"); } catch { /* already closed */ } this.sock.destroy(); }
}

export async function withSieve<T>(c: SieveConn, fn: (s: ManageSieve) => Promise<T>): Promise<T> {
  const s = await ManageSieve.open(c);
  try { return await fn(s); } finally { await s.close(); }
}
