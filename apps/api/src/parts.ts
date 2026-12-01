import type { ImapFlow, MessageStructureObject } from "imapflow";
import { parseSource, type AttachmentMeta } from "./content.ts";
import { secureKindOf } from "./secure/mime.ts";
import { MAX_MESSAGE_BYTES, readLimited } from "./mail.ts";

/**
 * Large mail without downloading all of it. A message's attachments are usually most of its size, and neither reading the
 * text nor saving one attachment needs the others. The server's BODYSTRUCTURE says where each MIME part is, and single parts
 * can be fetched on their own. Whatever this cannot do exactly as the full parse would (no structure, signed or encrypted
 * mail, attached messages, a server that answers differently than its structure said), it leaves to the full download.
 */

/** Messages larger than this (the size the server reported) are opened part by part when no copy of their body is cached. */
export const LARGE_MESSAGE_BYTES = 2 * 1024 * 1024;

type Node = MessageStructureObject;
const TEXT_TYPES = ["text/plain", "text/html", "message/delivery-status"];
/** mailparser's rule: a part is an attachment unless it is text shown inline (see createNode() in mailparser). */
const isAttachment = (n: Node) => !TEXT_TYPES.includes(n.type.toLowerCase()) || (!!n.disposition && n.disposition.toLowerCase() !== "inline");
const typeWithParams = (n: Node) => `${n.type}; ${Object.entries(n.parameters ?? {}).map(([k, v]) => `${k}="${v}"`).join("; ")}`;
const leaves = (n: Node): Node[] => n.childNodes ? n.childNodes.flatMap(leaves) : [n];
const hasAttachedMessage = (n: Node): boolean => n.type.toLowerCase() === "message/rfc822" || (n.childNodes ?? []).some(hasAttachedMessage);
/** About the decoded size of a part from its size on the server: base64 lines are 76 characters (57 bytes) and CRLF. */
const decodedSize = (n: Node) => {
  const size = n.size ?? 0;
  return (n.encoding ?? "").toLowerCase() === "base64" ? Math.max(0, Math.floor((size - 2 * Math.ceil(size / 78)) * 3 / 4)) : size;
};

/**
 * The reader's body (as parseSource makes it) of a large message, fetching only its header, the MIME headers of its parts,
 * its text and the pictures with a Content-ID (mailparser writes every one the HTML refers to into it, whatever its size);
 * the other parts' content is left out. The message is put back together from those pieces with the same structure (so
 * mailparser numbers and treats every part exactly as in the full message) and parsed as usual. Attachments that were left out get their size from the server, marked `approx`.
 * Undefined when the message is not one this can do: the caller downloads it in full instead.
 */
export async function lightBody(c: ImapFlow, uid: number | string) {
  const msg = await c.fetchOne(String(uid), { uid: true, bodyStructure: true, headers: true }, { uid: true });
  const bs = msg ? msg.bodyStructure : undefined;
  if (!msg || !bs?.childNodes || !msg.headers || secureKindOf(typeWithParams(bs)) || hasAttachedMessage(bs)) return undefined;
  const all = leaves(bs);
  const wanted = all.filter((n) => !isAttachment(n) || (n.type.toLowerCase().startsWith("image/") && !!n.id));
  let budget = MAX_MESSAGE_BYTES();
  for (const n of wanted) budget -= n.size ?? Infinity;
  if (!(budget >= 0)) return undefined;
  const multiparts: Node[] = [];
  const walk = (n: Node) => { if (n.childNodes) { if (n !== bs) multiparts.push(n); n.childNodes.forEach(walk); } };
  walk(bs);
  if ([...all, ...multiparts].some((n) => !n.part || !/^\d+(\.\d+)*$/.test(n.part))) return undefined;
  // one more byte than the server said: a part that reaches it was bigger than its structure claimed
  const r = await c.fetchOne(String(uid), { uid: true, bodyParts: [
    ...[...all, ...multiparts].map((n) => `${n.part}.mime`),
    ...wanted.map((n) => ({ key: n.part!, start: 0, maxLength: (n.size ?? 0) + 1 })),
  ] }, { uid: true });
  if (!r || !r.bodyParts) return undefined;
  const got = (key: string) => r.bodyParts!.get(key.toLowerCase());
  const head = (b: Buffer) => b.toString("latin1").replace(/(\r?\n)*$/, "") + "\r\n\r\n";
  const keep = new Set(wanted.map((n) => n.part));
  let missing = false;
  const build = (n: Node, header: Buffer | undefined): Buffer => {
    if (!header) { missing = true; return Buffer.alloc(0); }
    const out: Buffer[] = [Buffer.from(head(header), "latin1")];
    if (n.childNodes) {
      const boundary = n.parameters?.boundary;
      if (!boundary) { missing = true; return Buffer.alloc(0); }
      for (const ch of n.childNodes) out.push(Buffer.from(`--${boundary}\r\n`, "latin1"), build(ch, got(`${ch.part}.mime`)), Buffer.from("\r\n", "latin1"));
      out.push(Buffer.from(`--${boundary}--\r\n`, "latin1"));
    } else if (keep.has(n.part)) {
      const body = got(n.part!);
      if (!body || body.length > (n.size ?? 0)) missing = true; else out.push(body);
    }
    return Buffer.concat(out);
  };
  const source = build(bs, msg.headers);
  if (missing) return undefined;
  const { cache } = await parseSource(source);
  if ((cache.headers as any).secure) return undefined;
  const byPart = new Map(all.map((n) => [n.part, n]));
  for (const a of cache.attachments) {
    const n = a.part ? byPart.get(a.part) : undefined;
    if (!n) return undefined; // every attachment must be a part of the structure, or the numbering is not the server's
    if (!keep.has(a.part)) { a.size = decodedSize(n); a.approx = true; }
  }
  return cache;
}

/**
 * The content of these attachments (from a cached body: idx, part number, type and size), each fetched on its own, decoded.
 * Undefined when any of them cannot be fetched this way, or comes back other than the parse said it is: the caller then
 * parses the whole message instead.
 */
export async function downloadAttachments(c: ImapFlow, uid: number | string, metas: AttachmentMeta[]): Promise<Buffer[] | undefined> {
  if (!metas.length || metas.some((a) => !a.part)) return undefined;
  const msg = await c.fetchOne(String(uid), { uid: true, bodyStructure: true }, { uid: true });
  const bs = msg ? msg.bodyStructure : undefined;
  if (!bs?.childNodes) return undefined;
  const find = (n: Node, part: string): Node | undefined => {
    if (n.type.toLowerCase() === "message/rfc822") return undefined; // parts of an attached message: left to the full parse
    if (n.part === part) return n;
    for (const ch of n.childNodes ?? []) if (part === ch.part || part.startsWith(`${ch.part}.`)) return find(ch, part);
    return undefined;
  };
  const out: Buffer[] = [];
  for (const a of metas) {
    const n = find(bs, a.part!);
    // mailparser may name a generic type by the file name (application/octet-stream for "x.pdf" becomes application/pdf)
    const type = n?.type.toLowerCase();
    if (!n || n.childNodes || (type !== a.contentType.toLowerCase() && type !== "application/octet-stream")) return undefined;
    // the bytes as they are in the message: no charset conversion or format=flowed for a text attachment, as in the parse
    const dl = await c.download(String(uid), a.part, { uid: true, decodeText: false });
    if (!dl.content) return undefined;
    const content = await readLimited(dl.content, MAX_MESSAGE_BYTES());
    if (!a.approx && content.length !== a.size) return undefined;
    out.push(content);
  }
  return out;
}
