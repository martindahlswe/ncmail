import { useEffect, useMemo, useState } from "react";
import type { AccountSummary } from "@ncmail/shared";
import { api, folderPath, isShared, sortFolders, type Folder } from "./api.ts";
import { fmtTime, fmtWeekday, fmtWith } from "./format.ts";
import { Field, SaveBar, useLoad, useRun, useUnsaved } from "./settingsKit.tsx";
import { askMe } from "./nc.ts";

/**
 * New mail as Nextcloud notifications, and the rules for which mail notifies (the service applies them where the
 * notification is made, so they hold with no Mail tab open): per account, per folder, and quiet hours.
 */

export type AccountMode = "all" | "vips" | "none";
/** Quiet hours: evenings of `days` from `from` to `to`, and all of each of `allDay`; 0 is Sunday. Times in `timeZone`. */
export interface Quiet { on: boolean; from: string; to: string; days: number[]; allDay: number[]; vipsThrough: boolean; timeZone: string }
export interface NotifyRules {
  accounts: Record<string, AccountMode>;
  /** folder id → on or off, where it differs from the default (an Inbox of your own on, any other folder off) */
  folders: Record<string, boolean>;
  quiet: Quiet;
}

const MODES: [AccountMode, string][] = [["all", "All new mail"], ["vips", "Only from VIPs"], ["none", "None"]];
/** Monday first; the numbers are the service's (0 Sunday). 4 January 2026 was a Sunday. */
const WEEK = [1, 2, 3, 4, 5, 6, 0];
const dayDate = (n: number) => new Date(2026, 0, 4 + n);
/** Every quarter of an hour, as "HH:MM". */
const TIMES = Array.from({ length: 96 }, (_, i) => `${String(Math.floor(i / 4)).padStart(2, "0")}:${String((i % 4) * 15).padStart(2, "0")}`);
const timeLabel = (hhmm: string) => { const [h, m] = hhmm.split(":").map(Number); return fmtTime(new Date(2026, 0, 5, h, m)); };
const browserZone = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; } catch { return "UTC"; } };

const isInbox = (f: Folder) => f.specialUse === "\\Inbox" && !isShared(f);
/** Whether new mail in the folder notifies: its own choice, else on for an Inbox of your own. */
const folderOn = (r: NotifyRules, f: Folder) => r.folders[f.id] ?? isInbox(f);
const NEVER = new Set(["\\Sent", "\\Drafts", "\\Trash", "\\Junk", "\\All"]);

/** Which of an account's folders notify: the Inbox unless switched off, any other (filtered into, or shared) when switched on. */
function FolderChoices({ account, rules, change }: { account: AccountSummary; rules: NotifyRules; change: (folders: Record<string, boolean | null>) => void }) {
  const [folders, setFolders] = useState<Folder[] | null>(null);
  const loaded = useLoad(() => api<Folder[]>(`/accounts/${account.id}/folders`).then(setFolders), [account.id]);
  if (!folders) return loaded.view("Loading folders…");
  const list = sortFolders(folders.filter((f) => f.selectable && !NEVER.has(f.specialUse ?? "")));
  if (!list.length) return <p className="hint">No folders yet.</p>;
  return (
    <div className="notify-folders" role="group" aria-label={`Folders of ${account.name} that notify`}>
      {list.map((f) => (
        <label key={f.id} className="check-row">
          <input type="checkbox" checked={folderOn(rules, f)} onChange={(e) =>
            // only what differs from the default is kept
            change({ [f.id]: e.target.checked === isInbox(f) ? null : e.target.checked })} />
          <span>{folderPath(f)}{isShared(f) && <span className="field-hint">{f.sharedOwner ? `Shared by ${f.sharedOwner}` : "Shared folder"}</span>}</span>
        </label>
      ))}
    </div>
  );
}

/** One account's choice of new mail, and its folders. */
function AccountRule({ account, rules, change }: { account: AccountSummary; rules: NotifyRules; change: (patch: Partial<{ accounts: Record<string, AccountMode>; folders: Record<string, boolean | null> }>) => void }) {
  const [open, setOpen] = useState(false);
  const mode = rules.accounts[account.id] ?? "all";
  return (
    <div className="notify-account">
      <div className="notify-account-head">
        <span className="notify-account-name"><b>{account.name}</b><span className="field-hint">{account.email}</span></span>
        <select className="w-auto" aria-label={`Which new mail of ${account.name} notifies`} value={mode}
          onChange={(e) => change({ accounts: { [account.id]: e.target.value as AccountMode } })}>
          {MODES.map(([v, label]) => <option key={v} value={v}>{label}</option>)}
        </select>
        {mode !== "none" && (
          <button type="button" className="btn sm" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "Hide folders" : "Choose folders"}</button>
        )}
      </div>
      {open && mode !== "none" && <FolderChoices account={account} rules={rules} change={(folders) => change({ folders })} />}
    </div>
  );
}

/** Days picked as toggle buttons. */
function DayPicker({ label, value, onChange }: { label: string; value: number[]; onChange: (days: number[]) => void }) {
  return (
    <div className="seg" role="group" aria-label={label}>
      {WEEK.map((n) => {
        const on = value.includes(n);
        return <button key={n} type="button" className={on ? "on" : ""} aria-pressed={on} title={fmtWith(dayDate(n), { weekday: "long" })}
          onClick={() => onChange(on ? value.filter((x) => x !== n) : [...value, n].sort())}>{fmtWeekday(dayDate(n))}</button>;
      })}
    </div>
  );
}

/** A time of day in quarter hours, shown as the Dates and times setting shows times. */
function TimeSelect({ label, value, onChange }: { label: string; value: string; onChange: (v: string) => void }) {
  const options = TIMES.includes(value) ? TIMES : [...TIMES, value].sort();
  return (
    <select className="w-auto" aria-label={label} value={value} onChange={(e) => onChange(e.target.value)}>
      {options.map((t) => <option key={t} value={t}>{timeLabel(t)}</option>)}
    </select>
  );
}

const sameQuiet = (a: Quiet, b: Quiet) => JSON.stringify(a) === JSON.stringify(b);

/** Quiet hours: a form, saved with the bar under it. */
function QuietHours({ saved, onSaved }: { saved: Quiet; onSaved: (r: NotifyRules) => void }) {
  const [draft, setDraft] = useState<Quiet>(saved);
  const savedKey = JSON.stringify(saved);
  // (saving another rule answers with all of them: only a real change of the saved hours replaces the form)
  useEffect(() => setDraft(JSON.parse(savedKey) as Quiet), [savedKey]);
  const { run, busy, note } = useRun();
  const dirty = !sameQuiet(draft, saved);
  useUnsaved(dirty, "quiet hours");
  const set = (p: Partial<Quiet>) => setDraft({ ...draft, ...p });
  const here = useMemo(browserZone, []);
  const save = () => run(async () => {
    onSaved(await api<NotifyRules>("/notify-rules", { method: "PATCH", body: JSON.stringify({ quiet: draft }) }));
  }, "Saved");
  return (
    <section className="card">
      <h3>Quiet hours</h3>
      <label className="check-row">
        {/* switched on here first: the hours are this browser's time zone's */}
        <input type="checkbox" checked={draft.on} onChange={(e) => set(e.target.checked && !saved.on ? { on: true, timeZone: here } : { on: e.target.checked })} />
        <span><b>No banners or sounds for new mail at these times</b>
          <span className="field-hint">New mail isn't shown as a notification then; the unread count still shows it.</span></span>
      </label>
      {draft.on && (
        <div className="notify-quiet">
          <div className="row">
            <Field label="From"><TimeSelect label="From" value={draft.from} onChange={(from) => set({ from })} /></Field>
            <Field label="To"><TimeSelect label="To" value={draft.to} onChange={(to) => set({ to })} /></Field>
          </div>
          <Field group label="Evenings of" hint="When the hours end the next morning, that morning is quiet too.">
            <DayPicker label="Evenings with quiet hours" value={draft.days} onChange={(days) => set({ days })} />
          </Field>
          <Field group label="All day on">
            <DayPicker label="Days that are quiet all day" value={draft.allDay} onChange={(allDay) => set({ allDay })} />
          </Field>
          <label className="check-row">
            <input type="checkbox" checked={draft.vipsThrough} onChange={(e) => set({ vipsThrough: e.target.checked })} />
            <span><b>VIPs still get through</b><span className="field-hint">Mail from your VIPs notifies as usual during quiet hours.</span></span>
          </label>
          <p className="hint">
            The times are in {draft.timeZone === "UTC" ? "UTC" : `the ${draft.timeZone} time zone`}.{" "}
            {draft.timeZone !== here && <button type="button" className="btn link" onClick={() => set({ timeZone: here })}>Use this browser's time zone ({here})</button>}
          </p>
        </div>
      )}
      {note}
      {dirty && <SaveBar busy={busy} onDiscard={() => setDraft(saved)} onSave={save} />}
    </section>
  );
}

/** New mail as Nextcloud notifications, which accounts and folders notify, and quiet hours. Kept on the server. */
export function Notifications({ accounts }: { accounts: AccountSummary[] }) {
  const [me, setMe] = useState<{ authRequired: boolean } | null>(null);
  const [on, setOn] = useState<boolean | null>(null);
  const [rules, setRules] = useState<NotifyRules | null>(null);
  const { run, note } = useRun();
  const loaded = useLoad(() => Promise.all([askMe().then(setMe), api<{ notifyNewMail: boolean }>("/prefs").then((p) => setOn(p.notifyNewMail))]), []);
  const rulesLoaded = useLoad(() => api<NotifyRules>("/notify-rules").then(setRules), []);
  if (me && !me.authRequired) return null; // nobody is signed in through Nextcloud: nowhere to notify
  if (!me || on === null) return <section className="card"><h3>Notifications</h3>{loaded.view("Loading the notification settings…")}</section>;
  const change = async (v: boolean) => {
    setOn(v);
    if (!(await run(() => api("/prefs", { method: "PATCH", body: JSON.stringify({ notifyNewMail: v }) }), "Saved"))) setOn(!v);
  };
  const changeRules = async (patch: Partial<{ accounts: Record<string, AccountMode>; folders: Record<string, boolean | null> }>) => {
    if (!rules) return;
    const before = rules;
    // shown at once, while the server saves it
    const folders = { ...rules.folders };
    for (const [id, v] of Object.entries(patch.folders ?? {})) { if (v === null) delete folders[id]; else folders[id] = v; }
    setRules({ ...rules, accounts: { ...rules.accounts, ...patch.accounts }, folders });
    if (!(await run(async () => setRules(await api<NotifyRules>("/notify-rules", { method: "PATCH", body: JSON.stringify(patch) })), "Saved"))) setRules(before);
  };
  return (
    <>
      <section className="card">
        <h3>Notifications</h3>
        <label className="check-row">
          <input type="checkbox" checked={on} onChange={(e) => change(e.target.checked)} />
          <span><b>Notify me in Nextcloud about new mail</b>
            <span className="field-hint">New unread mail in your inboxes appears in Nextcloud's notifications, with the sender and subject. It goes away once you read the message.</span></span>
        </label>
        {on && !rules && rulesLoaded.view("Loading which mail notifies…")}
        {on && rules && accounts.length > 0 && (
          <Field group label="New mail from these accounts"
            hint="With the split inbox on, only Important mail in the Inbox notifies; mail from VIPs always does. Switch on a folder to hear about mail that a filter files there, or that arrives in a folder shared with you.">
            <div className="notify-accounts">
              {accounts.map((a) => <AccountRule key={a.id} account={a} rules={rules} change={changeRules} />)}
            </div>
          </Field>
        )}
        {note}
      </section>
      {on && rules && <QuietHours saved={rules.quiet} onSaved={setRules} />}
    </>
  );
}
