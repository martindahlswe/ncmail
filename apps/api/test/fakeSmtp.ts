import { createServer, type Server, type Socket } from "node:net";

/** One message the server took: the envelope and the message as sent. */
export interface Taken { from: string; to: string[]; raw: string }

/**
 * A small SMTP server whose answers a test chooses. `rcpt(address)` answers a recipient (default: taken), `data` the DATA
 * command, `message` the whole message; "hang up" closes the connection there, "silent" never answers.
 */
export async function fakeSmtp(o: {
  pipelining?: boolean; size?: number; host?: string;
  rcpt?: (address: string) => string | undefined;
  data?: () => string | undefined;
  message?: (t: Taken) => string | undefined | Promise<string | undefined>;
} = {}) {
  const taken: Taken[] = [];
  /** Messages begun (the server asked for them) but never finished: nothing of them counts. */
  const dropped: string[] = [];
  const sockets = new Set<Socket>();
  let connections = 0;
  const server: Server = createServer((s) => {
    connections++;
    sockets.add(s); s.on("close", () => { sockets.delete(s); if (inData) dropped.push(body); });
    s.on("error", () => {});
    let buf = "", body = "", inData = false, from = "", to: string[] = [], busy = false;
    const say = (line: string) => { if (!s.destroyed) s.write(`${line}\r\n`); };
    /** Answers; false when the connection is over. */
    const answer = (a: string) => { if (a === "hang up") { s.destroy(); return false; } if (a !== "silent") say(a); return a !== "silent"; };
    say("220 fake.test ESMTP");
    const work = async () => {
      if (busy) return;
      busy = true;
      try {
        for (let i; (i = buf.indexOf("\r\n")) >= 0;) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 2);
          if (inData) {
            if (line !== ".") { body += `${line.replace(/^\./, "")}\r\n`; continue; }
            inData = false;
            const t = { from, to, raw: body };
            const a = (await o.message?.(t)) ?? "250 2.0.0 queued";
            if (a.startsWith("2")) taken.push(t);
            from = ""; to = []; body = "";
            if (!answer(a)) return;
            continue;
          }
          const verb = line.toUpperCase();
          const address = /<([^>]*)>/.exec(line)?.[1] ?? "";
          if (verb.startsWith("EHLO")) { say("250-fake.test"); if (o.pipelining !== false) say("250-PIPELINING"); if (o.size) say(`250-SIZE ${o.size}`); say("250 8BITMIME"); }
          else if (verb.startsWith("MAIL")) { from = address; to = []; say("250 ok"); }
          else if (verb.startsWith("RCPT")) { const a = o.rcpt?.(address) ?? "250 ok"; if (a.startsWith("2")) to.push(address); if (!answer(a)) return; }
          else if (verb === "DATA") {
            const a = to.length ? o.data?.() ?? "354 go on" : "503 5.5.1 no valid recipients";
            if (a.startsWith("354")) { inData = true; body = ""; }
            if (!answer(a)) return;
          } else if (verb === "QUIT") { say("221 bye"); s.end(); return; }
          else say("250 ok");
        }
      } finally { busy = false; }
    };
    s.on("data", (d) => { buf += d.toString("latin1"); void work(); });
  });
  await new Promise<void>((r) => server.listen(0, o.host ?? "127.0.0.1", r));
  return {
    port: (server.address() as { port: number }).port, taken, dropped,
    get connections() { return connections; },
    close: () => { for (const s of sockets) s.destroy(); server.close(); },
  };
}
export const header = (raw: string, name: string) => new RegExp(`^${name}: (.*(?:\\r\\n[ \\t].*)*)`, "im").exec(raw.split("\r\n\r\n")[0]!)?.[1]?.replace(/\r\n[ \t]+/g, " ") ?? null;
