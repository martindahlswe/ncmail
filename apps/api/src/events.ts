import type { FastifyInstance } from "fastify";
import { ownerOf } from "./auth.ts";

/** Pushed to every connected browser whenever a sync finished (from IDLE, polling, or a user action). */
export type ServerEvent = { type: "sync"; accountId: string; folderId?: string } | { type: "outbox"; accountId: string }
  /** The mail server has a notice for its user (alerts.ts). */
  | { type: "alert"; accountId: string; text: string }
  /** A message went, but its copy is not where it was to be saved (send.ts: CopyNote); draftKept: its draft stays as the copy. */
  | { type: "sentCopy"; accountId: string; folder: string; reason: string; saved: boolean; error?: string; draftKept: boolean }
  /** The older-mail pull of this search is done: ask again for the added matches and its notes. */
  | { type: "search"; accountId: string; q: string; folderId?: string; text: boolean }

/**
 * Open streams by owner. An event is resolved to its account's owner once (cached) and written only to that owner's streams,
 * instead of every open stream looking at every event.
 */
const listeners = new Map<string, Set<(e: ServerEvent) => void>>();
const owners = new Map<string, Promise<string>>(); // account -> owner (an account never changes hands)
const ownerCached = (accountId: string) => {
  let o = owners.get(accountId);
  if (!o) {
    if (owners.size > 10_000) owners.clear();
    o = ownerOf(accountId).catch(() => { owners.delete(accountId); return "\u0000"; }); // a failed lookup is not remembered
    owners.set(accountId, o);
  }
  return o;
};
export const publish = (e: ServerEvent) => {
  if (!listeners.size) return;
  void ownerCached(e.accountId).then((o) => { for (const l of listeners.get(o) ?? []) l(e); });
};

/** Open live-update streams per user (each holds a socket and a bus listener); more tabs than this get a 429. */
const maxStreams = () => { const n = Number(process.env.NCMAIL_MAX_EVENT_STREAMS); return Number.isFinite(n) && n > 0 ? Math.floor(n) : 10; };
/** A client that reads slower than events arrive is disconnected instead of buffering without end; it reconnects and reloads. */
const MAX_BUFFERED = 64 * 1024;
const streams = new Map<string, number>();
export const openStreams = (owner: string) => streams.get(owner) ?? 0;
/** All open live-update streams, for the metrics endpoint. */
export const allStreams = () => [...streams.values()].reduce((a, b) => a + b, 0);

export async function eventRoutes(app: FastifyInstance) {
  app.get("/api/events", (req, reply) => {
    const owner = req.owner;
    if (openStreams(owner) >= maxStreams()) {
      return reply.code(429).header("retry-after", "60").send({ error: "Too many open Mail windows. Close some to get live updates in this one." });
    }
    streams.set(owner, openStreams(owner) + 1);
    reply.hijack();
    const res = reply.raw;
    let closed = false;
    const write = (chunk: string) => {
      if (closed) return;
      if (res.writableLength > MAX_BUFFERED) { res.destroy(); return; }
      res.write(chunk);
    };
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no", // keep proxies (nginx) from buffering the stream
    });
    write("retry: 3000\n\n");
    const send = (e: ServerEvent) => write(`data: ${JSON.stringify(e)}\n\n`); // (only events about this user's own accounts reach it)
    const mine = listeners.get(owner) ?? new Set();
    mine.add(send); listeners.set(owner, mine);
    const keepAlive = setInterval(() => write(": keep-alive\n\n"), 25_000);
    const done = () => {
      if (closed) return;
      closed = true;
      mine.delete(send);
      if (!mine.size && listeners.get(owner) === mine) listeners.delete(owner);
      clearInterval(keepAlive);
      const n = openStreams(owner) - 1;
      if (n > 0) streams.set(owner, n); else streams.delete(owner);
    };
    req.raw.on("close", done);
    res.on("close", done);
    res.on("error", done);
  });
}
