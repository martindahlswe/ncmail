import { useEffect, useRef, useState } from "react";
import { api } from "./api.ts";
import { askMe, refreshNc, requireNc, useNc, type Me } from "./nc.ts";
import { useIntegrations } from "./integrations.ts";
import { Icon } from "./icons.tsx";
import { useDialog, useToast } from "./ui.tsx";
import { Field, useLoad, useRun, useSavedPref } from "./settingsKit.tsx";

function SignedIn() {
  const [me, setMe] = useState<Me | null>(null);
  const loaded = useLoad(() => askMe().then(setMe), []);
  if (loaded.error) return <section className="card"><h3>Signed in</h3>{loaded.view("")}</section>;
  if (!me?.authRequired || !me.user) return null;
  return (
    <section className="card">
      <h3>Signed in</h3>
      <p className="hint">Signed in as <b>{me.user}</b>. The mail accounts you add belong to this user and are not visible to anyone else.</p>
      <p className="hint">Mail signs out when you sign out of Nextcloud.</p>
    </section>
  );
}

/** Whether people's status is shown, where this Nextcloud has it (its User status app). */
function StatusSetting() {
  const has = useIntegrations(useNc().connected)?.status;
  const [show, setShow] = useSavedPref("ncStatus");
  if (!has) return null;
  return (
    <label className="check-row">
      <input type="checkbox" checked={show} onChange={(e) => setShow(e.target.checked)} />
      <span><b>Show people's status from Nextcloud</b>
        <span className="field-hint">A dot on the picture of people who have an account on your Nextcloud (online, away, do not disturb), with their status message. Their own Nextcloud settings decide what you see.</span></span>
    </label>
  );
}

/** Settings > Nextcloud: the connection (made with Nextcloud's login flow), and what Mail uses it for. */
export function NextcloudSettings({ onCalendars }: { onCalendars: () => void }) {
  const nc = useNc();
  const loaded = useLoad(requireNc, []);
  const toast = useToast();
  const dialog = useDialog();
  const [busy, setBusy] = useState(false), [err, setErr] = useState(""), [waiting, setWaiting] = useState(false);
  const [user, setUser] = useState(""), [pw, setPw] = useState("");
  const off = useRun();
  const timer = useRef<ReturnType<typeof setInterval> | undefined>(undefined);
  useEffect(() => () => clearInterval(timer.current), []);

  const connect = async () => {
    setErr(""); setBusy(true);
    try {
      const { id, loginUrl } = await api<{ id: string; loginUrl: string }>("/nextcloud/connect", { method: "POST" });
      window.open(loginUrl, "_blank", "noopener");
      setWaiting(true);
      let tries = 0;
      timer.current = setInterval(async () => {
        if (++tries > 600) { clearInterval(timer.current); setWaiting(false); setErr("The sign-in took too long. Try again."); return; }
        try { const r = await api<{ connected: boolean }>("/nextcloud/connect/poll", { method: "POST", body: JSON.stringify({ id }) }); if (r.connected) { clearInterval(timer.current); setWaiting(false); await refreshNc(); toast({ kind: "success", message: "Connected to Nextcloud" }); } }
        catch (e: any) { clearInterval(timer.current); setWaiting(false); setErr(e.message); }
      }, 2000);
    } catch (e: any) { setErr(e.message); }
    setBusy(false);
  };
  const withPassword = async () => {
    setErr(""); setBusy(true);
    try { await api("/nextcloud/connect-password", { method: "POST", body: JSON.stringify({ username: user, password: pw }) }); setPw(""); await refreshNc(); toast({ kind: "success", message: "Connected to Nextcloud" }); }
    catch (e: any) { setErr(e.message); }
    setBusy(false);
  };
  const disconnect = async () => {
    if (!(await dialog.confirm({ title: "Disconnect from Nextcloud?", message: "Attaching from Files, saving to Files, and your Nextcloud calendars and contacts stop until you connect again. Mail takes its app password back.", confirmLabel: "Disconnect", danger: true }))) return;
    await off.run(async () => { await api("/nextcloud", { method: "DELETE" }); await refreshNc(); }, "Disconnected from Nextcloud");
  };
  const revoked = nc.connected && nc.valid === false;

  const signIn = (label: string) => (
    <>
      <div className="row"><button className="btn primary" disabled={busy || waiting} onClick={connect}><Icon name="cloud" size={16} /> {waiting ? "Waiting for you to approve in Nextcloud…" : label}</button></div>
      {waiting && <p className="hint">A Nextcloud tab opened. Sign in there if asked and choose <b>Grant access</b>. If no tab opened, allow pop-ups for this site and try again.</p>}
      <details className="manual">
        <summary><Icon name="chevronRight" size={14} />Or enter an app password yourself</summary>
        <form className="form-grid g2" onSubmit={(e) => { e.preventDefault(); withPassword(); }}>
          <Field label="User name"><input value={user} onChange={(e) => setUser(e.target.value)} autoComplete="off" /></Field>
          <Field label="App password"><input type="password" value={pw} onChange={(e) => setPw(e.target.value)} autoComplete="new-password" /></Field>
          <div><button className="btn" disabled={busy || !user || !pw}>Connect</button></div>
        </form>
      </details>
    </>
  );

  return (
    <div className="stack">
      <SignedIn />
      {!nc.available && (loaded.loading || loaded.error) && <section className="card"><h3>Connection</h3>{loaded.view("Asking about your Nextcloud…")}</section>}
      {nc.available && <section className="card">
        <h3 className="icon-label">Connection {nc.connected && (revoked ? <span className="chip warn">Needs reconnecting</span> : <span className="chip ok">Connected as {nc.user}</span>)}</h3>
        <p className="hint">
          Nextcloud gives Mail an app password, not your own, and you can revoke it any time under Nextcloud settings → Security.
        </p>
        {revoked && (
          <div className="note warning">Nextcloud no longer accepts Mail's app password (it was probably revoked in Nextcloud). Files, and your Nextcloud calendars and contacts, stop working until you connect again.</div>
        )}
        {nc.connected ? (
          <>
            {revoked && signIn("Reconnect to Nextcloud")}
            <div className="row"><button className="btn danger" disabled={off.busy} onClick={disconnect}>Disconnect…</button></div>
          </>
        ) : signIn("Connect to Nextcloud")}
        {err && <div className="note error" role="alert">{err}</div>}
        {off.note}
      </section>}
      {nc.available && <section className="card">
        <h3>Used for</h3>
        <dl className="used-for">
          <dt><Icon name="paperclip" size={16} /> Files</dt><dd>Attach a file from Nextcloud, or save an attachment to it.</dd>
          <dt><Icon name="calendar" size={16} /> Calendars and contacts</dt>
          <dd>Your Nextcloud calendars for invitations, and your contacts as recipient suggestions (and "Add to contacts").{" "}
            <button className="btn link inline" onClick={onCalendars}>Choose calendars and address books</button></dd>
          <dt><Icon name="video" size={16} /> Talk</dt><dd>Join meeting links in mail and invitations, share a message to a conversation, and message people who have an account there.</dd>
        </dl>
        <StatusSetting />
      </section>}
    </div>
  );
}
