import { useEffect, useState } from "react";
import { api, type Folder } from "./api.ts";
import type { MenuItem } from "./ui.tsx";

/**
 * VIPs: the people whose mail matters most. Kept on the server by address, the same for every account and every browser.
 * Their mail has a smart folder of its own ("vip": every account's mail from them, newest first) and a VIP tag in the
 * list. Read once and shared here.
 */
export interface Vip { address: string; name: string }
export interface VipView { vips: Vip[]; total: number; unseen: number }

/** The VIP smart folder's id, as the sidebar and the message list know it. */
export const VIP_FOLDER = "vip";

let view: VipView | null = null;
const subs = new Set<(v: VipView) => void>();
const tell = (v: VipView) => { view = v; subs.forEach((f) => f(v)); };
let loading: Promise<VipView> | null = null;

/** Reads the VIPs and their smart folder's counts again. */
export function reloadVips(): Promise<VipView> {
  loading ??= api<VipView>("/vips").then((v) => { tell(v); return v; }).finally(() => { loading = null; });
  return loading;
}

/** The VIPs and their mail's counts (null until known), read again when mail changes. */
export function useVips(): VipView | null {
  const [v, setV] = useState<VipView | null>(view);
  useEffect(() => {
    subs.add(setV);
    if (!view) reloadVips().catch(() => {});
    else setV(view);
    return () => { subs.delete(setV); };
  }, []);
  return v;
}

/** The VIPs' addresses, for telling a list row's sender quickly. */
export const vipSet = (v: VipView | null) => new Set((v?.vips ?? []).map((x) => x.address));
export const isVip = (v: VipView | null, address: string) => !!address && !!v?.vips.some((x) => x.address === address.trim().toLowerCase());

/** Makes the addresses VIPs (`name`: as the list of VIPs shows them). */
export const addVips = (addresses: string[], name = "") =>
  api<VipView>("/vips", { method: "POST", body: JSON.stringify({ addresses, name }) }).then((v) => { tell(v); return v; });

/** No longer VIPs. */
export async function removeVips(addresses: string[]): Promise<VipView> {
  let v: VipView | null = null;
  for (const a of addresses) v = await api<VipView>(`/vips/${encodeURIComponent(a.trim().toLowerCase())}`, { method: "DELETE" });
  if (v) tell(v);
  return v ?? reloadVips();
}

/** "Add to VIPs" / "Remove from VIPs" for a person in a menu; `say` tells how it went (a toast). */
export function vipMenuItem(v: VipView | null, p: { name: string; address: string }, say: (message: string, error?: boolean) => void): MenuItem {
  const who = p.name || p.address;
  return isVip(v, p.address)
    ? { label: "Remove from VIPs", icon: "star", onClick: () => { removeVips([p.address]).then(() => say(`${who} is no longer a VIP`), (e) => say(e.message, true)); } }
    : { label: "Add to VIPs", icon: "star", onClick: () => { addVips([p.address], p.name).then(() => say(`${who} is a VIP: their mail is in VIPs`), (e) => say(e.message, true)); } };
}

/** The VIP smart folder as the message list sees a folder (it lists like All inboxes). */
export const vipFolder = (accountId: string, v: VipView | null): Folder => ({
  id: VIP_FOLDER, accountId, path: "", delimiter: null, name: "VIPs", specialUse: null, selectable: true, syncing: false, syncError: null,
  total: v?.total ?? 0, unseen: v?.unseen ?? 0,
});
