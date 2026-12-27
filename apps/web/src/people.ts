import { useEffect, useState } from "react";
import { api } from "./api.ts";
import { useNc } from "./nc.ts";
import { useIntegrations } from "./integrations.ts";
import { usePref } from "./prefs.ts";

/**
 * People on the user's Nextcloud: whether an address has an account there (for "Message … in Talk") and, when Settings ›
 * Nextcloud allows it, their status (the dot on their picture). Everything asked for within a moment goes in one request,
 * and the answers are kept a while. When Nextcloud can't be asked, nothing is shown.
 */
export interface NcPerson {
  id: string; name: string;
  status?: { status: "online" | "away" | "dnd" | "busy" | "offline"; message: string | null; icon: string | null; /** seconds since 1970 */ clearAt: number | null };
}

const WHO_FOR = 30 * 60_000, STATUS_FOR = 60_000, MAX = 50, WAIT = 30;
interface Kept { at: number; status: boolean; person: NcPerson | null }
const kept = new Map<string, Kept>();
const listeners = new Set<() => void>();
/** Waiting to be asked, without and with their status. */
const queued: [Set<string>, Set<string>] = [new Set(), new Set()];
const inFlight = new Set<string>();
let timer: ReturnType<typeof setTimeout> | null = null;

const norm = (email: string | null | undefined) => email?.trim().toLowerCase() ?? "";
const fresh = (k: Kept | undefined, status: boolean) => !!k && (!status || k.status) && Date.now() - k.at < (status && k.person ? STATUS_FOR : WHO_FOR);

/** What is known now (undefined: not asked yet). */
export const personNow = (email: string): NcPerson | null | undefined => kept.get(norm(email))?.person;

async function flush() {
  timer = null;
  for (const status of [true, false]) {
    const emails = [...queued[+status as 0 | 1]]; queued[+status as 0 | 1].clear();
    for (let i = 0; i < emails.length; i += MAX) {
      const part = emails.slice(i, i + MAX);
      try {
        const { people } = await api<{ people: Record<string, NcPerson> }>("/nextcloud/people", { method: "POST", body: JSON.stringify({ emails: part, status }) });
        const at = Date.now();
        for (const e of part) {
          if (!status && kept.get(e)?.status && fresh(kept.get(e), true)) continue; // keep the fresher answer that has the status
          kept.set(e, { at, status, person: people[e] ?? null });
        }
      } catch { /* Nextcloud couldn't be asked: nothing is shown, asked again next time */ }
      finally { part.forEach((e) => inFlight.delete(`${+status}${e}`)); }
      listeners.forEach((l) => l());
    }
  }
}

function ask(email: string, status: boolean) {
  // (a lookup without the status on its way doesn't stand in for one with it)
  const f = `${+status}${email}`;
  if (!email || fresh(kept.get(email), status) || inFlight.has(f)) return;
  inFlight.add(f);
  queued[+status as 0 | 1].add(email);
  timer ??= setTimeout(flush, WAIT);
}

/** Asks about these addresses ahead (a message's sender and recipients), so their menus know at once. */
export function askPeople(emails: string[]) { for (const e of emails.slice(0, MAX)) ask(norm(e), false); }

/** The status of the person at `email`, asked again each minute while shown; undefined when there is none to show, or the setting is off. */
export function useStatus(email: string): NcPerson["status"] {
  const nc = useNc();
  const on = useIntegrations(nc.connected)?.status === true && nc.connected && nc.valid !== false;
  const [show] = usePref("ncStatus");
  const [, bump] = useState(0);
  const e = on && show ? norm(email) : "";
  useEffect(() => {
    if (!e) return;
    const l = () => bump((n) => n + 1);
    listeners.add(l);
    ask(e, true);
    const again = setInterval(() => { if (!document.hidden) ask(e, true); }, STATUS_FOR);
    return () => { listeners.delete(l); clearInterval(again); };
  }, [e]);
  return e ? personNow(e)?.status : undefined;
}
