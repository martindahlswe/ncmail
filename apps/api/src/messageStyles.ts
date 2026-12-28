/**
 * A message's own simple CSS rules, for the cleaner (content.ts) to write into the style of the elements they apply to: it drops
 * <style> blocks and class attributes and keeps inline styles only. Outlook and Word put every line in <p class="MsoNormal"> and take the
 * paragraph margins away in a <style> block (p.MsoNormal {margin:0cm}); without that rule there is a blank line between all lines.
 *
 * Only `tag`, `.class` and `tag.class` selectors count (most specific last, then in order of appearance), never for <html> or <body>;
 * at-rules (@media, @font-face, @page) and other selectors are left out, and so are styles in conditional comments, which are for Outlook
 * alone. An element's own style comes after, so it still wins. The result is cleaned like any inline style.
 */

// A sender writes both the rules and the elements, so the work has limits: past one, the message is shown without its rules, as it
// was before this existed. Only the look changes, never the text. Real mail carries up to about 30 KB of styles and a few hundred rules.
const MAX_STYLE_CHARS = 64 * 1024;
const MAX_RULES = 2_000;
const MAX_DECLARATIONS = 10_000;
/** What the rules may add to all elements together: 3 times the message, plus 1 MB. */
const maxAdded = (html: string) => 3 * html.length + 1024 * 1024;

interface Rule { tag: string; cls: string; order: number; decls: [string, string][] }

/** The text between `open` and `close` taken out, wherever it occurs (an unclosed one runs to the end). */
function without(s: string, open: string, close: string): string {
  let out = "", at = 0;
  for (;;) {
    const from = s.indexOf(open, at);
    if (from < 0) return out + s.slice(at);
    out += s.slice(at, from);
    const end = s.indexOf(close, from + open.length);
    if (end < 0) return out;
    at = end + close.length;
  }
}

/** The text of the <style> blocks (not those in comments), or null when it is over the limit. */
function styleText(html: string): string | null {
  const l = html.replace(/[A-Z]+/g, (x) => x.toLowerCase()); // (same length, so the same positions)
  let out = "", at = 0;
  let comment = l.indexOf("<!--"), style = l.indexOf("<style");
  while (style >= 0) {
    if (comment >= 0 && comment < style) {
      const end = l.indexOf("-->", comment + 4);
      if (end < 0) break;
      at = end + 3;
    } else {
      const from = l.indexOf(">", style), end = from < 0 ? -1 : l.indexOf("</style", from);
      if (end < 0) break;
      if (/[\s>]/.test(l[style + 6] ?? "")) out += html.slice(from + 1, end) + "\n";
      if (out.length > MAX_STYLE_CHARS) return null;
      at = end + 7;
    }
    if (comment >= 0 && comment < at) comment = l.indexOf("<!--", at);
    if (style < at) style = l.indexOf("<style", at);
  }
  return out;
}

/** The top-level `selector { declarations }` pairs; at-rules are skipped with everything in them. */
function* blocks(css: string): Generator<[string, string]> {
  let at = 0;
  while (at < css.length) {
    const open = css.indexOf("{", at);
    if (open < 0) return;
    // statements before it (@import …; @charset …;) end at a semicolon
    const selector = css.slice(css.lastIndexOf(";", open) >= at ? css.lastIndexOf(";", open) + 1 : at, open).trim();
    if (!selector.startsWith("@")) {
      const close = css.indexOf("}", open);
      if (close < 0) return;
      yield [selector, css.slice(open + 1, close)];
      at = close + 1;
      continue;
    }
    let depth = 0, i = open;
    for (; i < css.length; i++) { if (css[i] === "{") depth++; else if (css[i] === "}" && --depth === 0) break; }
    at = i + 1;
  }
}

function rulesOf(html: string): Rule[] | null {
  const css = styleText(html);
  if (css === null) return null;
  const rules: Rule[] = [];
  let count = 0;
  for (const [selectors, body] of blocks(without(css.replace(/<!--|-->/g, ""), "/*", "*/"))) {
    const decls: Rule["decls"] = [];
    for (const d of body.split(";")) {
      const colon = d.indexOf(":");
      if (colon < 0) continue;
      const name = d.slice(0, colon).trim().toLowerCase(), value = d.slice(colon + 1).replace(/!\s*important/gi, "").trim();
      // (an open quote would swallow the element's own style behind it)
      if (/^[a-z-]+$/.test(name) && value && value.split('"').length % 2 && value.split("'").length % 2) decls.push([name, value]);
    }
    if (!decls.length) continue;
    for (const s of selectors.split(",")) {
      const m = /^([a-z][a-z0-9]*)?(?:\.([a-z0-9_-]+))?$/.exec(s.trim().toLowerCase());
      if (!m || (!m[1] && !m[2]) || m[1] === "html" || m[1] === "body") continue;
      count += decls.length;
      if (rules.length >= MAX_RULES || count > MAX_DECLARATIONS) return null;
      rules.push({ tag: m[1] ?? "", cls: m[2] ?? "", order: rules.length, decls });
    }
  }
  const weight = (r: Rule) => (r.cls ? 10 : 0) + (r.tag ? 1 : 0);
  return rules.sort((a, b) => weight(a) - weight(b) || a.order - b.order);
}

/** Thrown out of the cleaner when the rules would add more than the limit: clean again without them. */
export class TooMuchStyle extends Error {}

/** The style an element gets with the message's rules (its own last), or null when the message has none to apply. */
export function messageStyles(html: string): ((tag: string, cls: string | undefined, own: string | undefined) => string | undefined) | null {
  if (!/<style/i.test(html)) return null;
  const rules = rulesOf(html);
  if (!rules?.length) return null;
  const known = new Map<string, string>(); // most elements share a few tag and class pairs
  const classes = new Set(rules.map((r) => r.cls));
  let left = maxAdded(html);
  return (tag, cls, own) => {
    const mine = cls ? [...new Set(cls.toLowerCase().split(/\s+/))].filter((c) => c && classes.has(c)).sort() : [];
    const key = [tag, ...mine].join(".");
    let css = known.get(key);
    if (css === undefined) {
      const props = new Map<string, string>();
      for (const r of rules) if ((!r.tag || r.tag === tag) && (!r.cls || mine.includes(r.cls))) for (const [k, v] of r.decls) { props.delete(k); props.set(k, v); }
      css = [...props].map(([k, v]) => `${k}:${v}`).join(";");
      known.set(key, css);
      left -= css.length; // (what is kept here counts too)
    }
    if (!css) return own;
    left -= css.length;
    if (left < 0) throw new TooMuchStyle("a message's own styles are over the limit");
    return own ? `${css};${own}` : css;
  };
}
