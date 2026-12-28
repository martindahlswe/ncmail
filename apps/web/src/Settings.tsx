import { ShortcutSettings } from "./ShortcutSettings.tsx";
import { Notifications } from "./NotifySettings.tsx";
import { useEffect, useRef, useState } from "react";
import type { AccountSummary } from "@ncmail/shared";
import { api } from "./api.ts";
import { Icon, type IconName } from "./icons.tsx";
import { theme } from "./theme.ts";
import { clearPersisted } from "./cache.ts";
import { AccountForm } from "./AccountForm.tsx";
import { AuthservSettings } from "./AuthservSettings.tsx";
import { IdentityEditor } from "./IdentityEditor.tsx";
import { IndexSettings } from "./IndexSettings.tsx";
import { SecuritySettings } from "./SecuritySettings.tsx";
import { NextcloudSettings } from "./NextcloudSettings.tsx";
import { DavSettings } from "./DavSettings.tsx";
import { LabelSettings } from "./LabelSettings.tsx";
import { FilterSettings } from "./FilterSettings.tsx";
import type { FilterDraft } from "./filterDraft.ts";
import { askMe, useNc } from "./nc.ts";
import { usePref } from "./prefs.ts";
import { THEMES, type ThemeOption } from "./themes.ts";
import { loadImageSenders, loadReadReceipts, setReadReceipts, stopImagesFrom, useReaderPrefs } from "./readerPrefs.ts";
import { EmptyState, useDialog } from "./ui.tsx";
import { Field, confirmDiscard, useLoad, useRun, useSavedPref } from "./settingsKit.tsx";
import { PREFS, TABS, samePage, tabOf, type AccountTab, type PrefPage } from "./settingsPages.ts";
import { placeLabel, searchSettings, type SearchEntry } from "./settingsSearch.ts";
import { Resizer } from "./Resizer.tsx";
import { Keys } from "./Help.tsx";
import { useKeyMap } from "./commands.ts";
import { LIST_LAYOUTS, LayoutIcon, READING_PANES } from "./listLayout.tsx";
import { addVips, reloadVips, removeVips, useVips } from "./vips.tsx";
import { DECISION_LABELS, listDecisions, loadScreener, undecide, useSplitInbox, type DecisionRow } from "./screener.ts";
import { fmtShortDate } from "./format.ts";
import { DEFAULT_COLS, SHOW_FIELDS, parseCols, parseShow, stringifyCols } from "./listColumns.ts";

export type { AccountTab };
/** `draft`: on the filters tab, a rule to add (made from a message: MakeFilter.tsx). */
export type SettingsPage = { kind: PrefPage } | { kind: "nextcloud" } | { kind: "dav" } | { kind: "add" } | { kind: "account"; id: string; tab: AccountTab; draft?: FilterDraft };

/** Templates: made from the composer ("Save this message as a template"), renamed or removed here. */
function Templates() {
  const dialog = useDialog();
  const [list, setList] = useState<{ id: string; name: string; subject: string }[] | null>(null);
  const { run, busy, note } = useRun();
  const load = () => api<{ id: string; name: string; subject: string }[]>("/templates").then(setList);
  const loaded = useLoad(load, []);
  const rename = async (t: { id: string; name: string }) => {
    const name = await dialog.prompt({ title: "Rename template", label: "Name", initial: t.name, confirmLabel: "Rename" });
    if (name && name !== t.name) await run(async () => { await api(`/templates/${t.id}`, { method: "PATCH", body: JSON.stringify({ name }) }); await load(); }, "Template renamed");
  };
  const remove = async (t: { id: string; name: string }) => {
    if (await dialog.confirm({ title: `Remove the template “${t.name}”?`, message: "Messages you already sent with it are not changed.", confirmLabel: "Remove", danger: true }))
      await run(async () => { await api(`/templates/${t.id}`, { method: "DELETE" }); await load(); }, "Template removed");
  };
  return (
    <section className="card">
      <h3>Templates</h3>
      <p className="hint">Messages you send often. Insert one with <b>Templates</b> in the composer, where you can also save the message you are writing as a new one.</p>
      {!list && loaded.view("Loading templates…")}
      {list && list.length === 0 && <EmptyState small icon="file" title="No templates yet" text="Write a message, then save it as a template from the composer." />}
      {list && list.length > 0 && (
        <div className="list">
          {list.map((t) => (
            <div key={t.id} className="list-row">
              <div className="list-row-main compact">
                <div className="list-row-title"><b>{t.name}</b>{t.subject && <span className="hint"> {t.subject}</span>}</div>
                <div className="row list-row-actions">
                  <button className="btn sm" disabled={busy} aria-label={`Rename ${t.name}…`} onClick={() => rename(t)}>Rename…</button>
                  <button className="btn sm danger" disabled={busy} aria-label={`Remove ${t.name}…`} onClick={() => remove(t)}>Remove…</button>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
      {note}
    </section>
  );
}

/** Read receipts: asked about in each message that requests one, or never sent. */
function ReadReceipts() {
  const { readReceipts } = useReaderPrefs();
  const { run, note } = useRun();
  const loaded = useLoad(loadReadReceipts, []);
  if (!readReceipts) return <Field group label="Read receipts">{loaded.view("Loading the read receipts setting…")}</Field>;
  return (
    <>
      <Field label="Read receipts" hint="Some senders ask to be told when you have read their message. Mail never tells them without asking you first.">
        <select className="w-narrow" value={readReceipts} onChange={(e) => run(() => setReadReceipts(e.target.value as "ask" | "never"), "Saved")}>
          <option value="ask">Ask each time</option>
          <option value="never">Never send</option>
        </select>
      </Field>
      {note}
    </>
  );
}

/** Senders whose remote images load without asking ("Always from …" under a message), removable here. */
function ImageSenders() {
  const { imageSenders } = useReaderPrefs();
  const { run, busy, note } = useRun();
  const loaded = useLoad(loadImageSenders, []);
  if (!imageSenders) return <Field group label="Images that load automatically">{loaded.view("Loading senders…")}</Field>;
  return (
    <Field group label="Images that load automatically" hint="Never in Junk, and never for a message that failed the sender checks.">
      {imageSenders.length === 0
        ? <EmptyState small icon="image" title="No senders yet" text={<>Under a message with blocked images, choose <b>Always from …</b> to load them for that sender every time.</>} />
        : (
          <div className="list">
            {imageSenders.map((s) => (
              <div key={s} className="list-row">
                <div className="list-row-main compact">
                  <div className="list-row-title">{s.startsWith("@") ? <>Everyone at <b>{s.slice(1)}</b></> : <b>{s}</b>}</div>
                  <div className="row list-row-actions">
                    <button className="btn sm" disabled={busy} aria-label={`Remove ${s.replace(/^@/, "")}`} onClick={() => run(() => stopImagesFrom(s), "Saved")}>Remove</button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      {note}
    </Field>
  );
}

/**
 * VIPs: the people whose mail matters most. Their mail has a smart folder of its own and a VIP tag in the list. Kept on
 * the server, the same for every account and browser.
 */
function Vips() {
  const vips = useVips();
  const { run, busy, note } = useRun();
  const loaded = useLoad(async () => { if (!vips) await reloadVips(); }, []);
  const [address, setAddress] = useState("");
  const add = async () => {
    const a = address.trim();
    if (!a) return;
    if (await run(() => addVips([a]), `${a} is a VIP`)) setAddress("");
  };
  return (
    <section className="card">
      <h3>VIPs</h3>
      <p className="hint">Mail from your VIPs gets a VIP tag in the list and has a folder of its own, VIPs, in the sidebar, with their mail from every account. Add someone here, or choose <b>Add to VIPs</b> on a message from them.</p>
      <form className="row" onSubmit={(e) => { e.preventDefault(); add(); }}>
        <input type="email" aria-label="Email address of a VIP" placeholder="name@example.com" value={address} onChange={(e) => setAddress(e.target.value)} />
        <button className="btn" type="submit" disabled={busy || !address.trim()}>Add</button>
      </form>
      {!vips && loaded.view("Loading VIPs…")}
      {vips && vips.vips.length > 0 && (
        <div className="list">
          {vips.vips.map((v) => (
            <div key={v.address} className="list-row">
              <div className="list-row-main compact">
                <div className="list-row-title">{v.name ? <><b>{v.name}</b> <span className="hint">{v.address}</span></> : <b>{v.address}</b>}</div>
                <div className="row list-row-actions">
                  <button className="btn sm" disabled={busy} aria-label={`Remove ${v.name || v.address} from VIPs`} onClick={() => run(() => removeVips([v.address]), "Saved")}>Remove</button>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
      {note}
    </section>
  );
}

/**
 * The split inbox: the Inbox as tabs by the kind of mail, with a Screener for first-time senders. While it is on, the
 * Screener's decisions are listed, and each can be forgotten (the sender waits in the Screener again).
 */
function SplitInboxSetting() {
  const [split, setSplit] = useSplitInbox();
  const loaded = useLoad(loadScreener, []); // (the switch stays away until it is known: off could be wrong)
  const { run, busy, note } = useRun();
  const [decisions, setDecisions] = useState<DecisionRow[] | null>(null);
  const [want, setWant] = useState<boolean | null>(null); // (shown at once, while the server saves it)
  const reload = () => listDecisions().then(setDecisions);
  const listed = useLoad(async () => { setDecisions(null); if (split) await reload(); }, [split]);
  if (loaded.error || loaded.loading) return <Field group label="Split inbox">{loaded.view("Loading the split inbox setting…")}</Field>;
  return (
    <>
      <label className="check-row">
        <input type="checkbox" checked={want ?? split} disabled={busy} onChange={(e) => { const on = e.target.checked; setWant(on); run(() => setSplit(on), "Saved").finally(() => setWant(null)); }} />
        <span><b>Split inbox: Important, Newsletters, Notifications, Screener</b>
          <span className="field-hint">The Inbox shows tabs by the kind of mail. People writing to you for the first time wait in the Screener until you let them in.</span></span>
      </label>
      {split && listed.error && <Field group label="Screener decisions">{listed.view("")}</Field>}
      {split && decisions && decisions.length > 0 && (
        <Field group label="Screener decisions" hint="Forget a decision and the sender waits in the Screener again. Mail already moved to Junk stays there.">
          <div className="list">
            {decisions.map((d) => (
              <div key={d.address} className="list-row">
                <div className="list-row-main compact">
                  <div className="list-row-title"><b>{d.address}</b> <span className="hint">{DECISION_LABELS[d.decision]} · {fmtShortDate(new Date(d.decidedAt))}</span></div>
                  <div className="row list-row-actions">
                    <button className="btn sm" disabled={busy} aria-label={`Forget the decision about ${d.address}`} onClick={() => run(async () => { await undecide(d.address); await reload(); }, "Saved")}>Forget</button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </Field>
      )}
      {note}
    </>
  );
}

function Reading() {
  const [threads, setThreads] = useSavedPref("threads");
  const [order, setOrder] = useSavedPref("threadOrder");
  const [smartStarred, setSmartStarred] = useSavedPref("smartStarred");
  const [smartUnread, setSmartUnread] = useSavedPref("smartUnread");
  return (
    <div className="stack">
      <section className="card">
        <h3>Messages</h3>
        <label className="check-row">
          <input type="checkbox" checked={threads} onChange={(e) => setThreads(e.target.checked)} />
          <span><b>Group messages into conversations</b><span className="field-hint">Replies are shown together as one row. You can switch this from the list header too.</span></span>
        </label>
        <Field label="In an opened conversation" hint="Where the newest message is when you open a conversation. You can switch this above a conversation too.">
          <select className="w-narrow" value={order} onChange={(e) => setOrder(e.target.value as "oldest" | "newest")}>
            <option value="oldest">Oldest first, newest at the bottom</option>
            <option value="newest">Newest first, at the top</option>
          </select>
        </Field>
        <SplitInboxSetting />
        <ReadReceipts />
      </section>
      <section className="card">
        <h3>Smart folders</h3>
        <p className="hint">In the sidebar, mail from every account in one list.</p>
        <label className="check-row">
          <input type="checkbox" checked={smartStarred} onChange={(e) => setSmartStarred(e.target.checked)} />
          <span><b>Starred</b><span className="field-hint">Starred mail, wherever it is filed (not in Trash or Junk).</span></span>
        </label>
        <label className="check-row">
          <input type="checkbox" checked={smartUnread} onChange={(e) => setSmartUnread(e.target.checked)} />
          <span><b>Unread</b><span className="field-hint">Unread mail, wherever it is filed (not in Trash, Junk, Sent or Drafts).</span></span>
        </label>
      </section>
    </div>
  );
}

function Writing({ accounts, onPage }: { accounts: AccountSummary[]; onPage: (p: SettingsPage) => void }) {
  const [undoSend, setUndoSend] = useSavedPref("undoSend");
  const [readReceipt, setReadReceipt] = useSavedPref("readReceipt");
  const [format, setFormat] = useSavedPref("composeFormat");
  const [replyFormat, setReplyFormat] = useSavedPref("replyInOriginalFormat");
  return (
    <div className="stack">
      <section className="card">
        <h3>Sending</h3>
        <Field label="Undo send" hint="After you press Send the message waits this long, so you can still take it back. It is kept safely on the server, so closing the tab does not lose it.">
          <select className="w-narrow" value={undoSend} onChange={(e) => setUndoSend(Number(e.target.value))}>
            <option value={0}>Off: send immediately</option>
            <option value={5}>5 seconds</option><option value={10}>10 seconds</option><option value={20}>20 seconds</option><option value={30}>30 seconds</option>
          </select>
        </Field>
        <label className="check-row">
          <input type="checkbox" checked={readReceipt} onChange={(e) => setReadReceipt(e.target.checked)} />
          <span><b>Ask for a read receipt by default</b><span className="field-hint">New messages ask the recipient's mail program to confirm when the message is opened. You can change it per message under Options in the composer. Many people and programs never send one.</span></span>
        </label>
      </section>
      <section className="card">
        <h3>Format</h3>
        <Field label="Write new messages as" hint="Plain text has no fonts, colours or pictures in the text, and looks the same in every mail program. You can switch for each message under More in the composer.">
          <select className="w-narrow" value={format} onChange={(e) => setFormat(e.target.value as "rich" | "plain")}>
            <option value="rich">Rich text</option>
            <option value="plain">Plain text</option>
          </select>
        </Field>
        <label className="check-row">
          <input type="checkbox" checked={replyFormat} onChange={(e) => setReplyFormat(e.target.checked)} />
          <span><b>Reply in the format of the original</b><span className="field-hint">A reply to a plain-text message is written as plain text, and a reply to a rich one as rich text. When off, replies are written like new messages.</span></span>
        </label>
      </section>
      <Templates />
      {accounts.length > 0 && (
        <section className="card">
          <h3>Signatures</h3>
          <p className="hint">Each sender address has its own signature, set under the account's <b>Sender addresses</b>.</p>
          <div className="row">
            {accounts.map((a) => <button key={a.id} className="btn sm" onClick={() => onPage({ kind: "account", id: a.id, tab: "senders" })}>{a.name}: Sender addresses</button>)}
          </div>
        </section>
      )}
    </div>
  );
}

function Privacy() {
  const [remember, setRemember] = useSavedPref("persist");
  return (
    <div className="stack">
      <section className="card">
        <h3>Privacy</h3>
        <label className="check-row">
          <input type="checkbox" checked={remember} onChange={(e) => {
            if (!e.target.checked) { clearPersisted(); localStorage.removeItem("ncmail.last"); }
            setRemember(e.target.checked);
          }} />
          <span><b>Remember my last view so the app starts instantly</b>
            <span className="field-hint">Keeps the senders and subjects of recently viewed lists in this browser. Turn it off on a shared computer; this also clears what was stored.</span></span>
        </label>
        <ImageSenders />
      </section>
    </div>
  );
}

function DateStyleField() {
  const [style, setStyle] = useSavedPref("dateStyle");
  const sample = new Date(2026, 11, 7, 14, 30);
  const example = (v: "auto" | "24h" | "12h") => new Intl.DateTimeFormat(v === "24h" ? "en-GB" : v === "12h" ? "en-US" : [], { day: "numeric", month: "long", year: "numeric", hour: "numeric", minute: "2-digit", ...(v === "24h" ? { hourCycle: "h23" as const } : v === "12h" ? { hourCycle: "h12" as const } : {}) }).format(sample);
  return (
    <Field label="Show them" hint="Used everywhere: the message list, the reader and the composer.">
      <select className="w-auto" value={style} onChange={(e) => setStyle(e.target.value as typeof style)}>
        <option value="auto">As this browser shows them ({example("auto")})</option>
        <option value="24h">24-hour clock, day first ({example("24h")})</option>
        <option value="12h">12-hour clock, month first ({example("12h")})</option>
      </select>
    </Field>
  );
}

/** How the message list looks: the same choices as the list's View menu, with a word on each. */
function MessageListSettings() {
  const [layout, setLayout] = useSavedPref("listLayout");
  const [pictures, setPictures] = useSavedPref("listPictures");
  const [groups, setGroups] = useSavedPref("listGroupDates");
  const [lines, setLines] = useSavedPref("listPreviewLines");
  const [pane, setPane] = useSavedPref("readingPane");
  const [colsRaw, setColsRaw] = useSavedPref("listColumns");
  const [showRaw, setShowRaw] = useSavedPref("listShow");
  const show = parseShow(showRaw);
  const noPictures = layout === "compact" || layout === "table";
  return (
    <section className="card">
      <h3>Message list</h3>
      <Field group label="Layout">
        <div className="layout-pick">
          {LIST_LAYOUTS.map((l) => (
            <button key={l.id} className={layout === l.id ? "on" : ""} aria-pressed={layout === l.id}
              onClick={() => { setLayout(l.id); if (l.id === "table" && pane === "right") setPane("below"); }}>
              <LayoutIcon layout={l.id} /><b>{l.label}</b><span className="field-hint">{l.hint}</span>
            </button>
          ))}
        </div>
      </Field>
      {layout === "preview" && (
        <Field group label="Preview text" hint={<>Taken from the account's text index (<b>Sync and search</b> in the account's settings). Without it the rows show no preview.</>}>
          <div className="seg w-auto">
            {([1, 2] as const).map((n) => <button key={n} className={lines === n ? "on" : ""} aria-pressed={lines === n} onClick={() => setLines(n)}>{n === 1 ? "1 line" : "2 lines"}</button>)}
          </div>
        </Field>
      )}
      {layout === "table" ? (
        <Field group label="Columns" hint="Right-click the column headings, or choose View › Columns… above the list, to pick, order and size them.">
          <div><button className="btn sm" disabled={stringifyCols(parseCols(colsRaw)) === stringifyCols(DEFAULT_COLS)} onClick={() => setColsRaw("")}>Reset columns</button></div>
        </Field>
      ) : (
        <Field group label="Show in list" hint="Also in the list's View menu.">
          <div className="show-checks">
            {SHOW_FIELDS.map((f) => { const on = show[layout][f.id]; return (
              <label key={f.id}><input type="checkbox" checked={on} onChange={() => setShowRaw(JSON.stringify({ ...show, [layout]: { ...show[layout], [f.id]: !on } }))} />{f.label}</label>
            ); })}
          </div>
        </Field>
      )}
      <Field group label="Reading pane" hint="Off opens a message over the list; Back or Esc returns to it.">
        <div className="seg w-auto">
          {READING_PANES.map((p) => <button key={p.id} className={pane === p.id ? "on" : ""} aria-pressed={pane === p.id} onClick={() => setPane(p.id)}>{p.label}</button>)}
        </div>
      </Field>
      <label className="check-row">
        <input type="checkbox" checked={pictures && !noPictures} disabled={noPictures} onChange={(e) => setPictures(e.target.checked)} />
        <span><b>Sender pictures</b><span className="field-hint">Contact photo, or initials on a colour. The Compact and Table layouts have none.</span></span>
      </label>
      <label className="check-row">
        <input type="checkbox" checked={groups} onChange={(e) => setGroups(e.target.checked)} />
        <span><b>Group by date</b><span className="field-hint">Headings for Today, Yesterday, earlier this week and so on, when the list is sorted by date.</span></span>
      </label>
    </section>
  );
}

function Look() {
  const [themeId] = usePref("theme");
  return (
    <div className="stack">
      <section className="card">
        <h3>Theme</h3>
        <ThemePicker />
        <p className="hint">
          {themeId !== "auto"
            ? <>The theme is kept in this browser. Messages follow it too: in a dark theme, a message can still be shown in its own colours with Show original.</>
            : theme.enabled
            ? <>Automatic: accent colour, logo and dark mode follow your Nextcloud instance{theme.name ? <> (<b>{theme.name}</b>)</> : null}.</>
            : <>Automatic: a built-in blue accent, light or dark as your system is set.</>}
        </p>
      </section>
      <section className="card">
        <h3>Dates and times</h3>
        <DateStyleField />
      </section>
      <MessageListSettings />
    </div>
  );
}

function Keyboard() {
  const keys = useKeyMap();
  return (
    <div className="stack">
      <section className="card">
        <h3>Keyboard shortcuts</h3>
        {(keys.palette?.length ?? 0) > 0 && <p className="hint"><Keys list={keys.palette!.slice(0, 1)} /> opens the command palette: type what you want to do, a folder, a label or a person.</p>}
        <p className="hint">Change replaces a command's shortcuts with the keys you press next; Add gives it one more. A shortcut can be two keys pressed one after the other, like <kbd>g</kbd> then <kbd>i</kbd>.</p>
        <ShortcutSettings />
      </section>
    </div>
  );
}

function RemoveAccount({ account, onRemoved }: { account: AccountSummary; onRemoved: () => void }) {
  const dialog = useDialog();
  const { run, busy, note } = useRun();
  const remove = async () => {
    if (!(await dialog.confirm({
      title: `Remove “${account.name}”?`,
      message: "Its sender addresses and its local mail index are removed from this app. Mail on the server is not touched, and you can add the account again.",
      confirmLabel: "Remove account", danger: true,
    }))) return;
    if (await run(() => api(`/accounts/${account.id}`, { method: "DELETE" }), `Removed ${account.name}`)) onRemoved();
  };
  return (
    <section className="card danger-zone">
      <h3>Remove account</h3>
      <p className="hint">Removes this account, its sender addresses and its local mail index from this app. Mail on the server is not touched.</p>
      <div><button className="btn danger" disabled={busy} onClick={remove}>{busy ? "Removing…" : "Remove account…"}</button></div>
      {note}
    </section>
  );
}

export function Settings({ accounts, page, onPage: setPage, onChanged, onAdded, onRemoved }: {
  accounts: AccountSummary[]; page: SettingsPage; onPage: (p: SettingsPage) => void;
  onChanged: () => void; onAdded: (a: AccountSummary) => void; onRemoved: () => void;
}) {
  const ncState = useNc();
  const dialog = useDialog();
  // another page: unsaved edits on this one are asked about first
  const onPage = async (p: SettingsPage) => {
    if (samePage(p, page)) return true;
    if (!(await confirmDiscard(dialog))) return false;
    setPage(p);
    return true;
  };
  // searching: the cards found stand in for the menu; choosing one opens its page and points at it
  const [query, setQuery] = useState("");
  const [mark, setMark] = useState<Mark | null>(null);
  const [signedIn, setSignedIn] = useState(true);
  useEffect(() => { askMe().then((m) => setSignedIn(m.authRequired)).catch(() => {}); }, []);
  const found = query.trim() ? searchSettings(query, { accounts: accounts.length > 0, nextcloud: ncState.available, signedIn }) : null;
  // an account's cards: those of the account whose page is open, else of the first
  const searched = (page.kind === "account" && accounts.find((a) => a.id === page.id)) || accounts[0];
  const goTo = async (e: SearchEntry) => {
    if (await onPage(e.at.kind === "account" ? { kind: "account", id: searched!.id, tab: e.at.tab } : { kind: e.at.kind })) setMark({ card: e.card, otherwise: e.otherwise });
  };
  const panelRef = useRef<HTMLElement>(null);
  useFoundCard(panelRef, mark);
  // on a phone the menu is a strip: the page shown stays in sight
  const menuRef = useRef<HTMLDivElement>(null);
  useEffect(() => { menuRef.current?.querySelector(".active")?.scrollIntoView({ block: "nearest", inline: "nearest" }); }, [page, !found]);
  const account = page.kind === "account" ? accounts.find((a) => a.id === page.id) : undefined;
  const nav = (active: boolean, onClick: () => void, label: React.ReactNode, sub?: string, open = false) => (
    <button className={`snav-item${active ? " active" : ""}${open ? " open" : ""}`} aria-current={active ? "page" : undefined} onClick={onClick}>
      <span className="snav-label">{label}</span>{sub && <span className="snav-sub">{sub}</span>}
    </button>
  );
  // a section of the menu: its heading stands out (an icon, the text's own colour), its pages sit under it on a guide line
  const group = (icon: IconName, label: string, items: React.ReactNode) => (
    <div className="snav-section">
      <div className="snav-group"><Icon name={icon} size={15} />{label}</div>
      <div className="snav-items">{items}</div>
    </div>
  );

  const pref = PREFS.find((p) => p.id === page.kind);
  let title = "", blurb = "", panel: React.ReactNode = null;
  if (pref) {
    title = pref.label; blurb = pref.blurb;
    panel = pref.id === "reading" ? <Reading /> : pref.id === "writing" ? <Writing accounts={accounts} onPage={onPage} />
      : pref.id === "notifications" ? <div className="stack"><Notifications accounts={accounts} /><Vips /></div> : pref.id === "privacy" ? <Privacy />
      : pref.id === "keyboard" ? <Keyboard /> : <Look />;
  }
  if (page.kind === "nextcloud") { title = "Nextcloud"; blurb = "Your connection to Nextcloud, and what Mail uses it for."; panel = <NextcloudSettings onCalendars={() => onPage({ kind: "dav" })} />; }
  if (page.kind === "dav") { title = "Calendars and contacts"; blurb = "Calendars for invitations, and address books for recipient suggestions: your Nextcloud's, or any CalDAV and CardDAV server's."; panel = <DavSettings accounts={accounts} />; }
  if (page.kind === "add") {
    title = "Add an account"; blurb = "Connect a mail account with its address and password: the servers are found for you. Passwords are stored encrypted.";
    panel = <AccountForm mode="add" onDone={onAdded} onCancel={accounts.length ? () => onPage({ kind: "reading" }) : undefined} />;
  } else if (page.kind === "account" && account) {
    const tab = tabOf(page.tab);
    title = `${account.name} · ${tab.label}`; blurb = tab.blurb;
    panel = tab.id === "account" ? (
      <div className="stack">
        {/* one form for the name, the address and the servers: one bar to save or discard them */}
        <AccountForm key={account.id} mode="edit" account={account} onDone={() => onChanged()} />
        <AuthservSettings key={`n-${account.id}`} account={account} />
        <RemoveAccount account={account} onRemoved={onRemoved} />
      </div>
    ) : tab.id === "senders" ? <IdentityEditor key={account.id} account={account} onChanged={onChanged} />
      : tab.id === "filters" ? <FilterSettings key={account.id} account={account} draft={page.draft} />
      : tab.id === "labels" ? <LabelSettings key={account.id} account={account} />
      : tab.id === "encryption" ? <SecuritySettings key={account.id} account={account} />
      : <IndexSettings key={account.id} account={account} onChanged={onChanged} />;
  }

  const section = pref ? "Preferences" : page.kind === "nextcloud" || page.kind === "dav" ? "Connections" : "Accounts";
  const ncSub = ncState.failed ? "Couldn't be checked" : !ncState.available ? "Not set up" : !ncState.connected ? "Not connected" : ncState.valid === false ? "Needs reconnecting" : `Connected as ${ncState.user}`;
  return (
    <div className="settings">
      <nav className="settings-nav" aria-label="Settings">
        <h2>Settings</h2>
        <div className="snav-search">
          <Icon name="search" size={14} />
          <input type="search" value={query} placeholder="Search settings" aria-label="Search settings" spellCheck={false} autoComplete="off" onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              // (Esc clears the search first, and closes Settings only after that)
              if (e.key === "Escape" && query) { e.preventDefault(); e.stopPropagation(); setQuery(""); }
              // (the same key press must not also answer the question about unsaved changes)
              else if (e.key === "Enter" && found?.[0]) { e.preventDefault(); goTo(found[0]); }
            }} />
        </div>
        {found ? (
          <div className="snav-results">
            {found.length > 0 ? (
              <ul aria-label="Settings found">
                {found.map((e) => (
                  <li key={`${placeLabel(e.at)}/${e.card}`}>{nav(false, () => goTo(e), e.card, `${e.at.kind === "account" ? `${searched!.name} · ` : ""}${placeLabel(e.at)}`)}</li>
                ))}
              </ul>
            ) : <p className="hint snav-none" role="status">No settings match “{query.trim()}”.</p>}
          </div>
        ) : <div className="snav-menu" ref={menuRef}>
        {group("settings", "Preferences", PREFS.map((p) => <div key={p.id}>{nav(page.kind === p.id, () => onPage({ kind: p.id }), p.label)}</div>))}
        {group("cloud", "Connections", <>
          {(ncState.available || ncState.failed) && nav(page.kind === "nextcloud", () => onPage({ kind: "nextcloud" }), "Nextcloud", ncSub)}
          {nav(page.kind === "dav", () => onPage({ kind: "dav" }), "Calendars and contacts")}
        </>)}
        {group("users", "Accounts", <>
          {accounts.map((a) => {
            const open = page.kind === "account" && page.id === a.id;
            return (
              <div key={a.id} className="snav-acct">
                {nav(false, () => onPage({ kind: "account", id: a.id, tab: open ? page.tab : "account" }),
                  <span className="snav-account"><span className="snav-initial" aria-hidden="true">{(a.name || a.email).trim().charAt(0).toUpperCase()}</span>{a.name}</span>, a.email, open)}
                {open && <div className="snav-tabs">{TABS.map((t) => <div key={t.id}>{nav(page.kind === "account" && page.tab === t.id, () => onPage({ kind: "account", id: a.id, tab: t.id }), t.label)}</div>)}</div>}
              </div>
            );
          })}
          {nav(page.kind === "add", () => onPage({ kind: "add" }), <span className="icon-label"><Icon name="plus" size={14} /> Add account</span>)}
        </>)}
        </div>}
      </nav>
      <Resizer cssVar="--settings-nav-w" storageKey="ncmail.w.settingsNav" min={200} max={440} label="Resize settings menu" />
      <section className="settings-panel" ref={panelRef}>
        <header className="settings-head">{section && <div className="settings-crumb">{section}</div>}<h2>{title}</h2><p className="hint">{blurb}</p></header>
        {panel}
      </section>
    </div>
  );
}

interface Mark { card: string; otherwise?: string }

/**
 * Points at the card a search chose: once its page shows it (one that asks the server may take a moment), it is opened if
 * it was folded away, scrolled to, and lit up for a moment. Found by its title, as the page writes it.
 */
function useFoundCard(panel: React.RefObject<HTMLElement | null>, mark: Mark | null) {
  useEffect(() => {
    if (!mark) return;
    let tries = 0, lit: Element | undefined, off: ReturnType<typeof setTimeout> | undefined;
    const point = (title: string | undefined) => {
      const heads: HTMLElement[] = Array.from(panel.current?.querySelectorAll<HTMLElement>("h3, .fold-card-title") ?? []);
      const card = panel.current?.querySelector(`[data-card="${title}"]`)
        ?? heads.find((h) => h.textContent?.trim() === title || h.firstChild?.textContent?.trim() === title)?.closest(".card");
      if (!card) return false;
      if (card instanceof HTMLDetailsElement) card.open = true;
      card.scrollIntoView({ block: "start", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
      card.classList.add("search-found"); lit = card;
      off = setTimeout(() => card.classList.remove("search-found"), 2500);
      return true;
    };
    // (first after the page is drawn)
    const timer = setInterval(() => { if (point(mark.card) || (++tries > 20 && (point(mark.otherwise) || tries > 40))) clearInterval(timer); }, 100);
    return () => { clearInterval(timer); clearTimeout(off); lit?.classList.remove("search-found"); };
  }, [mark, panel]);
}

/** The colour themes (themes.ts), each drawn as a small picture of the window: header, folder sidebar, list and accent. */
// the themes in three kinds, so eleven tiles read as a choice of kind first
const THEME_GROUPS: { label: string; ids: string[] }[] = [
  { label: "Basic", ids: ["auto", "light", "dark"] },
  { label: "Colour", ids: ["denim", "sapphire", "quartz", "indigo", "onyx"] },
];
// the dark look of the themes that follow the system's light or dark mode (themes/, styles.css), for the dark half of their tile
const DARK_SWATCH: Record<string, ThemeOption["swatch"]> = {
  auto: { header: "#16181b", nav: "#1d1f23", bg: "#16181b", accent: "#5aa9f0" },
};

function Preview({ swatch, dark, className = "" }: { swatch: ThemeOption["swatch"]; dark: boolean; className?: string }) {
  const line = dark ? "#ffffff33" : "#00000022";
  return (
    <span className={`tp-face ${className}`} style={{ background: swatch.bg }}>
      <span className="tp-header" style={{ background: swatch.header }} />
      <span className="tp-body">
        <span className="tp-nav" style={{ background: swatch.nav }}><span style={{ background: swatch.accent }} /></span>
        <span className="tp-main"><span style={{ background: line }} /><span style={{ background: line }} /><span className="tp-btn" style={{ background: swatch.accent }} /></span>
      </span>
    </span>
  );
}

function ThemePicker() {
  const [current, setTheme] = useSavedPref("theme");
  const grouped = new Set(THEME_GROUPS.flatMap((g) => g.ids));
  const sections = [
    ...THEME_GROUPS.map((g) => ({ label: g.label, items: THEMES.filter((t) => g.ids.includes(t.id)) })),
    { label: "", items: THEMES.filter((t) => !grouped.has(t.id)) },
  ].filter((s) => s.items.length);
  // one radio group: Tab reaches the chosen tile, the arrow keys move along all of them (and choose, as radios do)
  const order = sections.flatMap((s) => s.items);
  const focusable = order.some((t) => t.id === current) ? current : order[0]?.id;
  const tiles = useRef(new Map<string, HTMLButtonElement>());
  const onKey = (e: React.KeyboardEvent, i: number) => {
    const to = e.key === "ArrowRight" || e.key === "ArrowDown" ? (i + 1) % order.length
      : e.key === "ArrowLeft" || e.key === "ArrowUp" ? (i - 1 + order.length) % order.length
      : e.key === "Home" ? 0 : e.key === "End" ? order.length - 1 : -1;
    if (to < 0) return;
    e.preventDefault();
    const t = order[to]!;
    setTheme(t.id);
    tiles.current.get(t.id)?.focus();
  };
  const tile = (t: ThemeOption) => {
    const split = t.followsSystem && DARK_SWATCH[t.id];
    return (
      <button key={t.id} ref={(el) => { if (el) tiles.current.set(t.id, el); else tiles.current.delete(t.id); }}
        role="radio" aria-checked={current === t.id} tabIndex={t.id === focusable ? 0 : -1}
        className={`theme-option${current === t.id ? " on" : ""}`} onClick={() => setTheme(t.id)} onKeyDown={(e) => onKey(e, order.indexOf(t))}
        title={split ? `${t.label}: light or dark as your system is set` : undefined}>
        <span className="theme-preview" aria-hidden="true">
          <Preview swatch={t.swatch} dark={t.dark} />
          {split && <Preview swatch={split} dark className="tp-dark" />}
        </span>
        <span className="theme-name">{t.label}</span>
      </button>
    );
  };
  return (
    <div className="theme-groups" role="radiogroup" aria-label="Theme">
      {sections.map((s) => (
        <div key={s.label} className="theme-group">
          {s.label && <h4 className="settings-subhead">{s.label}</h4>}
          <div className="theme-grid">{s.items.map(tile)}</div>
        </div>
      ))}
    </div>
  );
}
