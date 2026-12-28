import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { TALK, ocs, roomToken } from "./ocs.ts";
import { httpError, requireNcLink, type NcLink } from "./link.ts";

/**
 * People on the user's Nextcloud: whose account an email address is, their status there (Nextcloud's user_status app), and
 * the Talk conversation with them. For "Message … in Talk" in a person's menu, the status dot on the sender, and Share to
 * Talk putting the sender's own conversation first.
 *
 * Who an address is comes from Nextcloud's own autocomplete, asked as the user (what Talk asks when a conversation is
 * started), so Nextcloud's sharing settings decide who can be found; and only an exact match on the address counts.
 * Nextcloud says whose address it is in `shareWithDisplayNameUnique`. A Nextcloud set to find no one by address gives no
 * match, and nothing is shown. Answers are kept in memory per user: who an address is for an hour, a status for a minute.
 */
export interface NcPerson { id: string; name: string }
export interface NcStatus { status: "online" | "away" | "dnd" | "busy" | "offline"; message: string | null; icon: string | null; clearAt: number | null }

const WHO_FOR = 60 * 60_000, STATUS_FOR = 60_000;
/** Addresses asked about at once, how many of them at the same time, and how long Nextcloud gets to answer each. */
const MAX_ASKED = 50, AT_ONCE = 6, WAIT = 10_000;
/** Entries kept before the memory is emptied and starts again. */
const MAX_KEPT = 5000;
const NO_ACCOUNT = "That person has no account on your Nextcloud.";

const who = new Map<string, { at: number; v: NcPerson | null }>();
const statuses = new Map<string, { at: number; v: NcStatus }>();
function keep<V>(m: Map<string, { at: number; v: V }>, k: string, v: V) {
  if (m.size >= MAX_KEPT) m.clear();
  m.set(k, { at: Date.now(), v });
}
/** Never shared between users: what Nextcloud tells one of them may not be for another. */
const keyOf = (l: NcLink, x: string) => JSON.stringify([l.owner, l.baseUrl, l.username, x]);

/** An address worth asking about: one @, something on each side, no spaces, not absurdly long. */
export const plausible = (email: string) => email.length <= 254 && /^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/.test(email);

/** The one user among autocomplete's answers whose address is exactly `email` (lower case); never the user asking (`me`). */
export function userIn(found: unknown, email: string, me: string): NcPerson | null {
  if (!Array.isArray(found)) return null;
  const hits = found.filter((e) => e?.source === "users" && typeof e.id === "string" && e.id && e.id !== me
    && typeof e.shareWithDisplayNameUnique === "string" && e.shareWithDisplayNameUnique.trim().toLowerCase() === email);
  if (hits.length !== 1) return null; // two accounts with one address: no guessing
  const { id, label } = hits[0];
  return { id, name: typeof label === "string" && label.trim() ? label : id };
}

/** A status as the app shows it ("invisible" is shown to others as offline), with the person's own message and emoji. */
export function statusOf(s: any): NcStatus {
  const words = (v: unknown, max: number) => (typeof v === "string" && v.trim() ? [...v.trim()].slice(0, max).join("") : null);
  const clearAt = Number(s?.clearAt);
  return {
    status: ["online", "away", "dnd", "busy"].includes(s?.status) ? s.status : "offline",
    message: words(s?.message, 200), icon: words(s?.icon, 8), clearAt: Number.isFinite(clearAt) && clearAt > 0 ? Math.trunc(clearAt) : null,
  };
}

/** The one-to-one conversation with `user` among Talk's rooms (type 1, named by the other person's user id). */
export const directRoom = (rooms: any[], user: string) => rooms.find((r) => r?.type === 1 && r.name === user && r.token && !r.readOnly);

/** Whose account `email` is (null: no one's, or Nextcloud doesn't say). Throws only when Nextcloud couldn't be asked, which is not kept. */
export async function ncUser(l: NcLink, address: string): Promise<NcPerson | null> {
  const email = address.trim().toLowerCase();
  if (!plausible(email)) return null;
  const k = keyOf(l, email), had = who.get(k);
  if (had && Date.now() - had.at < WHO_FOR) return had.v;
  const found = await ocs(l, "GET", `/ocs/v2.php/core/autocomplete/get?search=${encodeURIComponent(email)}&itemType=call&itemId=new&shareTypes%5B%5D=0&limit=10`, undefined, WAIT)
    .catch((e) => { if ([403, 404].includes(e.statusCode)) return null; throw e; });
  const user = userIn(found, email, l.username);
  keep(who, k, user);
  return user;
}

/** A user's status: offline when they have none or the app is off, null when Nextcloud couldn't be asked. */
async function ncStatus(l: NcLink, user: string): Promise<NcStatus | null> {
  const k = keyOf(l, user), had = statuses.get(k);
  if (had && Date.now() - had.at < STATUS_FOR) return had.v;
  try {
    const s = statusOf(await ocs(l, "GET", `/ocs/v2.php/apps/user_status/api/v1/statuses/${encodeURIComponent(user)}`, undefined, WAIT)
      .catch((e) => { if ([403, 404].includes(e.statusCode)) return null; throw e; }));
    keep(statuses, k, s);
    return s;
  } catch { return null; }
}

/** The one-to-one conversation with `user`: Talk gives the one there is, or starts it. */
export async function directToken(l: NcLink, user: NcPerson): Promise<string> {
  const room: any = await ocs(l, "POST", `${TALK}/room`, { roomType: 1, invite: user.id });
  const token = String(room?.token ?? "");
  if (!roomToken.safeParse(token).success) throw httpError(502, "Nextcloud Talk did not start the conversation.");
  return token;
}
/** The same for an address: 400 when it is no one's there. */
export async function directTokenFor(l: NcLink, email: string) {
  const user = await ncUser(l, email);
  if (!user) throw httpError(400, NO_ACCOUNT);
  return { token: await directToken(l, user), name: user.name };
}

export async function peopleRoutes(app: FastifyInstance) {
  // Which of these addresses have an account on the user's Nextcloud, their name there and, with `status`, their status.
  // Addresses with none are left out, as are ones Nextcloud couldn't be asked about. (POST: addresses stay out of the logs.)
  app.post("/api/nextcloud/people", async (req) => {
    const b = z.object({ emails: z.array(z.string()).max(MAX_ASKED), status: z.boolean().default(false) }).parse(req.body);
    const l = await requireNcLink(req.owner);
    const left = [...new Set(b.emails.map((e) => e.trim().toLowerCase()).filter(plausible))];
    const people: Record<string, NcPerson & { status?: NcStatus }> = {};
    await Promise.all(Array.from({ length: AT_ONCE }, async () => {
      for (let e = left.shift(); e !== undefined; e = left.shift()) {
        const user = await ncUser(l, e).catch(() => null);
        if (!user) continue;
        const status = b.status ? await ncStatus(l, user.id) : null;
        people[e] = { ...user, ...(status ? { status } : {}) };
      }
    }));
    return { people };
  });

  // The Talk conversation with the person at `email`, started if there is none yet, for opening it
  app.post("/api/nextcloud/talk/direct", async (req) => {
    const { email } = z.object({ email: z.string().trim().min(1).max(254) }).parse(req.body);
    const l = await requireNcLink(req.owner);
    const { token, name } = await directTokenFor(l, email);
    return { token, url: `${l.baseUrl.replace(/\/+$/, "")}/call/${token}`, name };
  });
}
