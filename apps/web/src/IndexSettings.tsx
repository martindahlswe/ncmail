import { useEffect, useState } from "react";
import type { AccountSummary } from "@ncmail/shared";
import { api } from "./api.ts";
import { useDialog } from "./ui.tsx";
import { Field, useLoad, useRun } from "./settingsKit.tsx";

const WINDOWS: [number | "default", string][] = [["default", "Recommended (the last 2 years)"], [6, "The last 6 months"], [12, "The last year"], [36, "The last 3 years"], [0, "Everything"]];

/** How much mail the first sync brings in. Older mail stays on the server: it is searched there, and can be loaded any time. */
function SyncWindow({ account }: { account: AccountSummary }) {
  const [st, setSt] = useState<{ months: number | null; default: number; olderOnServer: number } | null>(null);
  const { run, busy, note } = useRun();
  const load = () => api<NonNullable<typeof st>>(`/accounts/${account.id}/sync-window`).then(setSt);
  const loaded = useLoad(load, [account.id]);
  const value = st?.months == null ? "default" : String(st.months);
  const save = (v: string, loadNow = false) => run(async () => {
    await api(`/accounts/${account.id}/sync-window`, { method: "PUT", body: JSON.stringify({ months: v === "default" ? null : Number(v), loadNow }) });
    await load();
  }, loadNow ? "Loading older mail in the background" : "Saved");
  return (
    <section className="card">
      <h3>How much mail to keep in sync</h3>
      <p className="hint">
        The first time a folder is opened, only recent mail is copied into this app, so a huge mailbox is ready in moments and does not slow the mail server.
        Older mail stays on the server: searching still finds it (the newest matches are added as you search), and you can load it at any time.
      </p>
      {!st ? loaded.view("Loading how much is kept in sync…") : (
        <Field label="When a folder is first synced, bring in" hint="Applies to folders that have not been synced yet. Folders that are already synced keep what they have.">
          <select className="w-medium" value={value} disabled={busy} onChange={(e) => save(e.target.value)}>
            {WINDOWS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </select>
        </Field>
      )}
      {st && st.olderOnServer > 0 && (
        <div className="row">
          <span className="hint">{st.olderOnServer.toLocaleString()} older messages are still only on the server.</span>
          <button className="btn" disabled={busy} onClick={() => save(value, true)}>Load them all now</button>
        </div>
      )}
      {note}
    </section>
  );
}

/** New mail in folders other than the Inbox: a few extra connections listen to the busiest ones (apps/api/src/idle.ts). */
function OtherFolders({ account }: { account: AccountSummary }) {
  const [st, setSt] = useState<{ extra: number; max: number; mode: string; paused: boolean; folders: string[] } | null>(null);
  const { run, busy, note } = useRun();
  const url = `/accounts/${account.id}/watch`;
  const load = () => api<NonNullable<typeof st>>(url).then(setSt);
  const loaded = useLoad(load, [url]);
  useEffect(() => { const t = setInterval(() => { load().catch(() => {}); }, 5000); return () => clearInterval(t); }, [url]); // eslint-disable-line react-hooks/exhaustive-deps -- (the connections come and go)
  const save = (extra: number) => run(async () => { setSt(await api(url, { method: "PUT", body: JSON.stringify({ extra }) })); }, "Saved");
  if (st?.max === 0) return null; // switched off by the administrator: nothing to choose
  const now = !st ? "" : st.mode === "poll" ? "This mail server cannot announce new mail; folders are checked every few minutes."
    : st.paused ? "Your mail server doesn't allow more connections right now, so the other folders are checked every few minutes."
    : st.folders.length ? `Watched now: ${st.folders.join(", ")}.` : "";
  return (
    <section className="card">
      <h3>New mail in other folders</h3>
      <p className="hint">
        New mail in the Inbox shows up at once. For mail that filters put in other folders, the app can keep extra connections open to the
        folders that got the most mail lately; the rest are checked every few minutes.
      </p>
      {loaded.view("Loading the watched folders")}
      {st && <Field label="Extra connections" hint={now || undefined}>
        <select className="w-medium" aria-label="Extra connections" value={st.extra} disabled={busy} onChange={(e) => save(Number(e.target.value))}>
          {Array.from({ length: st.max }, (_, i) => st.max - i).map((n) => <option key={n} value={n}>{n === st.max ? `Up to ${n} (recommended)` : n}</option>)}
          <option value={0}>None (check other folders every few minutes)</option>
        </select>
      </Field>}
      {note}
    </section>
  );
}

/** Opt-in local index of message text: toggle, progress, and what it does. */
export function IndexSettings({ account, onChanged }: { account: AccountSummary; onChanged: () => void }) {
  const dialog = useDialog();
  const [st, setSt] = useState<{ enabled: boolean; total: number; indexed: number; running: boolean } | null>(null);
  const { run, busy, note } = useRun();
  const load = () => api<NonNullable<typeof st>>(`/accounts/${account.id}/index`).then(setSt);
  const loaded = useLoad(load, [account.id]);
  useEffect(() => { const t = setInterval(() => load().catch(() => {}), 3000); return () => clearInterval(t); }, [account.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const set = (enabled: boolean) => run(async () => { setSt(await api(`/accounts/${account.id}/index`, { method: "PATCH", body: JSON.stringify({ enabled }) })); onChanged(); },
    enabled ? "Indexing message text in the background" : "The text index is turned off and deleted");
  const turnOff = async () => {
    if (await dialog.confirm({ title: "Turn off and delete this account's text index?", message: "Searching message text will need the mail server again until you turn it back on.", confirmLabel: "Turn off and delete", danger: true }))
      await set(false);
  };
  const pct = st && st.total ? Math.floor((st.indexed / st.total) * 100) : 0;

  return (
    <div className="stack">
      <SyncWindow account={account} />
      <OtherFolders account={account} />
      <section className="card">
        <h3>Search inside message text</h3>
        <p className="hint">
          Search always covers sender, recipients and subject. Turn this on to also search inside message text, instantly.
          Each message is downloaded once (read-only, nothing is marked as read) and a word index is stored in this app's database. Junk and Trash are skipped.
        </p>
        {!st ? loaded.view("Loading the text index…") : st.enabled ? (
          <>
            <div className="progress" role="progressbar" aria-label="Messages indexed" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}><div style={{ width: `${pct}%` }} /></div>
            <div className="hint">
              {st.indexed.toLocaleString()} of {st.total.toLocaleString()} messages indexed ({pct}%)
              {st.indexed < st.total ? (st.running ? " · working…" : " · waiting for the next run") : " · up to date"}
            </div>
            <div><button className="btn" disabled={busy} onClick={turnOff}>Turn off…</button></div>
          </>
        ) : (
          <div><button className="btn primary" disabled={busy} onClick={() => set(true)}>{busy ? "Starting…" : "Turn on message text index"}</button></div>
        )}
        {note}
      </section>
    </div>
  );
}
