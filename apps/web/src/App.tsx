import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AccountSummary } from "@ncmail/shared";
import { api, fmtAddr, folderPath, liveEvents, refreshSoon, sortFolders, undoMove, type Folder } from "./api.ts";
import { firstSeen } from "./alerts.ts";
import { load as cload, peek, lastView, rememberView } from "./cache.ts";
import { setDark } from "./theme.ts";
import type { SettingsPage } from "./Settings.tsx";
import { MailView } from "./MailView.tsx";
import type { ComposeInit, SentInfo } from "./Compose.tsx";
import { canPopOut, sentToast, useComposeWindows } from "./popout.ts";
import { installKeys, useActions } from "./commands.ts";
// (not loaded on demand: keys typed right after ⌘K must reach its box, not the app)
import { Palette, type PaletteFolder } from "./Palette.tsx";
import { FolderTree } from "./FolderTree.tsx";
import { SearchBox, type SearchHandle } from "./SearchBox.tsx";
import { Icon, folderIcon } from "./icons.tsx";
import { EmptyState, IconButton, isTyping, Skeleton, useDialog, useToast } from "./ui.tsx";
import { useHints } from "./commands.ts";
import { confirmDiscard } from "./settingsKit.tsx";
import { runLastUndo, setLastUndo, clearLastUndo } from "./undoStack.ts";
import { getPref, setPref, usePref } from "./prefs.ts";
import { Resizer } from "./Resizer.tsx";
import { askParentToLink, authCheck, handshake, inFrame, keepSession, onParent, setParentOrigin, tellParentReady } from "./embed.ts";
import { loadNc, needsRelink, refreshNc } from "./nc.ts";
import { discardUnsent, inOutbox, needsLook, retryLabel, type ScheduledItem } from "./outbox.ts";
import { sentCopyNote, type SentCopyEvent } from "./sentCopy.ts";
import { Help, Scheduled, WaitingReply } from "./modals.tsx";
import { refreshFollowUps, useFollowUps, type FollowUp } from "./followUps.ts";
import { reloadVips, useVips, vipFolder, VIP_FOLDER } from "./vips.tsx";
import { SmartFolders, acrossAccounts, useSmartCounts, useSmartFolder } from "./SmartFolders.tsx";
import { useContextMenu } from "./ContextMenu.tsx";
import { refreshLabels, useLabels, type Saved } from "./labels.ts";
import { forgetUser } from "./cache.ts";

// The rich-text editor (ProseMirror) is most of the bundle but is not needed to show the inbox, so these load on demand: when
// someone shows they are about to use them (a pointer on or focus in "New message", Reply, Forward or "Account & settings", or the
// c/r/a/f/l keys), not for everyone a few seconds after start.
const loadCompose = () => import("./Compose.tsx");
const loadSettings = () => import("./Settings.tsx");
const Compose = lazy(() => loadCompose().then((m) => ({ default: m.Compose })));
const Settings = lazy(() => loadSettings().then((m) => ({ default: m.Settings })));
const MessageWindow = lazy(() => import("./MessageWindow.tsx").then((m) => ({ default: m.MessageWindow })));
const COMPOSE_INTENT = "[data-compose], .reader-toolbar [aria-label^='Reply'], .reader-toolbar [aria-label='Forward']";
function usePreload() {
  useEffect(() => {
    let compose = false, settings = false;
    const intent = (e: Event) => {
      const el = e.target instanceof Element ? e.target : null;
      if (!compose && (el?.closest(COMPOSE_INTENT) || (e instanceof KeyboardEvent && /^[crafl]$/.test(e.key) && !e.metaKey && !e.ctrlKey && !e.altKey && !typing(e.target)))) { compose = true; loadCompose().catch(() => {}); }
      if (!settings && el?.closest("[data-settings]")) { settings = true; loadSettings().catch(() => {}); }
      if (compose && settings) off();
    };
    const evs = ["pointerover", "focusin", "keydown"] as const;
    const off = () => evs.forEach((t) => document.removeEventListener(t, intent, true));
    evs.forEach((t) => document.addEventListener(t, intent, true));
    return off;
  }, []);
}

/** Keep the old array (and so skip re-rendering a long folder tree) when nothing visible changed. */
const sameFolders = (a: Folder[], b: Folder[]) =>
  a.length === b.length && a.every((x, i) => { const y = b[i]!; return x.id === y.id && x.path === y.path && x.prefix === y.prefix && x.name === y.name && x.rights === y.rights && x.total === y.total && x.unseen === y.unseen && x.syncing === y.syncing && x.syncError === y.syncError && x.selectable === y.selectable; });

const typing = isTyping;

/**
 * Mail only runs inside Nextcloud. Nextcloud (the page around this frame) vouches for the user with a signed token, which the server turns
 * into a session; the session is renewed the same way, so it lasts as long as the Nextcloud session. Opened any other way there is nothing to sign in with.
 */
type Gate = "checking" | "ok" | "blocked" | "ended";
export function App({ solo }: { solo?: string }) {
  const [gate, setGate] = useState<Gate>("checking");
  const stop = useRef<(() => void) | null>(null);
  const started = useRef(false);
  const start = useCallback(async () => {
    const m = await authCheck(); // started in main.tsx
    if (!m || !m.authRequired) { setGate("ok"); return; } // single-user mode: nothing to check
    setParentOrigin(m.nextcloudOrigin ?? "");
    onParent("ncmail:theme", (t) => setDark(!!t.dark));
    let user: string | null = m.user;
    if (!user) {
      if (!inFrame) { setGate(m.standalone ? "ended" : "blocked"); return; }
      user = await handshake(true);
      if (!user) { setGate("ended"); return; }
    } else if (inFrame) {
      // A session cookie is still there, but it may be someone else's (an earlier Nextcloud user in this browser): what counts
      // is the user Nextcloud vouches for now. The handoff replaces the session with theirs.
      user = await handshake(true);
      if (!user) { setGate("ended"); return; }
    }
    // A different person on this browser: drop their cached mail. That includes what primeLastView already asked for with the old
    // cookie (m.user's session) before the handoff replaced it: still running or already in memory, it is theirs, not this user's.
    const known = localStorage.getItem("ncmail.user");
    if ((known !== null && known !== user) || (m.user && m.user !== user)) forgetUser();
    localStorage.setItem("ncmail.user", user!);
    started.current = true;
    setGate("ok");
    if (inFrame) stop.current = keepSession(m.sessionSeconds ?? 900, user!, () => setGate("ended"), () => location.reload());
  }, []);
  useEffect(() => {
    start();
    // A request was refused because the session ran out: ask Nextcloud for a new one, and show the page again. (Not before we have started, and not in a loop.)
    const lost = async () => {
      if (!started.current) return;
      const again = Date.now() - Number(sessionStorage.getItem("ncmail.reauth") ?? 0) < 20_000;
      if (inFrame && !again && (await handshake())) { sessionStorage.setItem("ncmail.reauth", String(Date.now())); location.reload(); }
      else setGate("ended");
    };
    window.addEventListener("ncmail:auth-required", lost);
    return () => { window.removeEventListener("ncmail:auth-required", lost); stop.current?.(); };
  }, [start]);
  if (gate === "checking") return <Shell />;
  if (gate === "blocked") return <Notice title="Open Mail from Nextcloud" text="This mail app runs inside Nextcloud. Sign in to Nextcloud and choose Mail in its menu." />;
  if (gate === "ended") return <Notice title="Your session has ended" text="Mail follows your Nextcloud session. Reload the page, or sign in to Nextcloud again." action={inFrame ? { label: "Reload", run: () => location.reload() } : undefined} />;
  // "Open in new window" (popout.ts): this page is that one message
  if (solo) return <Suspense fallback={null}><MessageWindow id={solo} /></Suspense>;
  return <MailApp />;
}

/** The app's icon and name. */
function Brand({ name, style }: { name: string; style?: React.CSSProperties }) {
  return <div className="brand" style={style}><img className="brand-icon" src="/brand/icon.svg" alt="" /><span>{name}</span></div>;
}

/** What the app will look like, while Nextcloud vouches for the user (not announced to screen readers: the real one replaces it). */
function Shell() {
  return (
    <div className={`app${inFrame ? " embedded" : ""}`} aria-hidden="true" inert>
      <header className="header"><Brand name="Mail" /></header>
      <div className="layout">
        <nav className="nav"><span className="btn primary new"><Icon name="compose" size={16} /> New message</span></nav>
        <div className="mail">
          <section className="list-pane"><div className="list-head" /><div className="list-scroll">{Array.from({ length: 8 }, (_, i) => <div key={i} className="skeleton-row" />)}</div></section>
          <section className="reader-pane" />
        </div>
      </div>
    </div>
  );
}

function Notice({ title, text, action }: { title: string; text: string; action?: { label: string; run: () => void } }) {
  return (
    <div className="login">
      <div className="card login-card">
        <Brand name="Mail" style={{ minWidth: 0 }} />
        <h2>{title}</h2>
        <p className="hint" style={{ margin: 0 }}>{text}</p>
        {action && <button className="btn primary" onClick={action.run}>{action.label}</button>}
      </div>
    </div>
  );
}

function MailApp() {
  // Start from what we saw last time (instant), then refresh in the background.
  const [boot] = useState(() => {
    const l = lastView();
    const accs = peek<AccountSummary[]>("/accounts");
    const aid = accs?.some((a) => a.id === l.accountId) ? l.accountId! : accs?.[0]?.id ?? null;
    const fl = (aid ? peek<Folder[]>(`/accounts/${aid}/folders`) : undefined) ?? [];
    const fid = acrossAccounts(l.folderId) || fl.some((f) => f.id === l.folderId) ? l.folderId! : fl.find((f) => f.specialUse === "\\Inbox")?.id ?? null;
    return { accs: accs ?? [], aid, fl, fid, known: !!accs };
  });
  const toast = useToast();
  const dialog = useDialog();
  const ctxMenu = useContextMenu();
  const hint = useHints();
  const [undoSend] = usePref("undoSend");
  usePref("dateStyle"); // re-render the views when the date format changes
  const [accounts, setAccounts] = useState<AccountSummary[]>(boot.accs);
  const [loaded, setLoaded] = useState(boot.known);
  const [accountId, setAccountId] = useState<string | null>(boot.aid);
  const [folders, setFolders] = useState<Folder[]>(boot.fl);
  const [folderId, setFolderId] = useState<string | null>(boot.fid);
  const [view, setView] = useState<"mail" | "settings">("mail");
  const [settingsPage, setSettingsPage] = useState<SettingsPage>({ kind: "reading" });
  const [compose, setCompose] = useState<ComposeInit | null>(null);
  const [navOpen, setNavOpen] = useState(false);
  const [viewTools, setViewTools] = useState<HTMLElement | null>(null); // the header's place for the list's Refresh
  const [help, setHelp] = useState(false);
  const [allFolders, setAllFolders] = useState<Folder[]>([]); // every account's folders, for the unified inbox
  const [scheduled, setScheduled] = useState<ScheduledItem[]>([]);
  const [schedOpen, setSchedOpen] = useState(false);
  const followUps = useFollowUps(); // sent messages waiting for a reply
  const [waitingOpen, setWaitingOpen] = useState(false);
  const [mailTick, setMailTick] = useState(0); // counts server events about mail: the smart folders' counts are read again then

  // ---- search: the box applies typed text after a short pause (typing re-renders only the box); picking a folder ends the search ----
  const searchBox = useRef<SearchHandle>(null);
  const [q, setQ] = useState("");
  const [scope, setScope] = useState<"all" | "folder">("all");
  const [textMode, setTextMode] = useState(false);
  const runSearch = useCallback((v: string) => { searchBox.current?.set(v); setQ(v.trim()); }, []);
  const toMail = useCallback(() => setView("mail"), []);
  useEffect(() => { runSearch(""); }, [accountId, runSearch]);

  usePreload();

  const loadAccounts = useCallback(async () => {
    const list = await cload<AccountSummary[]>("/accounts").catch(() => null);
    if (!list) return; // could not load (for example not signed in yet): say nothing rather than "no accounts"
    setAccounts(list); setLoaded(true);
    setAccountId((cur) => (cur && list.some((a) => a.id === cur) ? cur : list[0]?.id ?? null));
    if (list.length === 0) { setView("settings"); setSettingsPage({ kind: "add" }); }
  }, []);
  useEffect(() => { loadAccounts(); }, [loadAccounts]);

  const wantFolder = useRef<string | null>(null); // a link asked for this folder: select it as soon as the folder list is there
  const [focus, setFocus] = useState<any>(null);
  // after a switch of account, the folder list asked for the one before is let go: only the newest shows
  const foldersAsked = useRef(0);
  const loadFolders = useCallback(async () => {
    const n = ++foldersAsked.current;
    if (!accountId) { setFolders([]); return; }
    const f = await cload<Folder[]>(`/accounts/${accountId}/folders`).catch(() => [] as Folder[]);
    if (n !== foldersAsked.current) return;
    setFolders((prev) => (sameFolders(prev, f) ? prev : f));
    const want = wantFolder.current && f.some((x) => x.id === wantFolder.current) ? wantFolder.current : null;
    if (want) wantFolder.current = null;
    setFolderId((cur) => want ?? (acrossAccounts(cur) || (cur && f.some((x) => x.id === cur)) ? cur : f.find((x) => x.specialUse === "\\Inbox")?.id ?? f[0]?.id ?? null));
  }, [accountId]);
  const firstRun = useRef(true);
  useEffect(() => {
    if (firstRun.current) firstRun.current = false; // keep the restored folder on the first run
    else { setFolderId(null); if (accountId) setFolders(peek<Folder[]>(`/accounts/${accountId}/folders`) ?? []); }
    loadFolders();
  }, [loadFolders]);
  useEffect(() => { rememberView({ accountId, folderId }); }, [accountId, folderId]);
  // While the very first sync is still discovering folders, poll until they appear.
  useEffect(() => {
    if (!accountId || folders.length > 0) return;
    api(`/accounts/${accountId}/sync`, { method: "POST" }).catch(() => {}); // first sync was never started (or failed)
    const t = setInterval(loadFolders, 1500);
    return () => clearInterval(t);
  }, [accountId, folders.length, loadFolders]);

  // ---- Nextcloud tells us what to open (a search result, a link from Contacts) and that we are ready ----
  useEffect(() => {
    const off = onParent("ncmail:navigate", async ({ open }) => {
      const files = Array.isArray(open?.attach) ? open.attach.filter((p: unknown): p is string => typeof p === "string").slice(0, 20) : [];
      if (files.length) {
        // the files come from Nextcloud through the app password; the first time, Nextcloud has to create it first
        const nc = await refreshNc();
        if (nc && needsRelink(nc)) { await askParentToLink().catch(() => {}); refreshNc(); }
        const names = files.map((p: string) => p.split("/").pop() || p);
        setCompose({ to: open.compose ? String(open.compose) : "", subject: open.subject ?? (names.length === 1 ? names[0] : `${names.length} files`), body: open.body ?? "", ncFiles: files });
      } else if (open?.compose != null) setCompose({ to: String(open.compose), subject: open.subject ?? "", body: open.body ?? "" }); // "" is New message, an address is mailto:
      if (open?.settings) setView("settings");
      if (open?.message) {
        const m = await api<any>(`/messages/${encodeURIComponent(open.message)}`).catch(() => null);
        if (!m) { toast({ kind: "error", message: "That message could not be found." }); return; }
        wantFolder.current = String(m.folderId);
        setAccountId(m.accountId); setFolderId(String(m.folderId)); setView("mail"); setFocus(m);
      }
    });
    tellParentReady();
    return off;
  }, [toast]);
  // The first time, Nextcloud creates the app password for Files and Contacts by itself (no separate sign-in)
  useEffect(() => {
    if (!inFrame) return;
    loadNc().then(async (n) => { if (needsRelink(n)) { await askParentToLink(); refreshNc(); } }).catch(() => {}); // (shares the request useNc makes)
  }, []);

  // ---- messages waiting to be sent (undo-send) and ones that failed: a failure is never silent ----
  const reported = useRef(new Set<string>());
  const checkOutbox = useCallback(async () => {
    const list = await api<ScheduledItem[]>("/outbox").catch(() => null);
    if (!list) return; // (not reached: what is shown stays)
    setScheduled(list.filter(inOutbox));
    for (const o of list) {
      // a first try that failed is said once, not at every new try
      if (o.status === "pending" && o.retry && !reported.current.has(`retry:${o.id}`)) {
        reported.current.add(`retry:${o.id}`);
        toast({ kind: "error", ttl: 12000, message: `“${o.subject || "(no subject)"}” is not sent yet: ${o.error || "The server could not be reached."} ${retryLabel(o)}.`,
          action: { label: "Outbox", run: () => setSchedOpen(true) } });
      }
      if (o.status !== "failed") { reported.current.delete(o.id); continue; } // (tried again: a new failure is said again)
      if (reported.current.has(o.id)) continue;
      reported.current.add(o.id);
      // (the toast's X only hides the toast; this deletes the message, so it asks first)
      toast({ kind: "error", ttl: 20000, message: `“${o.subject || "(no subject)"}” to ${o.to[0] ?? "?"} could not be sent: ${o.error || "It could not be sent."}`,
        action: { label: "Discard…", run: async () => { await discardUnsent(o, dialog, toast); live.current.checkOutbox(); } } });
    }
  }, [toast, dialog]);
  useEffect(() => { checkOutbox(); refreshFollowUps(); }, [checkOutbox]);

  // ---- live updates: the server pushes an event whenever a sync finished (IMAP IDLE, polling, actions) ----
  const sseTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const countTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const loadAll = useCallback(async () => {
    if (accounts.length < 2) { setAllFolders([]); return; }
    const lists = await Promise.all(accounts.map((a) => cload<Folder[]>(`/accounts/${a.id}/folders`).catch(() => [] as Folder[])));
    setAllFolders((prev) => { const next = lists.flat(); return sameFolders(prev, next) ? prev : next; });
  }, [accounts]);
  useEffect(() => { loadAll(); }, [loadAll]);
  const live = useRef({ accountId, folderId, loadFolders, checkOutbox, loadAll, accounts, toast });
  live.current = { accountId, folderId, loadFolders, checkOutbox, loadAll, accounts, toast };
  const reconnectEvents = useRef(() => {});
  const checkAlerts = useRef(() => {});
  const haveAccounts = accounts.length > 0;
  useEffect(() => { checkAlerts.current(); }, [haveAccounts]);
  useEffect(() => {
    let es: EventSource, retry: ReturnType<typeof setTimeout> | undefined, wasDown = false;
    // words the mail server wants you to read (an outage, a full mailbox, a password about to expire), in its own words:
    // each once (alerts.ts), whether it came live or before the window was listening
    const showAlert = (e: { accountId: string; text?: string }) => {
      const cur = live.current, account = cur.accounts.find((a) => a.id === e.accountId);
      if (!e.text || !account || !firstSeen(e.accountId, e.text)) return; // (accounts still loading: asked for again below)
      cur.toast({ kind: "info", ttl: 60000, message: `The mail server of ${account.name || account.email} says: ${e.text}` });
    };
    // coming back to the tab: a stream the browser gave up on is opened again now, not at the next 60-second retry
    reconnectEvents.current = () => { if (es?.readyState === EventSource.CLOSED) { clearTimeout(retry); connect(); } };
    checkAlerts.current = () => { if (live.current.accounts.length) api<{ accountId: string; text?: string }[]>("/alerts").then((list) => list.forEach(showAlert), () => {}); };
    const connect = () => {
      es = new EventSource("/api/events");
      es.onmessage = (m) => {
        const e = JSON.parse(m.data) as { type?: string; accountId: string; folderId?: string; text?: string };
        const cur = live.current;
        if (e.type === "alert") { showAlert(e); return; }
        if (e.type === "outbox") { cur.checkOutbox(); refreshFollowUps(); return; } // (reminders change with the outbox's event too)
        if (e.type === "sentCopy") { cur.toast(sentCopyNote(e as unknown as SentCopyEvent)); return; }
        if (e.type === "search") { window.dispatchEvent(new CustomEvent("ncmail:search-done", { detail: e })); return; } // the open results may grow
        // the smart folders' counts and the VIPs' (bursts coalesce)
        clearTimeout(countTimer.current); countTimer.current = setTimeout(() => { setMailTick((t) => t + 1); reloadVips().catch(() => {}); }, 500);
        if (acrossAccounts(cur.folderId)) { clearTimeout(sseTimer.current); sseTimer.current = setTimeout(() => { live.current.loadFolders(); live.current.loadAll(); }, 300); refreshSoon(); return; }
        if (e.accountId === cur.accountId) {
          clearTimeout(sseTimer.current); sseTimer.current = setTimeout(() => live.current.loadFolders(), 300); // counts / folder list (bursts coalesce)
          if (!e.folderId || e.folderId === cur.folderId) refreshSoon(); // the open list (bursts coalesce too)
        }
      };
      es.onerror = () => {
        wasDown = true; liveEvents.open = false; // (the open list polls meanwhile)
        // The browser gives up on a refused stream (for example 429: too many open windows); try again later ourselves.
        if (es.readyState === EventSource.CLOSED) { clearTimeout(retry); retry = setTimeout(connect, 60_000); }
      };
      es.onopen = () => { liveEvents.open = true; checkAlerts.current(); if (wasDown) { wasDown = false; live.current.loadFolders(); refreshSoon(); } };
    };
    connect();
    return () => { clearTimeout(retry); es.close(); liveEvents.open = false; };
  }, []);

  // ---- Coming back to a tab left alone ----
  // While the tab was hidden, connections to the mail server may have been dropped (by the server, a firewall, the laptop
  // sleeping). Instead of greeting the person with an error from then, check again quietly: reopen the live updates, sync
  // the account and the open folder, and only show a problem that is still there afterwards.
  const [rechecking, setRechecking] = useState(false);
  const recheck = useRef(async () => {});
  recheck.current = async () => {
    const { accountId: acct, folderId: fid } = live.current;
    if (!acct) return;
    setRechecking(true);
    try {
      reconnectEvents.current();
      await api(`/accounts/${acct}/sync`, { method: "POST" }).catch(() => {});
      if (fid && !acrossAccounts(fid)) {
        await api(`/folders/${fid}/sync`, { method: "POST" }).catch(() => {});
        const until = Date.now() + 20_000; // wait for that sync to finish (or give up waiting) before showing its outcome
        while (Date.now() < until) {
          await new Promise((r) => setTimeout(r, 500));
          const f = await api<Folder>(`/folders/${fid}`).catch(() => null);
          if (f && !f.syncing && !f.queued) break;
        }
      }
      await live.current.loadFolders();
      window.dispatchEvent(new Event("ncmail:refresh"));
    } finally { setRechecking(false); }
  };
  useEffect(() => {
    let hiddenAt = document.hidden ? Date.now() : 0;
    const onVisible = () => {
      if (document.hidden) { hiddenAt = Date.now(); return; }
      if (hiddenAt && Date.now() - hiddenAt >= 30_000) recheck.current();
      hiddenAt = 0;
    };
    const onOnline = () => recheck.current();
    const onAsk = () => recheck.current(); // "Try again" on a folder's warning
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", onOnline);
    window.addEventListener("ncmail:recheck", onAsk);
    return () => { document.removeEventListener("visibilitychange", onVisible); window.removeEventListener("online", onOnline); window.removeEventListener("ncmail:recheck", onAsk); };
  }, []);

  // Unread count in the tab title.
  const baseTitle = useRef(document.title);
  const inboxUnseen = folders.find((f) => f.specialUse === "\\Inbox")?.unseen ?? 0;
  useEffect(() => { document.title = (inboxUnseen > 0 ? `(${inboxUnseen}) ` : "") + baseTitle.current; }, [inboxUnseen]);

  const { labels, saved } = useLabels(accountId);
  const inboxes = allFolders.filter((f) => f.specialUse === "\\Inbox");
  const unifiedAccount = accountId ?? accounts[0]?.id ?? "", unifiedTotal = inboxes.reduce((n, f) => n + f.total, 0), unifiedUnseen = inboxes.reduce((n, f) => n + f.unseen, 0);
  // the same object while nothing in it changed, so the message list (memo) does not re-render for nothing
  const unifiedFolder = useMemo<Folder>(() => ({ id: "unified", accountId: unifiedAccount, path: "", delimiter: null, name: "All inboxes", specialUse: "\\Inbox", selectable: true, syncing: false, syncError: null,
    total: unifiedTotal, unseen: unifiedUnseen }), [unifiedAccount, unifiedTotal, unifiedUnseen]);
  const unifiedOn = folderId === "unified" && accounts.length > 1;
  useEffect(() => { if (folderId === "unified" && loaded && accounts.length < 2) setFolderId(folders.find((f) => f.specialUse === "\\Inbox")?.id ?? null); }, [folderId, accounts.length, loaded, folders]);
  // the VIP smart folder and the smart folders Starred and Unread: every account's mail, listed as All inboxes is
  const vips = useVips();
  const vipOn = folderId === VIP_FOLDER;
  const vipView = useMemo(() => vipFolder(unifiedAccount, vips), [unifiedAccount, vips?.total, vips?.unseen]);
  useEffect(() => { if (vipOn && loaded && vips && !vips.vips.length) setFolderId(folders.find((f) => f.specialUse === "\\Inbox")?.id ?? null); }, [vipOn, vips, loaded, folders]);
  const unseenAll = (accounts.length > 1 ? allFolders : folders).reduce((n, f) => n + f.unseen + f.total, 0);
  const smartCounts = useSmartCounts(`${unseenAll}:${mailTick}`);
  const smartFolder = useSmartFolder(folderId, unifiedAccount, smartCounts);
  const [smartStarred] = usePref("smartStarred");
  const [smartUnread] = usePref("smartUnread");
  useEffect(() => { // a smart folder switched off in Settings while it is open: back to the Inbox
    if ((folderId === "unified:starred" && !smartStarred) || (folderId === "unified:unread" && !smartUnread)) setFolderId(folders.find((f) => f.specialUse === "\\Inbox")?.id ?? null);
  }, [folderId, smartStarred, smartUnread, folders]);
  const folder = unifiedOn ? unifiedFolder : vipOn ? vipView : smartFolder ?? folders.find((f) => f.id === folderId);
  const account = accounts.find((a) => a.id === accountId);

  // "Find messages from this sender" and similar ask the search box to run a query
  useEffect(() => { const h = (e: Event) => { runSearch(String((e as CustomEvent).detail ?? "")); setView("mail"); }; window.addEventListener("ncmail:search", h); return () => window.removeEventListener("ncmail:search", h); }, [runSearch]);
  // a settings page asked for from elsewhere (the list's View menu: "More in Settings…")
  useEffect(() => { const h = (e: Event) => { setSettingsPage((e as CustomEvent<SettingsPage>).detail); setView("settings"); }; window.addEventListener("ncmail:open-settings", h); return () => window.removeEventListener("ncmail:open-settings", h); }, []);
  const openFolder = useCallback((id: string) => { setFolderId(id); setView("mail"); runSearch(""); setNavOpen(false); }, [runSearch]);
  const openCompose = useCallback((i: ComposeInit) => setCompose(i), []);
  /** Opens a message by its id here (in its own folder and account), as a link from Nextcloud does. */
  const openMessage = useCallback(async (id: string) => {
    const m = await api<any>(`/messages/${encodeURIComponent(id)}`).catch(() => null);
    if (!m) { toast({ kind: "error", message: "That message could not be found." }); return; }
    wantFolder.current = String(m.folderId);
    setAccountId(m.accountId); setFolderId(String(m.folderId)); setView("mail"); setFocus(m); runSearch("");
  }, [toast, runSearch]);
  const openAccountSettings = useCallback(() => { const id = live.current.accountId; if (id) setSettingsPage({ kind: "account", id, tab: "account" }); setView("settings"); }, []);
  // a message read or marked unread here: the folder's count changes at once (the server's next event confirms it)
  const adjustUnseen = useCallback((id: string, delta: number) => {
    const fix = (list: Folder[]) => (list.some((f) => f.id === id) ? list.map((f) => (f.id === id ? { ...f, unseen: Math.max(0, f.unseen + delta) } : f)) : list);
    setFolders(fix); setAllFolders(fix);
  }, []);
  const clearFocus = useCallback(() => setFocus(null), []);
  // a saved search goes at once, with Undo (it is made again under the same name); a failure is said, not swallowed
  const deleteSaved = async (s: Saved) => {
    const acct = accountId; if (!acct) return;
    try { await api(`/accounts/${acct}/saved-searches/${s.id}`, { method: "DELETE" }); }
    catch (e: any) { toast({ kind: "error", message: `“${s.name}” was not deleted: ${e.message}` }); return; }
    await refreshLabels(acct);
    toast({ message: `Deleted saved search “${s.name}”`, action: { label: "Undo", run: async () => {
      try { await api(`/accounts/${acct}/saved-searches`, { method: "POST", body: JSON.stringify({ name: s.name, query: s.query }) }); await refreshLabels(acct); }
      catch (e: any) { toast({ kind: "error", message: `“${s.name}” could not be restored: ${e.message}` }); }
    } } });
  };
  const clearSearch = useCallback(() => runSearch(""), [runSearch]);
  const search = useMemo(() => (q ? { q, scope, text: textMode, onScope: setScope, onText: setTextMode, onClear: clearSearch } : undefined), [q, scope, textMode, clearSearch]);

  // ---- sent: with "undo send" the message waits in the outbox for a few seconds ----
  const onSent = (s: SentInfo) => {
    loadFolders();
    if (s.outboxId || s.partly) checkOutbox();
    sentToast(toast, s, setCompose);
  };
  // the composer in a window of its own: sent from there, Undo is here (and opens the message here again)
  // a message window archived, moved or deleted its message (and closed): said here, with Undo
  const onWindowDone = (message: string, token: string | null) => {
    const undo = token ? async () => {
      try { await undoMove(token); clearLastUndo(); loadFolders(); refreshSoon(); }
      catch (e: any) { toast({ kind: "error", message: e.message }); }
    } : undefined;
    toast({ message, action: undo && { label: "Undo", run: () => { undo(); } } });
    if (undo) setLastUndo(() => { undo(); });
  };
  useComposeWindows(onSent, () => { loadFolders(); refreshSoon(); }, onWindowDone);

  // ---- keyboard shortcuts that work everywhere (list and message ones live in MailView / Reader) ----
  // leaving Settings with unsaved edits asks first (Esc, the backdrop, the close button)
  const closeSettings = useCallback(async () => { if (await confirmDiscard(dialog)) setView("mail"); }, [dialog]);
  useEffect(() => {
    if (view !== "settings") return;
    const h = (e: KeyboardEvent) => { if (e.key === "Escape" && !e.defaultPrevented) closeSettings(); };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [view, closeSettings]);
  // the one key handler (commands.ts), and what can be asked for anywhere: by a key or in the command palette
  useEffect(() => installKeys(), []);
  const [palette, setPalette] = useState(false);
  const goSpecial = (su: string) => { const f = live.current.accountId ? folderBySpecial(su) : undefined; return { ok: !!f, run: () => { if (f) openFolder(f.id); } }; };
  useActions("app", () => ({
    palette: { ok: true, run: () => setPalette((p) => !p) },
    help: { ok: true, run: () => setHelp(true) },
    // (a key does what it does without Mail when there is nothing to undo)
    undo: { ok: true, run: () => runLastUndo() },
    // (not without a mail account: "New message" is disabled then too)
    compose: { ok: accountsRef.current.length > 0, run: () => setCompose({ accountId: live.current.accountId ?? undefined }) },
    search: { ok: accountsRef.current.length > 0, run: () => { setView("mail"); document.querySelector<HTMLInputElement>(".header .search input")?.focus(); } },
    goInbox: goSpecial("\\Inbox"), goSent: goSpecial("\\Sent"), goDrafts: goSpecial("\\Drafts"), goArchive: goSpecial("\\Archive"), goTrash: goSpecial("\\Trash"), goJunk: goSpecial("\\Junk"),
    goSettings: { ok: true, run: () => setView("settings") },
    readingPane: { ok: true, label: getPref("readingPane") === "off" ? "Show the reading pane" : "Hide the reading pane",
      run: () => setPref("readingPane", getPref("readingPane") === "off" ? "right" : "off") },
  }));
  // the command palette's folders (every account's), and what picking one of its places does
  const paletteFolders = useMemo<PaletteFolder[]>(() => {
    const list = accounts.length > 1 && allFolders.length ? allFolders : folders;
    const name = (id: string) => { const a = accounts.find((x) => x.id === id); return accounts.length > 1 ? a?.name || a?.email : undefined; };
    return sortFolders(list.filter((f) => f.selectable)).map((f) => ({ id: f.id, accountId: f.accountId, path: folderPath(f), account: name(f.accountId), icon: folderIcon(f.specialUse) }));
  }, [accounts, allFolders, folders]);
  const closePalette = useCallback(() => setPalette(false), []);
  const paletteFolder = useCallback((f: PaletteFolder) => {
    if (f.accountId === live.current.accountId) openFolder(f.id);
    else { wantFolder.current = f.id; setAccountId(f.accountId); setView("mail"); runSearch(""); }
  }, [openFolder, runSearch]);
  const paletteSearch = useCallback((query: string) => { setScope("all"); runSearch(query); setView("mail"); }, [runSearch]);
  const paletteWrite = useCallback((name: string, email: string) => {
    if (!accountsRef.current.length) { toast({ kind: "error", message: "Add a mail account first." }); return; }
    setCompose({ to: fmtAddr({ name, address: email }), accountId: live.current.accountId ?? undefined });
  }, [toast]);
  const foldersRef = useRef(folders); foldersRef.current = folders;
  const accountsRef = useRef(accounts); accountsRef.current = accounts;
  const folderBySpecial = (su: string) => foldersRef.current.find((f) => f.specialUse === su);

  return (
    <div className={`app${window.self !== window.top ? " embedded" : ""}`}>
      {/* first in the tab order, shown when focused: past the search tips and the folders, straight to the list */}
      <button type="button" className="skip-link" onClick={() => {
        const list = document.querySelector<HTMLElement>('[aria-label="Messages"]');
        (list?.querySelector<HTMLElement>("button.msg.active") ?? list?.querySelector<HTMLElement>("button.msg"))?.focus();
      }}>Skip to messages</button>
      <header className="header">
        <IconButton icon="menu" label="Menu" className="menu-btn" onClick={() => setNavOpen((o) => !o)} />
        <Brand name="Mail" />
        {accounts.length > 0 && <SearchBox ref={searchBox} onQuery={setQ} onEdit={toMail} />}
        {/* the list puts its Refresh here, after the search */}
        <div className="view-tools" ref={setViewTools} style={{ display: "contents" }} />
        <div className="header-actions">
          <IconButton icon="help" label="Keyboard shortcuts" hint={hint("help")} onClick={() => setHelp(true)} size={17} />
        </div>
      </header>
      <div className={`layout${navOpen ? " nav-open" : ""}`}>
        <nav className="nav" aria-label="Folders">
          <button className="btn primary new" data-compose disabled={!accounts.length} onClick={() => { setCompose({ accountId: accountId ?? undefined }); setNavOpen(false); }}>
            <Icon name="compose" size={16} /> New message
          </button>
          {(accounts.length > 1 || scheduled.length > 0 || followUps.length > 0 || smartStarred || smartUnread || !!vips?.vips.length) && (
            <div className="nav-views" aria-label="Across all accounts">
              {accounts.length > 1 && <button className={`nav-item${unifiedOn ? " active" : ""}`} onClick={() => openFolder("unified")}><Icon name="inbox" size={16} /><span className="nav-name">All inboxes</span>{unifiedFolder.unseen > 0 && <span className="nav-count">{unifiedFolder.unseen.toLocaleString()}</span>}</button>}
              {scheduled.length > 0 && <button className="nav-item" onClick={() => { setSchedOpen(true); setNavOpen(false); }}><Icon name={scheduled.some(needsLook) ? "alert" : "clock"} size={16} /><span className="nav-name">{scheduled.some(needsLook) ? "Outbox" : "Scheduled"}</span><span className="nav-count">{scheduled.length}</span></button>}
              {followUps.length > 0 && <button className="nav-item" title="Sent messages that come back to your Inbox if nobody replies" onClick={() => { setWaitingOpen(true); setNavOpen(false); }}><Icon name="bell" size={16} /><span className="nav-name">Waiting for reply</span><span className="nav-count">{followUps.length.toLocaleString()}</span></button>}
              <SmartFolders activeId={folderId} counts={smartCounts} onOpen={openFolder} />
            </div>
          )}
          {accounts.length > 1 && (
            <select aria-label="Account" value={accountId ?? ""} onChange={(e) => { setAccountId(e.target.value); setView("mail"); }}>
              {accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
            </select>
          )}
          <div className="nav-scroll">
            {accountId && <FolderTree folders={folders} accountId={accountId} activeId={folderId} onSelect={openFolder} onMoved={loadFolders} canShare={accounts.find((x) => x.id === accountId)?.supportsAcl}
              heading={account ? account.name || account.email : undefined} headingTitle={account?.email} onAccountSettings={openAccountSettings} />}
            {labels.length > 0 && <div className="nav-heading">Labels</div>}
            {labels.map((l) => <button key={l.slug} className={`nav-item${q === `label:${l.slug}` ? " active" : ""}`} aria-current={q === `label:${l.slug}` ? "true" : undefined} onContextMenu={(e) => ctxMenu(e, [{ label: "Show messages", icon: "search", onClick: () => { runSearch(`label:${l.slug}`); setView("mail"); } }, { label: "Edit labels…", icon: "tag", onClick: () => { setSettingsPage({ kind: "account", id: accountId!, tab: "labels" }); setView("settings"); } }])} onClick={() => { runSearch(`label:${l.slug}`); setView("mail"); setNavOpen(false); }}><span className="dot" style={{ background: l.color }} /><span className="nav-name">{l.name}</span></button>)}
            {saved.length > 0 && <div className="nav-heading">Saved searches</div>}
            {saved.map((s) => (
              <div key={s.id} className="nav-row" onContextMenu={(e) => ctxMenu(e, [{ label: "Run this search", icon: "search", onClick: () => { runSearch(s.query); setView("mail"); } }, { label: "Delete saved search", icon: "trash", danger: true, onClick: () => deleteSaved(s) }])}>
                <button className={`nav-item${q === s.query.trim() ? " active" : ""}`} aria-current={q === s.query.trim() ? "true" : undefined} onClick={() => { runSearch(s.query); setView("mail"); setNavOpen(false); }}><Icon name="search" size={16} /><span className="nav-name">{s.name}</span></button>
                <button className="nav-x" aria-label={`Delete saved search ${s.name}`} title="Delete saved search" onClick={() => deleteSaved(s)}><Icon name="x" size={13} /></button>
              </div>
            ))}
          </div>
          <div className="nav-footer">
            <button className="nav-item" data-settings onClick={() => {
              setView("settings"); setNavOpen(false);
              // open on the account being used, so "its settings" is one click away
              if (settingsPage.kind === "reading" && accountId) setSettingsPage({ kind: "account", id: accountId, tab: "account" });
            }}><Icon name="settings" size={16} /><span className="nav-name">Account &amp; settings</span></button>
          </div>
        </nav>
        <Resizer cssVar="--nav-w" storageKey="ncmail.w.nav" min={200} max={440} label="Resize folder column" />
        <div className="scrim" onClick={() => setNavOpen(false)} />
        {loaded && accounts.length === 0 ? (
          // setup was closed before an account was added: say so, rather than a list that never loads
          <main className="content"><div className="content-inner no-account">
            <EmptyState icon="mail" title="No mail account yet" text="Add your mail account to read and send mail here. Calendars and contacts can be connected on their own, under Calendars and contacts."
              action={<button className="btn primary" onClick={() => { setSettingsPage({ kind: "add" }); setView("settings"); }}>Add account</button>} />
          </div></main>
        ) : !folder ? (
          <main className="content"><div className="content-inner"><Skeleton label={loaded ? "Loading folders" : "Loading"} lines={4} /></div></main>
        ) : (
          <MailView key={folder.id} rechecking={rechecking} focus={focus} onFocused={clearFocus} folder={folder} folders={(unifiedOn || ((vipOn || smartFolder) && accounts.length > 1)) ? allFolders : folders} accounts={accounts} onFolderUpdate={loadFolders} onUnseen={adjustUnseen} onCompose={openCompose} search={search} tools={viewTools} />
        )}
      </div>
      {view === "settings" && (
        <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && closeSettings()}>
          <div className="modal settings-modal" role="dialog" aria-label="Settings">
            <IconButton icon="x" label="Close settings" hint="Esc" size={18} className="settings-close" onClick={closeSettings} />
            <Suspense fallback={<div className="settings"><p className="hint" style={{ padding: 24 }}>Loading…</p></div>}>
              <Settings accounts={accounts} page={settingsPage} onPage={setSettingsPage} onChanged={loadAccounts}
                onAdded={(a) => { setAccountId(a.id); setView("mail"); loadAccounts(); }}
                onRemoved={() => { setSettingsPage({ kind: "reading" }); loadAccounts(); }} />
            </Suspense>
          </div>
        </div>
      )}
      {compose && <Suspense fallback={null}><Compose accounts={accounts} init={compose} undoSeconds={undoSend} onSent={onSent} onClose={() => setCompose(null)} onChanged={loadFolders} popOut={canPopOut} /></Suspense>}
      {schedOpen && <Scheduled items={scheduled} onChange={checkOutbox} onClose={() => setSchedOpen(false)} />}
      {waitingOpen && <WaitingReply items={followUps} onOpen={(f: FollowUp) => f.messageId && openMessage(f.messageId)} onClose={() => setWaitingOpen(false)} />}
      {help && <Help onClose={() => setHelp(false)} />}
      {palette && <Palette onClose={closePalette} folders={paletteFolders} labels={labels} saved={saved} accountId={accountId}
        onFolder={paletteFolder} onSearch={paletteSearch} onWrite={paletteWrite} />}
    </div>
  );
}
