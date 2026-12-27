import { useCallback, useState } from "react";
import type { AccountSummary } from "@ncmail/shared";
import { api } from "./api.ts";
import { Icon } from "./icons.tsx";
import { useLoad, useRun } from "./settingsKit.tsx";

interface EncryptionSettings { lookUpKeys: boolean; keepAutocryptKeys: boolean; sendAutocrypt: boolean; autoEncrypt: boolean }
interface EncryptionState { settings: EncryptionSettings; hasPgpKey: boolean; addresses: string[] }
interface Publishable { email: string; keyId: string; fingerprint: string; submissionAddress: string | null; state: "sent" | "confirmed" | null }

/** Saves the backup file of a key made here (the passphrase-locked copy). */
export const saveKeyBackup = (keyId: string) => { window.location.href = `/api/keys/${keyId}/backup`; };

const OPTIONS: { key: keyof EncryptionSettings; label: string; hint: (hasKey: boolean) => string }[] = [
  { key: "autoEncrypt", label: "Encrypt automatically",
    hint: () => "When everyone you write to can get encrypted mail, encryption is switched on by itself. You can still switch it off for a message." },
  { key: "lookUpKeys", label: "Look up keys at mail providers",
    hint: () => "Looks up keys at each recipient's mail provider when you write to them, which tells that provider whom you're writing to." },
  { key: "keepAutocryptKeys", label: "Keep keys that come with mail",
    hint: () => "Keeps the key that comes with someone's mail (Autocrypt). Nobody has confirmed such a key, so it is marked unverified and encrypting to it is never suggested." },
  { key: "sendAutocrypt", label: "Send my key with my mail",
    hint: (hasKey) => hasKey ? "Your key goes along in every message (an Autocrypt header), so people can write back encrypted."
      : "Once you have a key, it goes along in every message (an Autocrypt header), so people can write back encrypted." },
];

/**
 * Settings > (account) > Encryption, the easy part: make a key with one button (and save its backup file), choose how
 * people's keys are found and yours is shared, and publish your key where your provider offers that.
 */
export function EncryptionSetup({ account, keys, onChanged }: { account: AccountSummary; /** the key list: when it changes, whether you have a key is asked again */ keys: unknown; onChanged: () => void }) {
  const save = useRun();
  const make = useRun();
  const pub = useRun();
  const [state, setState] = useState<EncryptionState | null>(null);
  const [making, setMaking] = useState(false);
  const [pass, setPass] = useState("");
  const [again, setAgain] = useState("");
  const [made, setMade] = useState<{ id: string; emails: string[] } | null>(null);
  const [publish, setPublish] = useState<Publishable[] | null>(null);

  const load = useCallback(() => api<EncryptionState>(`/accounts/${account.id}/encryption`).then(setState), [account.id]);
  // asks your provider, so it comes after the rest
  const loadPublish = useCallback(() => api<{ addresses: Publishable[] }>(`/accounts/${account.id}/encryption/publish`).then((r) => setPublish(r.addresses)), [account.id]);
  const loaded = useLoad(load, [load, keys]);
  const published = useLoad(async () => { if (state?.hasPgpKey) await loadPublish(); else setPublish(null); }, [state?.hasPgpKey, loadPublish]);

  // shown at once, saved right away (and put back as it was when saving fails)
  const set = (patch: Partial<EncryptionSettings>) => {
    const before = state;
    setState((cur) => cur && { ...cur, settings: { ...cur.settings, ...patch } });
    save.run(async () => {
      try { setState(await api<EncryptionState>(`/accounts/${account.id}/encryption`, { method: "PATCH", body: JSON.stringify(patch) })); }
      catch (e) { setState(before); throw e; }
    }, "Saved");
  };
  const tooShort = pass.length > 0 && pass.length < 8;
  const differs = again.length > 0 && again !== pass;
  const cancel = () => { setMaking(false); setPass(""); setAgain(""); make.setErr(""); };
  const create = () => make.run(async () => {
    const r = await api<{ id: string; emails: string[] }>(`/accounts/${account.id}/keys/create`, { method: "POST", body: JSON.stringify({ passphrase: pass }) });
    setMade(r); setMaking(false); setPass(""); setAgain("");
    await load(); onChanged();
  });
  const send = (p: Publishable) => pub.run(async () => {
    await api(`/accounts/${account.id}/encryption/publish`, { method: "POST", body: JSON.stringify({ email: p.email }) });
    await loadPublish();
  }, `Sent your key to ${p.submissionAddress}`);

  if (!state) return <section className="card"><h3>Finding and sharing keys</h3>{loaded.view("Loading the encryption settings…")}</section>;
  const s = state.settings;
  const addresses = state.addresses.length ? state.addresses.join(", ") : "this account";
  return (
    <>
      {made && (
        <section className="card key-setup" aria-labelledby="key-ready">
          <h3 id="key-ready"><Icon name="key" size={16} /> Your key is ready</h3>
          <p className="hint">
            Mail to {made.emails.join(", ")} can now be encrypted, and your messages can be signed. Save a backup of your key somewhere safe, such as a
            password manager or a USB stick: you need it, and your passphrase, to read your encrypted mail somewhere else or if this account is set up again.
          </p>
          <div className="row">
            <button type="button" className="btn primary" onClick={() => saveKeyBackup(made.id)}><Icon name="download" size={14} /> Save backup file…</button>
            <button type="button" className="btn ghost" onClick={() => setMade(null)}>Done</button>
          </div>
        </section>
      )}
      {!state.hasPgpKey && !made && (
        <section className="card key-setup" aria-labelledby="key-setup">
          <h3 id="key-setup">Encrypt your mail</h3>
          <p className="hint">
            Make an OpenPGP key for {addresses} with one click. People you write to receive it with your mail, so they can write back encrypted, and you
            can encrypt to everyone whose key is found.
          </p>
          {!making ? (
            <div className="row">
              <button type="button" className="btn primary" disabled={!state.addresses.length} onClick={() => setMaking(true)}><Icon name="key" size={14} /> Create my key</button>
            </div>
          ) : (
            <form onSubmit={(e) => { e.preventDefault(); if (!tooShort && !differs && pass && again === pass) create(); }}>
              <label className="hint" htmlFor="key-pass">Choose a passphrase. It locks the backup file of your key; without it the backup can't be opened, so keep it safe.</label>
              <input id="key-pass" type="password" autoComplete="new-password" aria-label="Passphrase" placeholder="Passphrase (at least 8 characters)" value={pass} autoFocus onChange={(e) => setPass(e.target.value)} />
              <input type="password" autoComplete="new-password" aria-label="Passphrase again" placeholder="Passphrase again" value={again} onChange={(e) => setAgain(e.target.value)} />
              {tooShort && <div className="hint">At least 8 characters.</div>}
              {differs && <div className="hint">The two passphrases are not the same.</div>}
              {make.note}
              <div className="row">
                <button className="btn primary" disabled={make.busy || !pass || tooShort || again !== pass}>{make.busy ? "Making your key…" : "Create my key"}</button>
                <button type="button" className="btn ghost" disabled={make.busy} onClick={cancel}>Cancel</button>
              </div>
            </form>
          )}
        </section>
      )}
      {state.hasPgpKey && (
        <section className="card" aria-labelledby="key-publish">
          <h3 id="key-publish">Publish your key</h3>
          <p className="hint">Your mail provider can keep a directory of keys. Once yours is in it, anyone can find it and write to you encrypted.</p>
          {!publish ? published.view("Asking your mail provider…") : <div className="list">
            {publish.map((p) => (
              <div className="list-row" key={p.email}>
                <div className="list-row-title">
                  <b>{p.email}</b>
                  {p.state === "confirmed" && <span className="chip ok">Published</span>}
                  {p.state === "sent" && <span className="chip">Waiting for your provider</span>}
                </div>
                <div className="hint">
                  {!p.submissionAddress ? "Your mail provider has no key directory to publish your key in."
                    : p.state === "sent" ? `Sent to ${p.submissionAddress}. Your provider writes back to check it is you: open that message and it is confirmed by itself.`
                    : p.state === "confirmed" ? "Confirmed. Your provider adds your key to its directory."
                    : `Your provider takes keys at ${p.submissionAddress}.`}
                </div>
                {p.submissionAddress && p.state !== "confirmed" && (
                  <div className="row list-row-actions">
                    <button type="button" className="btn sm" disabled={pub.busy} onClick={() => send(p)}><Icon name="upload" size={14} /> {p.state === "sent" ? "Send again" : "Publish"}</button>
                  </div>
                )}
              </div>
            ))}
            {publish.length === 0 && <div className="hint">You have no OpenPGP key for this account's sender addresses.</div>}
          </div>}
          {pub.note}
        </section>
      )}
      <section className="card" aria-labelledby="key-sharing">
        <h3 id="key-sharing">Finding and sharing keys</h3>
        <div className="encryption-options">
          {OPTIONS.map((o) => (
            <label className="check-row" key={o.key}>
              <input type="checkbox" checked={s[o.key]} onChange={(e) => set({ [o.key]: e.target.checked })} />
              <span><b>{o.label}</b><br /><span className="hint">{o.hint(state.hasPgpKey)}</span></span>
            </label>
          ))}
        </div>
        {save.note}
      </section>
    </>
  );
}
