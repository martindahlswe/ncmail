/** How long a list row's preview text can be, in characters. */
export const PREVIEW_CHARS = 200;

/** A Swedish client's quote line ("Den tis 8 dec. 2026 kl. 10:00 skrev Bo Ek <bo@example.com>:"). */
const swedishQuoteLine = (lower: string) =>
  lower.endsWith(":") && lower.split(/[^\p{L}\p{N}]+/u).includes("skrev") && /[0-9@]/.test(lower);

/**
 * The start of a message's own text for the message list: quoted lines, the quoted message and the signature left out,
 * on one line, at most PREVIEW_CHARS characters (cut with "…").
 */
export function previewOf(text: string): string {
  const words: string[] = [];
  let len = 0;
  outer: for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    const lower = t.toLowerCase();
    if (t === "--" || lower.startsWith("-----original message") || lower.startsWith("-----ursprungligt meddelande")
      || lower.startsWith("---------- forwarded message") || lower.startsWith("---------- vidarebefordrat meddelande")
      || (lower.startsWith("on ") && lower.endsWith("wrote:")) || swedishQuoteLine(lower)) break;
    if (t.startsWith(">")) continue;
    for (const w of t.split(/\s+/).filter(Boolean)) {
      len += [...w].length + 1;
      words.push(w);
      if (len > PREVIEW_CHARS) break outer;
    }
  }
  const joined = words.join(" ");
  const chars = [...joined];
  if (chars.length <= PREVIEW_CHARS) return joined;
  return `${chars.slice(0, PREVIEW_CHARS - 1).join("").trimEnd()}…`;
}
