import { addressNamedMailbox } from "./recipients.ts";
import sanitizeHtml from "sanitize-html";
import { simpleParser, type ParsedMail } from "mailparser";
import { parseListPost, parseUnsubscribe } from "./listunsub.ts";
import { parseReceiptRequest } from "./mdn.ts";
import { secureKindOf } from "./secure/mime.ts";
import { authInputs } from "./phishing.ts";
import { shownName } from "./shown.ts";
import { messageStyles, TooMuchStyle } from "./messageStyles.ts";

const STYLE_PROPS = [
  "color", "background-color", "background", "font", "font-family", "font-size", "font-weight", "font-style",
  "text-align", "text-decoration", "line-height", "letter-spacing", "vertical-align", "white-space",
  "width", "max-width", "min-width", "height", "padding", "padding-top", "padding-right", "padding-bottom",
  "padding-left", "margin", "margin-top", "margin-right", "margin-bottom", "margin-left", "border",
  "border-top", "border-right", "border-bottom", "border-left", "border-color", "border-style", "border-width",
  "border-radius", "border-collapse", "border-spacing", "display", "list-style-type",
];
// CSS escapes (backslashes) are refused so a value cannot hide a url() or a keyword from these checks
const SAFE_VALUE = /^(?!.*(?:expression|javascript:|@import|behavior|\\)).*$/i;
/**
 * Images may load from the web, sit in the message (data:) or name a part of it (cid:). Any other address, a relative one
 * above all, would be looked for on this app's own site.
 */
const IMAGE_SRC = /^\s*(?:https?:\/\/|data:image\/|cid:)/i;
const WEB_SRC = /^\s*https?:/i;
const LOADS = /\b(?:url|image-set|src|image|cross-fade|element)\s*\(/i;
/**
 * What a style value loads: nothing (null), only what is in the message ("inline"), something on the web ("web"), or
 * something it may not name at all ("bad"): each url() must be an address as above, and nothing else may load anything.
 */
function styleLoads(value: string): null | "inline" | "web" | "bad" {
  if (!LOADS.test(value)) return null;
  let kind: "inline" | "web" = "inline", rest = "", at = 0;
  for (let m, re = /url\s*\(\s*(["']?)/gi; (m = re.exec(value));) {
    const from = re.lastIndex, end = value.indexOf(m[1] ? m[1] : ")", from);
    if (end < 0 || !IMAGE_SRC.test(value.slice(from, from + 40))) return "bad";
    if (WEB_SRC.test(value.slice(from, from + 40))) kind = "web";
    rest += value.slice(at, m.index); // (what is left is looked at for anything else that loads)
    re.lastIndex = at = end + 1;
  }
  return LOADS.test(rest + value.slice(at)) ? "bad" : kind;
}
const styleRule = (allowRemote: boolean) => ({ test: (v: string) => { const l = styleLoads(v); return SAFE_VALUE.test(v) && l !== "bad" && (allowRemote ? true : l === null); } }) as RegExp;
const STYLES = { true: { "*": Object.fromEntries(STYLE_PROPS.map((p) => [p, [styleRule(true)]])) }, false: { "*": Object.fromEntries(STYLE_PROPS.map((p) => [p, [styleRule(false)]])) } };
const decodeAttr = (s: string) => s.replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const styleLoadsRemote = (html: string) => [...html.matchAll(/\sstyle="([^"]*)"/gi)].some(([, v]) => styleLoads(decodeAttr(v!)) === "web");

/** Elements inside each other this deep are no message anybody wrote, and take the sanitiser too long: shown as text instead. */
const MAX_DEPTH = 5000;
class TooDeep extends Error {}
/** The words of such a message, as HTML. */
function plainWords(html: string): string {
  const text = html.replace(/<!--[^]*?(?:-->|$)/g, "").replace(/<(style|script|title)\b[^]*?(?:<\/\1|$)/gi, "<")
    .replace(/<(?:\/(?:p|div|tr|li|h[1-6]|blockquote|table)|br\s*\/?)>/gi, "\n").replace(/<[^<>]*>/g, "");
  const tidy = text.replace(/&nbsp;/g, " ").replace(/[ \t]+/g, " ").replace(/\s*\n\s*/g, "\n").trim();
  return `<div style="white-space:pre-wrap">${tidy.replace(/</g, "&lt;").replace(/>/g, "&gt;")}</div>`;
}

/**
 * Sanitise email HTML. Remote images (img src and CSS url()) are normally NOT stripped here: the viewer's CSP blocks them
 * until allowed, and hasRemoteImages says whether there are any to allow. With `allowRemote: false` they are removed
 * outright, so no viewer (or print) can load them. The message's own simple style rules become inline styles (messageStyles.ts) and are
 * checked like the rest.
 */
export function sanitizeEmailHtml(html: string, opts: { allowRemote?: boolean } = {}): { html: string; hasRemoteImages: boolean } {
  try { return clean(html, opts, messageStyles(html)); }
  catch (e) { if (e instanceof TooMuchStyle) return clean(html, opts, null); throw e; }
}
function clean(html: string, opts: { allowRemote?: boolean }, styles: ReturnType<typeof messageStyles>): { html: string; hasRemoteImages: boolean } {
  const allowRemote = opts.allowRemote ?? true;
  let depth = 0, hasRemoteImages = false;
  const run = () => sanitizeHtml(html, {
    onOpenTag: () => { if (++depth > MAX_DEPTH) throw new TooDeep(); },
    onCloseTag: () => { depth--; },
    allowedTags: [...sanitizeHtml.defaults.allowedTags, "img", "center", "font", "u", "s", "small", "big", "h1", "h2", "span", "div"],
    allowedAttributes: {
      "*": ["style", "align", "valign", "bgcolor", "width", "height", "border", "cellpadding", "cellspacing", "colspan", "rowspan", "dir", "lang"],
      a: ["href", "name", "target", "rel"], // target/rel are set by the transform below; they must survive the allow-list
      img: ["src", "alt", "width", "height"],
      font: ["color", "face", "size"],
      div: ["data-signature"], // marks an HTML signature in a draft; it is only ever shown in a frame without scripts
    },
    allowedStyles: STYLES[`${allowRemote}`],
    allowedSchemes: ["http", "https", "mailto", "tel"],
    allowProtocolRelative: false,
    allowedSchemesByTag: { img: ["http", "https", "data", "cid"] },
    transformTags: {
      ...(styles ? { "*": (tagName: string, attribs: Record<string, string>) => {
        const style = styles(tagName, attribs.class, attribs.style);
        return { tagName, attribs: style ? { ...attribs, style } : attribs };
      } } : {}),
      // links only with an explicit scheme: a relative ("/api/...") or protocol-relative ("//host") href would point into this
      // app or at a host the link check cannot see, without any warning
      a: (tag, attribs) => {
        const { href, ...rest } = attribs;
        const keep = href !== undefined && /^\s*(https?:|mailto:|tel:)/i.test(href);
        return { tagName: tag, attribs: { ...rest, ...(keep ? { href } : {}), target: "_blank", rel: "noopener noreferrer" } };
      },
      img: (tag, attribs) => {
        const { src, ...rest } = attribs;
        const web = WEB_SRC.test(src ?? "");
        if (web) hasRemoteImages = true;
        return { tagName: tag, attribs: src !== undefined && IMAGE_SRC.test(src) && (allowRemote || !web) ? attribs : rest };
      },
    },
  });
  let out: string;
  try { out = run(); } catch (e) { if (e instanceof TooDeep) return { html: plainWords(html), hasRemoteImages: false }; throw e; }
  return { html: out, hasRemoteImages: hasRemoteImages || styleLoadsRemote(out) };
}

/**
 * Bumped whenever sanitizeEmailHtml (or anything it uses) changes what it returns: the sanitised HTML kept with a cached body
 * (see safeHtml) is only used while it carries this version, older copies are sanitised again when opened.
 */
export const SANITIZE_VERSION = 3;
export interface SafeHtml { v: number; html: string; hasRemoteImages: boolean }
/** The reader's sanitised HTML for a cached body (which is never signed or encrypted, so remote images are kept for the CSP to hold back). */
export const safeHtml = (html: string): SafeHtml => ({ v: SANITIZE_VERSION, ...sanitizeEmailHtml(html, { allowRemote: true }) });

/** Bumped when the cached headers gain something (v7: the sender checks as the headers say them, judged when the message is opened, and who a rule forwarded it from); older bodies are fetched again. */
export const HEADERS_VERSION = 7;

/**
 * One attachment of a parsed message. `idx` is its place among mailparser's attachments (what the download URLs name);
 * `part` its IMAP part number (mailparser numbers parts as the server does), so it can be fetched alone (parts.ts);
 * `approx` marks a size estimated from the server's structure because the content was not downloaded.
 */
export interface AttachmentMeta { idx: number; filename: string; contentType: string; size: number; inline: boolean; part?: string; approx?: boolean }

/** Parse a raw RFC822 source into what we cache: html (cid images inlined as data URIs), text, attachment list. */
/** The values of the Autocrypt headers (unfolded), at most 3 and 64 KB each: more is never a valid header. */
const autocryptLines = (lines: { key: string; line: string }[] | undefined): string[] =>
  (lines ?? []).filter((l) => l.key === "autocrypt").slice(0, 3).map((l) => l.line.replace(/^[^:]*:/, "").replace(/\r?\n[ \t]/g, " ").trim()).filter((v) => v.length <= 65_536);

export async function parseSource(source: NodeJS.ReadableStream | Buffer) {
  const p: ParsedMail = await simpleParser(source as any);
  let html = typeof p.html === "string" ? p.html : "";
  const attachments: AttachmentMeta[] = [];
  // Pictures are written into the HTML once per reference: a small message could otherwise name one picture thousands of
  // times and make the reader's copy huge. Past this many bytes of inlined pictures, the rest stay as cid: references.
  let inlineBudget = 20 * 1024 * 1024;
  p.attachments.forEach((a, idx) => {
    // mailparser already turns cid: images into data: URIs (and flags them `related`); otherwise we do it below.
    let inline = !!a.cid && a.related === true;
    if (a.cid && html.includes(`cid:${a.cid}`)) {
      inline = true;
      const parts = html.split(`cid:${a.cid}`);
      const data = `data:${a.contentType};base64,${a.content.toString("base64")}`;
      const cost = (parts.length - 1) * data.length;
      if (a.contentType.startsWith("image/") && a.size <= 1_500_000 && cost <= inlineBudget) {
        html = parts.join(data);
        inlineBudget -= cost;
      }
    }
    if (/pkcs7-signature|pgp-signature/i.test(a.contentType)) inline = true; // the signature itself is not an attachment
    attachments.push({ idx, filename: shownName(a.filename ?? "") || `attachment-${idx + 1}`, contentType: a.contentType, size: a.size, inline, ...(a.partId ? { part: a.partId } : {}) });
  });
  const ct: any = p.headers.get("content-type");
  const secure = ct ? secureKindOf(`${ct.value}; ${Object.entries(ct.params ?? {}).map(([k, v]) => `${k}="${v}"`).join("; ")}`) : null;
  const addr = (v: any) => (v?.value ?? []).map((x: any) => ({ name: shownName(x.name ?? ""), address: shownName(x.address ?? "") }));
  // which of your addresses the server delivered it to (says which alias got mail that came by Bcc or a forward)
  const emailsIn = (v: unknown): string[] =>
    typeof v === "string" ? v.match(/[^\s<>"',;:]+@[^\s<>"',;]+/g) ?? []
    : Array.isArray(v) ? v.flatMap(emailsIn)
    : v && typeof v === "object" ? ("address" in v ? emailsIn((v as any).address) : "value" in v ? emailsIn((v as any).value) : "text" in v ? emailsIn((v as any).text) : [])
    : [];
  const deliveredTo = [...new Set(["delivered-to", "x-original-to", "envelope-to"].flatMap((h) => emailsIn(p.headers.get(h))).map((a) => a.toLowerCase()))];
  // The address a server forwarded or redirected this message from, when its headers say so: the newest Resent-From (RFC 5322
  // §3.6.6, which Exchange adds when a rule passes mail on), else the mailbox whose rule sent it, else X-Forwarded-For
  // (Gmail and others put the forwarding address first). Mailing lists pass mail on too, but say so with List-Id: none for them.
  const lineValues = (key: string) => (p.headerLines as { key: string; line: string }[] ?? []).filter((l) => l.key === key).map((l) => l.line.replace(/^[^:]*:/, ""));
  const forwardedFor = lineValues("list-id").some((v) => v.trim()) ? null
    : ["resent-from", "x-ms-exchange-inbox-rules-loop", "x-forwarded-for"].flatMap((k) => lineValues(k).flatMap(emailsIn))[0]?.toLowerCase() ?? null;
  const replyLines = lineValues("reply-to").map((v) => v.replace(/\r?\n[ \t]*/g, " "));
  const replyNamed = replyLines.length === 1 ? addressNamedMailbox(replyLines[0]!) : null;
  return {
    parsed: p,
    cache: {
      html: html || null,
      text: p.text ?? "",
      attachments,
      headers: {
        messageId: p.messageId ?? null,
        references: Array.isArray(p.references) ? p.references : p.references ? [p.references] : [],
        replyTo: (replyNamed ? addr({ value: [replyNamed] }) : addr(p.replyTo)).filter((a: { address: string }) => a.address), // (an entry without one can't be replied to)
        deliveredTo,
        forwardedFor,
        unsubscribe: parseUnsubscribe(p.headerLines as any),
        listPost: parseListPost(p.headerLines as any),
        receipt: parseReceiptRequest(p.headerLines as any),
        // the sender's key, when it came along (secure/encryption.ts: noteAutocrypt), and the date Autocrypt's rules go by
        autocrypt: autocryptLines(p.headerLines as any),
        date: p.date && !Number.isNaN(p.date.getTime()) ? p.date.toISOString() : null,
        v: HEADERS_VERSION,
        ...authInputs(p as any),
        ...(secure ? { secure } : {}),
      },
    },
  };
}
