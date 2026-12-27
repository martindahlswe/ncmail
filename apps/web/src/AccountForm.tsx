import { useEffect, useRef, useState } from "react";
import type { AccountSummary, ServerConfig, TestResult } from "@ncmail/shared";
import { presets } from "@ncmail/shared/src/presets.ts";
import { api } from "./api.ts";
import { Icon } from "./icons.tsx";
import { Field, Fold, SECURITY_OPTIONS, SaveBar, useSaved, useUnsaved } from "./settingsKit.tsx";

interface MailServer { host: string; port: number; security: ServerConfig["security"] }
interface MailPresets {
  allowCustom: boolean; suggested: string | null; user: { uid: string; email: string; name: string };
  servers: { id: string; name: string; domains: string[]; username: "email" | "local" | "uid"; imap: MailServer; smtp: MailServer; sieve?: MailServer }[];
}

const blank = (port: number, security: ServerConfig["security"]): ServerConfig => ({ host: "", port, security, username: "", password: "" });
const fromSummary = (s: AccountSummary["imap"]): ServerConfig => ({ ...s, password: "" });

function ServerFields({ title, help, v, set, keepPassword }: { title: string; help: string; v: ServerConfig; set: (s: ServerConfig) => void; keepPassword?: boolean }) {
  const f = (k: keyof ServerConfig) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) =>
    set({ ...v, [k]: k === "port" ? Number(e.target.value) : e.target.value });
  const serverField = <Field label="Server"><input aria-label={`${title} server`} placeholder="mail.example.com" value={v.host} onChange={f("host")} /></Field>;
  const portField = <Field label="Port"><input aria-label={`${title} port`} type="number" value={v.port} onChange={f("port")} /></Field>;
  const securityField = (
    <Field label="Security">
      <select aria-label={`${title} security`} value={v.security} onChange={f("security")}>
        {SECURITY_OPTIONS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
      </select>
    </Field>
  );
  return (
    <section className="card">
      <h3>{title}</h3>
      <p className="hint">{help}</p>
      {/* an account's servers (keepPassword): the port and security are folded away, as they rarely change, unless the
          connection isn't encrypted; a new account's are entered with the server */}
      {keepPassword ? <>
        {serverField}
        <Fold title="Port and security" summary={`${v.port} · ${SECURITY_OPTIONS.find(([k]) => k === v.security)?.[1] ?? v.security}`} open={v.security === "none"}>
          <div className="form-grid g2">{portField}{securityField}</div>
        </Fold>
      </> : <div className="form-grid g3 servers">{serverField}{portField}{securityField}</div>}
      <div className="form-grid g2">
        <Field label="User name"><input aria-label={`${title} user name`} value={v.username} onChange={f("username")} autoComplete="off" /></Field>
        <Field label="Password" hint={keepPassword ? "Leave blank to keep the current password" : undefined}>
          <input aria-label={`${title} password`} type="password" autoComplete="new-password" value={v.password} onChange={f("password")} />
        </Field>
      </div>
    </section>
  );
}

export type AccountFormMode = "add" | "edit";

/**
 * One form, two jobs:
 *  - add:   everything, for a new account
 *  - edit:  the account's label, its primary address and its IMAP/SMTP settings, with one bar to save or discard them (blank
 *           passwords keep the stored ones; changed servers must be tested before saving)
 */
export function AccountForm({ account, mode, onDone, onCancel }: {
  account?: AccountSummary; mode: AccountFormMode; onDone: (a: AccountSummary) => void; onCancel?: () => void;
}) {
  const [label, setLabel] = useState(account?.name ?? "");
  const [senderName, setSenderName] = useState("");
  const [email, setEmail] = useState(account?.email ?? "");
  const [imap, setImap] = useState<ServerConfig>(account ? fromSummary(account.imap) : blank(993, "tls"));
  const [smtp, setSmtp] = useState<ServerConfig>(account ? fromSummary(account.smtp) : blank(465, "tls"));
  const [result, setResult] = useState<TestResult | null>(null);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const saved = useSaved();
  // adding: the servers are looked up from the address; entering them by hand is folded away until needed
  const [manual, setManual] = useState(false);

  // Servers an administrator set up for this installation: the user then only needs their address and password.
  const [pre, setPre] = useState<MailPresets | null>(null);
  const [pid, setPid] = useState("");
  useEffect(() => {
    if (mode !== "add") return;
    api<MailPresets>("/mail-presets").then((p) => {
      setPre(p);
      setPid(p.suggested ?? (!p.allowCustom ? p.servers[0]?.id ?? "" : ""));
      if (p.user.email) setEmail((e) => e || p.user.email);
      if (p.user.name) setSenderName((n) => n || p.user.name);
    }).catch((e) => setErr(e.message));
  }, [mode]);
  const chosen = pre?.servers.find((x) => x.id === pid);
  const loginFor = (c: MailPresets["servers"][number], mail: string) => (c.username === "uid" ? pre!.user.uid : c.username === "local" ? mail.split("@")[0]! : mail);
  useEffect(() => {
    if (!chosen) return;
    lookups.current++; setLookup(null); // an answer still on its way is not for these servers
    setImap((v) => ({ ...v, host: chosen.imap.host, port: chosen.imap.port, security: chosen.imap.security, username: loginFor(chosen, email) }));
    setSmtp((v) => ({ ...v, host: chosen.smtp.host, port: chosen.smtp.port, security: chosen.smtp.security, username: loginFor(chosen, email) }));
  }, [pid, email, pre]); // eslint-disable-line react-hooks/exhaustive-deps

  // A test result only describes the settings it was run with.
  useEffect(() => setResult(null), [imap, smtp]);

  const connChanged = mode === "add" || (!!account && (["host", "port", "security", "username"] as const).some((k) => imap[k] !== account.imap[k] || smtp[k] !== account.smtp[k])) || !!imap.password || !!smtp.password;
  const tested = !!result?.imap.ok && !!result?.smtp.ok;
  const dirty = mode === "add" || label !== account?.name || email !== account?.email || connChanged;
  const canSave = !!label && !!email && (!connChanged || tested) && dirty;
  // adding takes the address, a password and a name: the servers come from the lookup (or are entered by hand), and the
  // connection is tested on the way
  const canAdd = !!email.includes("@") && !!senderName.trim() && !!imap.password && !!imap.host && !!smtp.host && !!imap.username && !!smtp.username;
  const mailboxWillReset = mode === "edit" && account && (imap.host.toLowerCase() !== account.imap.host.toLowerCase() || imap.username.toLowerCase() !== account.imap.username.toLowerCase());

  const preset = (k: string) => {
    const p = presets[k]; if (!p) return;
    lookups.current++; setLookup(null);
    filled.current = { ...filled.current, imap: "", smtp: "" }; // picked by hand
    setImap({ ...imap, host: p.imap[0], port: p.imap[1], security: "tls" });
    setSmtp({ ...smtp, host: p.smtp[0], port: p.smtp[1], security: p.smtp[1] === 465 ? "tls" : "starttls" });
  };
  // The servers for the address, looked up as mail apps do (the domain's autoconfig file, Thunderbird's list, its DNS records,
  // its autodiscover file, then mail servers answering at the usual names), when no server set up by the administrator
  // applies and the servers are still empty. The password is not sent anywhere for this.
  const [lookup, setLookup] = useState<{ state: "busy" | "found" | "none" | "error"; text: string } | null>(null);
  // What a lookup or the address filled in, which goes when the address changes: it was for the address before. The count
  // tells a late answer from the latest one.
  const filled = useRef({ user: "", imap: "", smtp: "" });
  const lookups = useRef(0);
  const changeEmail = (mail: string) => {
    setEmail(mail);
    if (mode !== "add" || chosen || mail === email) return;
    lookups.current++; setLookup(null);
    const was = filled.current;
    filled.current = { user: "", imap: "", smtp: "" };
    // servers and user names entered by hand stay
    const without = (v: ServerConfig, host: string, empty: ServerConfig): ServerConfig => ({
      ...v,
      ...(host && v.host === host ? { host: "", port: empty.port, security: empty.security } : {}),
      ...(was.user && v.username === was.user ? { username: "" } : {}),
    });
    setImap((v) => without(v, was.imap, blank(993, "tls")));
    setSmtp((v) => without(v, was.smtp, blank(465, "tls")));
  };
  const lookUp = async (mail = email, force = false) => {
    if (mode !== "add" || chosen || !mail.includes("@") || (pre && !pre.allowCustom)) return;
    if (!force && imap.host) return;
    const mine = ++lookups.current;
    setLookup({ state: "busy", text: `Looking up the mail servers for ${mail.split("@").pop()}…` });
    try {
      const r = await api<{ domain: string; found: null | { source: string; from: string; name?: string; username: "email" | "local"; imap: MailServer; smtp: MailServer } }>(`/mail-presets/lookup?email=${encodeURIComponent(mail)}`);
      if (mine !== lookups.current) return;
      if (!r.found) { setManual(true); setLookup({ state: "none", text: `No published settings for ${r.domain}. Choose a provider or enter the servers below; your mail provider's help pages list them.` }); return; }
      const f = r.found, login = f.username === "local" ? mail.split("@")[0]! : mail;
      const where = `${f.imap.host}:${f.imap.port} and ${f.smtp.host}:${f.smtp.port}`;
      if (f.imap.security === "none" || f.smtp.security === "none") {
        // unencrypted: never filled in, the password would cross the network readable (the service leaves these out itself)
        setManual(true);
        setLookup({ state: "none", text: `The servers found for ${r.domain} (${where}) don't encrypt the connection, so they were not filled in. Enter encrypted servers below; your mail provider's help pages list them.` });
        return;
      }
      filled.current = { user: login, imap: f.imap.host, smtp: f.smtp.host };
      setImap((v) => ({ ...v, host: f.imap.host, port: f.imap.port, security: f.imap.security, username: login }));
      setSmtp((v) => ({ ...v, host: f.smtp.host, port: f.smtp.port, security: f.smtp.security, username: login }));
      // Not published by the domain itself, or named by an answer that anyone who can change DNS answers could have given:
      // shown, to be checked before the password goes there.
      const check = f.source === "guess" ? `No published settings for ${r.domain}, but mail servers answered at ${where}.`
        : f.source === "srv-elsewhere" ? `The DNS records of ${r.domain} point to servers elsewhere (${where}).`
        : f.source === "autodiscover-elsewhere" ? `${r.domain} sent the settings lookup to ${f.from}, outside the domain, which named the servers ${where}.` : "";
      if (check) { setManual(true); setLookup({ state: "found", text: `${check} Check them below before adding the account.` }); return; }
      const from = f.source === "autoconfig" ? `its own settings file (${f.from})` : f.source === "srv" ? "its DNS records"
        : f.source === "autodiscover" ? `its Microsoft autodiscover file (${f.from})` : f.from || "Thunderbird's list of mail providers";
      setLookup({ state: "found", text: `Found the servers${f.name ? ` for ${f.name}` : ""} (${where}) in ${from}.` });
    } catch (e: any) { if (mine !== lookups.current) return; setManual(true); setLookup({ state: "error", text: e.message }); }
  };
  const autofill = () => {
    if (mode !== "add" || chosen) return;
    if (!filled.current.user) filled.current.user = email;
    setImap((s) => ({ ...s, username: s.username || email }));
    setSmtp((s) => ({ ...s, username: s.username || email, password: s.password || imap.password }));
    void lookUp();
  };
  const reset = () => {
    if (!account) return;
    setLabel(account.name); setEmail(account.email); setImap(fromSummary(account.imap)); setSmtp(fromSummary(account.smtp)); setResult(null); setErr("");
  };
  const run = async (fn: () => Promise<void>) => { setBusy(true); setErr(""); try { await fn(); } catch (e: any) { setErr(e.message); } setBusy(false); };
  // leaving with edits asks first (Settings > confirmDiscard)
  useUnsaved(mode === "add" ? !!imap.password : dirty,
    mode === "add" ? "the new account" : "the account settings",
    mode === "add" ? "You started adding an account but haven't added it." : "You changed them but haven't saved them.");

  const test = () => run(async () => setResult(await api<TestResult>("/accounts/test", { method: "POST", body: JSON.stringify({ accountId: account?.id, imap, smtp }) })));
  const save = () => run(async () => {
    if (mode === "add") {
      // test first (unless just done): only an account whose servers both answer is added
      let r = tested ? result! : null;
      if (!r) { r = await api<TestResult>("/accounts/test", { method: "POST", body: JSON.stringify({ imap, smtp }) }); setResult(r); }
      if (!r.imap.ok || !r.smtp.ok) { if (!chosen) setManual(true); return; }
      const a = await api<AccountSummary>("/accounts", { method: "POST", body: JSON.stringify({ name: label.trim() || email, senderName, email, imap, smtp }) });
      await api(`/accounts/${a.id}/sync`, { method: "POST" });
      onDone(a);
    } else {
      const a = await api<AccountSummary>(`/accounts/${account!.id}`, { method: "PATCH", body: JSON.stringify({ name: label, email, imap, smtp }) });
      const detailsChanged = label !== account!.name || email !== account!.email;
      saved(!detailsChanged ? "Server settings saved" : connChanged ? "Account saved" : "Account details saved"); setResult(null); setImap((s) => ({ ...s, password: "" })); setSmtp((s) => ({ ...s, password: "" }));
      onDone(a);
    }
  });

  const password = (
    <input aria-label="Mail password" type="password" autoComplete="new-password" value={imap.password}
      onChange={(e) => { setImap({ ...imap, password: e.target.value }); setSmtp({ ...smtp, password: e.target.value }); }} />
  );
  const providerPick = mode === "add" && !chosen && (
    <Field label="Start from a provider">
      <select aria-label="Provider preset" onChange={(e) => preset(e.target.value)} defaultValue="">
        <option value="" disabled>Choose a provider to fill in the servers…</option>
        {Object.keys(presets).map((k) => <option key={k}>{k}</option>)}
      </select>
    </Field>
  );
  const servers = !chosen && (
    <>
      <ServerFields title="Incoming mail (IMAP)" help="Where your mail is read from." v={imap} set={setImap} keepPassword={mode !== "add"} />
      <ServerFields title="Outgoing mail (SMTP)" help="Where your mail is sent through." v={smtp} set={setSmtp} keepPassword={mode !== "add"} />
    </>
  );
  const results = result && (
    <>
      <div className={`note ${result.imap.ok ? "success" : "error"}`}>
        <b>Incoming (IMAP)</b> {result.imap.ok ? "connected" : `failed: ${result.imap.error}`}
        {result.imap.capabilities && <div className="chips">{Object.entries(result.imap.capabilities).map(([k, v]) => <span key={k} className={`chip${v ? " on" : ""}`}>{k.toUpperCase()}{v ? "" : " ✕"}</span>)}</div>}
      </div>
      <div className={`note ${result.smtp.ok ? "success" : "error"}`}><b>Outgoing (SMTP)</b> {result.smtp.ok ? "connected" : `failed: ${result.smtp.error}`}</div>
    </>
  );

  if (mode === "add") return (
    <div className="stack">
      {!!pre?.servers.length && (
        <Field label="Mail servers">
          <select aria-label="Mail servers" value={pid} onChange={(e) => setPid(e.target.value)}>
            {pre.allowCustom && <option value="">Other (enter the servers myself)</option>}
            {pre.servers.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
          </select>
        </Field>
      )}
      <section className="card">
        <h3>{chosen ? chosen.name : "Your account"}</h3>
        {chosen && <p className="hint">The mail servers are set up for you. Sign in as <b>{imap.username || "…"}</b>.</p>}
        <Field label="Email address" hint="Becomes your first sender address.">
          <input aria-label="Email address" type="email" placeholder="name@example.com" value={email} onChange={(e) => changeEmail(e.target.value)} onBlur={autofill} />
        </Field>
        <Field label="Password">{password}</Field>
        <div className="form-grid g2">
          <Field label="Your name" hint="What recipients see when you send mail. You can add more sender addresses later.">
            <input aria-label="Your name" placeholder="Alex Example" value={senderName} onChange={(e) => setSenderName(e.target.value)} />
          </Field>
          <Field label="Account name" hint="Only for you, e.g. “Work”. Left empty, the address is used.">
            <input aria-label="Account name" placeholder="Work" value={label} onChange={(e) => setLabel(e.target.value)} />
          </Field>
        </div>
        {!chosen && lookup && (
          <div className={`lookup-line ${lookup.state}`} role="status">
            <Icon name={lookup.state === "found" ? "check" : lookup.state === "busy" ? "refresh" : "info"} size={14} />
            <span>{lookup.text}</span>
          </div>
        )}
      </section>
      {!chosen && (pre?.allowCustom ?? true) && (
        <details className="manual" open={manual} onToggle={(e) => setManual((e.target as HTMLDetailsElement).open)}>
          <summary><Icon name="chevronRight" size={14} />Set up servers manually</summary>
          {manual && (
            <div className="stack">
              <div className="row bottom">
                <div className="grow">{providerPick}</div>
                <button className="btn" type="button" disabled={lookup?.state === "busy" || !email.includes("@")} onClick={() => lookUp(email, true)}>Look up the servers</button>
              </div>
              {servers}
              <div><button className="btn" disabled={busy} onClick={test}>{busy ? "Working…" : "Test connection"}</button></div>
            </div>
          )}
        </details>
      )}
      <div className="row">
        <button className="btn primary" disabled={busy || !canAdd} onClick={save}>{busy ? "Connecting…" : "Add account"}</button>
        {onCancel && <button className="btn" disabled={busy} onClick={onCancel}>Cancel</button>}
        {!canAdd && email.includes("@") && !imap.host && lookup?.state !== "busy" && <span className="hint">Enter the servers under Set up servers manually.</span>}
      </div>
      {results}
      {err && <div className="note error" role="alert">{err}</div>}
    </div>
  );

  return (
    <div className="stack">
      <section className="card">
        <h3>Account</h3>
        <Field label="Account name" hint="Only for you: how this account is labelled in the sidebar and in settings, e.g. “Work”.">
          <input aria-label="Account name" placeholder="Work" value={label} onChange={(e) => setLabel(e.target.value)} />
        </Field>
        <Field label="Email address" hint="The address you log in with. A matching sender address is updated too.">
          <input aria-label="Email address" type="email" placeholder="name@example.com" value={email} onChange={(e) => setEmail(e.target.value)} />
        </Field>
      </section>
      {servers}
      {mailboxWillReset && (
        <div className="note warning">
          You changed the IMAP server or login. This account's local mail index will be rebuilt from the new mailbox. Mail on the servers is not touched.
        </div>
      )}
      {/* nothing to save, nothing shown (but testing the servers); changes bring up the bar to save or discard them */}
      {dirty ? (
        <SaveBar busy={busy} canSave={canSave} onDiscard={reset} onSave={save}
          text={connChanged && !tested ? "Test the new connection settings, then save" : "You have unsaved changes"}>
          <button type="button" className="btn" disabled={busy} onClick={test}>Test connection</button>
        </SaveBar>
      ) : (
        <div className="row">
          <button className="btn" disabled={busy} onClick={test}>{busy ? "Working…" : "Test connection"}</button>
        </div>
      )}
      {results}
      {err && <div className="note error" role="alert">{err}</div>}
    </div>
  );
}
