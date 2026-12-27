import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { IMAP_HOST, IMAP_PORT, SMTP_PORT, TEST_PASSWORD, user } from "./env.ts";
import { deliver, resetMailbox, waitFor } from "./helpers.ts";
import { startApi } from "./server.ts";

/** Tasks, Calendar and Talk through a mock Nextcloud: what is offered, and what lands there. */
const U = user(21);
const NC = { user: "tester", app: "app-password-2" };
let nc: Server, api: { url: string; stop: () => Promise<void> };
let acctId = "", msgId = "", ncUrl = "";
let talk = true;
const objects = new Map<string, string>();
const chats: { token: string; message: string }[] = [];
const created: Record<string, unknown>[] = [];
/** Talk's conversations in the mock, by token, and what the mock Talk can do */
const rooms = new Map<string, any>();
const calls: string[] = [];
let talkFeatures = ["chat-v2"], talkConfig: Record<string, unknown> = {}, policy = "";
let failLobby = false;
/** People on the mock: found by their whole address only, as Nextcloud's autocomplete answers; `asked` counts what was asked. */
const PEOPLE = [
  { id: "dana", label: "Dana Director", email: "Dana@example.org" },
  { id: "bo", label: "Bo Builder", email: "bo@example.org" },
  { id: NC.user, label: "Tess Tester", email: "tess@example.org" },
];
let hasStatus = true, peopleDown = false;
const asked: string[] = [];
const direct = new Map<string, any>();

const call = async (path: string, o: { method?: string; body?: unknown } = {}) => {
  const r = await fetch(`${api.url}/api${path}`, { method: o.method ?? (o.body !== undefined ? "POST" : "GET"), headers: o.body !== undefined ? { "content-type": "application/json" } : undefined, body: o.body !== undefined ? JSON.stringify(o.body) : undefined });
  const t = await r.text();
  return { status: r.status, data: t ? JSON.parse(t) : undefined };
};
const authOk = (h?: string) => h === `Basic ${Buffer.from(`${NC.user}:${NC.app}`).toString("base64")}`;
const cal = (href: string, name: string, comps: string[]) =>
  `<d:response><d:href>${href}</d:href><d:propstat><d:status>HTTP/1.1 200 OK</d:status><d:prop><d:displayname>${name}</d:displayname><d:resourcetype><d:collection/><c:calendar/></d:resourcetype><c:supported-calendar-component-set>${comps.map((c) => `<c:comp name="${c}"/>`).join("")}</c:supported-calendar-component-set></d:prop></d:propstat></d:response>`;
const json = (data: unknown) => JSON.stringify({ ocs: { meta: { status: "ok", statuscode: 200 }, data } });

beforeAll(async () => {
  nc = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString(); const url = decodeURIComponent(req.url!.split("?")[0]!);
      const send = (code: number, b = "", h: Record<string, string> = { "content-type": "application/json" }) => res.writeHead(code, h).end(b);
      if (!authOk(req.headers.authorization)) return send(401);
      if (url === "/ocs/v2.php/cloud/user") return send(200, json({ id: NC.user }));
      if (url === "/ocs/v1.php/cloud/capabilities") return send(200, json({ capabilities: { core: {}, ...(hasStatus ? { user_status: { enabled: true } } : {}), ...(talk ? { spreed: { features: talkFeatures, config: { conversations: talkConfig } } } : {}) } }));
      if (url === "/remote.php/dav/calendars/tester/" && req.method === "PROPFIND")
        return send(207, `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:response><d:href>/remote.php/dav/calendars/tester/</d:href><d:propstat><d:status>HTTP/1.1 200 OK</d:status><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat></d:response>${cal("/remote.php/dav/calendars/tester/personal/", "Personal", ["VEVENT"])}${cal("/remote.php/dav/calendars/tester/tasks/", "Tasks", ["VTODO"])}</d:multistatus>`, { "content-type": "application/xml" });
      if (url.startsWith("/remote.php/dav/calendars/tester/") && req.method === "PUT") { objects.set(url, body); return send(201, ""); }
      if (url === "/ocs/v2.php/core/autocomplete/get") {
        const search = new URL(req.url!, "http://x").searchParams.get("search")!; asked.push(`who ${search}`);
        if (peopleDown) return send(503, "");
        return send(200, json(PEOPLE.filter((p) => p.email.toLowerCase().includes(search)).map((p) => ({ id: p.id, label: p.label, source: "users", shareWithDisplayNameUnique: p.email }))));
      }
      if (url.startsWith("/ocs/v2.php/apps/user_status/api/v1/statuses/")) {
        const id = url.split("/").pop()!; asked.push(`status ${id}`);
        if (id !== "dana") return send(404, JSON.stringify({ ocs: { meta: { status: "failure", statuscode: 404 }, data: [] } }));
        return send(200, json({ userId: "dana", status: "dnd", message: " In a meeting ", icon: "📅", clearAt: 1_800_000_000 }));
      }
      if (url === "/ocs/v2.php/apps/spreed/api/v4/room" && req.method === "POST" && JSON.parse(body).roomType === 1) {
        const { invite } = JSON.parse(body), p = PEOPLE.find((x) => x.id === invite)!;
        if (!direct.has(invite)) direct.set(invite, { token: `dir${invite}1`, name: invite, displayName: p.label, type: 1, readOnly: 0, lastActivity: 0 });
        return send(200, json(direct.get(invite)));
      }
      if (url === "/ocs/v2.php/apps/spreed/api/v4/room" && req.method === "POST") {
        const b = JSON.parse(body); created.push(b);
        if (b.password && policy) return send(400, JSON.stringify({ ocs: { meta: { status: "failure", statuscode: 400 }, data: { message: policy } } }));
        const token = `meet${42 + rooms.size}`;
        rooms.set(token, { token, displayName: b.roomName, type: b.roomType, hasPassword: !!b.password, lobbyState: 0, lobbyTimer: 0, participantType: 1, canDeleteConversation: true, objectType: b.objectType ?? "" });
        return send(201, json(rooms.get(token)));
      }
      const room = url.match(/^\/ocs\/v2\.php\/apps\/spreed\/api\/v4\/room\/(\w+)(\/.*)?$/);
      if (room) {
        const r = rooms.get(room[1]!), sub = room[2] ?? "", b = body ? JSON.parse(body) : {};
        if (!r) return send(404, JSON.stringify({ ocs: { meta: { status: "failure", statuscode: 404 }, data: [] } }));
        calls.push(`${req.method} ${sub || "/"} ${body}`);
        if (req.method === "GET" && !sub) return send(200, json(r));
        if (req.method === "DELETE" && !sub) { rooms.delete(r.token); return send(200, json([])); }
        if (req.method === "PUT" && !sub) { r.displayName = b.roomName; return send(200, json([])); }
        if (sub === "/public") { r.type = req.method === "POST" ? 3 : 2; return send(200, json([])); }
        if (sub === "/password") {
          if (policy && b.password) return send(400, JSON.stringify({ ocs: { meta: { status: "failure", statuscode: 400 }, data: { message: policy } } }));
          r.hasPassword = !!b.password; return send(200, json([]));
        }
        if (sub === "/webinar/lobby") { if (failLobby) return send(500, ""); r.lobbyState = b.state; r.lobbyTimer = b.timer ?? 0; return send(200, json([])); }
        if (sub === "/description") { r.description = b.description; return send(200, json([])); }
      }
      if (url === "/ocs/v2.php/apps/spreed/api/v4/room") return send(200, json([
        { token: "abc123", displayName: "Team", type: 2, readOnly: 0, lastActivity: 2 },
        { token: "ro999", displayName: "Announcements", type: 2, readOnly: 1, lastActivity: 3 },
        { token: "bot777", displayName: "Talk updates", type: 4, readOnly: 0, lastActivity: 1 },
        ...direct.values(),
      ]));
      const chat = url.match(/^\/ocs\/v2\.php\/apps\/spreed\/api\/v1\/chat\/(\w+)$/);
      if (chat && req.method === "POST") { chats.push({ token: chat[1]!, message: JSON.parse(body).message }); return send(201, json({ id: 1 })); }
      send(404, "");
    });
  });
  await new Promise<void>((r) => nc.listen(0, "127.0.0.1", r));
  ncUrl = `http://127.0.0.1:${(nc.address() as any).port}`;
  api = await startApi(4146, { NEXTCLOUD_URL: ncUrl }, "ncmail_integrations_test");
  await call("/nextcloud", { method: "DELETE" }); // a connection saved by an earlier run
  await resetMailbox(U);
  await deliver(U, "INBOX", { subject: "Budget review", text: "Please send the figures by Friday.", from: "Dana Director <dana@example.org>" });
  acctId = (await call("/accounts", { body: { name: "Integrations", email: U, imap: { host: IMAP_HOST, port: IMAP_PORT, security: "none", username: U, password: TEST_PASSWORD }, smtp: { host: IMAP_HOST, port: SMTP_PORT, security: "none", username: U, password: TEST_PASSWORD } } })).data.id;
  await call(`/accounts/${acctId}/sync`, { method: "POST" });
  const inbox = await waitFor(async () => (await call(`/accounts/${acctId}/folders`)).data?.find((f: any) => f.specialUse === "\\Inbox")?.id, { what: "folders" });
  await call(`/folders/${inbox}/sync`, { method: "POST" });
  msgId = await waitFor(async () => (await call(`/folders/${inbox}/messages`)).data.items[0]?.id, { what: "the message" });
  await call(`/messages/${msgId}`); // reads (and caches) the text for Talk's excerpt
}, 90_000);
afterAll(async () => { await call(`/accounts/${acctId}`, { method: "DELETE" }).catch(() => {}); await api?.stop(); nc?.close(); });

describe("Nextcloud apps", () => {
  it("offers nothing until Nextcloud is connected", async () => {
    expect((await call("/nextcloud/integrations")).data).toEqual({ connected: false, tasks: false, calendar: false, talk: false, status: false, talkOptions: null });
    expect((await call(`/messages/${msgId}/task`, { body: { list: `${ncUrl}/remote.php/dav/calendars/tester/tasks/`, title: "x" } })).status).toBe(400);
  });

  it("offers what that Nextcloud has: task lists, calendars, Talk", async () => {
    expect((await call("/nextcloud/connect-password", { body: { username: NC.user, password: NC.app } })).status).toBe(200);
    expect((await call("/nextcloud/integrations")).data).toEqual({
      connected: true, tasks: true, calendar: true, talk: true, status: true,
      talkOptions: { forcePasswords: false, createWithPassword: false, lobby: false, eventRooms: false, description: 0 },
    });
    expect((await call("/nextcloud/calendars?kind=tasks")).data.map((c: any) => c.name)).toEqual(["Tasks"]);
    expect((await call("/nextcloud/calendars?kind=events")).data.map((c: any) => c.name)).toEqual(["Personal"]);
    // only conversations you can write to (not read-only, not the bot)
    expect((await call("/nextcloud/talk/rooms")).data).toEqual([{ token: "abc123", name: "Team" }]);
    talk = false;
    expect((await call("/nextcloud/integrations")).data.talk).toBe(false);
    talk = true;
  });

  it("makes a public Talk conversation for a meeting", async () => {
    const r = await call("/nextcloud/talk/meeting", { body: { name: "Budget meeting" } });
    expect(r.data).toEqual({ token: expect.stringMatching(/^meet\d+$/), name: "Budget meeting", url: `${ncUrl}/call/${r.data.token}`, public: true, hasPassword: false, lobby: false });
    expect(created.at(-1)).toEqual({ roomType: 3, roomName: "Budget meeting" });
    expect((await call("/nextcloud/talk/meeting", { body: { name: " " } })).status).toBe(400);
    // only the people added in Talk: a group conversation, never a password
    await call("/nextcloud/talk/meeting", { body: { name: "Board", public: false, password: "ignored-1A" } });
    expect(created.at(-1)).toEqual({ roomType: 2, roomName: "Board" });
  });

  it("reports what this Talk can do for meetings", async () => {
    talkFeatures = ["chat-v2", "conversation-creation-password", "webinary-lobby", "dashboard-event-rooms", "room-description"];
    talkConfig = { "force-passwords": true, "description-length": 20 };
    expect((await call("/nextcloud/integrations")).data.talkOptions).toEqual({ forcePasswords: true, createWithPassword: true, lobby: true, eventRooms: true, description: 20 });
  });

  it("sets password, lobby, event and description on a new meeting", async () => {
    // a Talk that forces passwords: none given is refused before anything is made
    const before = created.length;
    expect(await call("/nextcloud/talk/meeting", { body: { name: "Open", public: true } })).toMatchObject({ status: 400, data: { error: expect.stringMatching(/needs a password/) } });
    expect(created.length).toBe(before);
    const r = await call("/nextcloud/talk/meeting", { body: { name: "Planning", password: TEST_PASSWORD, lobby: true, start: 1_800_000_000, end: 1_800_003_600, description: "Planning on 15 January at 10:00" } });
    expect(r.data).toMatchObject({ public: true, hasPassword: true, lobby: true });
    expect(created.at(-1)).toEqual({ roomType: 3, roomName: "Planning", password: TEST_PASSWORD, objectType: "event", objectId: "1800000000#1800003600" });
    const room = rooms.get(r.data.token);
    expect(room).toMatchObject({ lobbyState: 1, lobbyTimer: 1_800_000_000, description: "Planning on 15 Janua" }); // cut to Talk's length
  });

  it("passes Talk's own password policy message on", async () => {
    policy = "Password needs to be at least 20 characters long";
    expect(await call("/nextcloud/talk/meeting", { body: { name: "Short", password: "Abc-123" } })).toEqual({ status: 400, data: expect.objectContaining({ error: policy }) });
    // an older Talk sets the password after making the conversation: refused, the conversation goes again
    talkFeatures = ["chat-v2", "webinary-lobby"];
    const n = rooms.size;
    expect((await call("/nextcloud/talk/meeting", { body: { name: "Short", password: "Abc-123" } })).data.error).toBe(policy);
    expect(rooms.size).toBe(n);
    policy = "";
    failLobby = true;
    expect((await call("/nextcloud/talk/meeting", { body: { name: "Lobby", password: TEST_PASSWORD, lobby: true, start: 1_800_000_000 } })).status).toBe(502);
    expect(rooms.size).toBe(n);
    failLobby = false;
    talkConfig = {};
  });

  it("reads, changes and deletes a meeting", async () => {
    const { token } = (await call("/nextcloud/talk/meeting", { body: { name: "Weekly", password: TEST_PASSWORD } })).data;
    expect((await call(`/nextcloud/talk/meeting/${token}`)).data).toEqual({
      token, name: "Weekly", url: `${ncUrl}/call/${token}`, public: true, hasPassword: true, lobby: false, lobbyTimer: 0, canModerate: true, canDelete: true, eventRoom: false,
    });
    let r = await call(`/nextcloud/talk/meeting/${token}`, { method: "PATCH", body: { name: "Weekly sync", lobby: true, start: 1_800_000_000 } });
    expect(r.data).toMatchObject({ name: "Weekly sync", lobby: true, lobbyTimer: 1_800_000_000 });
    r = await call(`/nextcloud/talk/meeting/${token}`, { method: "PATCH", body: { start: 1_800_007_200 } }); // the event moved
    expect(r.data.lobbyTimer).toBe(1_800_007_200);
    r = await call(`/nextcloud/talk/meeting/${token}`, { method: "PATCH", body: { password: "" } });
    expect(r.data.hasPassword).toBe(false);
    r = await call(`/nextcloud/talk/meeting/${token}`, { method: "PATCH", body: { public: false, lobby: false } });
    expect(r.data).toMatchObject({ public: false, lobby: false });
    // someone else's: you may not change it or delete it
    rooms.get(token).participantType = 3; rooms.get(token).canDeleteConversation = false;
    expect((await call(`/nextcloud/talk/meeting/${token}`, { method: "PATCH", body: { name: "Mine now" } })).status).toBe(403);
    expect((await call(`/nextcloud/talk/meeting/${token}`, { method: "DELETE" })).status).toBe(403);
    expect(rooms.get(token).displayName).toBe("Weekly sync");
    rooms.get(token).participantType = 1; rooms.get(token).canDeleteConversation = true;
    expect((await call(`/nextcloud/talk/meeting/${token}`, { method: "DELETE" })).data).toEqual({ ok: true });
    expect(rooms.has(token)).toBe(false);
    expect((await call(`/nextcloud/talk/meeting/${token}`)).status).toBe(404);
    expect((await call("/nextcloud/talk/meeting/..%2Fx")).status).toBe(400);
    talkFeatures = ["chat-v2"];
  });

  it("turns a message into a task with a link back to it", async () => {
    const list = (await call("/nextcloud/calendars?kind=tasks")).data[0].url;
    const r = await call(`/messages/${msgId}/task`, { body: { list, title: "Send the figures", due: "2026-12-04", note: "Ask Bo first" } });
    expect(r.data).toEqual({ ok: true, list: "Tasks" });
    const [href, ics] = [...objects].find(([h]) => h.startsWith("/remote.php/dav/calendars/tester/tasks/"))!;
    expect(href).toMatch(/\.ics$/);
    const flat = ics.replace(/\r\n /g, "");
    expect(flat).toContain("BEGIN:VTODO");
    expect(flat).toContain("SUMMARY:Send the figures");
    expect(flat).toContain("DUE;VALUE=DATE:20261204");
    expect(flat).toMatch(/DESCRIPTION:Ask Bo first\\nFrom: Dana Director <dana@example.org>\\n/);
    expect(flat).toContain(`URL:${ncUrl}/index.php/apps/ncmail/?message=${msgId}`);
    expect(ics.split("\r\n").every((l) => Buffer.byteLength(l) <= 75)).toBe(true); // folded
  });

  it("makes an event, timed or all day", async () => {
    const calendar = (await call("/nextcloud/calendars?kind=events")).data[0].url;
    expect((await call(`/messages/${msgId}/event`, { body: { calendar, title: "Budget meeting", start: "2026-12-03T09:00:00Z", end: "2026-12-03T10:00:00Z", location: "Room 4" } })).data).toEqual({ ok: true, calendar: "Personal" });
    expect((await call(`/messages/${msgId}/event`, { body: { calendar, title: "Budget day", allDay: true, start: "2026-12-05", end: "2026-12-05" } })).status).toBe(200);
    const events = [...objects].filter(([h]) => h.startsWith("/remote.php/dav/calendars/tester/personal/")).map(([, v]) => v.replace(/\r\n /g, ""));
    expect(events.find((e) => e.includes("SUMMARY:Budget meeting"))).toMatch(/DTSTART:20261203T090000Z[\s\S]*DTEND:20261203T100000Z[\s\S]*LOCATION:Room 4/);
    expect(events.find((e) => e.includes("SUMMARY:Budget day"))).toMatch(/DTSTART;VALUE=DATE:20261205[\s\S]*DTEND;VALUE=DATE:20261206/);
    expect((await call(`/messages/${msgId}/event`, { body: { calendar, title: "Backwards", start: "2026-12-03T10:00:00Z", end: "2026-12-03T09:00:00Z" } })).status).toBe(400);
  });

  it("writes only into the user's own calendars", async () => {
    expect((await call(`/messages/${msgId}/task`, { body: { list: "http://evil.example/remote.php/dav/calendars/x/", title: "x" } })).status).toBe(400);
    expect((await call(`/messages/${msgId}/event`, { body: { calendar: `${ncUrl}/remote.php/dav/calendars/tester/tasks/`, title: "x", start: "2026-12-03T09:00:00Z", end: "2026-12-03T10:00:00Z" } })).status).toBe(400);
  });

  it("shares a message to a Talk conversation", async () => {
    expect((await call(`/messages/${msgId}/talk`, { body: { token: "abc123", note: "Can someone take this?" } })).data).toEqual({ ok: true, conversation: "Team", url: expect.stringMatching(/\/call\/abc123#message_\d+$/) }); // the chat, at the shared message
    expect(chats.at(-1)).toEqual({ token: "abc123", message: "Can someone take this?\n\nMail from Dana Director <dana\uFF20example.org>: Budget review\n\n> Please send the figures by Friday." });
    await call(`/messages/${msgId}/talk`, { body: { token: "abc123", includeText: false } });
    expect(chats.at(-1)!.message).toBe("Mail from Dana Director <dana\uFF20example.org>: Budget review");
    // the user's own note keeps its mentions
    await call(`/messages/${msgId}/talk`, { body: { token: "abc123", note: "@bo please", includeText: false } });
    expect(chats.at(-1)!.message).toMatch(/^@bo please\n\n/);
  });

  it("finds who has an account there by the whole address, and asks each only once", async () => {
    const people = (emails: string[], status = false) => call("/nextcloud/people", { body: { emails, status } });
    asked.length = 0;
    // not oneself, not part of an address, not what is no address at all (never asked about)
    const r = await people(["DANA@example.org ", "tess@example.org", "ana@example.org", "nobody@example.org", "not an address", ""]);
    expect(r.data).toEqual({ people: { "dana@example.org": { id: "dana", name: "Dana Director" } } });
    expect(asked.sort()).toEqual(["who ana@example.org", "who dana@example.org", "who nobody@example.org", "who tess@example.org"]);
    // kept: with the status, only that is asked; without one of their own they count as offline
    asked.length = 0;
    expect((await people(["dana@example.org", "nobody@example.org"], true)).data.people).toEqual({
      "dana@example.org": { id: "dana", name: "Dana Director", status: { status: "dnd", message: "In a meeting", icon: "📅", clearAt: 1_800_000_000 } },
    });
    await people(["dana@example.org"], true);
    expect(asked).toEqual(["status dana"]);
    expect((await people(["bo@example.org"], true)).data.people["bo@example.org"].status).toEqual({ status: "offline", message: null, icon: null, clearAt: null });
    // a Nextcloud that can't be asked: nothing, and asked again next time
    peopleDown = true;
    expect(await people(["later@example.org"])).toEqual({ status: 200, data: { people: {} } });
    peopleDown = false; asked.length = 0;
    await people(["later@example.org"]);
    expect(asked).toEqual(["who later@example.org"]);
    expect((await people(Array.from({ length: 51 }, (_, i) => `p${i}@example.org`))).status).toBe(400);
  });

  it("says whether that Nextcloud has people's status", async () => {
    hasStatus = false;
    expect((await call("/nextcloud/integrations")).data.status).toBe(false);
    hasStatus = true;
  });

  it("puts the sender's own conversation first in Share to Talk, and starts it when there is none", async () => {
    expect((await call("/nextcloud/talk/rooms?email=dana@example.org")).data).toEqual([{ token: "", name: "Dana Director", direct: true }, { token: "abc123", name: "Team" }]);
    expect((await call("/nextcloud/talk/rooms?email=nobody@example.org")).data).toEqual([{ token: "abc123", name: "Team" }]);
    expect((await call(`/messages/${msgId}/talk`, { body: { email: "dana@example.org", includeText: false } })).data).toMatchObject({ ok: true, conversation: "Dana Director", url: expect.stringMatching(/\/call\/dirdana1#message_\d+$/) });
    expect(chats.at(-1)!.token).toBe("dirdana1");
    expect((await call("/nextcloud/talk/rooms?email=dana@example.org")).data).toEqual([{ token: "dirdana1", name: "Dana Director", direct: true }, { token: "abc123", name: "Team" }]);
    expect((await call("/nextcloud/talk/rooms")).data[0]).toEqual({ token: "abc123", name: "Team" }); // latest first
    expect((await call(`/messages/${msgId}/talk`, { body: { email: "nobody@example.org" } })).status).toBe(400);
    expect((await call(`/messages/${msgId}/talk`, { body: { note: "nowhere" } })).status).toBe(400);
  });

  it("opens the conversation with a person, starting it if there is none", async () => {
    expect((await call("/nextcloud/talk/direct", { body: { email: "bo@example.org" } })).data).toEqual({ token: "dirbo1", url: `${ncUrl}/call/dirbo1`, name: "Bo Builder" });
    expect(await call("/nextcloud/talk/direct", { body: { email: "nobody@example.org" } })).toMatchObject({ status: 400, data: { error: "That person has no account on your Nextcloud." } });
  });

  it("refuses read-only conversations and ones you are not in", async () => {
    expect((await call(`/messages/${msgId}/talk`, { body: { token: "ro999" } })).status).toBe(400);
    expect((await call(`/messages/${msgId}/talk`, { body: { token: "nothere" } })).status).toBe(400);
  });
});
