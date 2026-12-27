import { useEffect, useState } from "react";
import { api } from "./api.ts";

/** valid: false when Nextcloud no longer accepts the saved app password (revoked there); null when not known. */
export interface NcState { available: boolean; connected: boolean; valid?: boolean | null; user: string; baseUrl: string; /** it could not be asked about, and nothing is known */ failed?: boolean }
let state: NcState = { available: false, connected: false, valid: null, user: "", baseUrl: "" };
/** Connected, but Nextcloud stopped accepting the connection: it has to be made again. */
export const needsRelink = (s: NcState) => s.available && (!s.connected || s.valid === false);
let loaded = false;
let inflight: Promise<NcState> | null = null;
const listeners = new Set<(s: NcState) => void>();
let asked = false;
/** Ask the server again (several callers at once share one request); throws when it can't be asked. */
function askNc(): Promise<NcState> {
  return (inflight ??= (async () => {
    try { state = await api<NcState>("/nextcloud"); asked = true; return state; }
    catch (e) { if (!asked) state = { ...state, failed: true }; throw e; } // signed out or offline: keep what we knew
    finally { loaded = true; inflight = null; listeners.forEach((l) => l(state)); }
  })());
}
/** Ask the server again; what we knew stays when that fails. */
export const refreshNc = (): Promise<NcState> => askNc().catch(() => state);
/** What we know, asking the server only the first time. */
export const loadNc = () => (loaded ? Promise.resolve(state) : refreshNc());
/** For the settings card: asks unless it is known, and throws when that fails. */
export const requireNc = () => (asked ? Promise.resolve(state) : askNc());
/** The user's Nextcloud connection (for Contacts and Files features). */
export function useNc(): NcState {
  const [s, setS] = useState(state);
  useEffect(() => { listeners.add(setS); if (!loaded) refreshNc(); else setS(state); return () => { listeners.delete(setS); }; }, []);
  return s;
}

/** Who is signed in (authRequired: false when the service runs without sign-in), throws when it can't be asked. */
export interface Me { authRequired: boolean; user: string | null }
export const askMe = () => api<Me>("/auth/me");

/** Whether an address is in the user's contacts, asked once per address for the session (adding one from here updates it). */
const known = new Map<string, Promise<boolean>>();
export function isKnownContact(email: string): Promise<boolean> {
  const k = email.toLowerCase();
  let p = known.get(k);
  if (!p) {
    p = api<{ known: boolean }>(`/nextcloud/contacts/known?email=${encodeURIComponent(email)}`).then((r) => r.known);
    p.catch(() => known.delete(k)); // a failed check is asked again next time
    known.set(k, p);
  }
  return p;
}
export const setKnownContact = (email: string, v = true) => { known.set(email.toLowerCase(), Promise.resolve(v)); };
