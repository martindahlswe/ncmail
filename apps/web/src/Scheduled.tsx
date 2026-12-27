import { useEffect, type ReactNode } from "react";
import { api } from "./api.ts";
import { Icon, type IconName } from "./icons.tsx";
import { discardUnsent, needsLook, retryLabel, type ScheduledItem } from "./outbox.ts";
import { whenLabel } from "./schedule.tsx";
import { useDialog, useToast } from "./ui.tsx";

/** Messages waiting for their send time or for another try, and ones that were not sent. They can be sent right away,
 *  cancelled or discarded. */
export function Scheduled({ items, onChange, onClose }: { items: ScheduledItem[]; onChange: () => void; onClose: () => void }) {
  const toast = useToast(), dialog = useDialog();
  useEffect(() => {
    // (not while the question about discarding one is open on top: Esc is for that)
    const h = (e: KeyboardEvent) => { if (e.key === "Escape" && !document.querySelector('[role="alertdialog"]')) { e.stopPropagation(); e.preventDefault(); onClose(); } };
    window.addEventListener("keydown", h, true);
    return () => window.removeEventListener("keydown", h, true);
  }, [onClose]);
  const act = async (id: string, what: "cancel" | "send-now") => {
    try { await api(`/outbox/${id}/${what}`, { method: "POST" }); toast({ message: what === "cancel" ? "Cancelled. The message stays in your Drafts." : "Sending now…", kind: "success" }); }
    catch (e: any) { toast({ message: e.message, kind: "error" }); }
    onChange();
  };
  const failed = items.filter((o) => o.status === "failed"), retrying = items.filter((o) => o.status !== "failed" && o.retry);
  const scheduled = items.filter((o) => !needsLook(o));
  const title = failed.length || retrying.length ? "Outbox" : "Scheduled messages";
  const row = (o: ScheduledItem, icon: IconName, after: string, why: ReactNode, buttons: ReactNode) => (
    <div className="list-row" key={o.id}>
      <div className="list-row-title"><Icon name={icon} size={15} /><b>{o.subject || "(no subject)"}</b></div>
      <div className="hint">To {o.to.join(", ")}{after && ` · ${after}`}</div>
      {why}
      <div className="row list-row-actions">{buttons}</div>
    </div>
  );
  const sendNow = (o: ScheduledItem, label: string) => <button className="btn sm" onClick={() => act(o.id, "send-now")}>{label}</button>;
  const cancel = (o: ScheduledItem) => <button className="btn sm ghost danger" onClick={() => act(o.id, "cancel")}>Cancel</button>;
  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal md" role="dialog" aria-label={title}>
        <div className="modal-head"><b>{title}</b><span style={{ flex: 1 }} /><button className="btn icon sm ghost" aria-label="Close" onClick={onClose}><Icon name="x" /></button></div>
        <div className="modal-body" style={{ gap: 0 }}>
          {items.length === 0 && <p className="hint">Nothing is waiting to be sent.</p>}
          {failed.length > 0 && <h4 className="outbox-head">Not sent</h4>}
          {failed.map((o) => row(o, "alert", "", <div>{o.error || "It could not be sent."}</div>, <>
            {sendNow(o, "Try again")}
            <button className="btn sm ghost danger" onClick={async () => { await discardUnsent(o, dialog, toast); onChange(); }}>Discard…</button>
          </>))}
          {retrying.length > 0 && <h4 className="outbox-head">Not sent yet</h4>}
          {retrying.map((o) => row(o, "refresh", retryLabel(o), o.error && <div className="hint">{o.error}</div>, <>{sendNow(o, "Send now")}{cancel(o)}</>))}
          {scheduled.length > 0 && (failed.length > 0 || retrying.length > 0) && <h4 className="outbox-head">Scheduled</h4>}
          {scheduled.map((o) => row(o, "clock", `sends ${whenLabel(new Date(o.sendAt))}`, null, <>{sendNow(o, "Send now")}{cancel(o)}</>))}
        </div>
      </div>
    </div>
  );
}
