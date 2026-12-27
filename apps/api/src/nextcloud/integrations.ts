import { loadBody } from "../bodies.ts";
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { pool } from "../db.ts";
import { discoverCalendars, putObject, type DavCfg } from "../calendar/caldav.ts";
import { escText, getNcLink, httpError, requireNcLink, type NcLink } from "./link.ts";
import { TALK, ocs, roomToken } from "./ocs.ts";
import { directRoom, directTokenFor, ncUser } from "./people.ts";
import { loadMessage } from "../routes.ts";

/**
 * Other Nextcloud apps, as the signed-in user (through the app password Nextcloud handed over): turn a message into a task
 * (Tasks: a VTODO in a task list) or an event (Calendar: a VEVENT), or share it to a Talk conversation. Each is offered only
 * when that Nextcloud has it. Tasks and events link back to the message.
 */
const cfgOf = (l: NcLink): DavCfg => ({ baseUrl: l.baseUrl, username: l.username, password: l.password });
const base = (l: NcLink) => l.baseUrl.replace(/\/$/, "");
const messageLink = (l: NcLink, id: string) => `${base(l)}/index.php/apps/ncmail/?message=${encodeURIComponent(id)}`;

// ---- Talk meetings ----
/** What this Talk can do for a meeting, from its capabilities (Talk 21 and later have most of it). */
export function talkOptions(caps: any) {
  const s = caps?.capabilities?.spreed;
  if (!s) return null;
  const f: string[] = Array.isArray(s.features) ? s.features : [];
  const c = s.config?.conversations ?? {};
  return {
    forcePasswords: c["force-passwords"] === true,
    createWithPassword: f.includes("conversation-creation-password"),
    lobby: f.includes("webinary-lobby"),
    eventRooms: f.includes("dashboard-event-rooms"),
    description: f.includes("room-description") ? Math.max(0, Number(c["description-length"]) || 500) : 0,
  };
}
const capsOf = (l: NcLink) => ocs(l, "GET", "/ocs/v1.php/cloud/capabilities").catch(() => null);
const meetingOf = (l: NcLink, r: any) => ({
  token: String(r.token), name: String(r.displayName ?? r.name ?? r.token), url: `${base(l)}/call/${r.token}`,
  public: r.type === 3, hasPassword: !!r.hasPassword, lobby: r.lobbyState === 1, lobbyTimer: Number(r.lobbyTimer) || 0,
  canModerate: r.participantType === 1 || r.participantType === 2, canDelete: !!r.canDeleteConversation, eventRoom: r.objectType === "event",
});

// ---- iCalendar ----
const esc = escText;
/** Lines longer than 75 octets are folded (RFC 5545). */
const fold = (line: string) => {
  const out: string[] = [];
  let cur = "";
  for (const ch of line) {
    if (Buffer.byteLength(cur + ch) > 74) { out.push(cur); cur = " " + ch; } else cur += ch;
  }
  return [...out, cur].join("\r\n");
};
const stamp = (d: Date) => d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
const day = (s: string) => s.replace(/-/g, "");
function ics(kind: "VTODO" | "VEVENT", props: [string, string][]) {
  const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//NCMail//EN", `BEGIN:${kind}`, ...props.map(([k, v]) => `${k}:${v}`), `END:${kind}`, "END:VCALENDAR"];
  return lines.map(fold).join("\r\n") + "\r\n";
}
const describe = (m: any, link: string, note: string) =>
  [note.trim(), `From: ${m.from_name ? `${m.from_name} <${m.from_addr}>` : m.from_addr}`, `Date: ${new Date(m.date).toUTCString()}`, `Subject: ${m.subject || "(no subject)"}`, `Open in Mail: ${link}`]
    .filter(Boolean).join("\n");

/** Text from a mail cannot mention (and so notify) people in the conversation: "@" becomes the full-width "＠". */
export const noMentions = (s: string) => s.replace(/@/g, "\uFF20");

async function excerpt(id: string): Promise<string> {
  const b = await loadBody(id);
  return String(b?.text ?? "").replace(/\s+/g, " ").trim().slice(0, 400);
}

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export async function integrationRoutes(app: FastifyInstance) {
  // What this Nextcloud offers (checked once per visit by the web app)
  app.get("/api/nextcloud/integrations", async (req) => {
    const l = await getNcLink(req.owner);
    if (!l) return { connected: false, tasks: false, calendar: false, talk: false, status: false, talkOptions: null };
    const [caps, events, tasks] = await Promise.all([
      ocs(l, "GET", "/ocs/v1.php/cloud/capabilities").catch(() => null),
      discoverCalendars(cfgOf(l), "VEVENT").catch(() => []),
      discoverCalendars(cfgOf(l), "VTODO").catch(() => []),
    ]);
    return { connected: true, tasks: tasks.length > 0, calendar: events.length > 0, talk: !!caps?.capabilities?.spreed, status: caps?.capabilities?.user_status?.enabled === true, talkOptions: talkOptions(caps) };
  });

  app.get<{ Querystring: { kind?: string } }>("/api/nextcloud/calendars", async (req) => {
    const l = await requireNcLink(req.owner);
    const kind = req.query.kind === "tasks" ? "VTODO" : "VEVENT";
    return (await discoverCalendars(cfgOf(l), kind)).map((c) => ({ url: c.url, name: c.name }));
  });

  // The conversations a message can be shared to, latest first. With `email` (the sender), the one-to-one conversation with
  // that person comes first, marked `direct`; when they have an account there but no conversation with the user yet, an entry
  // with an empty token stands for it (sharing to it starts it: `email` in /messages/:id/talk).
  app.get<{ Querystring: { email?: string } }>("/api/nextcloud/talk/rooms", async (req) => {
    const l = await requireNcLink(req.owner);
    const email = typeof req.query.email === "string" ? req.query.email : "";
    const [all, user] = await Promise.all([
      ocs(l, "GET", `${TALK}/room`),
      email ? ncUser(l, email).catch(() => null) : null, // never a reason to fail: without it the list is as before
    ]);
    // conversations you can write to: not read-only, not the changelog bot
    const rooms: any[] = (all ?? []).filter((r: any) => !r.readOnly && r.type !== 4 && r.token)
      .sort((a: any, b: any) => (b.lastActivity ?? 0) - (a.lastActivity ?? 0));
    const entry = (r: any) => ({ token: String(r.token), name: String(r.displayName ?? r.name ?? r.token) });
    if (!user) return rooms.map(entry);
    const direct = directRoom(rooms, user.id);
    return [{ ...(direct ? entry(direct) : { token: "", name: user.name }), direct: true }, ...rooms.filter((r) => r !== direct).map(entry)];
  });

  // A new Talk conversation for a meeting (an event's "Add Talk meeting"). Public lets guests without an account join from its link,
  // as Nextcloud Calendar's own "Add Talk conversation" does; a group conversation is only for the people added to it in Talk.
  // Password, lobby and description are set right after it is made where Talk cannot take them at once; if one of those fails,
  // the conversation goes again, so a failed meeting leaves nothing behind.
  app.post("/api/nextcloud/talk/meeting", async (req) => {
    const unix = z.number().int().positive();
    const b = z.object({
      name: z.string().trim().min(1).max(255), public: z.boolean().default(true), password: z.string().max(200).default(""),
      lobby: z.boolean().default(false), start: unix.optional(), end: unix.optional(), description: z.string().max(2000).default(""),
    }).parse(req.body);
    const l = await requireNcLink(req.owner);
    const o = talkOptions(await capsOf(l));
    const password = b.public ? b.password : "";
    if (o?.forcePasswords && b.public && !password) throw httpError(400, "This Nextcloud needs a password on conversations anyone with the link can join.");
    if (b.lobby && b.start === undefined) throw httpError(400, "The lobby needs the meeting's start.");
    const event = !!o?.eventRooms && b.start !== undefined && b.end !== undefined && b.end > b.start;
    const room: any = await ocs(l, "POST", `${TALK}/room`, {
      roomType: b.public ? 3 : 2, roomName: b.name,
      ...(password && o?.createWithPassword ? { password } : {}),
      ...(event ? { objectType: "event", objectId: `${b.start}#${b.end}` } : {}),
    });
    const token = String(room?.token ?? "");
    if (!roomToken.safeParse(token).success) throw httpError(502, "Nextcloud Talk did not make the conversation.");
    const at = `${TALK}/room/${token}`;
    try {
      if (password && !o?.createWithPassword) await ocs(l, "PUT", `${at}/password`, { password });
      if (b.lobby && o?.lobby) await ocs(l, "PUT", `${at}/webinar/lobby`, { state: 1, timer: b.start });
    } catch (e) {
      await ocs(l, "DELETE", at).catch(() => {});
      throw e;
    }
    // the description only helps; a Talk that refuses it still has the meeting
    if (b.description.trim() && o?.description) await ocs(l, "PUT", `${at}/description`, { description: b.description.trim().slice(0, o.description) }).catch(() => {});
    return { token, name: String(room.displayName ?? b.name), url: `${base(l)}/call/${token}`, public: b.public, hasPassword: !!password, lobby: b.lobby && !!o?.lobby };
  });

  // A meeting's settings as Talk has them, for the event editor and panel (Talk never gives a password back, only whether there is one)
  app.get<{ Params: { token: string } }>("/api/nextcloud/talk/meeting/:token", async (req) => {
    const token = roomToken.parse(req.params.token);
    const l = await requireNcLink(req.owner);
    return meetingOf(l, await ocs(l, "GET", `${TALK}/room/${token}`));
  });

  // Change a meeting you moderate: name, who can join, password ("" takes it away), lobby and when it opens
  app.patch<{ Params: { token: string } }>("/api/nextcloud/talk/meeting/:token", async (req) => {
    const token = roomToken.parse(req.params.token);
    const b = z.object({
      name: z.string().trim().min(1).max(255).optional(), public: z.boolean().optional(), password: z.string().max(200).optional(),
      lobby: z.boolean().optional(), start: z.number().int().positive().optional(),
    }).parse(req.body);
    const l = await requireNcLink(req.owner);
    const at = `${TALK}/room/${token}`;
    const now = meetingOf(l, await ocs(l, "GET", at));
    if (!now.canModerate) throw httpError(403, "Only a moderator of this conversation can change it.");
    if (b.name !== undefined && b.name !== now.name) await ocs(l, "PUT", at, { roomName: b.name });
    if (b.public === true && !now.public) await ocs(l, "POST", `${at}/public`, b.password ? { password: b.password } : undefined);
    if (b.public === false && now.public) await ocs(l, "DELETE", `${at}/public`);
    if (b.password !== undefined && (b.public ?? now.public)) await ocs(l, "PUT", `${at}/password`, { password: b.password });
    const lobby = b.lobby ?? now.lobby;
    if (b.lobby !== undefined || (lobby && b.start !== undefined)) {
      await ocs(l, "PUT", `${at}/webinar/lobby`, { state: lobby ? 1 : 0, ...(lobby && (b.start ?? now.lobbyTimer) ? { timer: b.start ?? now.lobbyTimer } : {}) });
    }
    return meetingOf(l, await ocs(l, "GET", at));
  });

  app.delete<{ Params: { token: string } }>("/api/nextcloud/talk/meeting/:token", async (req) => {
    const token = roomToken.parse(req.params.token);
    const l = await requireNcLink(req.owner);
    const at = `${TALK}/room/${token}`;
    if (!meetingOf(l, await ocs(l, "GET", at)).canDelete) throw httpError(403, "You cannot delete this conversation.");
    await ocs(l, "DELETE", at);
    return { ok: true };
  });

  // A calendar URL must be one of the user's own calendars (never an address from the request reaching elsewhere)
  async function ownCalendar(l: NcLink, url: string, kind: "VEVENT" | "VTODO") {
    const cal = (await discoverCalendars(cfgOf(l), kind)).find((c) => c.url === url);
    if (!cal) throw httpError(400, kind === "VTODO" ? "Choose one of your task lists." : "Choose one of your calendars.");
    return cal;
  }

  app.post<{ Params: { id: string } }>("/api/messages/:id/task", async (req) => {
    const b = z.object({ list: z.string().url(), title: z.string().trim().min(1).max(500), due: date.optional(), note: z.string().max(5000).default("") }).parse(req.body);
    const m = await loadMessage(req.params.id, req.owner);
    const l = await requireNcLink(req.owner);
    const cal = await ownCalendar(l, b.list, "VTODO");
    const uid = `${randomUUID()}@ncmail`;
    const link = messageLink(l, String(m.id));
    const text = ics("VTODO", [
      ["UID", uid], ["DTSTAMP", stamp(new Date())], ["CREATED", stamp(new Date())], ["SUMMARY", esc(b.title)],
      ["DESCRIPTION", esc(describe(m, link, b.note))], ["URL", link], ["STATUS", "NEEDS-ACTION"],
      ...(b.due ? [["DUE;VALUE=DATE", day(b.due)] as [string, string]] : []),
    ]);
    await putObject(cfgOf(l), `${cal.url.replace(/\/?$/, "/")}${encodeURIComponent(uid)}.ics`, text, true);
    return { ok: true, list: cal.name };
  });

  app.post<{ Params: { id: string } }>("/api/messages/:id/event", async (req) => {
    const b = z.object({
      calendar: z.string().url(), title: z.string().trim().min(1).max(500), note: z.string().max(5000).default(""), location: z.string().max(500).default(""),
      allDay: z.boolean().default(false), start: z.string().datetime({ offset: true }).or(date), end: z.string().datetime({ offset: true }).or(date),
    }).parse(req.body);
    const m = await loadMessage(req.params.id, req.owner);
    const l = await requireNcLink(req.owner);
    const cal = await ownCalendar(l, b.calendar, "VEVENT");
    const uid = `${randomUUID()}@ncmail`;
    const link = messageLink(l, String(m.id));
    let when: [string, string][];
    if (b.allDay) {
      const s = b.start.slice(0, 10), e = b.end.slice(0, 10);
      // DTEND of an all-day event is the day after the last day
      const after = new Date(`${e}T00:00:00Z`); after.setUTCDate(after.getUTCDate() + 1);
      if (e < s) throw httpError(400, "The event ends before it starts.");
      when = [["DTSTART;VALUE=DATE", day(s)], ["DTEND;VALUE=DATE", day(after.toISOString().slice(0, 10))]];
    } else {
      const s = new Date(b.start), e = new Date(b.end);
      if (isNaN(+s) || isNaN(+e) || e <= s) throw httpError(400, "The event ends before it starts.");
      when = [["DTSTART", stamp(s)], ["DTEND", stamp(e)]];
    }
    const text = ics("VEVENT", [
      ["UID", uid], ["DTSTAMP", stamp(new Date())], ...when, ["SUMMARY", esc(b.title)],
      ["DESCRIPTION", esc(describe(m, link, b.note))], ["URL", link], ...(b.location.trim() ? [["LOCATION", esc(b.location.trim())] as [string, string]] : []),
    ]);
    await putObject(cfgOf(l), `${cal.url.replace(/\/?$/, "/")}${encodeURIComponent(uid)}.ics`, text, true);
    return { ok: true, calendar: cal.name };
  });

  app.post<{ Params: { id: string } }>("/api/messages/:id/talk", async (req) => {
    // a conversation, or for the sender's own one when there is none yet, `email`: Talk starts it
    const b = z.object({ token: roomToken.optional(), email: z.string().trim().min(1).max(254).optional(), note: z.string().max(2000).default(""), includeText: z.boolean().default(true) })
      .refine((x) => x.token || x.email, { path: ["token"], message: "Required" }).parse(req.body);
    const m = await loadMessage(req.params.id, req.owner);
    const l = await requireNcLink(req.owner);
    const token = b.token ?? (await directTokenFor(l, b.email!)).token;
    const rooms: any[] = (await ocs(l, "GET", `${TALK}/room`)) ?? [];
    const room = rooms.find((r) => String(r.token) === token && !r.readOnly);
    if (!room) throw httpError(400, "Choose one of your conversations.");
    const from = m.from_name ? `${m.from_name} <${m.from_addr}>` : m.from_addr;
    const body = b.includeText ? await excerpt(String(m.id)) : "";
    // the user's own note may mention people; everything taken from the mail may not
    const message = [b.note.trim(), noMentions(`Mail from ${from}: ${m.subject || "(no subject)"}`), body ? `> ${noMentions(body)}${body.length >= 400 ? "…" : ""}` : ""]
      .filter(Boolean).join("\n\n").slice(0, 32000);
    const posted: any = await ocs(l, "POST", `/ocs/v2.php/apps/spreed/api/v1/chat/${encodeURIComponent(token)}`, { message });
    // the conversation, at the message just posted, to open it from the app (Talk's own link form)
    const url = `${l.baseUrl.replace(/\/+$/, "")}/call/${encodeURIComponent(token)}${Number.isInteger(posted?.id) ? `#message_${posted.id}` : ""}`;
    return { ok: true, conversation: String(room.displayName ?? token), url };
  });
}
