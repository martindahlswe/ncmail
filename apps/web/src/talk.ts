import { desktop } from "./embed.ts";

/**
 * Nextcloud Talk conversations: the link of a meeting (Nextcloud Calendar puts it in an event's location or description),
 * or of the chat a mail was shared to. In the desktop app they open in Hubbub or Nextcloud Talk when installed (it asks when
 * both are), otherwise in Talk on the web, as they always do in the browser.
 */
const LINK = /https?:\/\/[^\s"'<>]+?\/(?:index\.php\/)?call\/[a-z0-9]{4,64}(?:#message_\d+)?(?=$|[\s"'<>)\].,;])/i;

/** The first Talk conversation link in a text (a location, a description, a link's address), or null. */
export function talkLinkIn(...texts: (string | null | undefined)[]): string | null {
  for (const t of texts) { const m = t ? LINK.exec(t) : null; if (m) return m[0]; }
  return null;
}
/** Exactly a Talk conversation link (for links clicked in a message). */
export const isTalkLink = (href: string) => { const m = LINK.exec(href); return !!m && m[0] === href.replace(/\/$/, ""); };

type Toast = (t: { kind?: "info" | "error" | "success"; message: string; ttl?: number }) => void;
/** Opens a conversation link where the person wants it; says what happened when that is not obvious. */
export async function openTalk(url: string, toast: Toast, name?: string) {
  if (!desktop?.openTalk) { window.open(url, "_blank", "noopener,noreferrer"); return; }
  try {
    const r = await desktop.openTalk(url);
    if (r?.app === "talk" && r.copied) toast({ kind: "info", ttl: 12000, message: `Nextcloud Talk is starting. It cannot be opened at a conversation by other apps, so the link${name ? ` to “${name}”` : ""} is copied: paste it into any chat there and click it, or search for the conversation.` });
  } catch (e: any) { toast({ kind: "error", message: e?.message ?? String(e) }); }
}
