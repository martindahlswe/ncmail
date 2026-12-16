import { useEffect, useSyncExternalStore } from "react";
import { Icon } from "./icons.tsx";
import "./encryption.css";

import { canEncryptTo, encryptSuggestion, type Caps, type Protocol } from "./encryptSuggest.ts";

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

/** A lock on a recipient chip when they can get encrypted mail from you; nothing otherwise. */
export function ChipLock({ address }: { address: string }) {
  const can = useSyncExternalStore(subscribe, () => canEncryptTo(current, address));
  if (!can) return null;
  const title = `${address} can get encrypted mail`;
  return <span className="chip-lock" title={title} aria-label={title} role="img"><Icon name="lock" size={12} /></span>;
}

/** "Everyone can get encrypted mail · Encrypt": when everyone you write to has a key and the message is not encrypted. */
export function EncryptSuggestion({ caps, encrypting, preferred, onEncrypt }: {
  caps: Caps | null; encrypting: boolean; preferred: Protocol; onEncrypt: (protocol: Protocol) => void;
}) {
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
