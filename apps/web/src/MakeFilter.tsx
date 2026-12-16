import { useEffect, useState } from "react";
import { api } from "./api.ts";
import { draftOf, firstPicks, picksOf, type FilterDraft, type FilterHints, type FilterPick } from "./filterDraft.ts";
import { IconButton, useToast } from "./ui.tsx";
import { tellOpenSettings } from "./popout.ts";
import type { SettingsPage } from "./Settings.tsx";

/**
 * Shows the filter editor (Settings › the account › Filters and vacation) with a new rule. A message in a window of its
 * own has no app around it: Mail's own window opens the editor (false when no Mail window answered).
 */
async function openEditor(accountId: string, draft: FilterDraft): Promise<boolean> {
  const page: SettingsPage = { kind: "account", id: accountId, tab: "filters", draft };
  if (new URLSearchParams(location.search).has("message")) return tellOpenSettings(page);
  window.dispatchEvent(new CustomEvent("ncmail:open-settings", { detail: page }));
  return true;
}

/** "Make a filter from this message": tick what the rule should look at, then finish it in the filter editor. Loaded when first opened (modals.tsx). */
export function MakeFilter({ messageId, onClose }: { messageId: string; onClose: () => void }) {
  const toast = useToast();
  const [hints, setHints] = useState<FilterHints | null>(null);
  const [picks, setPicks] = useState<FilterPick[]>([]);
  const [on, setOn] = useState<Set<string>>(new Set());
  const [any, setAny] = useState(false);
  const [err, setErr] = useState("");
  useEffect(() => {
    api<FilterHints>(`/messages/${messageId}/filter`).then((h) => {
      const p = picksOf(h);
      setHints(h); setPicks(p); setOn(new Set(firstPicks(h, p)));
    }).catch((e) => setErr(e.message));
  }, [messageId]);
  useEffect(() => {
    const h = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); e.preventDefault(); onClose(); } };
    window.addEventListener("keydown", h, true);
    return () => window.removeEventListener("keydown", h, true);
  }, [onClose]);

  const chosen = picks.filter((p) => on.has(p.key));
  const go = async () => {
    const draft = hints && draftOf(hints, on, any);
    if (!hints || !draft) return;
    if (await openEditor(hints.accountId, draft)) onClose();
    else toast({ kind: "error", message: "Open Mail in another tab or window to finish the filter there." });
  };
  const title = "Make a filter from this message";
  return (
    <div className="modal-backdrop" style={{ zIndex: 130 }} onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <form className="modal md make-filter" role="dialog" aria-label={title} onSubmit={(e) => { e.preventDefault(); go(); }}>
        <div className="modal-head"><b>{title}</b><span style={{ flex: 1 }} /><IconButton icon="x" label="Close" hint="Esc" onClick={onClose} /></div>
        <div className="modal-body">
          {!hints && !err && <span className="hint">Loading…</span>}
          {hints && <p className="hint">Tick what new mail must match. You choose what happens to it, and can change the rule, in the filter editor next.</p>}
          {picks.map((p) => (
            <label className="check-row" key={p.key}>
              <input type="checkbox" checked={on.has(p.key)} onChange={(e) => setOn((s) => { const n = new Set(s); if (e.target.checked) n.add(p.key); else n.delete(p.key); return n; })} />
              <span><b>{p.label}</b> {p.op === "address-is" ? "is" : "contains"} <span className="field-hint" style={{ display: "inline" }}>{p.value}</span></span>
            </label>
          ))}
          {hints && !picks.length && <span className="hint">This message has nothing a filter could look at.</span>}
          {chosen.length > 1 && (
            <label className="check-row"><input type="checkbox" checked={any} onChange={(e) => setAny(e.target.checked)} /><span>Any of these is enough<span className="field-hint">Otherwise mail must match all of them.</span></span></label>
          )}
          {err && <div className="note error">{err}</div>}
        </div>
        <div className="modal-foot"><span /><div className="row"><button type="button" className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={!chosen.length}>Continue in the filter editor</button></div></div>
      </form>
    </div>
  );
}
