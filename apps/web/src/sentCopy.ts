import { folderPath, sortFolders } from "./api.ts";

/** A toast as ui.tsx shows it (kept here so this file stays free of the page's components, for the tests). */
type ToastInput = { message: string; kind?: "info" | "error" | "success"; ttl?: number };

/**
 * The server's word that a sent message's copy couldn't go where it should: its sender address's own folder (a shared
 * mailbox's), when it is in your Sent instead (`saved`); or nowhere, with the mail server's `error` when there was one, and
 * `draftKept` when the draft stays in Drafts as the copy.
 */
export interface SentCopyEvent { type: "sentCopy"; accountId: string; folder: string; reason: "missing" | "rights" | "failed" | "none"; saved: boolean; error?: string; draftKept?: boolean }

/** The short note shown for it: that the message went, where the copy is (or that there is none, and why) and where the draft is. */
export function sentCopyNote(e: SentCopyEvent): ToastInput {
  const why = e.reason === "missing" ? "that folder isn't on the server" : e.reason === "rights" ? "you may not add mail to that folder" : "the server didn't take it";
  if (e.saved) return { kind: "info", ttl: 12000, message: `Sent. The copy is in your own Sent folder, not in ${e.folder}: ${why}.` };
  const none = e.reason === "none" ? "Sent, but no copy was saved: this account has no Sent folder."
    : e.error ? `Sent, but the copy could not be saved in ${e.folder}. ${e.error}`
    : `Sent, but no copy was saved: ${why} (${e.folder}).`;
  return { kind: "info", ttl: 20000, message: e.draftKept ? `${none} Your draft stays in Drafts as a copy.` : none };
}

type FolderLike = { path: string; delimiter: string | null; specialUse: string | null; selectable: boolean; namespace?: string; rights?: string | null };

/**
 * The folders a sender address may keep its sent mail in, for the "Save sent copies in" menu: your own Sent first (the
 * value ""), then every folder that can hold mail and that you may add mail to, but not your own Inbox, Drafts, Junk
 * and Trash. One set now that is gone (or may no longer be written to) stays in the menu, marked, so the menu shows
 * what is set.
 */
export function sentFolderChoices(folders: FolderLike[], current?: string): { value: string; label: string }[] {
  const skip = new Set(["\\Inbox", "\\Sent", "\\Drafts", "\\Junk", "\\Trash"]);
  const ok = (f: FolderLike) => f.selectable && (!f.rights || f.rights.includes("i")) && !(f.namespace !== "other" && f.namespace !== "shared" && f.specialUse && skip.has(f.specialUse));
  const out = [{ value: "", label: "Your own Sent folder" }];
  for (const f of sortFolders(folders.filter(ok))) out.push({ value: f.path, label: folderPath(f) });
  if (current && !out.some((o) => o.value === current)) out.push({ value: current, label: `${current} (can't be used now)` });
  return out;
}
