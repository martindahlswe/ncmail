import { api } from "./api.ts";
import { fmtTime } from "./format.ts";
import { whenLabel } from "./schedule.tsx";
import type { useDialog, useToast } from "./ui.tsx";

/** A message in the outbox (`GET /api/outbox`): waiting for its send time, waiting to be tried again, or not sent. */
export interface ScheduledItem {
  id: string; subject: string; to: string[]; sendAt: string;
  status?: string; error?: string | null; scheduled?: boolean;
  /** "later": tried again at sendAt; "offline": the same, because the mail server could not be reached. */
  retry?: "later" | "offline" | null;
}

/** What the outbox list shows: scheduled messages, ones that will be tried again, ones that were not sent. */
export const inOutbox = (o: ScheduledItem) => (o.status === "pending" && (!!o.scheduled || !!o.retry)) || o.status === "failed";
/** Whether it needs a look: not sent, or not sent yet after a first try. The sidebar then says "Outbox". */
export const needsLook = (o: ScheduledItem) => o.status === "failed" || !!o.retry;

/** "Will try again at 14:05" / "Waiting for the connection", for a message whose sending failed before. */
export function retryLabel(o: ScheduledItem) {
  if (o.retry === "offline") return "Waiting for the connection";
  const at = new Date(o.sendAt);
  return at.toDateString() === new Date().toDateString() ? `Will try again at ${fmtTime(at)}` : `Will try again ${whenLabel(at)}`;
}

type Ask = ReturnType<typeof useDialog>;
type Say = ReturnType<typeof useToast>;

/** Deletes a message that was not sent, after asking (the outbox and the toast that says it failed). */
export async function discardUnsent(o: ScheduledItem, dialog: Ask, toast: Say) {
  const ok = await dialog.confirm({ title: "Discard this message?", message: `“${o.subject || "(no subject)"}” is deleted without being sent. This cannot be undone.`, confirmLabel: "Discard message", danger: true });
  if (!ok) return;
  try { await api(`/outbox/${o.id}`, { method: "DELETE" }); toast({ message: "Message discarded" }); }
  catch (e: any) { toast({ kind: "error", message: `Not discarded: ${e.message}` }); }
}
