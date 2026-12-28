import { useState } from "react";
import type { AccountSummary } from "@ncmail/shared";
import { api } from "./api.ts";
import { Field, FoldCard, SaveBar, useLoad, useRun, useUnsaved } from "./settingsKit.tsx";

interface Authserv { ids: string[]; host: string; environment: string[]; suggestion: string | null; trusted: string[] }

/** Mail server names as the service accepts them: letters, digits, dots and hyphens, several separated by commas. */
const validNames = (s: string) => s.length <= 2000
  && s.split(",").map((x) => x.trim().replace(/\.$/, "")).filter(Boolean).every((x) => /^[A-Za-z0-9_][A-Za-z0-9._-]{0,252}$/.test(x));

/**
 * The account's mail server name: the name its own receiving server writes when it checks a sender (SPF, DKIM, DMARC).
 * Only results under that name are believed; a suggestion from recent mail is shown, and saved only when confirmed.
 */
export function AuthservSettings({ account }: { account: AccountSummary }) {
  const [st, setSt] = useState<Authserv | null>(null);
  const [text, setText] = useState("");
  const { run, busy, note } = useRun();
  const show = (x: Authserv) => { setSt(x); setText(x.ids.join(", ")); };
  const { view } = useLoad(() => api<Authserv>(`/accounts/${account.id}/authserv`).then(show), [account.id]);
  const save = (ids: string) => run(async () => show(await api<Authserv>(`/accounts/${account.id}/authserv`, { method: "PUT", body: JSON.stringify({ ids }) })), "Saved");
  const valid = validNames(text);
  const changed = !!st && text.trim() !== st.ids.join(", ");
  useUnsaved(changed, "the mail server name");
  return (
    <FoldCard title="Mail server name" about="Whose sender checks (SPF, DKIM, DMARC) are believed." open={!!st && (st.ids.length > 0 || !!st.suggestion)}>
      {view("Loading the mail server name")}
      <p className="hint">
        The name your own mail server writes when it checks a sender (SPF, DKIM and DMARC). Only results with this name are believed when Mail
        decides whether a sender is who they say, for example before loading images by themselves, updating an invitation or offering one-click
        unsubscribe. A wrong name would let senders vouch for themselves, so only enter the name your mail provider gives.
      </p>
      {st && st.environment.length > 0 && <p className="hint">Set by your administrator with NCMAIL_AUTHSERV_ID ({st.environment.join(", ")}), which decides over this setting.</p>}
      {st && st.trusted.length === 0 && (
        <p className="hint">
          Not confirmed yet: recent mail in your Inbox doesn't show that your mail server writes the name {st.host}. Until it does, senders show as not
          checked, and only failed checks give a warning. If your mail provider gives another name, enter it here.
        </p>
      )}
      {st && <Field label="Mail server name" optional hint={`Leave it empty to use the incoming mail server's name (${st.host}). Separate several names with commas.`}>
        <input placeholder={st.host || "mx.example.com"} value={text} disabled={busy} spellCheck={false} autoComplete="off"
          aria-invalid={!valid || undefined} onChange={(e) => setText(e.target.value)} />
      </Field>}
      {!valid && <div className="note error" role="alert">Enter a mail server name such as mx.example.com: letters, digits, dots and hyphens, no spaces.</div>}
      {st?.suggestion && !changed && (
        <div>
          <p className="hint">Most of the recent mail in your Inbox was checked by a server calling itself {st.suggestion}. If that is your mail provider's server, use it.</p>
          <button className="btn" disabled={busy} onClick={() => save(st.suggestion!)}>Use {st.suggestion}</button>
        </div>
      )}
      {changed && <SaveBar busy={busy} canSave={valid} onDiscard={() => setText(st!.ids.join(", "))} onSave={() => save(text)} />}
      {note}
    </FoldCard>
  );
}
