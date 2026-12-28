import net from "node:net";
import { IMAP_HOST, IMAP_PORT } from "./env.ts";

/**
 * The test mail server, seen through a relay that can change what either side says: a server that refuses a command, lacks an
 * extension, renumbers a folder or says something at sign-in, without a mail server set up for each. Lines are changed;
 * what is inside literals only passes through.
 */
export interface Rules {
  /** A command line from the service ("A5 UID MOVE 1 Trash"). A string answers it instead of the server ("NO [X] text", without the tag); null drops the connection. */
  command?: (line: string, rest: string) => string | null | undefined;
  /** A line from the server, to pass on changed. */
  response?: (line: string) => string;
}
export interface Relay {
  port: number;
  rules: Rules;
  /** the commands the service sent, without their tags */
  seen: string[];
  /** connections opened so far, and open now */
  opened: number;
  open: number;
  cut(): void;
  close(): Promise<void>;
}

export async function startRelay(rules: Rules = {}, upstreamPort = IMAP_PORT): Promise<Relay> {
  const sockets = new Set<net.Socket>();
  const relay: Relay = { port: 0, rules, seen: [], opened: 0, open: 0, cut() { for (const s of sockets) s.destroy(); }, async close() { this.cut(); await new Promise<void>((r) => server.close(() => r())); } };
  const server = net.createServer((app) => {
    relay.opened++; relay.open++;
    const up = net.connect(upstreamPort, IMAP_HOST);
    sockets.add(app); sockets.add(up);
    const end = () => { app.destroy(); up.destroy(); };
    app.on("close", () => { relay.open--; sockets.delete(app); end(); });
    up.on("close", () => { sockets.delete(up); end(); });
    app.on("error", end); up.on("error", end);

    /** Cuts a stream into lines; the bytes of literals go straight to `pass`. */
    const lines = (pass: (b: string) => void, line: (l: string) => void) => {
      let buf = "", literal = 0;
      return (d: Buffer) => {
        buf += d.toString("latin1");
        for (;;) {
          if (literal) { const n = Math.min(literal, buf.length); if (!n) return; pass(buf.slice(0, n)); buf = buf.slice(n); literal -= n; continue; }
          const i = buf.indexOf("\r\n");
          if (i < 0) return;
          const l = buf.slice(0, i); buf = buf.slice(i + 2);
          const m = /\{(\d+)\+?\}$/.exec(l);
          line(l);
          if (m) literal = Number(m[1]);
        }
      };
    };
    const toServer = (b: string) => { up.write(Buffer.from(b, "latin1")); };
    const toApp = (b: string) => { app.write(Buffer.from(b, "latin1")); };
    app.on("data", lines(toServer, (l) => {
      const m = /^([A-Za-z0-9]+) (.+)$/.exec(l);
      if (m) {
        relay.seen.push(m[2]!);
        const answer = relay.rules.command?.(l, m[2]!);
        if (answer === null) return end();
        if (answer !== undefined) return toApp(answer.split("\r\n").map((x, i, all) => (i === all.length - 1 ? `${m[1]} ${x}` : x)).join("\r\n") + "\r\n");
      }
      toServer(l + "\r\n");
    }));
    up.on("data", lines(toApp, (l) => toApp((relay.rules.response?.(l) ?? l) + "\r\n")));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  relay.port = (server.address() as net.AddressInfo).port;
  return relay;
}

/** Takes these capabilities out of every list of them the server sends. */
export const without = (...caps: string[]) => (l: string) => /CAPABILITY /.test(l) ? caps.reduce((x, c) => x.replace(new RegExp(` ${c.replace(/[+=]/g, "\\$&")}(?=[ \\]]|$)`, "g"), ""), l) : l;
