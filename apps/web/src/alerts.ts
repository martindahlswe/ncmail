/**
 * Which notices from mail servers this browser has shown, so each is told once per account and text and not at every reload.
 * After a week one that is still said (a mailbox that is almost full) is told again.
 */
const KEY = "ncmail.alerts";
const AGAIN_MS = 7 * 86_400_000;

/** True the first time this account's notice is seen here (and again after a week). */
export function firstSeen(accountId: string, text: string, now = Date.now()): boolean {
  let seen: Record<string, number> = {};
  try { seen = JSON.parse(localStorage.getItem(KEY) ?? "{}") ?? {}; } catch { /* none kept */ }
  const id = `${accountId}\n${text}`;
  if (now - (seen[id] ?? 0) < AGAIN_MS) return false;
  const kept = Object.entries(seen).filter(([, at]) => now - at < AGAIN_MS).slice(-100);
  try { localStorage.setItem(KEY, JSON.stringify({ ...Object.fromEntries(kept), [id]: now })); } catch { /* not remembered, then */ }
  return true;
}
