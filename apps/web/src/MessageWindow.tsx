import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import type { AccountSummary } from "@ncmail/shared";
import { api, bulk, folderPath, type BulkAction, type Folder, type MessageFull } from "./api.ts";
import { load as cload } from "./cache.ts";
import { Reader } from "./Reader.tsx";
import { whenLabel } from "./schedule.tsx";
import { useToast } from "./ui.tsx";
import { usePref } from "./prefs.ts";
import type { ComposeInit, SentInfo } from "./Compose.tsx";
import { sentToast, tellChanged, tellDone } from "./popout.ts";
import { installKeys, useActions } from "./commands.ts";
import { askParentToClose, inFrame } from "./embed.ts";

/** Closes this window (inside Nextcloud, Nextcloud's page around this frame is the window). */
const closeWindow = () => { if (inFrame) askParentToClose(); else window.close(); };

const Compose = lazy(() => import("./Compose.tsx").then((m) => ({ default: m.Compose })));

/** What an action did, in words (as the list says it). */
function said(action: BulkAction, target: Folder | undefined, undo: string | null, extra: Record<string, unknown>) {
  if (action === "move") return target?.specialUse === "\\Archive" ? "Archived" : target ? `Moved to ${folderPath(target)}` : "Moved to the folder";
  if (action === "copy") return target ? `Copied to ${folderPath(target)}` : "Copied to the folder";
  if (action === "delete") return undo ? "Moved to Trash" : "Deleted forever";
  if (action === "spam") return "Reported as spam";
  if (action === "notspam") return "Moved to Inbox";
  if (action === "snooze") return `Snoozed until ${whenLabel(new Date(String(extra.until)))}`;
  return "";
}
/** Actions after which the message is no longer in its folder: this window closes, and Mail's window says what happened. */
const LEAVES: BulkAction[] = ["move", "delete", "spam", "notspam", "snooze"];

/**
 * A message in a browser window of its own (popout.ts openMessageWindow: "Open in new window", ⌘O / Ctrl+O). The page is
 * the reader and nothing else, with its actions. Reply and forward open the composer here; archiving, moving or deleting the
 * message closes the window, and Mail's own window says what happened, with Undo.
 */
export function MessageWindow({ id }: { id: string }) {
  const toast = useToast();
  const [undoSend] = usePref("undoSend");
  const [accounts, setAccounts] = useState<AccountSummary[] | null>(null);
  const [folders, setFolders] = useState<Folder[]>([]);
  const [message, setMessage] = useState<MessageFull | null>(null);
  const [err, setErr] = useState("");
  const [compose, setCompose] = useState<ComposeInit | null>(null);

  useEffect(() => { document.documentElement.classList.add("message-solo-page"); }, []);
  useEffect(() => {
    (async () => {
      try {
        const [acc, m] = await Promise.all([api<AccountSummary[]>("/accounts"), cload<MessageFull>(`/messages/${encodeURIComponent(id)}`)]);
        const lists = await Promise.all(acc.map((a) => cload<Folder[]>(`/accounts/${a.id}/folders`).catch(() => [] as Folder[])));
        setAccounts(acc); setFolders(lists.flat()); setMessage(m);
        document.title = m.subject || "(no subject)";
      } catch (e: any) { setErr(e?.message || "This message could not be opened."); }
    })();
  }, [id]);
  // the reader's keys (r, a, f, s…) here too
  useEffect(() => installKeys(), []);
  const cmd = (name: string) => ({ ok: !!message, run: () => { window.dispatchEvent(new CustomEvent("ncmail:cmd", { detail: name })); } });
  useActions("message", () => ({
    reply: cmd("reply"), replyAll: cmd("replyAll"), replyList: cmd("replyList"), forward: cmd("forward"),
    star: cmd("star"), read: cmd("read"), unread: cmd("unread"), makeFilter: cmd("makeFilter"),
  }));
  // Esc closes the window, as it closes a dialog
  useEffect(() => {
    const h = (e: KeyboardEvent) => { if (e.key === "Escape" && !e.defaultPrevented && !document.querySelector(".modal-backdrop, .ctx, .menu-pop, .float-layer")) closeWindow(); };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, []);

  // what leaves this message's folder closes the window; Mail's window says what happened (with Undo) and reloads its list
  const act = useCallback(async (action: BulkAction, ids: string[], target?: Folder, extra: Record<string, unknown> = {}) => {
    try {
      const r = await bulk({ action, messageIds: ids, targetFolderId: target?.id, ...extra });
      const text = said(action, target, r.undo, extra);
      if (LEAVES.includes(action)) tellDone(text, r.undo);
      else { tellChanged(); if (text) toast({ message: text }); }
    } catch (e: any) { toast({ message: e.message, kind: "error" }); throw e; }
  }, [toast]);
  const close = useCallback(() => closeWindow(), []);
  const changed = useCallback(() => tellChanged(), []);
  const onSent = (s: SentInfo) => { tellChanged(); sentToast(toast, s, setCompose); };

  if (err) return <div className="compose-solo-note"><p>{err}</p><button className="btn" onClick={close}>Close</button></div>;
  if (!accounts || !message) return null;
  const folder = folders.find((f) => f.id === String(message.folderId));
  if (!folder) return <div className="compose-solo-note"><p>This message is no longer in its folder.</p><button className="btn" onClick={close}>Close</button></div>;
  return (
    <main className="message-solo">
      <Reader selection={{ messageId: message.id, threadId: null, item: message }} folder={folder} folders={folders} accounts={accounts}
        onChanged={changed} onUnseen={changed} onRemoved={close} onCompose={setCompose} act={act} onBack={close} onEmpty={close} />
      {compose && <Suspense fallback={null}><Compose accounts={accounts} init={compose} undoSeconds={undoSend} onSent={onSent} onClose={() => setCompose(null)} onChanged={changed} /></Suspense>}
    </main>
  );
}
