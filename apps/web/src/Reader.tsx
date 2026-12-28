import { Fragment, memo, useEffect, useMemo, useRef, useState } from "react";
import type { AccountSummary } from "@ncmail/shared";
import { load as cload, peek, patchCached } from "./cache.ts";
import { replyInit, forwardInit, forwardAsAttachmentInit, replyToListInit, senderFor } from "./replies.ts";
import { allowImagesFrom, imagesAllowedFor, useReaderPrefs } from "./readerPrefs.ts";
import { useIntegrations, type ToKind } from "./integrations.ts";
import { api, can, folderPath, sortFolders, escapeHtml, fmtAddr, fmtSize, shownAddr, stripSubject, textToHtml, type BulkAction, type Folder, type MessageFull, type MessageItem } from "./api.ts";
import { Avatar } from "./ThreadBits.tsx";
import { inThreadOrder, peopleInWords, threadPeople, threadTitle } from "./threadHeader.ts";
import { Icon, type IconName } from "./icons.tsx";
import { IconButton, Menu, Skeleton, useDialog, useMedia, useToast, type MenuItem } from "./ui.tsx";
import { SecurityBanner } from "./SecurityBanner.tsx";
import { InviteBanner } from "./InviteBanner.tsx";
import { PhishingBanner } from "./PhishingBanner.tsx";
import { analyzeLinks, type LinkIssue, type LinkNote } from "./linkCheck.ts";
import { isolated } from "./bidi.ts";
import { isKnownContact, setKnownContact, useNc } from "./nc.ts";
import { messageInTalk, openTalk } from "./talk.ts";
import { askPeople, personNow } from "./people.ts";
import { WithStatus } from "./PersonStatus.tsx";
import { useContextMenu } from "./ContextMenu.tsx";
import { timeMenu, whenLabel } from "./schedule.tsx";
import { cancelReminder, followUpMenu, followUpOf, remindMe, useFollowUps } from "./followUps.ts";
import { isVip, useVips, vipMenuItem } from "./vips.tsx";
import { labelChipStyle, refreshLabels, useLabels } from "./labels.ts";
import { noLabelsYet, settingsPath } from "./wording.ts";
import { canPreview, mailCsp, printMessage } from "./mailDoc.ts";
import { recolor, themedCss, useLook, type Look } from "./messageLook.ts";
import { AttachmentPreview, MakeFilter, NcFilePicker, PickTime, SourceModal, ToNextcloud } from "./modals.tsx";
import type { ComposeInit } from "./Compose.tsx";
import { fmtDateTime } from "./format.ts";
import { usePref } from "./prefs.ts";
import { useHints } from "./commands.ts";
import { withHint } from "./shortcuts.ts";
import { openMessageWindow } from "./popout.ts";

/** This page is one message in a window of its own (MessageWindow.tsx): no "Open in new window" there. */
const soloMessage = new URLSearchParams(location.search).has("message");

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));

/** The message body lives in a sandboxed iframe (no scripts) with a CSP that blocks remote loads until allowed. With a look
 *  it is shown in the theme's colours (messageLook.ts), without one as it was written, on white. */
function srcDoc(m: MessageFull, allowImages: boolean, html: string | null, look: Look | null) {
  const csp = mailCsp(allowImages);
  const body = html ?? `<pre style="white-space:pre-wrap;font:inherit;margin:0">${esc(m.text)}</pre>`;
  return `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><base target="_blank">
<style>html{color-scheme:light;background:#fff;color:#222;overflow-y:hidden;overflow-x:auto}body{font:14px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif;margin:16px 24px;overflow-wrap:anywhere}img{max-width:100%;height:auto}blockquote{margin:0 0 0 .4em;padding-left:1em;border-left:3px solid #ddd;color:#555}a[data-ncmail-warn]{outline:2px solid #dc2626;outline-offset:2px;border-radius:2px;cursor:not-allowed}a[data-ncmail-warn]::after{content:" [" attr(data-ncmail-link) "]";color:#dc2626;font-weight:600}${look ? themedCss(look) : ""}</style>${body}`;
}

/** Iframe that grows to its content. Same-origin is safe here: scripts are disabled by the sandbox and the CSP. */
function AutoFrame({ doc, recolorWith, sheet, onCannotRecolor }: { doc: string; recolorWith?: Look; sheet?: boolean; onCannotRecolor?: () => void }) {
  const ref = useRef<HTMLIFrameElement>(null);
  const ro = useRef<ResizeObserver | null>(null);
  useEffect(() => () => ro.current?.disconnect(), []);
  const recent = useRef<{ h: number; at: number }[]>([]);
  const fit = () => {
    const el = ref.current, d = el?.contentDocument, w = el?.contentWindow;
    if (!el || !d || !w || !d.body) return;
    // The frame grows to the message and never scrolls by itself (html has overflow-y: hidden): a scrollbar of its own would
    // narrow the text, which then wraps taller, the frame grows, the scrollbar goes, the text wraps shorter... and the body
    // jumps up and down. The height counts what sticks out of the <html> box too (body.scrollHeight), plus room for a
    // horizontal scrollbar when the message is wider than the frame. (documentElement.scrollHeight would never go below the
    // frame's current height, so it cannot be used to shrink.)
    // A message wider than the frame (a newsletter made 640 px wide, say) is shrunk to fit, as mail apps do, down to 60%;
    // wider than that, it scrolls sideways. Measured at its own size, so the scale doesn't feed on itself.
    const zoom = parseFloat(d.body.style.zoom || "1");
    const natural = d.documentElement.scrollWidth / zoom, room = d.documentElement.clientWidth;
    const z = natural > room + 1 ? Math.max(0.6, Math.floor((room / natural) * 100) / 100) : 1;
    if (z !== zoom) d.body.style.zoom = z === 1 ? "" : String(z);
    const bs = w.getComputedStyle(d.body);
    const body = z === 1 ? d.body.scrollHeight + parseFloat(bs.marginTop) + parseFloat(bs.marginBottom)
      : d.body.getBoundingClientRect().height + (parseFloat(bs.marginTop) + parseFloat(bs.marginBottom)) * z;
    const content = Math.max(d.documentElement.getBoundingClientRect().height, body);
    const hScrollbar = Math.max(0, w.innerHeight - d.documentElement.clientHeight);
    let h = Math.max(40, Math.ceil(content + hScrollbar));
    // Should anything still flip between two heights, settle on the larger one instead of jumping.
    const now = Date.now();
    const r = recent.current.filter((x) => now - x.at < 1000);
    if (r.length >= 2 && r[r.length - 2]!.h === h && r[r.length - 1]!.h !== h) h = Math.max(h, r[r.length - 1]!.h);
    recent.current = [...r, { h, at: now }].slice(-6);
    if (el.style.height !== `${h}px`) el.style.height = `${h}px`;
  };
  return (
    <iframe ref={ref} title="Message" className={`reader-frame${sheet ? " sheet" : ""}`} srcDoc={doc}
      sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"
      onLoad={() => {
        const d = ref.current?.contentDocument;
        // a dark theme: the message's own colours, made for white paper, are turned around (or it is shown as written)
        if (d && recolorWith?.dark && !recolor(d, recolorWith)) onCannotRecolor?.();
        fit();
        ro.current?.disconnect();
        if (d && "ResizeObserver" in window) { ro.current = new ResizeObserver(fit); ro.current.observe(d.documentElement); }
        // keyboard shortcuts keep working while the message body has focus
        // the app's shortcuts work from inside the message too. ⌘/Ctrl/Alt keys only when they are a shortcut (⌘K, ⌘O): the
        // others stay the browser's (⌘C copies, ⌘A selects the text), as Mail does not take them
        d?.addEventListener("keydown", (e) => {
          const mod = e.metaKey || e.ctrlKey || e.altKey;
          const ev = new KeyboardEvent("keydown", { key: e.key, shiftKey: e.shiftKey, metaKey: e.metaKey, ctrlKey: e.ctrlKey, altKey: e.altKey, bubbles: true, cancelable: mod });
          window.dispatchEvent(ev);
          if (mod && ev.defaultPrevented) e.preventDefault();
        });
      }} />
  );
}

type Patch = { seen?: boolean; flagged?: boolean; labels?: string[] };
interface Common {
  folders: Folder[]; accounts: AccountSummary[];
  onChanged: (id: string, patch: Patch) => void;
  /** A message in this folder was read (-1) or marked unread (+1) here: its unread count changes at once. */
  onUnseen?: (folderId: string, delta: number) => void;
  onRemoved: (id: string) => void;
  onCompose: (init: ComposeInit) => void;
  /** Move / copy / delete / spam by message id, with the list's undo toast. */
  act: (action: BulkAction, ids: string[], target?: Folder, extra?: Record<string, unknown>) => Promise<void>;
  onBack: () => void;
  /** The open conversation is muted; muting or unmuting it (with the list's undo toast). */
  muted?: boolean; mayMute?: boolean;
  onMute?: (muted: boolean) => Promise<void>;
}

const fullDate = (iso: string) => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? "Invalid Date" : fmtDateTime(d); };

/** One message: collapsed summary row, or expanded with toolbar, body and attachments. */
function MessageView({ item, folder, expanded, onToggle, standalone, inThread, primary, ...c }: Common & {
  item: MessageItem; folder: Folder; expanded: boolean; onToggle?: () => void; standalone?: boolean; inThread?: boolean; primary?: boolean;
}) {
  const toast = useToast();
  const dialog = useDialog();
  const hint = useHints();
  const [unsubscribed, setUnsubscribed] = useState(false);
  const [toNc, setToNc] = useState<ToKind | null>(null);
  const [m, setM] = useState<MessageFull | null>(null);
  const [err, setErr] = useState("");
  const [allowImages, setAllowImages] = useState(false);
  const [seen, setSeen] = useState(item.seen);
  const [details, setDetails] = useState(false);
  const nc = useNc();
  // other Nextcloud apps (Tasks, Calendar, Talk), offered only when the Nextcloud has them
  const integrations = useIntegrations(nc.connected);
  const ctxMenu = useContextMenu();
  const [showSource, setShowSource] = useState(false);
  const { labels: allLabels } = useLabels(folder.accountId);
  const [pickSnooze, setPickSnooze] = useState(false);
  const [pickRemind, setPickRemind] = useState(false);
  const [makeFilter, setMakeFilter] = useState(false);
  const vips = useVips();
  const followUps = useFollowUps();
  const [preview, setPreview] = useState<number | null>(null);
  const [savePick, setSavePick] = useState<null | { idx: string; label: string }>(null);
  const toolbar = useRef<HTMLDivElement>(null);
  const [known, setKnown] = useState<boolean | null>(null);
  const prefs = useReaderPrefs();
  const [receiptDone, setReceiptDone] = useState(false);
  useEffect(() => { setUnsubscribed(false); setReceiptDone(false); }, [m?.id]);
  useEffect(() => { setKnown(null); if (expanded && m?.fromAddr && nc.connected) isKnownContact(m.fromAddr).then(setKnown).catch(() => {}); }, [expanded, m?.id, nc.connected]);
  // who in the header has an account on the user's Nextcloud, so their menus can offer Message in Talk at once
  const talk = !!integrations?.talk && nc.connected && nc.valid !== false;
  useEffect(() => { if (expanded && m && talk) askPeople([m.fromAddr, ...m.to.map((a) => a.address), ...m.cc.map((a) => a.address)]); }, [expanded, m?.id, talk]);
  useEffect(() => setSeen(item.seen), [item.seen]);

  useEffect(() => {
    if (!expanded) return;
    let live = true;
    // A message seen or hovered before is already cached (its content never changes), so it opens with no wait.
    const path = `/messages/${item.id}`;
    const cached = peek<MessageFull>(path);
    setM(cached ?? null); setErr(""); setAllowImages(false);
    (cached ? Promise.resolve(cached) : cload<MessageFull>(path)).then((x) => {
      if (!live) return;
      setM(x);
      if (!x.seen && can(folder, "s")) api(`/messages/${x.id}`, { method: "PATCH", body: JSON.stringify({ seen: true }) })
        .then(() => { setSeen(true); setM((v) => (v && v.id === x.id ? { ...v, seen: true } : v)); c.onChanged(x.id, { seen: true }); c.onUnseen?.(folder.id, -1); patchCached<MessageFull>(path, (v) => ({ ...v, seen: true })); }).catch(() => {});
    }).catch((e) => live && setErr(e.message));
    return () => { live = false; };
  }, [item.id, expanded]);

  const linkCheck = useMemo(() => (m?.html ? analyzeLinks(m.html) : { html: null as string | null, issues: [] as LinkIssue[], notes: [] as LinkNote[] }), [m?.html]);
  // images load when allowed for this message, or for its sender when the message can be trusted with that (see imagesTrustable)
  const autoImages = !!m?.imagesTrustable && imagesAllowedFor(prefs.imageSenders, m.fromAddr);
  const showImages = (allowImages || autoImages) && !m?.remoteBlocked;
  // messages follow the theme; in a dark theme an HTML message can be shown as written instead (or is, when its colours
  // cannot be turned around well), on a white sheet
  const look = useLook();
  // phones: the toolbar keeps to one row; marking, starring, snoozing and reporting spam move into More
  const phone = useMedia("(max-width: 560px)");
  // and so does a narrow reading pane in a wide window: by the toolbar's own width, Reply and Move to drop their words
  // first (tight), then the rest moves into More as on a phone (narrow)
  const [barWidth, setBarWidth] = useState(Infinity);
  // the toolbar comes and goes with the message's state: watched whenever it is another element than before
  const watcher = useRef<{ el: Element | null; ro: ResizeObserver | null }>({ el: null, ro: null });
  useEffect(() => {
    const w = watcher.current, el = toolbar.current;
    if (el === w.el || typeof ResizeObserver === "undefined") return;
    w.ro?.disconnect();
    w.el = el;
    w.ro = el ? new ResizeObserver(([e]) => setBarWidth(e!.contentRect.width)) : null;
    if (el) w.ro!.observe(el);
  });
  useEffect(() => () => watcher.current.ro?.disconnect(), []);
  const narrow = phone || barWidth < 480;
  const tight = narrow || barWidth < 690;
  const [original, setOriginal] = useState(false);
  const [asWritten, setAsWritten] = useState(false);
  useEffect(() => { setOriginal(false); setAsWritten(false); }, [item.id]);
  const themed = !(look.dark && m?.html && (original || asWritten));
  const doc = useMemo(() => (m ? srcDoc(m, showImages, linkCheck.html, themed ? look : null) : ""), [m, showImages, linkCheck, themed, look]);
  // (sorted once per folder list, not on every render; above the early returns below, as hooks must be)
  const sameAcct = useMemo(() => (expanded ? sortFolders(c.folders.filter((f) => f.selectable && f.accountId === folder.accountId)) : []), [expanded, c.folders, folder.accountId]);

  // keyboard shortcuts r / a / l / f act on the message you are reading
  // (and u / Shift I / s mark and star it here, so this toolbar shows the change)
  const compose = useRef<Record<string, () => void>>({});
  useEffect(() => {
    if (!primary) return;
    const h = (e: Event) => {
      const name = (e as CustomEvent<string>).detail;
      compose.current[name]?.();
    };
    window.addEventListener("ncmail:cmd", h);
    return () => window.removeEventListener("ncmail:cmd", h);
  }, [primary]);

  if (!expanded) {
    return (
      <button className={`thread-card collapsed${inThread ? " in-thread" : ""}${seen ? "" : " unseen"}`} onClick={onToggle}>
        {inThread && <span className="gutter"><Avatar name={item.fromName} address={item.fromAddr} small /></span>}
        <span className="card-main collapsed-main">
          <span className="msg-from"><bdi>{item.fromName || item.fromAddr}</bdi></span>
          <span className="hint collapsed-date">{item.hasAttachments && <Icon name="paperclip" size={13} />}{fullDate(item.date)}</span>
        </span>
      </button>
    );
  }
  if (err) return <div className="note error" style={{ margin: 12 }}>{err}</div>;
  if (!m) return <div className="reader-loading"><Skeleton label="Loading the message" lines={4} /></div>;

  // Optimistic: the button reacts at once; if the server refuses, it goes back.
  const patch = async (p: Patch) => {
    const before = m;
    const delta = p.seen === undefined || p.seen === m.seen ? 0 : p.seen ? -1 : 1;
    setM({ ...m, ...p }); if (p.seen !== undefined) setSeen(p.seen); c.onChanged(m.id, p);
    if (delta) c.onUnseen?.(folder.id, delta);
    patchCached<MessageFull>(`/messages/${m.id}`, (v) => ({ ...v, ...p }));
    try { await api(`/messages/${m.id}`, { method: "PATCH", body: JSON.stringify(p) }); }
    catch (e: any) {
      setM(before); setSeen(before.seen); c.onChanged(m.id, { seen: before.seen, flagged: before.flagged });
      if (delta) c.onUnseen?.(folder.id, -delta);
      patchCached<MessageFull>(`/messages/${m.id}`, () => before);
      toast({ message: `Could not update the message: ${e.message}`, kind: "error" });
    }
  };
  const saveToNc = async (folderPath: string) => {
    const pick = savePick!; setSavePick(null);
    try { const r = await api<{ saved: string[] }>(`/messages/${m.id}/attachments/${pick.idx}/save-to-nextcloud`, { method: "POST", body: JSON.stringify({ folder: folderPath }) }); toast({ kind: "success", message: `Saved to Nextcloud: ${r.saved.join(", ")}` }); }
    catch (e: any) { toast({ kind: "error", message: e.message }); }
  };
  const addContact = async () => {
    try { await api("/nextcloud/contacts", { method: "POST", body: JSON.stringify({ name: m.fromName, email: m.fromAddr }) }); setKnown(true); setKnownContact(m.fromAddr); toast({ kind: "success", message: `Added ${m.fromName || m.fromAddr} to your Nextcloud contacts` }); }
    catch (e: any) { toast({ kind: "error", message: e.message }); }
  };
  const isDraft = folder.specialUse === "\\Drafts";
  /** The right-click menu of a person in the header: the sender, or someone it went to. */
  const personMenu = (p: { name: string; address: string }, sender = false): MenuItem[] => {
    const who = isolated(p.name || p.address);
    const copy = (text: string) => { navigator.clipboard.writeText(text); toast({ message: `Copied ${text}` }); };
    const find = (q: string) => window.dispatchEvent(new CustomEvent("ncmail:search", { detail: q }));
    return [
      { label: `Write to ${who}`, icon: "compose", onClick: () => c.onCompose({ accountId: folder.accountId, to: fmtAddr(p) }) },
      ...(sender && !isDraft ? [{ label: "Reply", icon: "reply" as const, hint: hint("reply"), onClick: () => reply(false) }] : []),
      ...(talk && personNow(p.address) ? [{ label: `Message ${who} in Talk`, icon: "chat" as const, onClick: () => messageInTalk(p.address, toast) }] : []),
      { divider: true, label: "" },
      { label: "Copy email address", icon: "copy", onClick: () => copy(p.address) },
      ...(p.name ? [{ label: "Copy name and address", icon: "copy" as const, onClick: () => copy(fmtAddr(p)) }] : []),
      { divider: true, label: "" },
      { label: `Find messages from ${who}`, icon: "search", onClick: () => find(`from:${p.address}`) },
      { label: `Find messages to ${who}`, icon: "search", onClick: () => find(`to:${p.address}`) },
      ...(sender && nc.connected && known === false ? [{ label: "Add to contacts", icon: "user" as const, onClick: addContact }] : []),
      vipMenuItem(vips, p, (message, error) => toast({ message, kind: error ? "error" : "success" })),
    ];
  };
  const people = (list: { name: string; address: string }[]) => list.map((a, i) => <Fragment key={i}>{i > 0 && ", "}<span className="person" onContextMenu={(e) => ctxMenu(e, personMenu(a))}>{shownAddr(a)}</span></Fragment>);
  // in a folder someone shared with you, only what the server allows
  const mayRemove = can(folder, "te"), mayFlag = can(folder, "w"), maySeen = can(folder, "s");
  const archive = sameAcct.find((f) => f.specialUse === "\\Archive");
  const junk = sameAcct.find((f) => f.specialUse === "\\Junk");
  const inJunk = folder.specialUse === "\\Junk";
  const inTrash = folder.specialUse === "\\Trash";
  const run = async (action: BulkAction, target?: Folder) => { try { await c.act(action, [m.id], target); c.onRemoved(m.id); } catch { /* toast already shown */ } };
  // in Trash, deleting is for good: asked the same way as everywhere else
  const del = async () => {
    if (inTrash && !(await dialog.confirm({ title: "Delete this message forever?", message: "This cannot be undone.", confirmLabel: "Delete forever", danger: true }))) return;
    run("delete");
  };
  const snoozeItems = timeMenu((d) => snooze(d), () => setPickSnooze(true));
  /** Snooze from the phone's More menu: the same choices as the toolbar's, opened under the toolbar. */
  const snoozeMenu = () => { const r = toolbar.current?.getBoundingClientRect(); ctxMenu({ clientX: (r?.right ?? 0) - 220, clientY: r?.bottom ?? 0, preventDefault() {} }, snoozeItems); };
  const toggleSeen = () => patch({ seen: !seen });
  const readItem = seen ? { label: "Mark as unread", icon: "mail" as const, hint: hint("unread") } : { label: "Mark as read", icon: "mailOpen" as const, hint: hint("read") };
  const snooze = async (d: Date) => { try { await c.act("snooze", [m.id], undefined, { until: d.toISOString() }); c.onRemoved(m.id); } catch { /* toast already shown */ } };
  const toggleLabel = async (slug: string) => {
    const has = (m.labels ?? []).includes(slug);
    try { await c.act(has ? "unlabel" : "label", [m.id], undefined, { label: slug }); const labels = has ? (m.labels ?? []).filter((x) => x !== slug) : [...(m.labels ?? []), slug]; setM({ ...m, labels }); c.onChanged(m.id, { labels }); patchCached<MessageFull>(`/messages/${m.id}`, (v) => ({ ...v, labels })); }
    catch { /* toast already shown */ }
  };
  // "Remind me if no reply" on a message you sent, or its reminder cancelled
  const reminder = followUpOf(m.id, followUps);
  const remind = async (d: Date) => {
    try { await remindMe(m.id, d); toast({ kind: "success", message: `Reminder set for ${whenLabel(d)}. If nobody replies by then, the message comes back to your Inbox.` }); }
    catch (e: any) { toast({ kind: "error", message: e.message }); }
  };
  const remindMenu = () => { const r = toolbar.current?.getBoundingClientRect(); ctxMenu({ clientX: (r?.right ?? 0) - 220, clientY: r?.bottom ?? 0, preventDefault() {} }, followUpMenu(remind, () => setPickRemind(true))); };
  const unremind = async () => {
    if (!reminder) return;
    try { await cancelReminder(reminder.id); toast({ message: "Reminder cancelled", action: { label: "Undo", run: () => { remind(new Date(Math.max(Date.parse(reminder.due), Date.now() + 60_000))); } } }); }
    catch (e: any) { toast({ kind: "error", message: e.message }); }
  };
  const mutable = !isDraft && !!c.onMute && !!c.mayMute && mayRemove;
  const copyTo = async (target: Folder) => { try { await c.act("copy", [m.id], target); } catch { /* toast already shown */ } };
  const editDraft = async () => {
    const d = await api<any>(`/messages/${m.id}/draft`);
    c.onCompose({ accountId: d.accountId, identityId: d.identityId ?? undefined, to: d.to, cc: d.cc, bcc: d.bcc, subject: d.subject,
      body: d.text, html: d.html ?? undefined, inReplyTo: d.inReplyTo ?? undefined, references: d.references, attachments: d.attachments, draftUid: d.uid, security: d.security ?? undefined, readReceipt: !!d.readReceipt });
  };

  const unsubscribe = async () => {
    const u = m.unsubscribe;
    if (!u) return;
    const who = m.fromName || m.fromAddr;
    const question = u.method === "one-click" ? `${u.target} will be asked to stop sending to you.`
      : u.method === "mail" ? `A message asking to be removed is sent from your address to ${u.target}.`
      : `The list's own page opens in a new tab (${new URL(u.target).hostname}), where you confirm it.`;
    if (!(await dialog.confirm({ title: `Unsubscribe from ${who}?`, message: question, confirmLabel: "Unsubscribe" }))) return;
    if (u.method === "link") { window.open(u.target, "_blank", "noopener,noreferrer"); return; }
    try {
      await api(`/messages/${m.id}/unsubscribe`, { method: "POST" });
      setUnsubscribed(true);
      toast({ kind: "success", message: `Unsubscribed from ${who}. It can take a few days before the mail stops.` });
    } catch (e: any) { toast({ kind: "error", message: e.message }); }
  };
  const place = c.folders.find((f) => f.id === String(m.folderId)) ?? folder; // (a search result may be in another folder)
  const reply = (all: boolean) => c.onCompose(replyInit(m, c.accounts, folder.accountId, all, place));
  const forward = () => c.onCompose(forwardInit(m, c.accounts, folder.accountId, place));
  const replyList = () => m.listPost && c.onCompose(replyToListInit(m, c.accounts, folder.accountId, place));
  const forwardAsAttachment = () => c.onCompose(forwardAsAttachmentInit([m], c.accounts, folder.accountId, [m], place));
  compose.current = { reply: () => !isDraft && reply(false), replyAll: () => !isDraft && reply(true), replyList: () => !isDraft && replyList(), forward: () => !isDraft && forward(),
    unread: () => maySeen && seen && patch({ seen: false }), makeFilter: () => !isDraft && setMakeFilter(true), read: () => maySeen && !seen && patch({ seen: true }), star: () => mayFlag && patch({ flagged: !m.flagged }) };

  const fromDomain = m.fromAddr.split("@")[1]?.toLowerCase() ?? "";
  const alwaysImages = async (sender: string) => {
    try { await allowImagesFrom(sender); setAllowImages(true); toast({ kind: "success", message: `Images from ${sender.startsWith("@") ? `everyone at ${sender.slice(1)}` : sender} will load automatically. You can change this in ${settingsPath("Privacy")}.` }); }
    catch (e: any) { toast({ kind: "error", message: e.message }); }
  };
  // a read receipt is sent or declined once; either way it is not asked again
  const answerReceipt = async (send: boolean) => {
    try {
      await api(`/messages/${m.id}/receipt`, { method: "POST", body: JSON.stringify({ send }) });
      setReceiptDone(true);
      patchCached<MessageFull>(`/messages/${m.id}`, (v) => ({ ...v, receiptTo: null }));
      if (send) toast({ kind: "success", message: `Read receipt sent to ${m.receiptTo}` });
    } catch (e: any) { toast({ kind: "error", message: e.message }); }
  };

  return (
    <article className={`thread-card${standalone ? " standalone" : ""}${inThread ? " in-thread" : ""}`}>
      {inThread && <div className="gutter"><WithStatus email={m.fromAddr}><Avatar name={m.fromName} address={m.fromAddr} small /></WithStatus></div>}
      <div className="card-main">
        <div className="reader-toolbar" role="toolbar" aria-label="Message actions" ref={toolbar}>
          <IconButton icon="chevronLeft" label="Back to the list" className="back" onClick={c.onBack} />
          {isDraft ? <button className="btn sm primary" data-compose onClick={editDraft}><Icon name="edit" size={14} /> Edit draft</button> : (
            <>
              {tight ? <IconButton icon="reply" label="Reply" hint={hint("reply")} onClick={() => reply(false)} />
                : <button className="btn sm ghost" title={withHint("Reply", hint("reply"))} onClick={() => reply(false)}><Icon name="reply" size={15} /> Reply</button>}
              <IconButton icon="replyAll" label="Reply all" hint={hint("replyAll")} onClick={() => reply(true)} />
              {m.listPost && <IconButton icon="thread" label={`Reply to list (${m.listPost})`} hint={hint("replyList")} onClick={replyList} />}
              <IconButton icon="forward" label="Forward" hint={hint("forward")} onClick={forward} />
            </>
          )}
          {/* the same order as the selection toolbar and the right-click menu: remove | mark | file */}
          <span className="sep" />
          {mayRemove && archive && archive.id !== folder.id && <IconButton icon="archive" label="Archive" hint={hint("archive")} onClick={() => run("move", archive)} />}
          {mayRemove && <IconButton icon="trash" label={inTrash ? "Delete forever…" : "Delete"} hint={hint("delete")} danger onClick={del} />}
          {!narrow && junk && mayRemove && <IconButton icon="spam" label={inJunk ? "Not spam" : "Report spam"} hint={hint("spam")} onClick={() => run(inJunk ? "notspam" : "spam")} />}
          {!narrow && <>
            <span className="sep" />
            {maySeen && <IconButton icon={readItem.icon} label={readItem.label} hint={readItem.hint} onClick={toggleSeen} />}
            {mayFlag && <IconButton icon="star" label={m.flagged ? "Remove star" : "Star"} hint={hint("star")} active={m.flagged} onClick={() => patch({ flagged: !m.flagged })} />}
            {mayRemove && <Menu icon="clock" iconOnly label="Snooze" title={withHint("Snooze", hint("snooze"))} items={snoozeItems} />}
          </>}
          <span className="sep" />
          {mayRemove && <Menu icon="move" label="Move to" title={withHint("Move to", hint("move"))} iconOnly={tight} filterable items={sameAcct.filter((f) => f.id !== folder.id && can(f, "i")).map((f) => ({ label: folderPath(f), onClick: () => run("move", f) }))} />}
          {!narrow && <Menu icon="copy" iconOnly label="Copy to" filterable items={sameAcct.filter((f) => can(f, "i")).map((f) => ({ label: folderPath(f), onClick: () => copyTo(f) }))} />}
          {mayFlag && <Menu icon="tag" iconOnly label="Labels" items={allLabels.length ? allLabels.map((l) => ({ label: l.name, checked: (m.labels ?? []).includes(l.slug), onClick: () => toggleLabel(l.slug) })) : [{ label: noLabelsYet(c.accounts.find((a) => a.id === folder.accountId)), disabled: true, onClick: () => {} }]} />}
          <span style={{ flex: 1 }} />
          <Menu icon="more" iconOnly label="More" align="right" items={[
            // phones: what the toolbar has no room for, in the same order (spam | read, star, snooze)
            ...(narrow ? [
              ...(junk && mayRemove ? [{ label: inJunk ? "Not spam" : "Report spam", icon: "spam" as const, hint: hint("spam"), onClick: () => run(inJunk ? "notspam" : "spam") }, { label: "", divider: true }] : []),
              ...(maySeen ? [{ ...readItem, onClick: toggleSeen }] : []),
              ...(mayFlag ? [{ label: m.flagged ? "Remove star" : "Star", icon: "star" as const, hint: hint("star"), onClick: () => patch({ flagged: !m.flagged }) }] : []),
              ...(mayRemove ? [{ label: "Snooze", icon: "clock" as const, hint: hint("snooze"), onClick: snoozeMenu }] : []),
              { label: "", divider: true },
            ] : []),
            ...(!isDraft ? [
              ...(m.listPost && narrow ? [{ label: "Reply to list", icon: "thread" as const, hint: hint("replyList"), onClick: replyList }] : []),
              { label: "Forward as attachment", icon: "forward" as const, onClick: forwardAsAttachment },
              { label: "", divider: true },
            ] : []),
            ...(mutable ? [{ label: c.muted ? "Unmute conversation" : "Mute conversation", icon: (c.muted ? "bell" : "bellOff") as IconName, hint: hint("mute"), onClick: () => { c.onMute!(!c.muted); } }] : []),
            ...(folder.specialUse === "\\Sent" ? [reminder
              ? { label: "Cancel reminder", icon: "bell" as const, detail: whenLabel(new Date(reminder.due)), onClick: unremind }
              : { label: "Remind me if no reply…", icon: "bell" as const, onClick: remindMenu }] : []),
            ...(mutable || folder.specialUse === "\\Sent" ? [{ label: "", divider: true }] : []),
            ...(integrations?.tasks ? [{ label: "Create a task…", icon: "check" as const, onClick: () => setToNc("task") }] : []),
            ...(integrations?.calendar ? [{ label: "Create an event…", icon: "calendar" as const, onClick: () => setToNc("event") }] : []),
            ...(integrations?.talk ? [{ label: "Share to Talk…", icon: "send" as const, onClick: () => setToNc("talk") }] : []),
            ...(integrations && (integrations.tasks || integrations.calendar || integrations.talk) ? [{ label: "", divider: true }] : []),
            ...(!soloMessage ? [{ label: "Open in new window", icon: "popOut" as const, hint: hint("openWindow"), onClick: () => {
              openMessageWindow(m.id).then((ok) => { if (!ok) toast({ kind: "error", message: "A new window could not be opened." }); });
            } }] : []),
            { label: "Print", icon: "file", onClick: () => printMessage(m, showImages) },
            ...(!isDraft ? [{ label: "Make a filter from this message…", icon: "filter" as const, hint: hint("makeFilter"), onClick: () => setMakeFilter(true) }] : []),
            { label: "View source and headers", icon: "info", onClick: () => setShowSource(true) },
            { label: "Download as .eml", icon: "download", onClick: () => { window.location.href = `/api/messages/${m.id}/source?download=1`; } },
          ]} />
        </div>
        <div className="reader-head">
          {standalone && <h2>{m.subject || "(no subject)"}</h2>}
          <div className="sender">
            {!inThread && <WithStatus email={m.fromAddr}><Avatar name={m.fromName} address={m.fromAddr} /></WithStatus>}
            <div className="sender-main" onContextMenu={(e) => ctxMenu(e, personMenu({ name: m.fromName, address: m.fromAddr }, true))} onClick={onToggle} style={{ cursor: onToggle ? "pointer" : undefined }}>
              <div><bdi className="sender-name">{m.fromName || m.fromAddr}</bdi>{isVip(vips, m.fromAddr) && <> <span className="vip-tag" title="One of your VIPs">VIP</span></>} <span className="sender-meta"><bdi dir="ltr">&lt;{m.fromAddr}&gt;</bdi></span></div>
              <div className="sender-meta">
                {fullDate(m.date)} · to {m.to.slice(0, 2).map((a, i) => <Fragment key={i}>{i > 0 && ", "}<span className="person" onContextMenu={(e) => ctxMenu(e, personMenu(a))}><bdi>{a.name || a.address}</bdi></span></Fragment>)}{m.to.length > 2 ? ` +${m.to.length - 2}` : ""}{m.cc.length ? ` · cc ${m.cc.length}` : ""}
                {" "}<button className="btn link" onClick={(e) => { e.stopPropagation(); setDetails(!details); }}>{details ? "Hide details" : "Details"}</button>
                {known === false && <>{" · "}<button className="btn link" onClick={(e) => { e.stopPropagation(); addContact(); }}>Add to contacts</button></>}
                {m.unsubscribe && !unsubscribed && <>{" · "}<button className="btn link" onClick={(e) => { e.stopPropagation(); unsubscribe(); }}>Unsubscribe</button></>}
              </div>
              {m.forwardedFrom && <ForwardedLine from={m.forwardedFrom} replyFrom={senderFor(m, c.accounts, folder.accountId).identity?.email} />}
              {(m.labels ?? []).length > 0 && <div className="reader-labels">{(m.labels ?? []).map((slug) => { const l = allLabels.find((x) => x.slug === slug); return <span key={slug} className="label-chip" style={labelChipStyle(l)}>{l?.name ?? slug}</span>; })}</div>}
              {details && (
                <div className="sender-meta reader-details">
                  <div>From: {shownAddr({ name: m.fromName, address: m.fromAddr })}</div>
                  <div>To: {people(m.to)}</div>
                  {m.cc.length > 0 && <div>Cc: {people(m.cc)}</div>}
                  {m.auth?.present && <div>Sender checks: SPF {m.auth.spf || "n/a"} · DKIM {m.auth.dkim || "n/a"} · DMARC {m.auth.dmarc || "n/a"}</div>}
                  {m.replyTo.length > 0 && <div>Reply-To: {people(m.replyTo)}</div>}
                </div>
              )}
            </div>
          </div>
        </div>
        <PhishingBanner key={m.id} warnings={m.warnings ?? []} links={linkCheck.issues} notes={linkCheck.notes} />
        <SecurityBanner message={m} accountId={folder.accountId} />
        {m.hasInvite && <InviteBanner messageId={m.id} />}
        {m.remoteBlocked && <div className="note warning">Remote images were removed: this encrypted message is not signed by the sender, so they are never loaded.</div>}
        {m.receiptTo && !receiptDone && prefs.readReceipts === "ask" && (
          <div className="note" role="group" aria-label="Read receipt">
            <bdi>{m.fromName || m.fromAddr}</bdi> asked to be told when you read this.{" "}
            <button className="btn link" onClick={() => answerReceipt(true)}>Send a read receipt</button>{" · "}
            <button className="btn link" onClick={() => answerReceipt(false)}>Don't send</button>
          </div>
        )}
        {m.hasRemoteImages && !m.remoteBlocked && !showImages && (
          <div className="note warning">Remote images are blocked to protect your privacy. <button className="btn link" onClick={() => setAllowImages(true)}>Load images</button>
            {m.imagesTrustable && fromDomain && <>
              {" · "}<button className="btn link" onClick={() => alwaysImages(m.fromAddr.toLowerCase())}>Always from {m.fromAddr}</button>
              {" · "}<button className="btn link" onClick={() => alwaysImages(`@${fromDomain}`)}>Always from everyone at {fromDomain}</button>
            </>}
          </div>
        )}
        {look.dark && m.html && (
          <div className="look-bar">
            {asWritten
              ? <span className="hint">Shown in its own colours: they can't be changed for the theme.</span>
              : <button className="btn sm ghost" onClick={() => setOriginal(!original)}><Icon name={original ? "check" : "file"} size={14} />{original ? "Show in theme colours" : "Show original"}</button>}
          </div>
        )}
        <AutoFrame key={themed ? "themed" : "original"} doc={doc} recolorWith={themed ? look : undefined} sheet={!themed} onCannotRecolor={() => setAsWritten(true)} />
        {pickSnooze && <PickTime title="Snooze until" onPick={(d) => { setPickSnooze(false); snooze(d); }} onClose={() => setPickSnooze(false)} />}
        {pickRemind && <PickTime title="Remind me if no reply by" onPick={(d) => { setPickRemind(false); remind(d); }} onClose={() => setPickRemind(false)} />}
        {showSource && <SourceModal messageId={m.id} onClose={() => setShowSource(false)} />}
        {makeFilter && <MakeFilter messageId={m.id} onClose={() => setMakeFilter(false)} />}
        {toNc && <ToNextcloud kind={toNc} message={m} onClose={() => setToNc(null)} onDone={(text, open) => { setToNc(null); toast({ kind: "success", message: text, ...(open ? { ttl: 10000, action: { label: "Open chat", run: () => openTalk(open) } } : {}) }); }} />}
        {preview !== null && <AttachmentPreview messageId={m.id} items={m.attachments.filter((x) => canPreview(x.contentType))} start={preview} onClose={() => setPreview(null)} extra={nc.connected ? (a) => <button className="btn sm ghost" onClick={() => { setPreview(null); setSavePick({ idx: String(a.idx), label: a.filename }); }}><Icon name="cloud" size={14} /> Save to Nextcloud…</button> : undefined} />}
        {savePick && <NcFilePicker mode="folder" title={`Save ${savePick.label} to Nextcloud`} onPick={(p) => saveToNc(p[0]!)} onClose={() => setSavePick(null)} />}
        {m.attachments.length > 0 && (
          <div className="attachments">
            {m.attachments.map((a) => (
              <span key={a.idx} className="att-chip" onContextMenu={(e) => ctxMenu(e, [
                ...(canPreview(a.contentType) ? [{ label: "Preview", icon: "search" as const, onClick: () => setPreview(m.attachments.filter((x) => canPreview(x.contentType)).findIndex((x) => x.idx === a.idx)) }] : []),
                { label: "Download", icon: "download", onClick: () => { window.location.href = `/api/messages/${m.id}/attachments/${a.idx}`; } },
                ...(nc.connected ? [{ label: "Save to Nextcloud…", icon: "cloud" as const, onClick: () => setSavePick({ idx: String(a.idx), label: a.filename }) }] : []),
                { label: "Copy file name", icon: "copy", onClick: () => { navigator.clipboard.writeText(a.filename); toast({ message: `Copied ${a.filename}` }); } },
              ])}>
                {canPreview(a.contentType)
                  ? <a href={`/api/messages/${m.id}/attachments/${a.idx}`} title="Preview" onClick={(e) => { e.preventDefault(); setPreview(m.attachments.filter((x) => canPreview(x.contentType)).findIndex((x) => x.idx === a.idx)); }}><Icon name="paperclip" size={14} /> <bdi>{a.filename}</bdi> <span className="hint">{fmtSize(a.size)}</span></a>
                  : <a href={`/api/messages/${m.id}/attachments/${a.idx}`}><Icon name="paperclip" size={14} /> <bdi>{a.filename}</bdi> <span className="hint">{fmtSize(a.size)}</span></a>}
                {nc.connected && <IconButton icon="cloud" size={14} label={`Save ${a.filename} to Nextcloud…`} onClick={() => setSavePick({ idx: String(a.idx), label: a.filename })} />}
              </span>
            ))}
            {nc.connected && m.attachments.length > 1 && <button className="btn sm ghost" onClick={() => setSavePick({ idx: "all", label: "all attachments" })}><Icon name="cloud" size={14} /> Save all to Nextcloud…</button>}
          </div>
        )}
      </div>
    </article>
  );
}

/** A server passed this on to you from someone else's address (another mailbox's forwarding rule, say): from where, and
 *  which of your addresses a reply goes out from, since it isn't the one the sender wrote to. */
function ForwardedLine({ from, replyFrom }: { from: string; replyFrom?: string }) {
  return (
    <div className="sender-meta forwarded-line">
      <Icon name="forward" size={12} /> Forwarded to you from {from}
      {replyFrom && replyFrom.toLowerCase() !== from.toLowerCase() && <> · replies go from {replyFrom}</>}
    </div>
  );
}

interface ThreadItem extends MessageItem { folderId: string; folderName: string }

/** A whole conversation, oldest first or newest first (Settings › Reading, or the menu above it). Unread messages and the newest
 *  one start expanded. */
function ThreadView({ threadId, folder, onEmpty, ...c }: Common & { threadId: string; folder: Folder; onEmpty: () => void }) {
  const [items, setItems] = useState<ThreadItem[] | null>(null);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [err, setErr] = useState("");
  const seenIds = useRef(new Set<string>());
  const dialog = useDialog();
  const [order, setOrder] = usePref("threadOrder");

  // "initial": opening the conversation. "revalidate": the server's answer after it was shown from the cache, which may be
  // stale (moved mail comes back with new ids, e.g. after an Undo), so messages it did not know open as if just opened.
  // "refresh": a reply arriving while it is open, which only opens when unread.
  const apply = (list: ThreadItem[], mode: "initial" | "revalidate" | "refresh") => {
    if (!list.length) { onEmpty(); return; }
    setItems(list);
    setOpen((cur) => {
      const ids = new Set(list.map((m) => m.id));
      const next = new Set(mode === "initial" ? [] : [...cur].filter((id) => ids.has(id)));
      list.forEach((m, i) => {
        const isNew = !seenIds.current.has(m.id);
        if (isNew && (!m.seen || (i === list.length - 1 && mode !== "refresh"))) next.add(m.id);
        seenIds.current.add(m.id);
      });
      return next;
    });
  };
  // A conversation seen or hovered before shows instantly from the cache, then updates if anything changed.
  const load = (initial: boolean) => {
    const path = `/threads/${threadId}?folderId=${folder.id}`;
    const cached = initial ? peek<ThreadItem[]>(path) : undefined;
    if (cached) apply(cached, "initial");
    return cload<ThreadItem[]>(path).then((list) => apply(list, !initial ? "refresh" : cached ? "revalidate" : "initial")).catch((e) => setErr(e.message));
  };

  useEffect(() => { seenIds.current = new Set(); setItems(null); setErr(""); load(true); }, [threadId]);
  useEffect(() => { // a new reply arriving while the conversation is open
    const h = () => load(false);
    window.addEventListener("ncmail:refresh", h);
    return () => window.removeEventListener("ncmail:refresh", h);
  }, [threadId, folder.id]);

  if (err) return <div className="reader-empty"><div className="note error">{err}</div></div>;
  if (!items) return <div className="reader-loading"><Skeleton label="Loading the conversation" lines={4} /></div>;
  const last = items[items.length - 1]!;
  const { title, external } = threadTitle(last.subject);
  const people = threadPeople(items, c.accounts.flatMap((a) => [a.email, ...a.identities.map((i) => i.email)]));
  const allOpen = items.every((m) => open.has(m.id));
  const primaryId = [...items].reverse().find((m) => open.has(m.id))?.id;
  // Deleting the conversation: every message in it you may remove goes to Trash (your replies in Sent too). Opened from
  // Trash, it deletes forever, and only what is in Trash: a conversation never takes mail from Trash along otherwise.
  const folderOf = (m: ThreadItem) => c.folders.find((f) => f.id === m.folderId) ?? folder;
  const fromTrash = folder.specialUse === "\\Trash";
  const removable = items.filter((m) => can(folderOf(m), "te") && (folderOf(m).specialUse === "\\Trash") === fromTrash);
  const deleteAll = async () => {
    const ids = removable.map((m) => m.id);
    if (fromTrash && !(await dialog.confirm({ title: "Delete this conversation forever?", message: `${ids.length === 1 ? "Its message" : `Its ${ids.length} messages`} in Trash will be deleted. This cannot be undone.`, confirmLabel: "Delete forever", danger: true }))) return;
    try { await c.act("delete", ids); } catch { return; /* toast already shown */ }
    ids.forEach((id) => c.onRemoved(id));
    const rest = items.filter((m) => !ids.includes(m.id));
    setItems(rest);
    if (!rest.length) onEmpty();
  };

  return (
    <div className="reader">
      <div className="thread-banner">
        <div className="thread-head">
          <div className="thread-about">
            <div className="thread-title">
              <h2 title={last.subject || undefined}>{title || "(no subject)"}</h2>
              {external && <span className="chip warn" title="The subject is marked as mail from outside the organisation">External</span>}
            </div>
            <div className="thread-meta">
              <span className="thread-faces">{people.slice(0, 4).map((p) => <Avatar key={p.address || p.name} name={p.name} address={p.address} small className="tiny" />)}</span>
              <span className="thread-names" title={people.map((p) => p.name).join(", ")}>{peopleInWords(people)}</span>
              <span className="thread-count">{items.length.toLocaleString()} {items.length === 1 ? "message" : "messages"}</span>
              <span className="thread-people">{people.length.toLocaleString()} {people.length === 1 ? "person" : "people"}</span>
            </div>
          </div>
          <div className="thread-tools">
            <Menu align="right" icon="sort" label={order === "newest" ? "Newest first" : "Oldest first"}
              title="Change the order of the messages in conversations (also in Settings › Reading)"
              items={[{ label: "Newest first", checked: order === "newest", onClick: () => setOrder("newest") }, { label: "Oldest first", checked: order !== "newest", onClick: () => setOrder("oldest") }]} />
            <IconButton icon={allOpen ? "collapseAll" : "expandAll"} label={allOpen ? "Collapse all" : "Expand all"} onClick={() => setOpen(allOpen ? new Set() : new Set(items.map((m) => m.id)))} />
            {removable.length > 0 && <>
              <span className="thread-sep" aria-hidden="true" />
              <IconButton icon="trash" className="thread-delete" label={fromTrash ? "Delete conversation forever…" : "Delete conversation"} onClick={deleteAll} />
            </>}
          </div>
        </div>
      </div>
      <div className="thread-list">
        {inThreadOrder(items, order).map((m) => (
          <MessageView key={m.id} item={m} inThread primary={m.id === primaryId} folder={c.folders.find((f) => f.id === m.folderId) ?? folder} {...c}
            expanded={open.has(m.id)}
            onToggle={() => setOpen((cur) => { const n = new Set(cur); n.has(m.id) ? n.delete(m.id) : n.add(m.id); return n; })}
            onRemoved={(id) => {
              const rest = items.filter((x) => x.id !== id);
              setItems(rest); c.onRemoved(id);
              if (!rest.length) onEmpty();
            }} />
        ))}
      </div>
    </div>
  );
}

/** Memo: MailView passes stable callbacks, so redrawing the list (selection, refreshes) leaves the open message alone. */
export const Reader = memo(ReaderImpl);
function ReaderImpl({ selection, folder, onEmpty, ...c }: Common & {
  selection: { messageId: string; threadId: string | null; item: MessageItem }; folder: Folder; onEmpty: () => void;
}) {
  usePref("dateStyle"); // dates follow the setting
  if (selection.threadId) return <ThreadView threadId={selection.threadId} folder={folder} onEmpty={onEmpty} {...c} />;
  return (
    <div className="reader">
      <MessageView key={selection.messageId} item={selection.item} folder={folder} expanded standalone primary {...c} />
    </div>
  );
}
