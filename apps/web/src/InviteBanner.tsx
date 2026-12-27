import { useEffect, useState } from "react";
import { api } from "./api.ts";
import { Icon } from "./icons.tsx";
import { useToast } from "./ui.tsx";
import { openTalk, talkLinkIn } from "./talk.ts";
import { meetingIn, openMeeting, placeWithout } from "./meetingLink.ts";
import { useNc } from "./nc.ts";
import { fmtFullDate, fmtWith } from "./format.ts";
import { tellOpenSettings } from "./popout.ts";

interface Invite {
  method: string; summary: string; start: string; end: string; allDay: boolean; location: string; status: string;
  organizer: { email: string; name: string } | null; attendees: number; invited?: Person[]; startAt?: number | null; endAt?: number | null; newer?: boolean; description?: string; linked: boolean; calendarName: string; imported: string | null; answer: string; calendarAppUrl: string | null;
}

interface Person { email: string; name: string; answer: string; organizer: boolean }

const STAMP: Intl.DateTimeFormatOptions = { day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit" };

/** When it is, in this computer's time: the service works the moment out with the invitation's own time zones
 * (`startAt`/`endAt`). Without one (all-day, floating, unreadable) the time as written: "2026-12-01T10:00:00Z",
 * "2026-12-01T10:00:00 Europe/Stockholm" (shown as that zone's wall clock, with its name) or "2026-12-01". */
function when(i: Pick<Invite, "start" | "end" | "startAt" | "endAt">) {
  const f = (s: string, at: number | null | undefined) => {
    if (at != null) return fmtWith(new Date(at), STAMP);
    if (!s) return "";
    // a date alone is a day, not a moment: read in this computer's zone so it doesn't move to the day before
    const day = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (day) return fmtFullDate(new Date(+day[1]!, +day[2]! - 1, +day[3]!));
    const zoned = s.match(/^(.*?)(?: (.+))?$/)!;
    const utc = zoned[1]!.endsWith("Z");
    // the wall clock as written: read as UTC and shown as UTC, so this computer's zone doesn't shift it
    const d = new Date(utc || !zoned[2] ? zoned[1]! : zoned[1]! + "Z");
    if (isNaN(+d)) return s;
    return fmtWith(d, { ...STAMP, ...(zoned[2] && !utc ? { timeZone: "UTC" } : {}) }) + (zoned[2] ? ` (${zoned[2]})` : "");
  };
  return i.end && i.end !== i.start ? `${f(i.start, i.startAt)} to ${f(i.end, i.endAt)}` : f(i.start, i.startAt);
}

const ANSWER_WORDS: Record<string, string> = { accepted: "going", tentative: "maybe", declined: "not going", delegated: "delegated" };

/** Who is invited, the organizer first, each with their answer as the invitation has it. */
function People({ people }: { people: Person[] }) {
  return (
    <ul className="invite-people">
      {people.map((p) => (
        <li key={p.email + (p.organizer ? "*" : "")} className="hint">
          <span title={p.email}>{p.name || p.email}</span>{p.organizer ? " (organizer)" : ANSWER_WORDS[p.answer] ? ` (${ANSWER_WORDS[p.answer]})` : ""}
        </li>
      ))}
    </ul>
  );
}

type Answer = "accepted" | "tentative" | "declined";
/** The same words as the calendar's own answer buttons. */
const ANSWERS: { value: Answer; label: string }[] = [{ value: "accepted", label: "Going" }, { value: "tentative", label: "Maybe" }, { value: "declined", label: "Not going" }];

/** A calendar invitation in a message: what it is, and whether it is in your calendar yet. */
export function InviteBanner({ messageId }: { messageId: string }) {
  const toast = useToast();
  const [inv, setInv] = useState<Invite | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [showPeople, setShowPeople] = useState(false);
  const nc = useNc();
  const load = () => api<Invite | null>(`/messages/${messageId}/invite`).then(setInv).catch(() => setInv(null));
  useEffect(() => { load(); const h = () => load(); window.addEventListener("ncmail:refresh", h); return () => window.removeEventListener("ncmail:refresh", h); }, [messageId]);
  if (!inv) return null;
  const cancelled = inv.method === "CANCEL" || inv.status === "CANCELLED";
  const meeting = cancelled ? null : talkLinkIn(nc.baseUrl, inv.location, inv.description); // a Talk meeting on the user's own Nextcloud
  const online = cancelled || meeting ? null : meetingIn(inv.location, inv.description); // or a Teams or Google Meet one
  const place = meeting && inv.location.trim() === meeting ? "Talk meeting" : online ? [placeWithout(inv.location, online), online.short].filter(Boolean).join(" · ") : inv.location;
  const add = async () => {
    setBusy(true);
    try { await api(`/messages/${messageId}/invite/add`, { method: "POST" }); toast({ kind: "success", message: inv.newer ? "Your calendar now has this version." : "Added to your calendar as tentative." }); await load(); }
    catch (e: any) { toast({ kind: "error", message: e.message }); }
    setBusy(false);
  };
  // answering also adds it to the calendar first when it is not there; the calendar server sends the reply to the organizer
  const answer = async (a: Answer) => {
    setBusy(true);
    try { await api(`/messages/${messageId}/invite/answer`, { method: "POST", body: JSON.stringify({ answer: a }) }); toast({ kind: "success", message: `Answered: ${ANSWERS.find((x) => x.value === a)!.label}.` }); await load(); }
    catch (e: any) { toast({ kind: "error", message: e.message }); }
    setBusy(false);
  };
  const removed = inv.answer === "removed";
  // Settings › Calendars and contacts, where a calendar for invitations is connected or chosen; a message in a window of
  // its own has no Settings, so Mail's own window opens it
  const calendarSettings = async () => {
    if (!new URLSearchParams(location.search).has("message")) window.dispatchEvent(new CustomEvent("ncmail:open-settings", { detail: { kind: "dav" } }));
    else if (!(await tellOpenSettings({ kind: "dav" }))) toast({ kind: "error", message: "Open Mail in another tab or window to set up a calendar there." });
  };
  const canAnswer = inv.linked && !cancelled && inv.imported !== "cancelled";
  return (
    <div className={`sec ${cancelled ? "bad" : "ok"}`} style={{ alignItems: "center", flexWrap: "wrap" }}>
      <Icon name="calendar" size={18} />
      <div style={{ flex: "1 1 280px", minWidth: 0 }}>
        <b>{cancelled ? "Cancelled: " : "Invitation: "}{inv.summary || "(no title)"}</b>
        <div className="hint">{when(inv)}{place ? ` · ${place}` : ""}{inv.organizer ? ` · from ${inv.organizer.name || inv.organizer.email}` : ""}{inv.invited?.length
          ? <> · <button className="btn link inline" style={{ font: "inherit" }} aria-expanded={showPeople} onClick={() => setShowPeople((v) => !v)}>{inv.invited.length.toLocaleString()} {inv.invited.length === 1 ? "person" : "people"}</button></>
          : inv.attendees > 1 ? ` · ${inv.attendees} people` : ""}</div>
        {showPeople && inv.invited && <People people={inv.invited} />}
        <div className="hint" style={{ marginTop: 2 }}>
          {inv.newer && !removed ? "This update isn't in your calendar yet: it changes an event that's already there, and your mail server didn't confirm it comes from the organizer."
            : inv.imported ? (inv.imported === "cancelled" ? "Marked as cancelled in your calendar."
            : inv.answer === "accepted" ? "You are going. It is in your calendar."
            : inv.answer === "declined" ? "You are not going."
            : inv.answer === "tentative" ? "You answered maybe. It is in your calendar."
            : removed ? "You removed it from your calendar."
            : <>In your calendar{inv.calendarName ? ` (${inv.calendarName})` : ""} as tentative, not answered yet.</>)
            : inv.linked ? (cancelled ? "Not in your calendar." : "Not in your calendar yet.") : "Set up a calendar under Calendars and contacts to add invitations to it and answer them here."}
        </div>
      </div>
      {!inv.linked && !cancelled && <button className="btn sm" onClick={calendarSettings}>Calendars and contacts…</button>}
      {meeting && <button className="btn sm primary" onClick={() => openTalk(meeting)}><Icon name="video" size={14} /> Join meeting</button>}
      {online && <button className="btn sm primary" title={online.url} onClick={() => openMeeting(online.url)}><Icon name="video" size={14} /> Join meeting</button>}
      {canAnswer && (
        <div className="seg" role="group" aria-label="Your answer">
          {ANSWERS.map((a) => <button key={a.value} className={inv.answer === a.value ? "on" : ""} aria-pressed={inv.answer === a.value} disabled={busy} onClick={() => answer(a.value)}>{a.label}</button>)}
        </div>
      )}
      {inv.linked && (!inv.imported || removed) && !cancelled && <button className="btn sm" disabled={busy} onClick={add}>Add to calendar</button>}
      {inv.linked && inv.newer && !removed && <button className="btn sm primary" disabled={busy} onClick={add}>Apply update</button>}
      {inv.imported && inv.answer !== "removed" && inv.calendarAppUrl && <a className="btn sm" href={inv.calendarAppUrl} target="_blank" rel="noreferrer">Open calendar</a>}
    </div>
  );
}
