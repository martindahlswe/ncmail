import { useSyncExternalStore } from "react";

/** Small settings kept in this browser. Components re-render when one changes (also across tabs). */
export type ThemeId = "auto" | "light" | "dark" | "denim" | "sapphire" | "quartz" | "indigo" | "onyx";
export type ListLayout = "comfortable" | "compact" | "preview" | "table";
export type ReadingPane = "right" | "below" | "off";
const DEFAULTS = {
  /** Before the list layouts: "compact" was the comfortable rows without sender pictures (now listPictures off). */
  density: "comfortable" as "comfortable" | "compact",
  /** How the message list looks (listLayout.tsx), and whether its rows show sender pictures (Comfortable and With preview). */
  listLayout: "comfortable" as ListLayout, listPictures: true,
  /** Headings for Today, Yesterday, Last week... in a list sorted by date. */
  listGroupDates: false,
  /** With preview: how many lines of text a row shows. */
  listPreviewLines: 2 as 1 | 2,
  /** The Table layout's columns (order, hidden, widths) and what the other layouts show on a row, as JSON (listColumns.ts: parseCols, parseShow); "" is the defaults. */
  listColumns: "", listShow: "",
  /** Where an opened message is shown: beside the list, under it, or over it (Back or Esc returns to the list). */
  readingPane: "right" as ReadingPane,
  /** The smart folders Starred and Unread in the sidebar (every account's starred or unread mail). */
  smartStarred: true, smartUnread: true,
  /** The split inbox was on when last heard (the server keeps the switch, screener.ts): the Inbox waits for its tabs then. */
  splitInbox: false,
  /** The strip that offers the split inbox was answered (turned on, or Not now): it is not shown again. */
  splitHintDone: false,
  /** The order of the messages in an opened conversation. */
  threadOrder: "oldest" as "oldest" | "newest",
  /** New messages are written as rich text or plain text (each message can switch, from More in the composer). */
  composeFormat: "rich" as "rich" | "plain",
  /** A reply to a plain-text message starts as plain text, one to a rich message as rich text. */
  replyInOriginalFormat: false,
  /** A dot on the picture of people with an account on the user's Nextcloud: online, away... (people.ts). */
  ncStatus: true,
  /** The keyboard shortcuts changed in Settings, as JSON (shortcuts.ts: parseCustom); "" is every command's defaults. */
  shortcuts: "",
  undoSend: 10, threads: true, persist: true, confirmDelete: false, readReceipt: false, theme: "auto" as ThemeId, dateStyle: "auto" as "auto" | "24h" | "12h" };
export type Prefs = typeof DEFAULTS;

const KEY = (k: string) => `ncmail.pref.${k}`;
const listeners = new Set<() => void>();
const LEGACY: Partial<Record<keyof Prefs, string>> = { threads: "ncmail.threads", persist: "ncmail.persist" };

/** The values a choice may take; anything else stored reads as the default. */
const CHOICES: Partial<Record<keyof Prefs, string[]>> = {
  density: ["comfortable", "compact"], listLayout: ["comfortable", "compact", "preview", "table"], readingPane: ["right", "below", "off"], composeFormat: ["rich", "plain"], threadOrder: ["oldest", "newest"],
};

export function getPref<K extends keyof Prefs>(k: K): Prefs[K] {
  const raw = localStorage.getItem(KEY(k)) ?? (LEGACY[k] ? localStorage.getItem(LEGACY[k]!) : null);
  if (raw == null && k === "listPictures") return (getPref("density") !== "compact") as Prefs[K]; // the old Compact density
  if (raw == null) return DEFAULTS[k];
  const d = DEFAULTS[k];
  if (typeof d === "boolean") return (raw !== "0" && raw !== "false") as Prefs[K];
  if (k === "listPreviewLines") return (raw === "1" ? 1 : 2) as Prefs[K];
  if (typeof d === "number") return (Number.isFinite(Number(raw)) ? Number(raw) : d) as Prefs[K];
  const allowed = CHOICES[k];
  if (allowed && !allowed.includes(raw)) return d; // a value from elsewhere (an older or newer version) that means nothing here
  return raw as Prefs[K];
}
export function setPref<K extends keyof Prefs>(k: K, v: Prefs[K]) {
  const raw = typeof v === "boolean" ? (v ? "1" : "0") : String(v);
  localStorage.setItem(KEY(k), raw);
  if (LEGACY[k]) localStorage.setItem(LEGACY[k]!, raw); // cache.ts reads the old keys at startup
  listeners.forEach((l) => l());
}
if (typeof window !== "undefined") window.addEventListener("storage", () => listeners.forEach((l) => l()));
/** Called whenever a setting changes, here or in another tab; returns a function that stops it. */
export function onPrefChange(fn: () => void): () => void { listeners.add(fn); return () => { listeners.delete(fn); }; }

export function usePref<K extends keyof Prefs>(k: K): [Prefs[K], (v: Prefs[K]) => void] {
  const v = useSyncExternalStore((cb) => { listeners.add(cb); return () => listeners.delete(cb); }, () => getPref(k));
  return [v, (x) => setPref(k, x)];
}
