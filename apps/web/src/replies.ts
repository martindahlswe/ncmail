import type { AccountSummary } from "@ncmail/shared";
import { escapeHtml, messageAttachment, textToHtml, type MessageFull, type MessageItem } from "./api.ts";
import type { ComposeInit } from "./Compose.tsx";
import { fmtDateTime } from "./format.ts";

/** What the composer starts with when replying to or forwarding a message (used by the reader and the list's right-click menu). */
/** Someone else's HTML with its signature marks renamed: the composer takes a block marked data-signature as your own
 * signature (swapped or removed with the sender, and written as "-- " in plain text), so quoted or forwarded mail must
 * never carry one in. The attribute is found as an HTML parser finds an attribute name. */
export const withoutSignatureMarks = (html: string) => html.replace(/([\s/"'])data-signature(?=[\s/=>]|$)/gi, "$1data-quoted-signature");

const original = (m: MessageFull) => (m.html != null ? withoutSignatureMarks(m.html) : textToHtml(m.text));

/** Where a message is, for picking the address to answer from: a folder of a shared mailbox may have one of its own. */
export type FolderPlace = { path: string; delimiter: string | null; namespace?: string };

/**
 * The sender address added for the shared mailbox a folder is in: the one whose sent mail is kept in that mailbox (its Sent
 * folder's parent holds the folder). Only for someone else's (or public) folders, and the mailbox is below its namespace
 * ("Shared/info/Sent" is info's; "Shared/Sent" says nothing about whose it is).
 */
export function identityOfFolder<I extends { sentFolder?: string }>(identities: I[], folder?: FolderPlace): I | undefined {
  const d = folder?.delimiter;
  if (!folder || !d || !folder.namespace || folder.namespace === "personal") return undefined;
  return identities.find((i) => {
    const root = i.sentFolder?.slice(0, Math.max(0, i.sentFolder.lastIndexOf(d))) ?? "";
    return root.includes(d) && (folder.path === root || folder.path.startsWith(root + d));
  });
}

/**
 * Which of your addresses to answer from: the one that sent it (your own sent mail), else the one it was sent to,
 * else the one the server delivered it to (Bcc, forwards), else the one of the shared mailbox it is in, else the account's
 * default.
 */
export function senderFor(m: MessageFull, accounts: AccountSummary[], accountId: string, folder?: FolderPlace) {
  const identities = accounts.find((a) => a.id === accountId)?.identities ?? [];
  const find = (addrs: string[]) => {
    const set = new Set(addrs.map((a) => a.toLowerCase()));
    return identities.find((i) => set.has(i.email.toLowerCase()));
  };
  const own = find([m.fromAddr]);
  const identity = own ?? find([...m.to, ...m.cc].map((a) => a.address)) ?? find(m.deliveredTo ?? []) ?? identityOfFolder(identities, folder) ?? identities.find((i) => i.isDefault) ?? identities[0];
  return { identity, sentByMe: !!own };
}

/**
 * What an answer to, or a forward of, these messages starts with: when one of them came encrypted, so does the new message
 * (from its first saved draft on), until you choose otherwise.
 */
const securityOf = (...list: MessageFull[]): ComposeInit["security"] => {
  const enc = list.map((m) => m.security?.encryption).find((e) => e?.status === "decrypted");
  return enc ? { sign: false, encrypt: true, protocol: enc.protocol } : undefined;
};

export function replyInit(m: MessageFull, accounts: AccountSummary[], accountId: string, all: boolean, folder?: FolderPlace): ComposeInit {
  const myEmails = accounts.flatMap((a) => a.identities.map((i) => i.email.toLowerCase()));
  const { identity, sentByMe } = senderFor(m, accounts, accountId, folder);
  const notMine = (a: string) => !!a && !myEmails.includes(a.toLowerCase());
  // replying to your own sent mail continues the conversation with its recipients, not with yourself
  const sentTo = sentByMe ? m.to.map((a) => a.address).filter(notMine) : [];
  const targets = sentTo.length ? sentTo : [m.replyTo[0] && !sentByMe ? m.replyTo[0].address : m.fromAddr];
  const others = !all ? [] : (sentByMe ? m.cc : [...m.to, ...m.cc]).map((a) => a.address).filter((a) => notMine(a) && !targets.includes(a));
  return {
    accountId, identityId: identity?.id, to: targets.join(", "), cc: [...new Set(others)].join(", "),
    subject: /^re:/i.test(m.subject) ? m.subject : `Re: ${m.subject}`,
    html: `<p></p><p>On ${escapeHtml(fmtDateTime(new Date(m.date)))}, ${escapeHtml(m.fromName || m.fromAddr)} wrote:</p><blockquote>${original(m)}</blockquote>`,
    originalPlain: !m.html,
    inReplyTo: m.messageId ?? undefined, references: [...m.references, ...(m.messageId ? [m.messageId] : [])],
    security: securityOf(m),
  };
}

export const forwardInit = (m: MessageFull, accounts: AccountSummary[], accountId: string, folder?: FolderPlace): ComposeInit => ({
  accountId, identityId: senderFor(m, accounts, accountId, folder).identity?.id,
  subject: /^fwd?:/i.test(m.subject) ? m.subject : `Fwd: ${m.subject}`,
  html: `<p></p><p>---------- Forwarded message ----------<br>From: ${escapeHtml(`${m.fromName} <${m.fromAddr}>`)}<br>Date: ${escapeHtml(fmtDateTime(new Date(m.date)))}<br>Subject: ${escapeHtml(m.subject)}</p>${original(m)}`,
  security: securityOf(m),
});

/** Reply to the mailing list a message came through (its List-Post address), with the usual subject and quote. */
export function replyToListInit(m: MessageFull, accounts: AccountSummary[], accountId: string, folder?: FolderPlace): ComposeInit {
  return { ...replyInit(m, accounts, accountId, false, folder), to: m.listPost ?? "", cc: "" };
}

/** Reads messages to forward, a few at a time: whether one of them came encrypted is known only then. One that cannot be read is left out. */
export async function readAll(list: MessageItem[], read: (id: string) => Promise<MessageFull>): Promise<MessageFull[]> {
  const got: MessageFull[] = [], left = [...list];
  const worker = async () => { for (let r = left.shift(); r; r = left.shift()) await read(r.id).then((m) => { got.push(m); }, () => {}); };
  await Promise.all([worker(), worker(), worker(), worker()]);
  return got;
}

/** Forward messages as attachments (each as a .eml file), with nothing quoted. `loaded`: those that could be read; one alone picks the sender address, and one that came encrypted starts the new message encrypted. */
export function forwardAsAttachmentInit(list: MessageItem[], accounts: AccountSummary[], accountId: string, loaded: MessageFull[], folder?: FolderPlace): ComposeInit {
  const one = list.length === 1 ? list[0]! : null, first = one ? loaded[0] : undefined;
  return {
    accountId, identityId: first ? senderFor(first, accounts, accountId, folder).identity?.id : undefined,
    subject: one ? (/^fwd?:/i.test(one.subject) ? one.subject : `Fwd: ${one.subject}`) : `Fwd: ${list.length} messages`,
    attachments: list.map(messageAttachment),
    security: securityOf(...loaded),
  };
}
