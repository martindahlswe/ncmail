import { useEffect, useState } from "react";
import { api } from "./api.ts";

/**
 * Whether mail can reach its servers: the browser's own online state, and the live (IDLE) connection of each account, which
 * reports an error while the mail server cannot be reached. While it cannot, the lists show what was synced last instead of
 * "syncing…", so nothing looks lost.
 */
export type Reach = "ok" | "offline" | "unreachable";
let state: { online: boolean; failing: Set<string> } = { online: navigator.onLine, failing: new Set() };
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());
let timer: ReturnType<typeof setInterval> | null = null;
const CONNECTION_ERROR = /greeting|timed? ?out|in time|too many|ECONN|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN|socket|closed|connect/i;
async function poll() {
  try {
    const list = await api<{ accountId: string; state: string }[]>("/idle");
    state = { ...state, failing: new Set(list.filter((w) => /^(error|waiting)/.test(w.state) && CONNECTION_ERROR.test(w.state)).map((w) => w.accountId)) };
    emit();
  } catch { /* the service itself did not answer: leave it */ }
}
function start() {
  if (timer) return;
  poll();
  timer = setInterval(poll, 15_000);
  const on = () => { state = { ...state, online: navigator.onLine }; emit(); poll(); };
  window.addEventListener("online", on);
  window.addEventListener("offline", on);
}

export function useReach(accountId: string | null | undefined, accountIds: string[] = []): Reach {
  const [, tick] = useState(0);
  useEffect(() => { start(); const l = () => tick((n) => n + 1); listeners.add(l); return () => { listeners.delete(l); }; }, []);
  if (!state.online) return "offline";
  const ids = accountId && accountId !== "unified" ? [accountId] : accountIds;
  return ids.length && ids.every((id) => state.failing.has(id)) ? "unreachable" : "ok";
}
