import { useEffect, useState } from "react";
import { api } from "./api.ts";
import { getPref, setPref } from "./prefs.ts";

/**
 * The split inbox: an Inbox (and All inboxes) shown as tabs by the kind of mail, and the Screener, where a person who
 * writes to you for the first time waits until you let them in. The switch is kept on the server (apps/api/src/screener.ts),
 * read once and shared here; it is also remembered in this browser (the `splitInbox` pref), so the Inbox knows whether to
 * wait for its tabs before the server has answered.
 */
export type InboxTab = "important" | "newsletters" | "notifications" | "screener";
export const INBOX_TABS: { id: InboxTab; label: string; hint: string }[] = [
  { id: "important", label: "Important", hint: "Mail from people you know" },
  { id: "newsletters", label: "Newsletters", hint: "Newsletters and mailing lists" },
  { id: "notifications", label: "Notifications", hint: "Receipts, alerts and other mail sent by machines" },
  { id: "screener", label: "Screener", hint: "People writing to you for the first time" },
];
export type Decision = "yes" | "no" | "newsletter";

export interface ScreenerCounts { important: number; newsletters: number; notifications: number; screener: number }
/** A sender waiting in the Screener, with their newest message here. */
export interface Waiting {
  address: string; name: string; subject: string; date: string; messageId: string; accountId: string; folderId: string; count: number; unread: number;
}
export interface ScreenerView { splitInbox: boolean; counts: ScreenerCounts; senders: Waiting[] }
/** `failed`: for No, the accounts whose mail from them could not be moved to Junk (left out when every move went). */
export interface Decided { address: string; decision: Decision; moved: number; undo: string[]; filter?: "added" | "none" | "pending"; failed?: string[] }
export interface DecisionRow { address: string; decision: Decision; decidedAt: string }

// ---- the switch, shared by every component ----
let known: boolean | null = null;
const subs = new Set<(on: boolean) => void>();
function tell(on: boolean) {
  known = on;
  if (getPref("splitInbox") !== on) setPref("splitInbox", on);
  subs.forEach((f) => f(on));
}

/** The Screener and the tabs' counts for one account's Inbox, or every Inbox (no account). */
export async function loadScreener(accountId?: string): Promise<ScreenerView> {
  const v = await api<ScreenerView>(`/screener${accountId ? `?accountId=${encodeURIComponent(accountId)}` : ""}`);
  if (v.splitInbox !== known) tell(v.splitInbox);
  return v;
}

/** Whether the split inbox is on (false until known), a way to switch it, and whether it is known yet. */
export function useSplitInbox(): [boolean, (on: boolean) => Promise<void>, boolean] {
  const [on, setOn] = useState<boolean | null>(known);
  useEffect(() => {
    subs.add(setOn);
    if (known == null) loadScreener().catch(() => tell(false)); else setOn(known);
    return () => { subs.delete(setOn); };
  }, []);
  const set = async (v: boolean) => { const r = await api<ScreenerView>("/screener", { method: "PATCH", body: JSON.stringify({ splitInbox: v }) }); tell(r.splitInbox); };
  return [on ?? false, set, on != null];
}

/**
 * Whether an Inbox's list should wait (show the loading rows) instead of loading: the split inbox's state is not known yet
 * and was on last time, so the list would otherwise show all mail for a moment before the tabs. Someone who never turned it
 * on gets the usual Inbox at once.
 */
export const listWaitsForSplit = (isKnown: boolean, lastKnownOn: boolean, isInbox: boolean, searching: boolean) =>
  !isKnown && lastKnownOn && isInbox && !searching;

/** Yes, Newsletter or No for a sender. */
export const decide = (address: string, decision: Decision) => api<Decided>("/screener", { method: "POST", body: JSON.stringify({ address, decision }) });
/** Forgets the decision about a sender (they wait in the Screener again). */
export const undecide = (address: string) => api<{ address: string; removed: boolean }>(`/screener/${encodeURIComponent(address)}`, { method: "DELETE" });
export const listDecisions = () => api<DecisionRow[]>("/screener/decisions");

const plural = (n: number, one: string, many: string) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
/** What a decision's toast says. */
export function decidedText(d: Decided, who: string): string {
  if (d.decision === "yes") return `${who} can reach your inbox`;
  if (d.decision === "newsletter") return `Mail from ${who} goes to Newsletters`;
  const parts = [`Mail from ${who} goes to Junk.`];
  if (d.moved) parts.push(`${plural(d.moved, "message", "messages")} moved to Junk.`);
  if (d.failed?.length) parts.push("Some of their mail could not be moved to Junk and stays in the Inbox.");
  parts.push(d.filter === "added" ? "A filter on your mail server files their new mail there too." : "Their new mail is moved there when it arrives.");
  return parts.join(" ");
}

/** What a decision is, in the list of decisions. */
export const DECISION_LABELS: Record<Decision, string> = { yes: "Important", newsletter: "Newsletters", no: "Junk" };
