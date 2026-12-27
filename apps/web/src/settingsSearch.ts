/**
 * Searching Settings: every card of every page, with the words people may look for it by. A result opens the page and
 * points at the card (Settings.tsx), opening it when it is folded away as Advanced. No React, so the unit tests can run it
 * (apps/api/test/unit.test.ts); one of them fails when a card on the pages has no entry here.
 */
import { PREFS, TABS, tabOf, type AccountTab, type PrefPage } from "./settingsPages.ts";

export type SearchPlace = { kind: PrefPage | "nextcloud" | "dav" } | { kind: "account"; tab: AccountTab };
export interface SearchEntry {
  at: SearchPlace;
  /** its title, as the page writes it */
  card: string;
  /** the other words it is found by */
  words: string;
  /** the card to point at when this one isn't shown (quiet hours while notifications are off) */
  otherwise?: string;
  /** only for someone signed in through Nextcloud */
  signedIn?: boolean;
}

const p = (kind: PrefPage | "nextcloud" | "dav") => ({ kind });
const a = (tab: AccountTab) => ({ kind: "account" as const, tab });

export const SEARCH: SearchEntry[] = [
  { at: p("reading"), card: "Messages", words: "split inbox, screener, important, newsletters, read receipt, conversation, threads, newest first, oldest first, order" },
  { at: p("reading"), card: "Smart folders", words: "all inboxes, starred, flagged, unread, sidebar" },
  { at: p("writing"), card: "Sending", words: "undo send, delay, outbox, read receipt" },
  { at: p("writing"), card: "Format", words: "rich text, plain text, html, font, reply" },
  { at: p("writing"), card: "Templates", words: "canned replies, saved message, template" },
  { at: p("writing"), card: "Signatures", words: "signature, sign-off" },
  { at: p("notifications"), card: "Notifications", words: "notify, alert, banner, sound, new mail, folders", signedIn: true },
  { at: p("notifications"), card: "Quiet hours", words: "do not disturb, night, weekend, mute, silence", otherwise: "Notifications", signedIn: true },
  { at: p("notifications"), card: "VIPs", words: "important people, favourite senders, star" },
  { at: p("privacy"), card: "Privacy", words: "remember last view, images, load images, remote content, trusted senders, tracking, shared computer" },
  { at: p("look"), card: "Theme", words: "dark mode, light mode, colours, colors, appearance" },
  { at: p("look"), card: "Dates and times", words: "date format, time format, 24-hour clock, 12-hour clock" },
  { at: p("look"), card: "Message list", words: "layout, density, compact, table, preview lines, columns, reading pane, sender pictures, avatars, group by date" },
  { at: p("keyboard"), card: "Keyboard shortcuts", words: "keys, hotkeys, key bindings, command palette" },
  { at: p("nextcloud"), card: "Signed in", words: "user, sign out, log out", signedIn: true },
  { at: p("nextcloud"), card: "Connection", words: "Nextcloud, connect, disconnect, reconnect, app password, sign in" },
  { at: p("nextcloud"), card: "Used for", words: "Files, attachments, Talk, meetings, show people's status from Nextcloud, online, away" },
  { at: p("dav"), card: "Your Nextcloud", words: "calendars, contacts, address books, refresh" },
  { at: p("dav"), card: "Invitations", words: "meeting invitations, invites, accept, decline, which calendar", otherwise: "Other servers" },
  { at: p("dav"), card: "Other servers", words: "connect, CalDAV, CardDAV, calendars, address books, contacts, Fastmail, iCloud" },
  { at: a("account"), card: "Account", words: "account name, email address, label" },
  { at: a("account"), card: "Incoming mail (IMAP)", words: "server, port, security, TLS, STARTTLS, user name, password" },
  { at: a("account"), card: "Outgoing mail (SMTP)", words: "server, port, security, TLS, STARTTLS, user name, password" },
  { at: a("account"), card: "Mail server name", words: "authserv-id, SPF, DKIM, DMARC, sender checks, not verified, advanced" },
  { at: a("account"), card: "Remove account", words: "delete account" },
  { at: a("senders"), card: "Sender addresses", words: "save sent copies in, Sent folder, shared mailbox, identity, from address, display name, signature, reply-to, default" },
  { at: a("senders"), card: "Add another sender address", words: "alias, identity, from address" },
  { at: a("filters"), card: "Out of office", words: "vacation, automatic reply, auto-reply, away, holiday", otherwise: "Filters are not available" },
  { at: a("filters"), card: "Filter rules", words: "Sieve, sort, move automatically, copy to folder, forward", otherwise: "Filters are not available" },
  { at: a("filters"), card: "Connection to the Sieve service", words: "ManageSieve, server, port, login", otherwise: "Filters are not available" },
  { at: a("labels"), card: "Labels", words: "tags, keywords, colours, colors" },
  { at: a("labels"), card: "Saved searches", words: "search folders" },
  { at: a("encryption"), card: "Encrypt your mail", words: "create key, passphrase, PGP, OpenPGP", otherwise: "Your keys and certificates" },
  { at: a("encryption"), card: "Publish your key", words: "key directory, WKD", otherwise: "Encrypt your mail" },
  { at: a("encryption"), card: "Finding and sharing keys", words: "Autocrypt, encrypt automatically, look up keys, WKD" },
  { at: a("encryption"), card: "Your keys and certificates", words: "PGP, OpenPGP, S/MIME, sign, encrypt, private key, backup" },
  { at: a("encryption"), card: "Add a key or certificate", words: "import, PGP, S/MIME, p12, pfx, upload" },
  { at: a("encryption"), card: "Other people's keys", words: "public keys, contacts, encrypt to" },
  { at: a("search"), card: "How much mail to keep in sync", words: "older mail, download, months, years" },
  { at: a("search"), card: "New mail in other folders", words: "live updates, IDLE, push, watch, extra connections" },
  { at: a("search"), card: "Search inside message text", words: "full-text search, index, body, preview text" },
];

/** The page a place is, as the menu names it ("Privacy", or "Sync and search" for an account's tab). */
export const placeLabel = (at: SearchPlace) =>
  at.kind === "account" ? tabOf(at.tab).label : at.kind === "nextcloud" ? "Nextcloud" : at.kind === "dav" ? "Calendars and contacts"
  : PREFS.find((x) => x.id === at.kind)!.label;

/** Lower case, without accents or hyphens, so "e-mail" finds "email". */
const fold = (s: string) => s.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").replace(/[-‐]/g, "");
const wordsOf = (s: string) => fold(s).split(/[^\p{L}\p{N}/]+/u).filter(Boolean);

/**
 * The cards a search finds, best first: every word typed must begin a word of the card (its title, its page, or the words
 * it is found by). A match in the title counts most. Left out: an account's cards when there is no account, and cards that
 * need Nextcloud when there is none.
 */
export function searchSettings(query: string, { accounts = true, nextcloud = true, signedIn = true } = {}): SearchEntry[] {
  const q = wordsOf(query);
  if (!q.length) return [];
  const found: { e: SearchEntry; score: number; i: number }[] = [];
  SEARCH.forEach((e, i) => {
    if ((e.at.kind === "account" && !accounts) || (e.signedIn && !signedIn)) return;
    if (!nextcloud && (e.at.kind === "nextcloud" || e.card === "Your Nextcloud")) return;
    const title = wordsOf(e.card), rest = wordsOf(`${placeLabel(e.at)} ${e.words}`);
    let score = 0;
    for (const w of q) {
      if (title.some((x) => x.startsWith(w))) score += 3;
      else if (rest.some((x) => x.startsWith(w))) score += 1;
      else return;
    }
    found.push({ e, score, i });
  });
  return found.sort((x, y) => y.score - x.score || x.i - y.i).map((f) => f.e);
}

/** Every page there is to search, so a test can tell that none was forgotten. */
export const SEARCH_PAGES = [...PREFS.map((x) => x.id), "nextcloud", "dav", ...TABS.map((x) => `account:${x.id}`)];
