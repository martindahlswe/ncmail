import type { ReactNode } from "react";
import { useStatus, type NcPerson } from "./people.ts";
import { fmtTime, fmtWith } from "./format.ts";

/**
 * A person's Nextcloud status: a dot on their picture. Only the statuses that say something are shown (online, away, do not
 * disturb, busy): offline and unknown look the same as someone with no Nextcloud account, so no dot says nothing wrong.
 */
type Status = NonNullable<NcPerson["status"]>;
const LABEL: Partial<Record<Status["status"], string>> = { online: "Online", away: "Away", dnd: "Do not disturb", busy: "Busy" };

/** "until 14:00", or with the day when it is not today. */
function until(clearAt: number): string {
  const d = new Date(clearAt * 1000);
  return `until ${d.toDateString() === new Date().toDateString() ? "" : `${fmtWith(d, { weekday: "short", day: "numeric", month: "short" })} `}${fmtTime(d)}`;
}

/** The status in words: which it is, their own message (with its emoji) and when that ends. */
function statusWords(s: Status): string {
  const said = [s.icon, s.message].filter(Boolean).join(" ");
  const end = s.clearAt && s.clearAt * 1000 > Date.now() ? until(s.clearAt) : "";
  return [LABEL[s.status], said, end].filter(Boolean).join(" · ");
}

/** A picture (`children`) with the status dot of the person at `email`. */
export function WithStatus({ email, children }: { email: string; children: ReactNode }) {
  const s = useStatus(email);
  return (
    <span className="av-wrap">
      {children}
      {s && LABEL[s.status] && <span className={`status-dot st-${s.status}`} role="img" aria-label={statusWords(s)} title={statusWords(s)} />}
    </span>
  );
}
