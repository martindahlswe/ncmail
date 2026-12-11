/** Nextcloud Talk conversations (which links count: talkLink.ts): they open in Talk on the web, in a new tab. */
export { talkLinkIn } from "./talkLink.ts";

export function openTalk(url: string) { window.open(url, "_blank", "noopener,noreferrer"); }
