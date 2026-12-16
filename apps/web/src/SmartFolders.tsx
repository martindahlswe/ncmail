import { useEffect, useMemo, useState } from "react";
import { api, type Folder } from "./api.ts";
import { Icon, type IconName } from "./icons.tsx";
import { usePref } from "./prefs.ts";
import { useVips, VIP_FOLDER } from "./vips.tsx";

/**
 * The smart folders: every account's starred mail, and every account's unread mail, each as one list (like All inboxes,
 * through the same listing: `/unified/messages?scope=`). Their folder ids are "unified:starred" and "unified:unread";
 * Settings › Reading can hide each. VIPs ("vip", vips.tsx) shows between them once there are VIPs.
 */
export type SmartScope = "starred" | "unread";
export const smartScope = (id: string | null | undefined): SmartScope | null =>
  id === "unified:starred" ? "starred" : id === "unified:unread" ? "unread" : null;
/** All inboxes, a smart folder or VIPs: lists across accounts. */
export const acrossAccounts = (id: string | null | undefined) => id === "unified" || id === VIP_FOLDER || !!smartScope(id);

const SMART: { scope: SmartScope; name: string; icon: IconName; title: string }[] = [
  { scope: "starred", name: "Starred", icon: "star", title: "Starred mail in every account" },
  { scope: "unread", name: "Unread", icon: "mail", title: "Unread mail in every account (not Junk, Trash, Sent or Drafts)" },
];

type Counts = Record<SmartScope, number>;
let lastCounts: Counts | null = null;

/** How many messages each smart folder holds, fetched again whenever `version` changes (the folder counts did). */
export function useSmartCounts(version: unknown): Counts | null {
  const [counts, setCounts] = useState<Counts | null>(lastCounts);
  useEffect(() => {
    let live = true;
    const tm = setTimeout(() => api<Counts>("/unified/counts").then((c) => { lastCounts = c; if (live) setCounts(c); }).catch(() => {}), 150);
    return () => { live = false; clearTimeout(tm); };
  }, [version]);
  return counts;
}

/** The folder a smart folder's list is shown as (the same object while nothing in it changed, so the list doesn't redraw). */
export function useSmartFolder(id: string | null, accountId: string, counts: Counts | null): Folder | undefined {
  const scope = smartScope(id);
  const n = scope ? counts?.[scope] ?? 0 : 0;
  return useMemo(() => {
    if (!scope) return undefined;
    const d = SMART.find((s) => s.scope === scope)!;
    return { id: id!, accountId, path: "", delimiter: null, name: d.name, specialUse: null, selectable: true, syncing: false, syncError: null,
      total: n, unseen: scope === "unread" ? n : 0 };
  }, [scope, id, accountId, n]);
}

/** The sidebar's entries for the smart folders that are switched on, with VIPs (once there are any) between Starred and Unread. */
export function SmartFolders({ activeId, counts, onOpen }: { activeId: string | null; counts: Counts | null; onOpen: (id: string) => void }) {
  const [starred] = usePref("smartStarred");
  const [unread] = usePref("smartUnread");
  const vips = useVips();
  const hasVips = !!vips?.vips.length;
  const entry = (id: string, name: string, icon: IconName, title: string, n: number) => (
    <button key={id} className={`nav-item${activeId === id ? " active" : ""}`} aria-current={activeId === id ? "page" : undefined} title={title} onClick={() => onOpen(id)}>
      <Icon name={icon} size={16} /><span className="nav-name">{name}</span>{n > 0 && <span className="nav-count">{n.toLocaleString()}</span>}
    </button>
  );
  const items = [
    ...(starred ? [entry("unified:starred", SMART[0]!.name, SMART[0]!.icon, SMART[0]!.title, counts?.starred ?? 0)] : []),
    ...(hasVips ? [entry(VIP_FOLDER, "VIPs", "user", "Mail from your VIPs, in every account", vips!.unseen)] : []),
    ...(unread ? [entry("unified:unread", SMART[1]!.name, SMART[1]!.icon, SMART[1]!.title, counts?.unread ?? 0)] : []),
  ];
  return items.length ? <>{items}</> : null;
}
