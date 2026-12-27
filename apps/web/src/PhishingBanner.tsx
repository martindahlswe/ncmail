import { useState } from "react";
import { Icon } from "./icons.tsx";
import type { LinkIssue, LinkNote } from "./linkCheck.ts";
import { useDialog } from "./ui.tsx";

export interface Warning { kind: string; level: "bad" | "warn"; message: string }

/** Links through a security service whose addresses cannot be read: a quiet word, not a warning. */
function LinkNotes({ notes }: { notes: LinkNote[] }) {
  if (!notes.length) return null;
  return (
    <div className="note link-note">
      {notes.map((n) => <div key={n.service}>Links in this message go through {n.service}, your organisation's link checker, so their real addresses can't be shown.</div>)}
    </div>
  );
}

/** How many links are listed before "Show all". */
const SHOWN = 6;

/** Why a message may not be what it seems: failed sender checks, a look-alike sender, links that lie. */
export function PhishingBanner({ warnings, links, notes = [] }: { warnings: Warning[]; links: LinkIssue[]; notes?: LinkNote[] }) {
  const [hidden, setHidden] = useState(false);
  const [all, setAll] = useState(false);
  const dialog = useDialog();
  const open = async (l: LinkIssue) => {
    if (await dialog.confirm({ title: "Open this link?", message: l.reason, confirmLabel: "Open anyway", danger: true })) window.open(l.href, "_blank", "noopener,noreferrer");
  };
  // hidden, the links in the message still do not open: one line says so, and brings the warning back
  if (hidden && links.length) return (<>
    <div className="note link-note">The links outlined in red do not open from the message. <button className="btn link" onClick={() => setHidden(false)}>Show the warning</button></div>
    <LinkNotes notes={notes} />
  </>);
  if (hidden || (!warnings.length && !links.length)) return <LinkNotes notes={notes} />;
  const bad = warnings.some((w) => w.level === "bad") || links.length > 0;
  return (<>
    <div className={`sec ${bad ? "bad" : "warn"}`}>
      <Icon name="shieldAlert" size={17} />
      <div style={{ flex: 1, minWidth: 0 }}>
        <b>Be careful with this message</b>
        <ul className="warn-list">
          {warnings.map((w, i) => <li key={i}>{w.message}</li>)}
          {links.length > 0 && <li>It has links that may not go where you expect. They are outlined in red below and do not open from the message, only from here:
            <ul className="warn-links">
              {(all ? links : links.slice(0, SHOWN)).map((l) => (
                <li key={l.n}>
                  <span>[{l.n}] <code><bdi>{l.text || l.to}</bdi></code> goes to <b><bdi dir="ltr">{l.to}</bdi></b></span>{" "}
                  <button className="btn link" aria-label={`Open link ${l.n}…`} title={l.reason} onClick={() => open(l)}>Open…</button>
                </li>
              ))}
            </ul>
            {!all && links.length > SHOWN && <button className="btn link" onClick={() => setAll(true)}>Show all {links.length} links</button>}
          </li>}
        </ul>
        <div className="hint">Do not enter passwords or payment details, and do not open attachments, unless you are sure it is genuine. Check with the sender another way.</div>
      </div>
      <button className="btn sm ghost" onClick={() => setHidden(true)}>Dismiss</button>
    </div>
    <LinkNotes notes={notes} />
  </>);
}
