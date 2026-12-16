import { useEffect, useRef, useSyncExternalStore } from "react";
import { Icon } from "./icons.tsx";
import "./encryption.css";

import { autoEncryptNow, encryptSuggestion, lockOf, lockText, type Caps, type Protocol, type RecipientCaps } from "./encryptSuggest.ts";

export type { Caps } from "./encryptSuggest.ts";

// ---- the recipient chips' locks: what the last check said, shared with every address field of the open composer ----

let current: Caps | null = null;
const listeners = new Set<() => void>();
const publish = (c: Caps | null) => { current = c; listeners.forEach((l) => l()); };
const subscribe = (cb: () => void) => { listeners.add(cb); return () => { listeners.delete(cb); }; };

/** Keeps the chips' locks in step with the composer's latest security check (and clears them when it closes). */
export function useChipLocks(caps: Caps | null) {
  useEffect(() => { publish(caps); }, [caps]);
  useEffect(() => () => publish(null), []);
}

/** The lock for an address, as "lock|words" (a string, so the snapshot stays the same while nothing changes); "" for none. */
const lockFor = (address: string): string => {
  const r = current?.recipients.find((x) => x.email.toLowerCase() === address.toLowerCase());
  if (!r || !current) return "";
  // a key only counts when you have a key of that kind yourself (to sign and to keep a readable copy)
  const mine: RecipientCaps = { ...r, pgp: r.pgp && current.sign.pgp, smime: r.smime && current.sign.smime };
  const lock = lockOf(mine);
  return lock === "none" ? "" : `${lock}|${lockText(mine)}`;
};

/**
 * A lock on a recipient chip: closed when they can get encrypted mail from you (marked when their key only came with their
 * mail), pulsing while their provider is asked for a key, nothing otherwise.
 */
export function ChipLock({ address }: { address: string }) {
  const v = useSyncExternalStore(subscribe, () => lockFor(address));
  if (!v) return null;
  const [lock, title] = [v.slice(0, v.indexOf("|")), v.slice(v.indexOf("|") + 1)];
  return (
    <span className={`chip-lock ${lock}`} title={title} aria-label={title} role="img">
      <Icon name="lock" size={12} />
    </span>
  );
}

/**
 * "Everyone can get encrypted mail · Encrypt": when everyone you write to has a key and the message is not encrypted. With
 * "Encrypt automatically" on, encryption is switched on by itself, once per message (switching it off again sticks).
 */
export function EncryptSuggestion({ caps, encrypting, preferred, onEncrypt }: {
  caps: Caps | null; encrypting: boolean; preferred: Protocol; onEncrypt: (protocol: Protocol) => void;
}) {
  const auto = useRef(false);
  useEffect(() => {
    const p = autoEncryptNow(caps, encrypting, auto.current, preferred);
    if (p) { auto.current = true; onEncrypt(p); }
  }, [caps, encrypting, preferred, onEncrypt]);
  const suggest = encryptSuggestion(caps, preferred);
  if (!suggest || encrypting) return null;
  return (
    <div className="encrypt-suggest" role="status">
      <Icon name="lock" size={14} />
      <span>{caps!.recipients.length === 1 ? `${caps!.recipients[0]!.email} can get encrypted mail` : "Everyone can get encrypted mail"}</span>
      <button type="button" className="btn sm" onClick={() => onEncrypt(suggest)}>Encrypt</button>
    </div>
  );
}
