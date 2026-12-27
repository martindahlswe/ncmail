import { api } from "./api.ts";
import type { ToastInput } from "./ui.tsx";

/** Nextcloud Talk conversations (which links count: talkLink.ts): they open in Talk on the web, in a new tab. */
export { talkLinkIn } from "./talkLink.ts";

export function openTalk(url: string) { window.open(url, "_blank", "noopener,noreferrer"); }

/**
 * Opens the Talk conversation with the person at `email`, started if there is none. The tab is opened at the click, since a
 * browser blocks one opened only when the answer is there; one that is blocked anyway is offered in a toast.
 */
export async function messageInTalk(email: string, toast: (t: ToastInput) => unknown) {
  const tab = window.open("", "_blank");
  if (tab) tab.opener = null;
  try {
    const { url } = await api<{ url: string }>("/nextcloud/talk/direct", { method: "POST", body: JSON.stringify({ email }) });
    if (tab && !tab.closed) tab.location.replace(url);
    else toast({ message: "The conversation is ready.", ttl: 10000, action: { label: "Open chat", run: () => openTalk(url) } });
  } catch (e: any) { tab?.close(); toast({ kind: "error", message: e.message }); }
}
