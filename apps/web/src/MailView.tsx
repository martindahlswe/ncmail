import { createPortal } from "react-dom";
import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import type { AccountSummary } from "@ncmail/shared";
import { load as cload, peek, prefetch, listBase, listPath } from "./cache.ts";
import {
  api, bulk, liveEvents, can, isShared, muteThreads, undoMove, undoMute, fmtDate, fmtSize, folderName, folderPath, sortFolders, stripSubject, FILTER_LABELS, SORT_LABELS,
  type BulkAction, type FilterKey, type Folder, type ListPage, type MessageFull, type MessageItem, type Muted, type SearchState, type SortKey,
} from "./api.ts";
import { acrossAccounts } from "./SmartFolders.tsx";
import { useVips, vipMenuItem, vipSet, VIP_FOLDER } from "./vips.tsx";
import { Avatar } from "./ThreadBits.tsx";
import { Reader } from "./Reader.tsx";
import { Icon, folderIcon, type IconName } from "./icons.tsx";
import { EmptyState, IconButton, Menu, useDialog, useToast, type MenuItem } from "./ui.tsx";
import { useActions, useHints } from "./commands.ts";
import { mailActs, menuAt } from "./mailActs.ts";
import { openMessageWindow } from "./popout.ts";
import { clearLastUndo, setLastUndo } from "./undoStack.ts";
import { getPref, setPref, usePref, type ListLayout } from "./prefs.ts";
import { INBOX_TABS, decide, decidedText, listWaitsForSplit, loadScreener, undecide, useSplitInbox, type Decision, type InboxTab, type ScreenerView, type Waiting } from "./screener.ts";
import { LIST_LAYOUTS, LayoutIcon, PaneIcon, READING_PANES } from "./listLayout.tsx";
import { COLS, DEFAULT_SHOW, SHOW_FIELDS, parseCols, parseShow, recipientsText, showsRecipients, shownCols, stringifyCols, tableTemplate, type ColId, type ShowField, type TableCols } from "./listColumns.ts";
import { ColumnsMenu, TableHead } from "./TableColumns.tsx";
import { useReach } from "./connection.ts";
import { nextAfter } from "./nextAfter.ts";
import { BULK, MESSAGE, startMailDrag, type Dropped } from "./mailDrag.ts";
import { Resizer } from "./Resizer.tsx";
import { useContextMenu } from "./ContextMenu.tsx";
import { forwardAsAttachmentInit, forwardInit, readAll, replyInit, replyToListInit } from "./replies.ts";
import { MakeFilter, PickTime, SourceModal } from "./modals.tsx";
import { cancelReminder, followUpMenu, followUpOf, remindMe, useFollowUps } from "./followUps.ts";
import { timeMenu, whenLabel } from "./schedule.tsx";
import { labelChipStyle, refreshLabels, useLabels, type Label } from "./labels.ts";
import { noLabelsYet, settingsPath } from "./wording.ts";
import { withHint } from "./shortcuts.ts";
import type { ComposeInit } from "./Compose.tsx";
import { fmtDateGroup, fmtShortDate, fmtTime } from "./format.ts";

const PAGE = 50;
/** The split inbox's tab last shown, kept for coming back to the Inbox in this session. */
let lastTab: InboxTab = "important";
const LATER_PAGE = 150;
/** Run `fn` when the browser has nothing else to do (soon at the latest); returns a cancel function. */
const whenIdle = (fn: () => void) => {
  const w = window as any;
  if (w.requestIdleCallback) { const h = w.requestIdleCallback(fn, { timeout: 2000 }); return () => w.cancelIdleCallback(h); }
  const t = setTimeout(fn, 300); return () => clearTimeout(t);
};
/**
 * Lists scrolled further than their first page, kept for this session: going back to a folder shows (and keeps) what was
 * loaded, and the fresh first page is merged in at the top, instead of fetching the later pages again. Bounded: a few lists.
 */
const MAX_LISTS = 8, MAX_LIST_ROWS = 1000;
const lists = new Map<string, { items: MessageItem[]; next: ListPage["next"] }>();
const keepList = (path: string, items: MessageItem[], next: ListPage["next"]) => {
  lists.delete(path);
  if (items.length <= PAGE) return;
  lists.set(path, { items: items.slice(0, MAX_LIST_ROWS), next: items.length > MAX_LIST_ROWS ? null : next });
  for (const k of lists.keys()) { if (lists.size <= MAX_LISTS) break; lists.delete(k); }
};

/** Checkbox that can show the indeterminate ("some selected") state. */
function TriCheck({ state, onChange }: { state: "none" | "some" | "all"; onChange: () => void }) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => { if (ref.current) ref.current.indeterminate = state === "some"; }, [state]);
  return <input ref={ref} type="checkbox" aria-label="Select all" checked={state === "all"} onChange={onChange} />;
}

interface Selection { key: string; messageId: string; threadId: string | null; item: MessageItem }
const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
/** A function that keeps one identity but always runs the latest `fn` (props for memoized children). */
function useStableFn<A extends unknown[], R>(fn: (...a: A) => R) { const r = useRef(fn); r.current = fn; return useCallback((...a: A) => r.current(...a), []); }
/** Whether a row would look and act the same: every field equal (lists item by item). */
const sameItem = (a: MessageItem, b: MessageItem) => {
  const ka = Object.keys(a) as (keyof MessageItem)[];
  if (ka.length !== Object.keys(b).length) return false;
  return ka.every((k) => { const x = a[k], y = b[k]; return x === y || (Array.isArray(x) && Array.isArray(y) && x.length === y.length && x.every((v, i) => v === y[i])); });
};
/** `fresh`, keeping each unchanged item (and the whole list, when nothing changed) as the object already on screen, so memoized rows and the reader skip redrawing. */
const reconcile = (cur: MessageItem[], fresh: MessageItem[]) => {
  const old = new Map(cur.map((i) => [i.id, i]));
  let same = cur.length === fresh.length;
  const out = fresh.map((i, n) => { const o = old.get(i.id); const r = o && sameItem(o, i) ? o : i; if (r !== cur[n]) same = false; return r; });
  return same ? cur : out;
};

/**
 * Put a fresh first page on top of what is shown: everything newer than its oldest row must be in it (otherwise it is gone);
 * older rows stay. (Other orders: only the rows already there are updated.)
 */
const mergeHead = (cur: MessageItem[], p: ListPage, keyOf: (i: MessageItem) => string, newestFirst: boolean) => {
  if (!p.next) return reconcile(cur, p.items); // the page covers the whole folder
  if (!newestFirst) {
    const fresh = new Map(p.items.map((i) => [keyOf(i), i]));
    return reconcile(cur, cur.map((i) => fresh.get(keyOf(i)) ?? i));
  }
  const last = p.items[p.items.length - 1];
  const newer = (i: MessageItem) => !last || i.date > last.date || (i.date === last.date && Number(i.id) > Number(last.id));
  const fresh = new Set(p.items.map(keyOf));
  const kept = cur.filter((i) => !newer(i) && !fresh.has(keyOf(i)));
  return reconcile(cur, [...p.items, ...kept]);
};

/** What a row's controls do: MailView's latest handlers behind one object that never changes, so rows can be memoized. */
interface RowFns {
  open: (e: React.MouseEvent, index: number) => void; toggle: (index: number, shift: boolean) => void; context: (e: React.MouseEvent, m: MessageItem, key: string) => void;
  hover: (m: MessageItem) => void; leave: () => void; drag: (e: React.DragEvent, m: MessageItem, key: string) => void;
  /** the Newsletters tab's Unsubscribe */ unsubscribe: (m: MessageItem) => void;
}
/** A folder's name as rows show it (servers call the Inbox INBOX). */
const inboxName = (name: string) => (/^inbox$/i.test(name) ? "Inbox" : name);
/** How the rows look: MailView's layout settings, one object per combination (so rows stay memoized). */
interface RowLook { layout: ListLayout; pictures: boolean; previewLines: 1 | 2;
  /** rows that allow it offer Unsubscribe (the split inbox's Newsletters tab) */ unsub: boolean;
  /** the Table layout: its columns shown, in order */ cols: ColId[];
  /** the other layouts: what a row shows besides sender, subject and date */ show: Record<ShowField, boolean>;
  /** the folder's own account's name, for rows whose list does not say (a folder of one account) */ account: string;
  /** Sent or Drafts (not a search of every folder): rows show who the mail went to, and the Table's From column is headed To */ sent: boolean;
  /** the Sent and Drafts folders: a row that names its folder (search, smart folders) shows its recipients when it is in one */ sentFolders: ReadonlySet<string> }
/** The height of a date heading in a list grouped by date. */
const GROUP_HEAD = 30;

/** One list row. Memo: scrolling only moves rows (start), and a refresh that changed nothing keeps the same item objects. */
const MessageRow = memo(function MessageRow({ m, index, rowKey, start, height, many, isChecked, anyChecked, ctx, active, vip, showFolder, showAccount, allLabels, look, fns }: {
  m: MessageItem; index: number; rowKey: string; start: number; height: number; many: boolean; isChecked: boolean; anyChecked: boolean; ctx: boolean; active: boolean;
  /** from one of the VIPs (vips.tsx) */ vip: boolean;
  showFolder: boolean; showAccount: boolean; allLabels: Label[]; look: RowLook; fns: RowFns;
}) {
  usePref("dateStyle"); // the date column follows the setting
  const table = look.layout === "table";
  // your own mail (Sent, Drafts): who it went to, in place of the sender
  const toSide = !many && (m.folderId ? look.sentFolders.has(m.folderId) : look.sent);
  const to = toSide ? recipientsText(m) : "";
  const who = many ? (m.names ?? []).slice(0, 3).join(", ") : !toSide ? m.fromName || m.fromAddr : !to ? "(no recipients)" : table && look.sent ? to : `To: ${to}`;
  const pic = many ? { name: who, address: who } : toSide ? { name: m.toList?.[0]?.name ?? "", address: m.toList?.[0]?.address ?? "" } : { name: m.fromName, address: m.fromAddr };
  const chips = !table && !look.show.labels ? null : (m.labels ?? []).slice(0, table || look.layout === "compact" ? 1 : 2).map((slug) => { const l = allLabels.find((x) => x.slug === slug); return <span key={slug} className="label-chip" style={labelChipStyle(l)}>{l?.name ?? slug}</span>; });
  // in the table, a folder or account with a column of its own is not repeated among the labels
  const folderChip = showFolder && !(table && look.cols.includes("folder")), accountChip = (showAccount || (!table && look.show.account)) && !(table && look.cols.includes("account"));
  const accountName = m.accountName || look.account;
  const places = <>{folderChip && m.folderName && <span className="folder-chip">{inboxName(m.folderName)}</span>}{accountChip && accountName && <span className="folder-chip" title="Account">{accountName}</span>}</>;
  const unverified = m.unverified && <span className="unverified-tag" title="Your mail server could not confirm who sent this message">Not verified</span>;
  const vipTag = vip && !many && !toSide && <span className="vip-tag" title="From one of your VIPs">VIP</span>;
  const from = <span className="msg-from">{many && <span className="count" title={`${m.count} messages in this conversation`}><Icon name="thread" size={11} />{m.count}</span>}<bdi>{who}</bdi>{vipTag}{unverified}</span>;
  const mutedIcon = m.muted && <Icon name="bellOff" size={12} className="muted-on" title="Muted: new replies skip the Inbox" />;
  const subject = (many ? stripSubject(m.subject) : m.subject) || "(no subject)";
  return (
    <div className={`msg-row${isChecked ? " checked" : ""}${anyChecked ? " any" : ""}${ctx ? " ctx-target" : ""}`} onContextMenu={(e) => fns.context(e, m, rowKey)}
      style={{ position: "absolute", top: 0, left: 0, width: "100%", height, transform: `translateY(${start}px)` }}>
      {look.pictures && <Avatar className="msg-av" name={pic.name} address={pic.address} />}
      <label className="msg-check" onClick={(e) => e.stopPropagation()}>
        <input type="checkbox" aria-label={m.subject ? `Select ${m.subject}` : "Select message"} checked={isChecked} onChange={() => {}}
          onClick={(e) => { e.stopPropagation(); fns.toggle(index, e.shiftKey); }} />
      </label>
      <button draggable onMouseEnter={() => fns.hover(m)} onMouseLeave={fns.leave} onDragStart={(e) => fns.drag(e, m, rowKey)}
        className={`msg${m.seen ? "" : " unseen"}${active ? " active" : ""}${many ? " thread" : ""}`} onClick={(e) => fns.open(e, index)}>
        {table ? <>
          <span className="tc-icon">{m.flagged && <Icon name="star" size={12} filled className="star-on" title="Starred" />}</span>
          {look.cols.map((id) => {
            switch (id) {
              case "attach": return <span key={id} className="tc-icon">{m.hasAttachments && <Icon name="paperclip" size={12} title="Has attachments" />}</span>;
              case "from": return <Fragment key={id}>{from}</Fragment>;
              case "subject": return <span key={id} className="msg-subject">{mutedIcon}<span><bdi>{subject}</bdi></span></span>;
              case "labels": return <span key={id} className="tc-labels">{chips}{places}</span>;
              case "account": return <span key={id} className="tc-text">{accountName}</span>;
              case "folder": return <span key={id} className="tc-text">{inboxName(m.folderName ?? "")}</span>;
              case "date": return <span key={id} className="msg-date">{fmtDate(m.date)}</span>;
              case "size": return <span key={id} className="tc-size">{m.size ? fmtSize(m.size) : ""}</span>;
            }
          })}
        </> : <>
        <span className="msg-top">
          {from}
          <span className="msg-date">{places}{look.show.size && m.size ? <span className="msg-size">{fmtSize(m.size)}</span> : null}{fmtDate(m.date)}</span>
        </span>
        <span className="msg-subject">
          {m.flagged && <Icon name="star" size={12} filled className="star-on" />}
          {mutedIcon}
          <span><bdi>{subject}</bdi></span>
          {look.layout === "compact" && m.preview ? <span className="msg-snippet">– {m.preview}</span> : null}
          {look.show.attach && m.hasAttachments && <Icon name="paperclip" size={12} title="Has attachments" />}
          {chips}
        </span>
        {look.layout === "preview" && <span className="msg-preview" style={{ WebkitLineClamp: look.previewLines }}>{m.preview}</span>}
        </>}
      </button>
      {look.unsub && m.canUnsubscribe && <button className="btn sm row-unsub" title={`Stop getting mail from ${m.fromName || m.fromAddr}`} onClick={(e) => { e.stopPropagation(); fns.unsubscribe(m); }}>Unsubscribe</button>}
    </div>
  );
});

/** The virtualized rows. Its own component, so scrolling redraws only this (and only rows that came into view), not MailView and the reader. */
const MessageList = memo(function MessageList({ items, keyOf, rowHeight, scroller, scrollTo, loadMore, hasNext, checked, wholeFolder, ctxKey, activeKey, threadMode, showFolder, showAccount, allLabels, look, grouped, vips, fns }: {
  items: MessageItem[]; keyOf: (i: MessageItem) => string; rowHeight: number; scroller: React.RefObject<HTMLDivElement | null>;
  /** Set here: scrolls the row of `items[index]` into view. */
  scrollTo: React.RefObject<((index: number) => void) | null>;
  loadMore: () => void; hasNext: boolean; checked: Set<string>; wholeFolder: boolean; ctxKey: string | null; activeKey: string | undefined; threadMode: boolean;
  showFolder: boolean; showAccount: boolean; allLabels: Label[]; look: RowLook; grouped: boolean; fns: RowFns;
  /** the VIPs' addresses */ vips: Set<string>;
}) {
  // with date headings: the list is headings and rows (`index` into items); without, rows only
  const day = new Date().toDateString(); // (the headings move on at midnight)
  const entries = useMemo(() => {
    if (!grouped) return null;
    const out: ({ head: string } | { index: number })[] = [];
    let last: string | null = null;
    items.forEach((m, index) => { const g = fmtDateGroup(m.date); if (g !== last) { out.push({ head: g }); last = g; } out.push({ index }); });
    return out;
  }, [items, grouped, day]);
  const rowOf = useMemo(() => entries && new Map(entries.flatMap((e, i) => ("index" in e ? [[e.index, i] as const] : []))), [entries]);
  // (no flushSync: a new visible range is drawn with the next frame instead of synchronously inside the scroll event)
  const virt = useVirtualizer({ count: entries ? entries.length : items.length, getScrollElement: () => scroller.current,
    estimateSize: (i) => (entries && "head" in entries[i]! ? GROUP_HEAD : rowHeight), overscan: 8, useFlushSync: false });
  scrollTo.current = (index) => virt.scrollToIndex(rowOf ? rowOf.get(index) ?? index : index, { align: "auto" });
  useLayoutEffect(() => { virt.measure(); }, [rowHeight, entries]); // (before the paint: no frame with the old row heights)
  const vItems = virt.getVirtualItems();
  const lastIndex = vItems[vItems.length - 1]?.index ?? -1;
  const count = entries ? entries.length : items.length;
  useEffect(() => { if (lastIndex >= 0 && lastIndex >= count - 10) loadMore(); }, [lastIndex, count, loadMore]);
  // with only the first page there: read one more page ahead once the browser is idle (not competing with opening a message)
  useEffect(() => (items.length > 0 && items.length <= PAGE && hasNext ? whenIdle(loadMore) : undefined), [items.length, hasNext, loadMore]);
  const anyChecked = checked.size > 0 || wholeFolder;
  return (
    <div style={{ height: virt.getTotalSize(), position: "relative" }}>
      {vItems.map((v) => {
        const e = entries?.[v.index];
        if (e && "head" in e) return <div key={`h${v.index}`} className="list-group" role="heading" aria-level={3} style={{ transform: `translateY(${v.start}px)`, height: GROUP_HEAD }}>{e.head}</div>;
        const index = e ? e.index : v.index;
        const m = items[index]!;
        const key = keyOf(m);
        return <MessageRow key={key} m={m} index={index} rowKey={key} start={v.start} height={rowHeight} many={threadMode && (m.count ?? 1) > 1} isChecked={wholeFolder || checked.has(key)} anyChecked={anyChecked}
          ctx={ctxKey === key} active={activeKey === key} vip={vips.has(m.fromAddr.toLowerCase())} showFolder={showFolder} showAccount={showAccount} allLabels={allLabels} look={look} fns={fns} />;
      })}
    </div>
  );
});

/** The Screener: one row per person writing to you for the first time, with their newest message, and the decision. */
function ScreenerList({ senders, activeId, onOpen, onDecide }: {
  senders: Waiting[] | null; activeId?: string; onOpen: (w: Waiting) => void; onDecide: (w: Waiting, d: Decision) => void;
}) {
  usePref("dateStyle"); // the dates follow the setting
  if (!senders) return <div role="status" aria-label="Loading the Screener">{Array.from({ length: 4 }, (_, i) => <div key={i} className="skeleton-row" />)}</div>;
  if (!senders.length) {
    return (
      <div className="list-empty">
        <EmptyState icon="inbox" title="Nobody waiting" text="People who write to you for the first time wait here until you let them into your inbox." />
      </div>
    );
  }
  return (
    <ul className="screener-list" aria-label="Senders waiting in the Screener">
      {senders.map((w) => (
        <li key={w.address} className={`screener-row${activeId === w.messageId ? " active" : ""}`}>
          <Avatar className="msg-av" name={w.name} address={w.address} />
          <button className={`screener-main${w.unread ? " unseen" : ""}`} onClick={() => onOpen(w)} title="Read their newest message">
            <span className="screener-who"><b><bdi>{w.name || w.address}</bdi></b>{w.name && <span className="hint"><bdi dir="ltr">{w.address}</bdi></span>}</span>
            <span className="screener-subject">{w.subject || "(no subject)"}{w.count > 1 && <span className="hint"> · {plural(w.count, "message")}</span>}</span>
            <span className="screener-date">{fmtDate(w.date)}</span>
          </button>
          <div className="screener-ask">
            <span className="hint">First time writing to you. Let them into your inbox?</span>
            <span className="row">
              <button className="btn sm primary" onClick={() => onDecide(w, "yes")} title="Their mail goes to Important from now on">Yes</button>
              <button className="btn sm" onClick={() => onDecide(w, "newsletter")} title="Their mail goes to Newsletters from now on">Newsletter</button>
              <button className="btn sm danger" onClick={() => onDecide(w, "no")} title="Their mail goes to Junk, now and from now on">No</button>
            </span>
          </div>
        </li>
      ))}
    </ul>
  );
}

/** Memo: App passes stable props (callbacks, the search object), so its other state changes do not redraw the list and reader. */
export const MailView = memo(MailViewImpl);
function MailViewImpl({ folder, folders, accounts, search, onFolderUpdate, onUnseen, onCompose, focus, onFocused, rechecking = false, tools }: {
  /** The header's place for the list's Refresh. */
  tools?: HTMLElement | null;
  /** Checking again after the tab was left alone: a sync error from before is not shown meanwhile. */
  rechecking?: boolean;
  focus?: MessageItem & { folderId: string } | null; onFocused?: () => void; folder: Folder; folders: Folder[]; accounts: AccountSummary[]; search?: SearchState; onFolderUpdate: () => void; onCompose: (i: ComposeInit) => void;
  /** A message was read or marked unread here: change that folder's unread count at once. */
  onUnseen?: (folderId: string, delta: number) => void;
}) {
  const toast = useToast();
  const dialog = useDialog();
  const ctxMenu = useContextMenu();
  const hint = useHints();
  const [ctxKey, setCtxKey] = useState<string | null>(null);
  const [sourceId, setSourceId] = useState<string | null>(null);
  const isUnified = acrossAccounts(folder.id); // every account's inbox (or a smart folder, or VIPs' mail) in one list
  // the split inbox: an Inbox (or All inboxes) shown as tabs by the kind of mail, with the Screener (screener.ts)
  const [split, setSplit, splitKnown] = useSplitInbox();
  const [hintDone, setHintDone] = usePref("splitHintDone");
  const isInbox = folder.specialUse === "\\Inbox" && !isShared(folder);
  const tabbed = split && isInbox && !search;
  const [tab, setTabState] = useState<InboxTab>(lastTab);
  const setTab = (next: InboxTab) => { lastTab = next; setTabState(next); };
  const category = tabbed ? tab : undefined;
  // not known yet whether the Inbox is split, and it was last time: wait for the tabs instead of showing all mail for a moment
  const waitSplit = listWaitsForSplit(splitKnown, getPref("splitInbox"), isInbox, !!search);
  // no message list to load: waiting for the tabs, or the Screener (its own list of senders)
  const noList = waitSplit || category === "screener";
  const [screener, setScreener] = useState<ScreenerView | null>(null);
  const screenerGen = useRef(0);
  const reloadScreener = useStableFn(() => {
    if (!tabbed) return;
    const g = ++screenerGen.current;
    loadScreener(isUnified ? undefined : folder.accountId).then((v) => { if (g === screenerGen.current) setScreener(v); }).catch(() => {});
  });
  useEffect(() => { setScreener(null); reloadScreener(); }, [folder.id, tabbed]);
  const vips = useVips();
  const vipAddrs = useMemo(() => vipSet(vips), [vips]);
  const { labels: allLabels } = useLabels(folder.accountId);
  const [pickRows, setPickRows] = useState<MessageItem[] | null>(null);
  /** "Remind me if no reply" on a message you sent: the custom time is being picked for it */
  const [pickRemind, setPickRemind] = useState<MessageItem | null>(null);
  /** "Make a filter from this message": the message it is made from */
  const [filterFrom, setFilterFrom] = useState<string | null>(null);
  const followUps = useFollowUps();
  // ---- how the list looks (Settings › Appearance › Message list, and the View menu) ----
  const [layout, setLayout] = usePref("listLayout");
  const [picturesPref, setPictures] = usePref("listPictures");
  const [groupPref, setGroupPref] = usePref("listGroupDates");
  const [previewLines] = usePref("listPreviewLines");
  const [pane, setPane] = usePref("readingPane");
  const pictures = picturesPref && (layout === "comfortable" || layout === "preview");
  const [colsRaw, setColsRaw] = usePref("listColumns");
  const [showRaw, setShowRaw] = usePref("listShow");
  const cols = useMemo(() => parseCols(colsRaw), [colsRaw]);
  const setCols = (c: TableCols) => setColsRaw(stringifyCols(c));
  const showAll = useMemo(() => parseShow(showRaw), [showRaw]);
  const show = layout === "table" ? DEFAULT_SHOW.comfortable : showAll[layout];
  const setShow = (f: ShowField, on: boolean) => { if (layout !== "table") setShowRaw(JSON.stringify({ ...showAll, [layout]: { ...showAll[layout], [f]: on } })); };
  const shownKey = shownCols(cols).join(",");
  const showKey = SHOW_FIELDS.map((f) => (show[f.id] ? 1 : 0)).join("");
  const ownAccount = accounts.find((a) => a.id === folder.accountId)?.name ?? "";
  // (keyed by strings, so a new parse of the same prefs keeps the rows memoized)
  const unsub = category === "newsletters";
  // your own mail shows who it went to: Sent and Drafts themselves (and a search of only them), and their rows in other lists
  const sent = showsRecipients(folder.specialUse) && search?.scope !== "all";
  const sentKey = folders.filter((f) => showsRecipients(f.specialUse)).map((f) => f.id).join(",");
  const look = useMemo<RowLook>(() => ({ layout, pictures, previewLines, unsub, cols: shownKey.split(",") as ColId[], show, account: ownAccount, sent, sentFolders: new Set(sentKey.split(",")) }),
    [layout, pictures, previewLines, unsub, shownKey, showKey, ownAccount, sent, sentKey]);
  const [colsMenu, setColsMenu] = useState<{ x: number; y: number } | null>(null);
  const ROW = layout === "compact" ? 34 : layout === "table" ? 32 : layout === "preview" ? (previewLines === 1 ? 84 : 102) : pictures ? 68 : 52;
  const [items, setItems] = useState<MessageItem[]>([]);
  const [next, setNext] = useState<ListPage["next"]>(null);
  const [loading, setLoading] = useState(false);
  const [ready, setReady] = useState(false);
  const [filter, setFilter] = useState<FilterKey>("all");
  const [sort, setSortState] = useState<SortKey>(() => (localStorage.getItem("ncmail.sort") as SortKey) || "date_desc");
  const setSort = (s: SortKey) => { localStorage.setItem("ncmail.sort", s); setSortState(s); };
  const [threadPref, setThreadPref] = usePref("threads");
  const dated = sort === "date_desc" || sort === "date_asc";
  const threadMode = threadPref && !search && dated && !isUnified; // search results, other orders and the unified inbox list individual messages
  const grouped = groupPref && (dated || !!search); // (search results come newest first)
  // the start of each message's text (With preview, and after the subject in Compact): from the account's text index, for a folder's own list
  const wantPreview = (layout === "preview" || layout === "compact") && !search && !isUnified;
  const searchKey = search ? `${search.q}|${search.scope}|${search.text}` : "";
  const [meta, setMeta] = useState<{ total: number; capped: boolean; partial: boolean; notes: string[]; index?: { enabled: boolean; indexed: number; total: number }; pulling?: boolean } | null>(null);
  const indexOn = !!accounts.find((a) => a.id === folder.accountId)?.indexBodies;
  const [searchBusy, setSearchBusy] = useState(false);

  // ---- bulk selection ----
  const [checked, setChecked] = useState<Set<string>>(new Set()); // row keys
  const [wholeFolder, setWholeFolder] = useState(false);           // "all N messages in this folder"
  const [bulkBusy, setBulkBusy] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);
  const anchor = useRef<number | null>(null);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [syncing, setSyncing] = useState(false);
  // cut off from the mail server: say so, with when the copy was made, instead of "syncing…"
  const reach = useReach(folder.accountId, accounts.map((a) => a.id));
  const asOf = folder.lastSyncedAt ? (new Date(folder.lastSyncedAt).toDateString() === new Date().toDateString() ? fmtTime(new Date(folder.lastSyncedAt)) : `${fmtShortDate(new Date(folder.lastSyncedAt))} ${fmtTime(new Date(folder.lastSyncedAt))}`) : "";
  const scroller = useRef<HTMLDivElement>(null);
  const gen = useRef(0); // guards against stale responses after switching folder/filter

  // In conversation mode a row stands for a whole thread; its newest message can change, the thread does not.
  const keyOf = useCallback((i: MessageItem) => (threadMode && i.threadId ? `t${i.threadId}` : `m${i.id}`), [threadMode]);
  /** What opening this row in the reader looks like (a conversation row with more than one message opens as a conversation). */
  const selectionOf = (m: MessageItem): Selection => ({ key: keyOf(m), messageId: m.id, threadId: threadMode && (m.count ?? 1) > 1 ? m.threadId ?? null : null, item: m });
  /** The rows with these keys left the list: when the open message is one of them, the next one opens instead (none left: nothing). */
  const openNextAfter = (gone: ReadonlySet<string>) => {
    const nx = nextAfter(items, keyOf, selection?.key, gone);
    setSelection((s) => (s && gone.has(s.key) ? (nx ? selectionOf(nx) : null) : s));
  };

  // The first page is small (fastest first paint); later pages are bigger, so fast scrolling needs fewer round trips.
  const query = (cursor?: ListPage["next"], limit = PAGE) => {
    if (search) {
      return `/accounts/${folder.accountId}/search?q=${encodeURIComponent(search.q)}&scope=${search.scope}&folderId=${folder.id}${search.text ? "&text=1" : ""}&limit=${limit}` +
        (cursor ? `&beforeDate=${encodeURIComponent(cursor.date)}&beforeId=${cursor.id}` : "");
    }
    return `${listBase(folder.id)}limit=${limit}${filter !== "all" ? `&filter=${filter}` : ""}${sort !== "date_desc" ? `&sort=${sort}` : ""}${threadMode ? "&threads=1" : ""}${wantPreview ? "&preview=1" : ""}${category ? `&category=${category}` : ""}` +
      (cursor ? `&cursor=${encodeURIComponent(JSON.stringify({ v: cursor.v ?? cursor.date, id: cursor.id }))}` : "");
  };

  const firstPath = listPath(folder.id, { filter, sort, threads: threadMode, preview: wantPreview, category });
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // Warm what a click would open, once the pointer rests on a row for a moment.
  const prefetchSoon = (m: MessageItem) => {
    clearTimeout(hoverTimer.current);
    hoverTimer.current = setTimeout(() => {
      prefetch(`/messages/${m.id}`);
      if (threadMode && m.threadId) prefetch(`/threads/${m.threadId}?folderId=${folder.id}`);
    }, 120);
  };

  // Reload when folder/filter/mode changes; kick off a background sync. A list seen before appears instantly from the cache.
  // Search: one request at a time (a newer query cancels the one still running); the results on screen stay until new ones arrive.
  const searchReq = useRef<AbortController | null>(null);
  const showingResults = useRef(false);
  const runSearch = useRef(() => {});
  runSearch.current = () => {
    searchReq.current?.abort();
    const ac = new AbortController(); searchReq.current = ac;
    const g = gen.current;
    setSearchBusy(true);
    api<ListPage>(query(), { signal: ac.signal }).then((p) => {
      if (g !== gen.current || ac.signal.aborted) return;
      setItems((cur) => reconcile(cur, p.items)); setNext(p.next); setReady(true);
      setMeta({ total: p.total ?? p.items.length, capped: !!p.capped, partial: !!p.partial, notes: p.notes ?? [], index: p.index, pulling: !!p.pulling });
    }).catch((e) => {
      if (g !== gen.current || ac.signal.aborted) return;
      setItems([]); setNext(null); setReady(true); setMeta({ total: 0, capped: false, partial: false, notes: [e.message] });
    }).finally(() => { if (searchReq.current === ac) { searchReq.current = null; setSearchBusy(false); } });
  };
  useEffect(() => () => searchReq.current?.abort(), []);

  const lastTick = useRef(reloadTick);
  useEffect(() => {
    const g = ++gen.current;
    searchReq.current?.abort(); searchReq.current = null;
    const keep = !!search && showingResults.current; // another query: the old results stay (dimmed) until the new ones arrive
    showingResults.current = !!search;
    const reloaded = lastTick.current !== reloadTick; lastTick.current = reloadTick;
    if (reloaded) lists.delete(firstPath); // (after a change to many messages the later pages are not trusted)
    const newestFirst = sort === "date_desc";
    const kept = search || !newestFirst ? undefined : lists.get(firstPath);
    const cached = search ? undefined : kept ?? peek<ListPage>(firstPath);
    if (keep) setNext(null); // (no "load more" of the old query meanwhile)
    else { setItems(cached?.items ?? []); setNext(cached?.next ?? null); setMeta(null); setReady(!!cached); }
    setSelection(null); setChecked(new Set()); setWholeFolder(false); anchor.current = null;
    if (noList) {
      setItems([]); setNext(null); setReady(!waitSplit); setSyncing(false);
      if (!waitSplit && !isUnified) api(`/folders/${folder.id}/sync?ifStale=1`, { method: "POST" }).catch(() => {});
      return;
    }
    if (search) {
      setSyncing(false);
      runSearch.current();
      return;
    }
    setSearchBusy(false); setSyncing(!isUnified);
    // (the server skips this when the folder was synced moments ago, or is an inbox its IDLE connection keeps up to date)
    if (!isUnified) api(`/folders/${folder.id}/sync?ifStale=1`, { method: "POST" }).catch(() => {});
    cload<ListPage>(firstPath).then((p) => {
      if (g !== gen.current) return;
      // a list kept from before keeps its later pages (and where to go on from) below the fresh first page
      if (kept && p.next) setItems((cur) => mergeHead(cur, p, keyOf, true)); else { setItems((cur) => reconcile(cur, p.items)); setNext(p.next); }
      setReady(true);
    }).catch(() => g === gen.current && setReady(true));
  }, [folder.id, filter, sort, threadMode, searchKey, reloadTick, wantPreview, category, noList]);

  // Refresh the head of the list. Also reconciles server-side removals (moved/deleted/replaced drafts):
  // everything newer than the oldest refreshed item must be in the refreshed page, otherwise it is gone.
  const refreshRef = useRef<() => Promise<void>>(async () => {});
  refreshRef.current = async () => {
    if (search) return; // results are a snapshot of the query
    reloadScreener();
    if (noList) return;
    const g = gen.current;
    const [f, p] = await Promise.all([isUnified ? Promise.resolve({ syncing: false } as Folder) : api<Folder>(`/folders/${folder.id}`), cload<ListPage>(firstPath)]).catch(() => [null, null] as const);
    if (!f || !p || g !== gen.current) return;
    setSyncing(f.syncing);
    // (the folder list is reloaded by App on the same server event; a sync that ended without changes sends none, so the
    // folder list is asked here then, for its counts and spinner)
    if (wasSyncing.current && !f.syncing) onFolderUpdate();
    wasSyncing.current = f.syncing;
    // (nothing changed, as on most refreshes: the same list and item objects, so nothing redraws)
    // other orders: update what is on screen; new mail appears on the next reload
    setItems((cur) => mergeHead(cur, p, keyOf, sort === "date_desc"));
  };
  const wasSyncing = useRef(false);
  // Polling is the fallback: while live updates flow, only a running sync is watched; nothing while the tab is hidden.
  useEffect(() => {
    const t = setInterval(() => {
      if (document.hidden || (liveEvents.open && !syncing)) return;
      refreshRef.current();
      if (!liveEvents.open && !syncing) onFolderUpdate();
    }, syncing ? 2000 : 30000);
    const onVisible = () => { if (!document.hidden && !liveEvents.open) refreshRef.current(); }; // (missed polls while hidden)
    document.addEventListener("visibilitychange", onVisible);
    return () => { clearInterval(t); document.removeEventListener("visibilitychange", onVisible); };
  }, [folder.id, filter, sort, threadMode, syncing, searchKey, wantPreview, category, noList]);
  // the list as loaded so far is kept for coming back to this folder
  useEffect(() => { if (!search && sort === "date_desc" && ready) keepList(firstPath, items, next); }, [items, next]);
  /** Rows dragged onto a folder (by key; `id`: one message, whatever its row's key) leave the list; the next message opens when the open one is among them. */
  const movedAway = useStableFn((keys: string[], id?: string) => {
    const gone = new Set([...keys, ...items.filter((i) => i.id === id).map(keyOf), ...(selection && id && selection.messageId === id ? [selection.key] : [])]);
    openNextAfter(gone);
    setItems((cur) => cur.filter((i) => !gone.has(keyOf(i))));
  });
  useEffect(() => {
    const onRefresh = () => refreshRef.current();
    const onMoved = (e: Event) => movedAway([`m${(e as CustomEvent<string>).detail}`], (e as CustomEvent<string>).detail);
    // (dragged onto a folder: which rows; anything else, such as an undone move, reloads the list)
    const onBulkMoved = (e: Event) => {
      const d = (e as CustomEvent<Dropped | undefined>).detail;
      clearSel();
      if (d) { movedAway([...d.messageIds.map((id) => `m${id}`), ...d.threadIds.map((id) => `t${id}`)]); refreshRef.current(); }
      else { setSelection(null); setReloadTick((t) => t + 1); }
    };
    window.addEventListener("ncmail:refresh", onRefresh);
    window.addEventListener("ncmail:moved", onMoved);
    window.addEventListener("ncmail:bulkmoved", onBulkMoved);
    return () => { window.removeEventListener("ncmail:refresh", onRefresh); window.removeEventListener("ncmail:moved", onMoved); window.removeEventListener("ncmail:bulkmoved", onBulkMoved); };
  }, []);

  // The server finished looking for older mail for a search: ask again if it is the one on screen and it was still waiting for that.
  const pullLive = useRef({ search, folder, pulling: false });
  pullLive.current = { search, folder, pulling: !!meta?.pulling };
  useEffect(() => {
    const onDone = (e: Event) => {
      const d = (e as CustomEvent<{ accountId: string; q: string; folderId?: string; text: boolean }>).detail;
      const { search: s, folder: f, pulling } = pullLive.current;
      if (!s || d.accountId !== f.accountId || d.q !== s.q || d.text !== s.text || (d.folderId ?? null) !== (s.scope === "folder" ? f.id : null)) return;
      // (a request on its way may have read the list before the pull ended; a server text search waits for the pull itself)
      if (pulling || (searchReq.current && !s.text)) runSearch.current();
    };
    window.addEventListener("ncmail:search-done", onDone);
    return () => window.removeEventListener("ncmail:search-done", onDone);
  }, []);
  // (and without live updates, look again now and then until it is done)
  useEffect(() => {
    if (!meta?.pulling) return;
    const t = setTimeout(() => runSearch.current(), 15_000);
    return () => clearTimeout(t);
  }, [meta]);

  // Ask the mail server for anything new in this folder now, then reload the list.
  const [refreshing, setRefreshing] = useState(false);
  const refreshNow = async () => {
    setRefreshing(true);
    try {
      api(`/accounts/${folder.accountId}/calendar/sync`, { method: "POST" }).catch(() => {}); // pick up answers given in the calendar
      if (isUnified) await Promise.all(folders.filter((f) => f.specialUse === "\\Inbox").map((f) => api(`/folders/${f.id}/sync`, { method: "POST" }).catch(() => {})));
      else await api(`/folders/${folder.id}/sync`, { method: "POST" }).catch(() => {});
      await new Promise((r) => setTimeout(r, 400));
      for (let i = 0; i < 20 && !isUnified; i++) { const f = await api<Folder>(`/folders/${folder.id}`).catch(() => null); if (!f?.syncing) break; await new Promise((r) => setTimeout(r, 400)); }
      await refreshRef.current();
      window.dispatchEvent(new Event("ncmail:refresh-folders"));
      onFolderUpdate();
    } finally { setRefreshing(false); }
  };

  // Older mail that the first sync left on the server (it is searched there already; this brings it into the list).
  const [loadingOlder, setLoadingOlder] = useState(false);
  const loadOlderMail = async (count: number | "all") => {
    setLoadingOlder(true);
    try {
      const r = await api<{ added: number }>(`/folders/${folder.id}/sync-older`, { method: "POST", body: JSON.stringify({ count }) });
      toast({ kind: "success", message: `Loaded ${plural(r.added, "older message")}` });
      onFolderUpdate(); setReloadTick((t) => t + 1);
    } catch (e: any) { toast({ kind: "error", message: e.message }); }
    setLoadingOlder(false);
  };

  const loadMore = useCallback(async () => {
    if (!next || loading) return;
    setLoading(true);
    const g = gen.current;
    const p = await api<ListPage>(query(next, LATER_PAGE)).catch(() => null);
    if (p && g === gen.current) { setItems((cur) => [...cur, ...p.items]); setNext(p.next); }
    setLoading(false);
  }, [next, loading, folder.id, filter, sort, threadMode, searchKey, wantPreview, category]);

  const scrollToRow = useRef<((index: number) => void) | null>(null); // (MessageList's, for scrolling to a row)
  // opened from a link (a Nextcloud search result): select that message once its folder is showing
  useEffect(() => {
    if (focus && String(focus.folderId) === String(folder.id)) { setSelection({ key: keyOf(focus), messageId: focus.id, threadId: null, item: focus }); onFocused?.(); }
  }, [focus, folder.id]);

  // Changes made in the reader. In conversation mode the row's counts depend on the whole thread, so re-query.
  // (read state: the folder's count is changed at once by unseenLocal; the server's next event confirms it)
  const patchLocal = useStableFn((id: string, p: { seen?: boolean; flagged?: boolean }) => {
    setItems((cur) => cur.map((i) => (i.id === id && !threadMode ? { ...i, ...p } : i)));
    if (threadMode && Object.keys(p).some((k) => k !== "seen")) setTimeout(() => refreshRef.current(), 300);
  });
  const unseenLocal = useStableFn((folderId: string, delta: number) => {
    onUnseen?.(folderId, delta);
    // a conversation row counts its unread messages: the open one is the row that changed
    const key = selection?.key;
    if (threadMode && key) setItems((cur) => cur.map((i) => {
      if (keyOf(i) !== key) return i;
      const unseenCount = Math.max(0, (i.unseenCount ?? (i.seen ? 0 : 1)) + delta);
      return { ...i, unseenCount, seen: unseenCount === 0 };
    }));
  });
  const removeLocal = useStableFn((id: string) => {
    // a conversation row survives while it still has other messages; a single message's row goes
    const goes = (i: MessageItem) => i.id === id && !(threadMode && (i.count ?? 1) > 1);
    setItems((cur) => cur.filter((i) => !goes(i)));
    // the message that was removed is no longer shown: the next one in the list opens instead
    // (a whole conversation closes itself when its last message goes: readerEmpty)
    if (selection && !selection.threadId && selection.messageId === id) openNextAfter(new Set([selection.key]));
    if (threadMode) setTimeout(() => refreshRef.current(), 300);
    onFolderUpdate();
  });

  // Diagnostics: performance.getEntriesByType("mark") shows when the first list was painted.
  useEffect(() => { if (items.length && !performance.getEntriesByName("ncmail:first-list").length) performance.mark("ncmail:first-list"); }, [items.length]);

  // (the Screener shows no message rows: nothing there can be checked)
  const anyChecked = !noList && (checked.size > 0 || wholeFolder);
  const selectedItems = useMemo(() => items.filter((i) => checked.has(keyOf(i))), [items, checked, keyOf]);
  const canWhole = !search && !isUnified && !category && (filter === "all" || filter === "unread");
  const wholeCount = filter === "unread" ? folder.unseen : folder.total;
  const selectedCount = wholeFolder ? wholeCount : checked.size;
  const allLoaded = items.length > 0 && items.every((i) => checked.has(keyOf(i)));
  const archiveFor = (accountId: string) => folders.find((f) => f.specialUse === "\\Archive" && f.accountId === accountId);
  const archive = isUnified ? archiveFor(folders.find((f) => f.specialUse === "\\Inbox")?.accountId ?? "") : archiveFor(folder.accountId);
  const hasJunk = !isUnified && folders.some((f) => f.specialUse === "\\Junk" && f.accountId === folder.accountId);
  const inJunk = folder.specialUse === "\\Junk";
  const inTrash = folder.specialUse === "\\Trash";
  // in a folder someone shared with you, only what the server allows
  const mayRemove = can(folder, "te"), mayFlag = can(folder, "w"), maySeen = can(folder, "s");
  const rangeCursor = useRef<number | null>(null); // the moving end of a Shift+arrow selection
  const clearSel = () => { setChecked(new Set()); setWholeFolder(false); anchor.current = null; rangeCursor.current = null; };
  const selectAllLoaded = () => { setChecked(new Set(items.map(keyOf))); setWholeFolder(false); };
  const targets = useMemo(() => sortFolders(folders.filter((f) => f.selectable && f.accountId === folder.accountId && can(f, "i"))), [folders, folder.accountId]);

  // Click toggles one row; shift-click selects the range from the last clicked row.
  const toggleRow = (index: number, shift: boolean) => {
    setWholeFolder(false);
    const from = anchor.current; // read now: the updater below runs later, after the anchor has moved
    setChecked((cur) => {
      const nx = new Set(cur);
      const key = keyOf(items[index]!);
      if (shift && from != null) {
        const [a, b] = [Math.min(from, index), Math.max(from, index)];
        for (let i = a; i <= b; i++) nx.add(keyOf(items[i]!));
      } else if (nx.has(key)) nx.delete(key); else nx.add(key);
      return nx;
    });
    anchor.current = index; rangeCursor.current = index;
  };

  // What a bulk action looks like on a row, so the screen can change before the server has answered.
  const extraLabel = useRef("");
  const rowAfter = (i: MessageItem, action: string): MessageItem =>
    action === "read" ? { ...i, seen: true, unseenCount: 0 } : action === "unread" ? { ...i, seen: false, unseenCount: Math.max(1, i.unseenCount ?? 0) }
    : action === "star" ? { ...i, flagged: true } : action === "unstar" ? { ...i, flagged: false }
    : action === "label" ? { ...i, labels: [...new Set([...(i.labels ?? []), extraLabel.current])] } : action === "unlabel" ? { ...i, labels: (i.labels ?? []).filter((l) => l !== extraLabel.current) } : i;

  /** Run a bulk action on the server, then say what happened, with Undo where it can be undone. */
  const perform = async (body: Record<string, unknown>, action: BulkAction, target?: Folder) => {
    const r = await bulk(body);
    const n = r.affected;
    const msg =
      action === "move" ? (target?.specialUse === "\\Archive" ? `Archived ${plural(n, "message")}` : `Moved ${plural(n, "message")} to ${target ? folderPath(target) : ""}`)
      : action === "copy" ? `Copied ${plural(n, "message")} to ${target ? folderPath(target) : ""}`
      : action === "delete" ? (r.undo ? `Moved ${plural(n, "message")} to Trash` : `Deleted ${plural(n, "message")} forever`)
      : action === "spam" ? `Reported ${plural(n, "message")} as spam` : action === "notspam" ? `Moved ${plural(n, "message")} to Inbox`
      : action === "snooze" ? `Snoozed ${plural(n, "message")} until ${whenLabel(new Date(String(body.until)))}` : "";
    if (msg) {
      const undo = r.undo ? () => undoMove(r.undo!).then(() => { onFolderUpdate(); setReloadTick((t) => t + 1); clearLastUndo(); }).catch((e) => toast({ message: e.message, kind: "error" })) : undefined;
      toast({ message: msg, action: undo ? { label: "Undo", run: undo } : undefined });
      if (undo) setLastUndo(undo);
    }
    return r;
  };

  /** In the unified inbox a selection can span accounts, and the server acts on one account at a time: do each account's part in turn. */
  const runBulk = async (action: BulkAction, target?: Folder, rows: MessageItem[] = selectedItems, extra: Record<string, unknown> = {}) => {
    const { __archive, ...rest } = extra as { __archive?: boolean } & Record<string, unknown>;
    if (!isUnified) return runBulkOne(action, __archive ? archive : target, rows, rest);
    const byAccount = new Map<string, MessageItem[]>();
    for (const r of rows) byAccount.set(r.accountId ?? "", [...(byAccount.get(r.accountId ?? "") ?? []), r]);
    for (const [acc, list] of byAccount) { const t = __archive ? archiveFor(acc) : target; if (__archive && !t) continue; await runBulkOne(action, t, list, rest); }
  };
  const runBulkOne = async (action: BulkAction, target?: Folder, rows: MessageItem[] = selectedItems, extra: Record<string, unknown> = {}) => {
    setBulkBusy(true);
    extraLabel.current = String(extra.label ?? "");
    const body: Record<string, unknown> = { action, targetFolderId: target?.id, ...extra };
    const snapshot = items;
    const gone = action === "move" || action === "delete" || action === "spam" || action === "notspam" || action === "snooze";
    const whole = wholeFolder && rows === selectedItems;
    if (whole) Object.assign(body, { scope: "folder", folderId: folder.id, unreadOnly: filter === "unread" });
    else {
      // In conversation mode a row is a whole thread (its messages in this folder); otherwise individual messages.
      body.messageIds = rows.filter((i) => !(threadMode && i.threadId)).map((i) => i.id);
      body.threadIds = rows.filter((i) => threadMode && i.threadId).map((i) => i.threadId);
      if (!isUnified) body.folderId = folder.id;
      // Optimistic: show the result now; the server confirms, or we put the rows back and say why.
      const keys = new Set(rows.map(keyOf));
      setItems((cur) => (gone ? cur.filter((i) => !keys.has(keyOf(i))) : cur.map((i) => (keys.has(keyOf(i)) ? rowAfter(i, action) : i))));
      if (gone) openNextAfter(keys);
      clearSel();
    }
    try {
      await perform(body, action, target);
      if (whole) { if (gone) setSelection(null); clearSel(); setReloadTick((t) => t + 1); }
      else setTimeout(() => refreshRef.current(), 400);
      onFolderUpdate();
    } catch (e: any) {
      toast({ message: e.message, kind: "error" });
      if (!whole) setItems(snapshot);
    } finally { setBulkBusy(false); }
  };
  /**
   * Delete: straight to Trash with Undo; only deleting forever (in Trash) or a whole folder asks first, always the same way.
   * `rows`: these messages; none: the selection (which may be the whole folder).
   */
  const confirmDelete = async (rows?: MessageItem[]) => {
    const whole = !rows && wholeFolder;
    const n = rows ? rows.length : selectedCount;
    const what = plural(n, threadMode && !whole ? "conversation" : "message");
    const ok = await dialog.confirm(inTrash
      ? { title: `Delete ${what} forever?`, message: "This cannot be undone.", confirmLabel: "Delete forever", danger: true }
      : { title: `Delete all ${what} in ${folderLabel(folder)}?`, message: "They are moved to Trash.", confirmLabel: "Move to Trash", danger: true });
    if (ok) runBulk("delete", undefined, rows ?? selectedItems);
  };
  const askDelete = () => { if (inTrash || wholeFolder) confirmDelete(); else runBulk("delete"); };

  // What the reader's toolbar uses: act on single messages by id (also inside a conversation).
  const readerAct = useStableFn(async (action: BulkAction, ids: string[], target?: Folder, extra: Record<string, unknown> = {}) => {
    try { await perform({ action, messageIds: ids, targetFolderId: target?.id, ...extra }, action, target); onFolderUpdate(); }
    catch (e: any) { toast({ message: e.message, kind: "error" }); throw e; }
  });
  const closeReader = useCallback(() => setSelection(null), []);

  /**
   * Mute (or unmute) the conversations of these rows: muting archives them (read, out of the Inbox), and their new mail
   * skips the Inbox from then on. Undo unmutes and moves them back. Each account's part in turn (lists across accounts).
   */
  const mayMute = !["\\Drafts", "\\Trash", "\\Junk"].includes(folder.specialUse ?? "");
  const muteRows = async (rows: MessageItem[], muted: boolean) => {
    if (!rows.length) return;
    const keys = new Set(rows.map(keyOf));
    const snapshot = items;
    // (gone from this list: an inbox, or Unread, as muting marks it read)
    const leaves = muted && (folder.id === "unified" || folder.id === "unified:unread" || folder.specialUse === "\\Inbox");
    setItems((cur) => (leaves ? cur.filter((i) => !keys.has(keyOf(i))) : cur.map((i) => (keys.has(keyOf(i)) ? { ...i, muted, ...(muted ? { seen: true, unseenCount: 0 } : {}) } : i))));
    // the open conversation's own copy of its row too, or the reader's Mute/Unmute goes stale
    const markOpen = (m: boolean) => setSelection((s) => (s && keys.has(s.key) ? { ...s, item: { ...s.item, muted: m } } : s));
    if (leaves) openNextAfter(keys);
    else markOpen(muted);
    clearSel();
    try {
      const byAccount = new Map<string, string[]>();
      for (const r of rows) byAccount.set(acctOf(r), [...(byAccount.get(acctOf(r)) ?? []), r.id]);
      const done: Muted[] = [];
      for (const ids of byAccount.values()) done.push(await muteThreads(ids, muted));
      const archived = done.reduce((n, d) => n + d.archived, 0);
      const undo = async () => {
        try {
          for (const d of done) await undoMute(d);
          if (!leaves) markOpen(!muted);
          onFolderUpdate(); setReloadTick((t) => t + 1); clearLastUndo();
        } catch (e: any) { toast({ message: e.message, kind: "error" }); }
      };
      const n = rows.length, one = n === 1;
      const message = muted
        ? (archived ? (one ? "Muted the conversation and archived it" : `Muted ${n} conversations and archived them`) : (one ? "Muted the conversation" : `Muted ${n} conversations`))
        : one ? "Unmuted the conversation" : `Unmuted ${n} conversations`;
      toast({ message, action: { label: "Undo", run: undo } });
      setLastUndo(undo);
      onFolderUpdate();
      setTimeout(() => refreshRef.current(), 400);
    } catch (e: any) {
      toast({ message: e.message, kind: "error" });
      setItems(snapshot);
      if (!leaves) markOpen(!muted);
    }
  };
  const muteItem = (rows: MessageItem[]): MenuItem => {
    const all = rows.length > 0 && rows.every((r) => r.muted);
    return { label: all ? "Unmute" : "Mute", icon: all ? "bell" : "bellOff", hint: hint("mute"), onClick: () => muteRows(rows, !all) };
  };
  // the reader's Mute: the open row's conversation
  const readerMute = useStableFn((muted: boolean) => { const row = selection && items.find((i) => keyOf(i) === selection.key); return muteRows([row ?? selection!.item], muted); });
  /** Keep the current search under a name, in the sidebar. */
  const saveSearch = async () => {
    if (!search) return;
    const query = search.q;
    const name = await dialog.prompt({ title: "Save this search", label: "Name", initial: query, confirmLabel: "Save", message: "It shows in the sidebar, under Saved searches." });
    if (!name) return;
    try {
      await api(`/accounts/${folder.accountId}/saved-searches`, { method: "POST", body: JSON.stringify({ name, query }) });
      await refreshLabels(folder.accountId);
      toast({ kind: "success", message: `Saved search “${name}”` });
    } catch (e: any) { toast({ kind: "error", message: e.message }); }
  };
  // the open conversation's last message here went: the next row opens instead
  const readerEmpty = useStableFn(() => {
    if (selection) { const key = selection.key; openNextAfter(new Set([key])); setItems((cur) => cur.filter((i) => keyOf(i) !== key)); }
    setTimeout(() => refreshRef.current(), 300);
  });
  /** A message in a browser window of its own (popout.ts). */
  const openInWindow = useCallback((id: string) => {
    openMessageWindow(id).then((ok) => { if (!ok) toast({ kind: "error", message: "A new window could not be opened." }); });
  }, [toast]);

  // ---- right-click menus ----
  const acctOf = (r: MessageItem) => r.accountId ?? folders.find((f) => f.id === r.folderId)?.accountId ?? folder.accountId;
  const placeOf = (r: MessageItem) => folders.find((f) => f.id === r.folderId) ?? folder;
  const compose = async (r: MessageItem, kind: "reply" | "replyAll" | "replyList" | "forward" | "draft") => {
    try {
      if (kind === "draft") {
        const d = await api<any>(`/messages/${r.id}/draft`);
        return onCompose({ accountId: d.accountId, identityId: d.identityId ?? undefined, to: d.to, cc: d.cc, bcc: d.bcc, subject: d.subject, body: d.text, html: d.html ?? undefined, inReplyTo: d.inReplyTo ?? undefined, references: d.references, attachments: d.attachments, draftUid: d.uid, security: d.security ?? undefined, readReceipt: !!d.readReceipt });
      }
      const m = await cload<MessageFull>(`/messages/${r.id}`);
      onCompose(kind === "forward" ? forwardInit(m, accounts, acctOf(r), placeOf(r)) : kind === "replyList" ? replyToListInit(m, accounts, acctOf(r), placeOf(r)) : replyInit(m, accounts, acctOf(r), kind === "replyAll", placeOf(r)));
    } catch (e: any) { toast({ message: e.message, kind: "error" }); }
  };
  /** The original messages attached whole (.eml), not quoted; one message also picks the address it reached. */
  const forwardAsAttachments = async (rows: MessageItem[]) => {
    const loaded = await readAll(rows, (id) => cload<MessageFull>(`/messages/${id}`));
    onCompose(forwardAsAttachmentInit(rows, accounts, acctOf(rows[0]!), loaded, placeOf(rows[0]!)));
  };
  /** Labels as on/off switches: checked when every one of `rows` has it, so choosing it adds or removes it for all. */
  const labelItems = (rows: MessageItem[]): MenuItem[] => allLabels.length
    ? allLabels.map((l) => { const all = rows.length > 0 && rows.every((r) => (r.labels ?? []).includes(l.slug)); return { label: l.name, checked: all, onClick: () => runBulk(all ? "unlabel" : "label", undefined, rows, { label: l.slug }) }; })
    : [{ label: noLabelsYet(accounts.find((a) => a.id === folder.accountId)), disabled: true, onClick: () => {} }];
  /** "Remind me if no reply" on a message you sent: a submenu of times, or Cancel reminder when it has one. */
  const remind = async (r: MessageItem, d: Date) => {
    try { await remindMe(r.id, d); toast({ kind: "success", message: `Reminder set for ${whenLabel(d)}. If nobody replies by then, the message comes back to your Inbox.` }); }
    catch (e: any) { toast({ kind: "error", message: e.message }); }
  };
  const remindItem = (r: MessageItem): MenuItem => {
    const f = followUpOf(r.id, followUps);
    if (f) return { label: "Cancel reminder", icon: "bell", detail: whenLabel(new Date(f.due)), onClick: () => cancelReminder(f.id).then(() => toast({ message: "Reminder cancelled", action: { label: "Undo", run: () => { remind(r, new Date(Math.max(Date.parse(f.due), Date.now() + 60_000))); } } })).catch((e) => toast({ message: e.message, kind: "error" })) };
    return { label: "Remind me if no reply", icon: "bell", children: followUpMenu((d) => remind(r, d), () => setPickRemind(r)) };
  };
  /**
   * The right-click menu of a message (or of a selection): the everyday actions as a row of icons on top (reply, reply all,
   * forward | archive, delete | read, star), then what needs a choice, the sender's own submenu, and what is rarely used.
   */
  const rowMenu = (rows: MessageItem[]): MenuItem[] => {
    const one = rows.length === 1 ? rows[0]! : null;
    const inDrafts = folder.specialUse === "\\Drafts", inSent = folder.specialUse === "\\Sent";
    const items: MenuItem[] = [];
    const sep = () => { if (items.length && !items[items.length - 1]!.divider) items.push({ divider: true, label: "" }); };

    // the icon row, in the reader's and the toolbar's order
    const icons: MenuItem[] = [];
    if (one && !inDrafts) {
      icons.push({ label: "Reply", icon: "reply", hint: hint("reply"), onClick: () => compose(one, "reply") },
        { label: "Reply all", icon: "replyAll", hint: hint("replyAll"), onClick: () => compose(one, "replyAll") },
        { label: "Forward", icon: "forward", hint: hint("forward"), onClick: () => compose(one, "forward") });
    }
    if (mayRemove && (isUnified || (archive && folder.id !== archive.id))) icons.push({ label: "Archive", icon: "archive", hint: hint("archive"), onClick: () => runBulk("move", undefined, rows, { __archive: true }) });
    if (mayRemove) icons.push({ label: inTrash ? "Delete forever…" : "Delete", icon: "trash", hint: hint("delete"), danger: true, onClick: () => { if (inTrash) confirmDelete(rows); else runBulk("delete", undefined, rows); } });
    const unread = rows.some((r) => !r.seen);
    if (maySeen) icons.push({ label: unread ? "Mark as read" : "Mark as unread", icon: unread ? "mailOpen" : "mail", hint: hint(unread ? "read" : "unread"), onClick: () => runBulk(unread ? "read" : "unread", undefined, rows) });
    const starred = rows.every((r) => r.flagged);
    if (mayFlag) icons.push({ label: starred ? "Remove star" : "Star", icon: "star", hint: hint("star"), onClick: () => runBulk(starred ? "unstar" : "star", undefined, rows) });
    if (one && inDrafts) items.push({ label: "Edit draft", icon: "edit", onClick: () => compose(one, "draft") });
    if (icons.length) items.push({ label: "Quick actions", row: icons });
    sep();

    // what needs a choice
    if (mayRemove) items.push({ label: "Snooze", icon: "clock", hint: hint("snooze"), children: timeMenu((d) => runBulk("snooze", undefined, rows, { until: d.toISOString() }), () => setPickRows(rows)) });
    if (!isUnified && mayRemove) items.push({ label: "Move to", icon: "move", hint: hint("move"), filterable: true, children: targets.filter((f) => search || f.id !== folder.id).map((f) => ({ label: folderPath(f), onClick: () => runBulk("move", f, rows) })) });
    if (!isUnified && mayFlag) items.push({ label: "Labels", icon: "tag", children: labelItems(rows) });
    if (hasJunk && mayRemove) items.push({ label: inJunk ? "Not spam" : "Report spam", icon: "spam", hint: hint("spam"), onClick: () => runBulk(inJunk ? "notspam" : "spam", undefined, rows) });
    sep();

    // about the person who wrote it
    if (one && one.fromAddr && !inDrafts && !inSent) {
      items.push({ label: one.fromName || one.fromAddr, icon: "user", children: [
        { label: "Find their messages", icon: "search", onClick: () => window.dispatchEvent(new CustomEvent("ncmail:search", { detail: `from:${one.fromAddr}` })) },
        vipMenuItem(vips, { name: one.fromName, address: one.fromAddr }, (message, error) => toast({ message, kind: error ? "error" : "success" })),
        { divider: true, label: "" },
        { label: "Make a filter from this message…", icon: "filter", hint: hint("makeFilter"), onClick: () => setFilterFrom(one.id) },
      ] });
      sep();
    }

    // the rest: the conversation, other ways to answer, copies
    if (mayRemove && mayMute) items.push(muteItem(rows));
    if (one && !inDrafts) {
      // known once the message was opened or hovered (its details are cached then)
      if (peek<MessageFull>(`/messages/${one.id}`)?.listPost) items.push({ label: "Reply to list", icon: "thread", hint: hint("replyList"), onClick: () => compose(one, "replyList") });
      items.push({ label: "Forward as attachment", icon: "forward", onClick: () => forwardAsAttachments([one]) });
    } else if (!one && !inDrafts && rows.length <= 20) {
      items.push({ label: `Forward ${rows.length} messages as attachments`, icon: "forward", onClick: () => forwardAsAttachments(rows) });
    }
    if (!isUnified) items.push({ label: "Copy to", icon: "copy", filterable: true, children: targets.map((f) => ({ label: folderPath(f), onClick: () => runBulk("copy", f, rows) })) });
    if (one && inSent) items.push(remindItem(one));
    sep();

    if (one) {
      // (the sender's submenu has it for received mail)
      if (inDrafts || inSent || !one.fromAddr) items.push({ label: "Make a filter from this message…", icon: "filter", hint: hint("makeFilter"), onClick: () => setFilterFrom(one.id) });
      items.push({ label: "Open in new window", icon: "popOut", hint: hint("openWindow"), onClick: () => openInWindow(one.id) },
        { label: "View source and headers", icon: "info", onClick: () => setSourceId(one.id) },
        { label: "Download as .eml", icon: "download", onClick: () => { window.location.href = `/api/messages/${one.id}/source?download=1`; } });
    }
    while (items.length && items[items.length - 1]!.divider) items.pop();
    return items;
  };
  const onRowContext = (e: React.MouseEvent, m: MessageItem, key: string) => {
    const rows = checked.has(key) && checked.size > 1 ? selectedItems : [m]; // right-click inside a selection acts on all of it
    setCtxKey(key);
    ctxMenu(e, rowMenu(rows), () => setCtxKey(null));
  };
  const onListContext = (e: React.MouseEvent) => {
    if ((e.target as Element).closest(".msg-row")) return;
    ctxMenu(e, [
      { label: "Refresh", icon: "refresh", onClick: refreshNow },
      { label: "Select all loaded", icon: "check", hint: hint("selectAll"), onClick: selectAllLoaded },
      ...(search ? [] : [{ label: "Sort by", icon: "sort" as const, children: sortItems }]),
    ]);
  };

  // dragging a selected row drags the whole selection onto a folder in the sidebar
  const dragPayload = (m: MessageItem, key: string) => {
    if (checked.has(key) && checked.size > 1 && !wholeFolder) {
      const accts = new Set(selectedItems.map(acctOf));
      return { type: BULK, data: JSON.stringify({
        messageIds: selectedItems.filter((i) => !(threadMode && i.threadId)).map((i) => i.id),
        threadIds: selectedItems.filter((i) => threadMode && i.threadId).map((i) => i.threadId), folderId: folder.id }), accountId: accts.size === 1 ? [...accts][0]! : null };
    }
    return { type: MESSAGE, data: m.id, accountId: acctOf(m) };
  };

  // ---- keyboard ----
  const openRow = (index: number) => {
    const m = items[index]; if (!m) return;
    setSelection(selectionOf(m));
    scrollToRow.current?.(index);
    anchor.current = index; rangeCursor.current = index; // a newly opened message is where a Shift+arrow selection starts
    // the next and previous rows are what j / k open next: warm them now
    for (const n of [items[index + 1], items[index - 1]]) {
      if (!n) continue;
      prefetch(`/messages/${n.id}`);
      if (threadMode && n.threadId && (n.count ?? 1) > 1) prefetch(`/threads/${n.threadId}?folderId=${folder.id}`);
    }
  };
  /** j / k / Enter from the list: the opened row takes the keyboard focus, so Tab goes on into the message (not back to the top). */
  const openRowByKey = (index: number) => {
    const from = document.activeElement;
    openRow(index);
    if (from && from !== document.body && !scroller.current?.contains(from)) return;
    requestAnimationFrame(() => requestAnimationFrame(() => scroller.current?.querySelector<HTMLElement>("button.msg.active")?.focus({ preventScroll: true })));
  };
  /** Shift+Down / Shift+Up: select the messages from where you started to the one you moved to (like Shift+click). */
  const extendSelection = (d: number) => {
    if (!items.length) return;
    const start = anchor.current ?? (curIndex >= 0 ? curIndex : 0);
    const to = Math.max(0, Math.min(items.length - 1, (rangeCursor.current ?? start) + d));
    anchor.current = start; rangeCursor.current = to;
    setWholeFolder(false);
    setChecked(new Set(items.slice(Math.min(start, to), Math.max(start, to) + 1).map(keyOf)));
    scrollToRow.current?.(to);
  };
  const curIndex = selection ? items.findIndex((i) => keyOf(i) === selection.key) : -1;
  // what the keys and the command palette can do here (shortcuts.ts names them, commands.ts runs them)
  // (the Screener's rows are senders, not this list: the list's keys have nothing to act on there)
  useActions("mail", () => mailActs({
    items: noList ? [] : items, curIndex: noList ? -1 : curIndex, selection: selection && { threadId: selection.threadId, messageId: selection.messageId }, anyChecked, selectedItems, search,
    may: { remove: mayRemove, flag: mayFlag, seen: maySeen, mute: mayMute, junk: hasJunk, archive: mayRemove && (isUnified || (!!archive && folder.id !== archive.id)), fileAway: !isUnified },
    inJunk, inTrash, threadPref, threadsPossible: dated && !isUnified, scroller: scroller.current, openWindow: openInWindow,
    do: {
      open: openRowByKey, toggle: (i) => toggleRow(i, false), extend: extendSelection, selectAll: selectAllLoaded, clear: clearSel, close: () => setSelection(null),
      bulk: (action, rows, extra) => runBulk(action, undefined, rows, extra), askDelete, confirmDelete, mute: muteRows,
      menu: (list, filterable) => ctxMenu(menuAt(scroller.current), list, undefined, filterable ? { filterable: true } : undefined),
      folders: (fn) => folderItems(fn, false), moveTargets: (fn) => folderItems(fn, true), move: (f, rows) => runBulk("move", f, rows), copy: (f, rows) => runBulk("copy", f, rows),
      labels: labelItems, snoozeMenu: (rows) => timeMenu((d) => runBulk("snooze", undefined, rows, { until: d.toISOString() }), () => setPickRows(rows)),
      refresh: refreshNow, threads: () => setThreadPref(!threadPref), saveSearch, source: setSourceId, makeFilter: setFilterFrom,
    },
    // the split inbox's tabs: previous, next
    tabs: tabbed ? (step) => { const i = INBOX_TABS.findIndex((x) => x.id === tab); setTab(INBOX_TABS[(i + step + INBOX_TABS.length) % INBOX_TABS.length]!.id); } : undefined,
  }));

  const sortItems: MenuItem[] = (Object.keys(SORT_LABELS) as SortKey[]).filter((k) => !isUnified || k.startsWith("date")).map((k) => ({ label: SORT_LABELS[k], checked: sort === k, onClick: () => setSort(k) }));
  const folderItems = (fn: (f: Folder) => void, skipCurrent: boolean): MenuItem[] =>
    targets.filter((f) => !skipCurrent || search || f.id !== folder.id).map((f) => ({ label: folderPath(f), icon: undefined, onClick: () => fn(f) }));

  // the rows' handlers: always the latest closures, behind one object that never changes
  const rowLive = useRef<RowFns>(null!);
  rowLive.current = {
    open: (e, index) => {
      // Ctrl/⌘-click adds or removes this message from the selection, Shift-click selects the range from the last one
      if (e.metaKey || e.ctrlKey || e.shiftKey) {
        e.preventDefault();
        if (checked.size === 0 && selection) setChecked(new Set([selection.key])); // the message that is open counts as the first one
        toggleRow(index, e.shiftKey && !(e.metaKey || e.ctrlKey));
      } else openRow(index);
    },
    toggle: toggleRow, context: onRowContext, hover: prefetchSoon, leave: () => clearTimeout(hoverTimer.current),
    drag: (e, m, key) => { const d = dragPayload(m, key); e.dataTransfer.setData(d.type, d.data); e.dataTransfer.effectAllowed = "move"; startMailDrag(d.type, d.data, d.accountId); },
    unsubscribe: (m) => { unsubscribeRow(m); },
  };
  const rowFns = useMemo<RowFns>(() => ({
    open: (e, i) => rowLive.current.open(e, i), toggle: (i, s) => rowLive.current.toggle(i, s), context: (e, m, k) => rowLive.current.context(e, m, k),
    hover: (m) => rowLive.current.hover(m), leave: () => rowLive.current.leave(), drag: (e, m, k) => rowLive.current.drag(e, m, k),
    unsubscribe: (m) => rowLive.current.unsubscribe(m),
  }), []);

  /** Leaving a mailing list from its row (the Newsletters tab), as its List-Unsubscribe offers it; asks first. */
  const unsubscribeRow = async (row: MessageItem) => {
    try {
      const m = await api<MessageFull>(`/messages/${row.id}`);
      const u = m.unsubscribe;
      const who = row.fromName || row.fromAddr;
      if (!u) { toast({ kind: "error", message: `The mail from ${who} offers no way to unsubscribe.` }); return; }
      const question = u.method === "one-click" ? `${u.target} will be asked to stop sending to you.`
        : u.method === "mail" ? `A message asking to be removed is sent from your address to ${u.target}.`
        : `The list's own page opens in a new tab (${new URL(u.target).hostname}), where you confirm it.`;
      if (!(await dialog.confirm({ title: `Unsubscribe from ${who}?`, message: question, confirmLabel: "Unsubscribe" }))) return;
      if (u.method === "link") { window.open(u.target, "_blank", "noopener,noreferrer"); return; }
      await api(`/messages/${row.id}/unsubscribe`, { method: "POST" });
      toast({ kind: "success", message: `Unsubscribed from ${who}. It can take a few days before the mail stops.` });
    } catch (e: any) { toast({ kind: "error", message: e.message }); }
  };

  // the Screener: open a sender's newest message, or decide about them (with Undo, also on "z")
  const openWaiting = (w: Waiting) => {
    const item: MessageItem = { id: w.messageId, uid: "", subject: w.subject, fromName: w.name, fromAddr: w.address, date: w.date, seen: w.unread === 0,
      flagged: false, answered: false, hasAttachments: false, folderId: w.folderId };
    setSelection({ key: `m${w.messageId}`, messageId: w.messageId, threadId: null, item });
  };
  const decideSender = async (w: Waiting, d: Decision) => {
    const who = w.name || w.address;
    setScreener((cur) => cur && { ...cur, senders: cur.senders.filter((x) => x.address !== w.address), counts: { ...cur.counts, screener: Math.max(0, cur.counts.screener - 1) } });
    setSelection((sel) => (sel && sel.item.fromAddr.toLowerCase() === w.address ? null : sel));
    try {
      const r = await decide(w.address, d);
      const undo = async () => {
        clearLastUndo();
        try { await undecide(w.address); for (const u of r.undo) await undoMove(u); }
        catch (e: any) { toast({ kind: "error", message: e.message }); }
        reloadScreener(); onFolderUpdate(); setReloadTick((t) => t + 1);
      };
      toast({ message: decidedText(r, who), action: { label: "Undo", run: () => { undo(); } } });
      setLastUndo(() => { undo(); });
      if (r.moved) onFolderUpdate();
    } catch (e: any) { toast({ kind: "error", message: e.message }); }
    reloadScreener();
  };

  const reading = !!selection;
  // the head's Filter menu: just its icon while it shows everything, highlighted with the filter's name while it filters
  // (not in the Screener, which lists senders)
  const filterMenu = category !== "screener" && (
    <div className={`list-filter${filter !== "all" ? " on" : ""}`}>
      <Menu icon="filter" label={FILTER_LABELS[filter]} iconOnly={filter === "all"} title={filter === "all" ? "Filter" : `Filter: ${FILTER_LABELS[filter]}`} align="right"
        items={(Object.keys(FILTER_LABELS) as FilterKey[]).map((k) => ({ label: FILTER_LABELS[k], checked: filter === k, onClick: () => setFilter(k) }))} />
    </div>
  );
  /** Opens the Columns menu by the element that has the focus (the View menu's button, after it closed), or the list. */
  const openColumns = () => {
    const r = (document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : scroller.current)?.getBoundingClientRect();
    setColsMenu({ x: r ? r.right - 260 : 100, y: r ? r.bottom + 6 : 100 });
  };
  const viewItems: MenuItem[] = [
    { label: "Layout", heading: true },
    ...LIST_LAYOUTS.map((l) => ({ label: l.label, pict: <LayoutIcon layout={l.id} />, checked: layout === l.id, onClick: () => { setLayout(l.id); if (l.id === "table" && pane === "right") setPane("below"); } })),
    { label: "", divider: true },
    { label: "Reading pane", heading: true },
    ...READING_PANES.map((p) => ({ label: p.menu, pict: <PaneIcon pane={p.id} />, checked: pane === p.id, onClick: () => setPane(p.id) })),
    { label: "", divider: true },
    { label: "Sender pictures", checked: pictures, disabled: layout === "compact" || layout === "table", onClick: () => setPictures(!picturesPref) },
    { label: "Group by date", checked: groupPref, onClick: () => setGroupPref(!groupPref) },
    { label: "", divider: true },
    ...(layout === "table" ? [
      { label: "Columns…", icon: "rows" as const, onClick: openColumns },
    ] : [
      { label: "Show in list", heading: true },
      ...SHOW_FIELDS.map((f) => ({ label: f.label, checked: show[f.id], onClick: () => setShow(f.id, !show[f.id]) })),
      ...(layout === "preview" ? ([1, 2] as const).map((n) => ({ label: `Preview text: ${n} ${n === 1 ? "line" : "lines"}`, checked: previewLines === n, onClick: () => setPref("listPreviewLines", n) })) : []),
    ]),
    { label: "", divider: true },
    { label: "More in Settings…", icon: "settings", onClick: () => window.dispatchEvent(new CustomEvent("ncmail:open-settings", { detail: { kind: "look" } })) },
  ];
  /** A table column's heading: sorts by it (Date flips between newest and oldest first). */
  const sortHead = (label: string, by: SortKey | "date") => {
    const on = by === "date" ? dated : sort === by;
    const up = by === "date" ? sort === "date_asc" : by !== "size"; // names A to Z, sizes largest first
    const usable = !search && (!isUnified || by === "date");
    return (
      <button className={`th${on ? " on" : ""}`} disabled={!usable} aria-pressed={on} title={usable ? `Sort by ${label.toLowerCase()}` : undefined}
        onClick={() => setSort(by === "date" ? (sort === "date_desc" ? "date_asc" : "date_desc") : by)}>
        {label}{on && <Icon name={up ? "arrowUp" : "arrowDown"} size={11} />}
      </button>
    );
  };
  const emptyMsg = search ? "No matching messages" : category && filter === "all" ? (category === "important" ? "Nothing important here" : category === "newsletters" ? "No newsletters" : "No notifications") : folder.id === VIP_FOLDER && filter === "all" ? "No mail from your VIPs yet"
    : folder.id === "unified:starred" && filter === "all" ? "No starred messages" : folder.id === "unified:unread" && filter === "all" ? "No unread messages" : filter === "unread" ? "No unread messages" : filter === "starred" ? "No starred messages" : filter === "attachments" ? "No messages with attachments" : folder.specialUse === "\\Inbox" ? "Your inbox is empty" : "No messages here";

  return (
    <div className={`mail pane-${pane}${reading ? " reading" : ""}`}>
      {/* phones: the folder sidebar with "New message" is a drawer, so writing gets its own round button */}
      <button className="fab" title="New message" aria-label="New message" onClick={() => onCompose({ accountId: accounts.some((a) => a.id === folder.accountId) ? folder.accountId : undefined })}><Icon name="compose" size={20} /></button>
      <section className={`list-pane layout-${layout}${pictures ? "" : " no-pics"}`} aria-label="Messages" style={layout === "table" ? { "--tcols": tableTemplate(cols) } as React.CSSProperties : undefined}>
        {anyChecked ? (
          <div className="list-head bulk-head" role="toolbar" aria-label="Bulk actions">
            <label className="sel-all" title="Select / clear all loaded">
              <TriCheck state={allLoaded || wholeFolder ? "all" : "some"} onChange={() => (allLoaded || wholeFolder ? clearSel() : selectAllLoaded())} />
            </label>
            <b>{selectedCount.toLocaleString()} selected</b>
            {/* the same order as the reader's toolbar and the right-click menu: remove | mark | file */}
            {mayRemove && (isUnified || (archive && folder.id !== archive.id)) && <IconButton icon="archive" label="Archive" hint={hint("archive")} disabled={bulkBusy} onClick={() => runBulk("move", undefined, selectedItems, { __archive: true })} />}
            {mayRemove && <IconButton icon="trash" label={inTrash ? "Delete forever…" : "Delete"} hint={hint("delete")} danger disabled={bulkBusy} onClick={askDelete} />}
            {hasJunk && mayRemove && <IconButton icon="spam" label={inJunk ? "Not spam" : "Report spam"} hint={hint("spam")} disabled={bulkBusy} onClick={() => runBulk(inJunk ? "notspam" : "spam")} />}
            {(maySeen || mayFlag || mayRemove) && <span className="sep" />}
            {maySeen && <IconButton icon="mailOpen" label="Mark as read" hint={hint("read")} disabled={bulkBusy} onClick={() => runBulk("read")} />}
            {maySeen && <IconButton icon="mail" label="Mark as unread" hint={hint("unread")} disabled={bulkBusy} onClick={() => runBulk("unread")} />}
            {mayFlag && <IconButton icon="star" label={selectedItems.length && selectedItems.every((r) => r.flagged) ? "Remove star" : "Star"} hint={hint("star")} disabled={bulkBusy}
              onClick={() => runBulk(selectedItems.length && selectedItems.every((r) => r.flagged) ? "unstar" : "star")} />}
            {mayRemove && <Menu icon="clock" iconOnly label="Snooze" title={withHint("Snooze", hint("snooze"))} items={timeMenu((d) => runBulk("snooze", undefined, selectedItems, { until: d.toISOString() }), () => setPickRows(selectedItems))} />}
            {mayRemove && mayMute && (() => { const all = selectedItems.length > 0 && selectedItems.every((r) => r.muted); return <IconButton icon={all ? "bell" : "bellOff"} label={all ? "Unmute" : "Mute"} hint={hint("mute")} disabled={bulkBusy} onClick={() => muteRows(selectedItems, !all)} />; })()}
            {!isUnified && <span className="sep" />}
            {!isUnified && mayRemove && <Menu icon="move" label="Move to" title={withHint("Move to", hint("move"))} filterable items={folderItems((f) => runBulk("move", f), true)} />}
            {!isUnified && <Menu icon="copy" iconOnly label="Copy to" filterable items={folderItems((f) => runBulk("copy", f), false)} />}
            {!isUnified && mayFlag && <Menu icon="tag" iconOnly label="Labels" items={labelItems(selectedItems)} />}
            <span style={{ flex: 1 }} />
            <IconButton icon="x" label="Clear selection" hint="Esc" onClick={clearSel} />
          </div>
        ) : search ? (
          <>
            <div className="list-head">
              <label className="sel-all" title="Select all loaded"><TriCheck state="none" onChange={selectAllLoaded} /></label>
              <h2>Results</h2>
              <span className="hint">
                {searchBusy ? (search.text ? "Searching the mail server…" : "Searching…") : meta ? `${meta.total.toLocaleString()}${meta.capped ? "+" : ""} found` : ""}
                {!searchBusy && meta?.pulling && <span className="search-pulling"> · Looking for older mail on the server…</span>}
                {!searchBusy && meta?.index?.enabled && meta.index.indexed < meta.index.total && (
                  <span className="folder-chip search-index" title="Message text is still being indexed, so text matches may be incomplete">
                    Text index {Math.floor((meta.index.indexed / Math.max(1, meta.index.total)) * 100)}%
                  </span>
                )}
              </span>
              <span className="spacer" />
              <IconButton icon="plus" label="Save this search…" onClick={saveSearch} />
              <IconButton icon="x" label="Clear search" hint="Esc" onClick={search.onClear} />
            </div>
            <div className="list-tools">
              <select aria-label="Search scope" value={search.scope} onChange={(e) => search.onScope(e.target.value as "all" | "folder")}>
                <option value="all">All folders</option>
                <option value="folder">Only {folderLabel(folder)}</option>
              </select>
              <label className="check-row hint search-text-opt" title={indexOn ? "Message text is already searched from the local index. This also asks the mail server (slower)." : `Ask the mail server to search inside message bodies. Slower. Turn on the text index in ${syncPage(accounts.find((a) => a.id === folder.accountId))} for instant text search.`}>
                <input type="checkbox" checked={search.text} onChange={(e) => search.onText(e.target.checked)} /> {indexOn ? "Also ask the server" : "Search message text"}
              </label>
            </div>
          </>
        ) : (
          <>
            <div className="list-head">
              {category !== "screener" && <label className="sel-all" title="Select all loaded"><TriCheck state="none" onChange={selectAllLoaded} /></label>}
              <h2>{folderLabel(folder)}</h2>
              <span className="hint">{folder.total.toLocaleString()}{reach !== "ok" ? <span title={`${reach === "offline" ? "This computer is offline" : "The mail server cannot be reached"}${asOf ? `; last synced ${asOf}` : ""}. Everything synced so far stays here and can be read.`}> · offline</span> : folder.queued ? " · waiting for other imports…" : syncing ? " · syncing…" : ""}</span>
              <span className="spacer" />
              {tools && createPortal(<IconButton icon="refresh" label="Refresh" className={refreshing ? "spin" : ""} disabled={refreshing} onClick={refreshNow} />, tools)}
              {filterMenu}
              <Menu icon="rows" label="View" iconOnly items={viewItems} align="right" title="View: layout and reading pane" />
              {layout !== "table" && <Menu icon="sort" label="Sort" iconOnly items={sortItems} align="right" title={`Sort: ${SORT_LABELS[sort]}`} />}
              <IconButton icon="thread" label={isUnified ? `Conversations are not shown in ${folder.name}` : !dated ? "Conversations need sorting by date" : threadPref ? "Conversations are on" : "Group into conversations"} active={threadPref && dated} disabled={!dated || isUnified} onClick={() => setThreadPref(!threadPref)} />
            </div>
            {tabbed && (
              <div className="inbox-tabs" role="tablist" aria-label="Inbox">
                {INBOX_TABS.map((it) => {
                  const n = screener?.counts[it.id] ?? 0;
                  return (
                    <button key={it.id} role="tab" aria-selected={tab === it.id} className={tab === it.id ? "on" : ""} title={`${it.hint} ([ and ] switch tabs)`} onClick={() => setTab(it.id)}>
                      {it.label}{n > 0 && <span className="tab-count" title={it.id === "screener" ? `${n.toLocaleString()} waiting` : `${n.toLocaleString()} unread`}>{n.toLocaleString()}</span>}
                    </button>
                  );
                })}
              </div>
            )}
            {isInbox && splitKnown && !split && !hintDone && (
              <div className="note split-hint" role="note">
                <span><b>Try the split inbox.</b> Mail from people you know on its own tab, newsletters and notifications on theirs, and a Screener for people writing to you for the first time.</span>
                <span className="row">
                  <button className="btn sm primary" onClick={() => { setSplit(true).then(() => setHintDone(true)).catch((e) => toast({ kind: "error", message: e.message })); }}>Turn on</button>
                  <button className="btn sm ghost" onClick={() => setHintDone(true)}>Not now</button>
                </span>
              </div>
            )}
          </>
        )}
        {canWhole && allLoaded && !wholeFolder && next && wholeCount > items.length && (
          <div className="note" style={{ margin: "0 12px 8px" }}>
            The {plural(items.length, threadMode ? "loaded conversation" : "loaded message")} {items.length === 1 ? "is" : "are"} selected.{" "}
            <button className="btn link" onClick={() => setWholeFolder(true)}>Select {wholeCount === 1 ? "the" : "all"} {plural(wholeCount, filter === "unread" ? "unread message" : "message")} in {folderLabel(folder)}</button>
          </div>
        )}
        {wholeFolder && (
          <div className="note" style={{ margin: "0 12px 8px" }}>
            {wholeCount === 1 ? "The" : "All"} {plural(wholeCount, filter === "unread" ? "unread message" : "message")} in {folderLabel(folder)} {wholeCount === 1 ? "is" : "are"} selected.{" "}
            <button className="btn link" onClick={clearSel}>Clear selection</button>
          </div>
        )}
        {meta?.notes.map((n) => <div key={n} className="note warning" style={{ margin: "0 12px 8px" }}>{n}</div>)}
        {folder.syncError && !rechecking && (
          // shown only once a fresh attempt failed too (App checks again when you come back to the tab)
          <div className="note warning sync-warning" role="status" style={{ margin: "0 12px 8px" }}>
            <span>This folder could not be updated. {folder.syncError}</span>
            <button className="btn sm" onClick={() => window.dispatchEvent(new Event("ncmail:recheck"))}>Try again</button>
          </div>
        )}
        {layout === "table" && (
          <TableHead cols={cols} onCols={setCols} onMenu={(x, y) => setColsMenu({ x, y })}
            head={(id) => { const c = COLS[id]; if (id === "from" && sent) return <span className="th">To</span>; return c.sort ? sortHead(c.label, c.sort === "date" ? "date" : c.sort) : id === "attach" ? <span className="th" title={c.label} aria-label={c.label}><Icon name="paperclip" size={12} /></span> : <span className="th">{c.label}</span>; }} />
        )}
        {layout === "table" && colsMenu && <ColumnsMenu x={colsMenu.x} y={colsMenu.y} cols={cols} onCols={setCols} onClose={() => setColsMenu(null)} />}
        {category === "screener" ? (
          <div className="list-scroll">
            <ScreenerList senders={screener?.senders ?? null} activeId={selection?.messageId} onOpen={openWaiting} onDecide={decideSender} />
          </div>
        ) : (
        <div className={`list-scroll${search && searchBusy && items.length ? " stale" : ""}`} aria-busy={search ? searchBusy : undefined} ref={scroller} onContextMenu={onListContext}>
          {items.length === 0 && (!ready || (!!search && searchBusy)) && <div role="status" aria-label={search ? "Searching" : "Loading messages"}>{Array.from({ length: 8 }, (_, i) => <div key={i} className="skeleton-row" />)}</div>}
          {items.length === 0 && ready && !(search && searchBusy) && (
            <div className="list-empty">
              <EmptyState icon={search ? "search" : folderIconFor(folder)} title={syncing && !search ? "Syncing…" : emptyMsg}
                action={!search && filter !== "all" ? <button className="btn" onClick={() => setFilter("all")}>Show all messages</button> : undefined} />
            </div>
          )}
          <MessageList items={items} keyOf={keyOf} rowHeight={ROW} scroller={scroller} scrollTo={scrollToRow} loadMore={loadMore} hasNext={!!next} checked={checked} wholeFolder={wholeFolder}
            ctxKey={ctxKey} activeKey={selection?.key} threadMode={threadMode} showFolder={!!search || (isUnified && folder.id !== "unified")} showAccount={isUnified && accounts.length > 1} allLabels={allLabels} look={look} grouped={grouped} vips={vipAddrs} fns={rowFns} />
          {!next && !search && !isUnified && (folder.olderOnServer ?? 0) > 0 && filter === "all" && (
            <div className="older-footer">
              <Icon name="clock" size={18} />
              <div style={{ flex: 1, minWidth: 0 }}>
                <b>{plural(folder.olderOnServer!, "older message")}</b> {folder.olderOnServer === 1 ? "is" : "are"} on the server and not loaded yet.
                <div className="hint">Search already looks through them. Load them to browse the list.</div>
              </div>
              <button className="btn sm" disabled={loadingOlder || folder.queued} onClick={() => loadOlderMail(5000)}>{loadingOlder ? "Loading…" : "Load 5,000 more"}</button>
              {folder.olderOnServer! > 5000 && <button className="btn sm ghost" disabled={loadingOlder} onClick={() => loadOlderMail("all")}>Load all</button>}
            </div>
          )}
        </div>
        )}
      </section>
      {sourceId && <SourceModal messageId={sourceId} onClose={() => setSourceId(null)} />}
      {pickRemind && <PickTime title="Remind me if no reply by" onPick={(d) => { remind(pickRemind, d); setPickRemind(null); }} onClose={() => setPickRemind(null)} />}
      {filterFrom && <MakeFilter messageId={filterFrom} onClose={() => setFilterFrom(null)} />}
      {pickRows && <PickTime title="Snooze until" onPick={(d) => { runBulk("snooze", undefined, pickRows, { until: d.toISOString() }); setPickRows(null); }} onClose={() => setPickRows(null)} />}
      {pane === "below"
        ? <Resizer key="y" axis="y" cssVar="--list-h" storageKey="ncmail.h.list" min={120} max={1200} label="Resize message list" />
        : <Resizer key="x" cssVar="--list-w" storageKey="ncmail.w.list" min={280} max={720} label="Resize message list" />}
      <section className="reader-pane" aria-label="Message">
        {selection
          ? <Reader key={selection.threadId ?? selection.messageId} selection={selection} folder={folders.find((f) => f.id === selection.item.folderId) ?? folder} folders={folders} accounts={accounts}
              onChanged={patchLocal} onUnseen={unseenLocal} onRemoved={removeLocal} onCompose={onCompose} act={readerAct} onBack={closeReader} onEmpty={readerEmpty}
              muted={!!selection.item.muted} onMute={readerMute} mayMute={mayMute} />
          : <div className="reader-empty"><EmptyState icon="mailOpen" title="Select a message to read" text={<>Tip: press <kbd>?</kbd> for keyboard shortcuts</>} /></div>}
      </section>
    </div>
  );
}

const syncPage = (a?: AccountSummary) => settingsPath(a?.name, "Sync and search");

export const folderLabel = (f: { id?: string; name: string; specialUse: string | null }) => (f.id === "unified" ? f.name : folderName(f));
const folderIconFor = (f: Folder): IconName => folderIcon(f.specialUse);
