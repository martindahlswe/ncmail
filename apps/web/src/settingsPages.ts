/**
 * The pages of Settings (Settings.tsx): the preference pages and an account's tabs, with the line under each title. One
 * topic a page. No React here, so the unit tests can check it (apps/api/test/unit.test.ts).
 */
export type AccountTab = "account" | "senders" | "filters" | "labels" | "encryption" | "search";
export type PrefPage = "reading" | "writing" | "notifications" | "privacy" | "look" | "keyboard";

export const PREFS: { id: PrefPage; label: string; blurb: string }[] = [
  { id: "reading", label: "Reading", blurb: "How messages are listed, the split inbox, and what happens when a sender asks for a read receipt." },
  { id: "writing", label: "Writing", blurb: "Sending, rich or plain text, read receipts you ask for, templates and signatures." },
  // notifications used to share a page with privacy, and the shortcuts one with the look: "privacy" and "look" are still
  // those pages' ids, so a link to either still opens the page it means
  { id: "notifications", label: "Notifications", blurb: "Notifications for new mail, quiet hours, and your VIPs." },
  { id: "privacy", label: "Privacy", blurb: "What is kept in this browser, and whose images load by themselves." },
  { id: "look", label: "Appearance", blurb: "Theme, dates and times, and the message list." },
  { id: "keyboard", label: "Keyboard", blurb: "Keyboard shortcuts." },
];

export const TABS: { id: AccountTab; label: string; blurb: string }[] = [
  { id: "account", label: "Account and servers", blurb: "How this account is labelled, its main address, and where mail is read from and sent through." },
  { id: "senders", label: "Sender addresses", blurb: "The names and addresses you send from, and their signatures." },
  { id: "filters", label: "Filters and vacation", blurb: "Rules that sort incoming mail, and an automatic out-of-office reply. They run on your mail server." },
  { id: "labels", label: "Labels and saved searches", blurb: "Tags for your messages, and searches you want to keep." },
  { id: "encryption", label: "Encryption", blurb: "PGP keys and S/MIME certificates for signing and encrypting mail." },
  { id: "search", label: "Sync and search", blurb: "How much mail is kept in sync, and searching inside message text." },
];

/** An account's tab (the first, Account and servers, for one that isn't there). */
export const tabOf = (id: string) => TABS.find((t) => t.id === id) ?? TABS[0]!;
/** Whether two pages are the same page (another one: unsaved edits are asked about first). */
export const samePage = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
