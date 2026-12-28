import { z } from "zod";

/** Filter rules and the vacation reply as data, and the Sieve script made from them. The data travels inside the script as a comment, so the server holds the only copy. */

/**
 * What a condition tests: a header the app knows, "to-cc" (the To and Cc headers both), "header" (any header, named in
 * `header`), "body" (the message text: Sieve's "body" extension, RFC 5173) or "size" ("over" or "under", in MB, or "500K").
 */
const field = z.enum(["from", "to", "cc", "to-cc", "subject", "list-id", "header", "body", "size"]);
/**
 * "address-is": the address in an address field is exactly this one (any case), not a header that merely contains it.
 * "matches": the person's own wildcards (* any text, ? one character). "exists": the header is there at all.
 */
const op = z.enum(["contains", "is", "not-contains", "starts-with", "ends-with", "matches", "exists", "over", "under", "address-is"]);
/** The fields that hold addresses ("address-is" applies to them). */
export const ADDRESS_FIELDS = ["from", "to", "cc", "to-cc"];
/** A header name as a filter may test it: printable characters but the colon (RFC 5322), at most 100. */
export const HEADER_NAME = /^[\x21-\x39\x3b-\x7e]{1,100}$/;
/** The longest value an action may hold (a folder path for "move" and "copy", an address for "forward"). */
export const MAX_ACTION_VALUE = 200;
const condition = z.object({ field, op, value: z.string().max(200).default(""), header: z.string().max(100).optional() }).superRefine((c, ctx) => {
  // "is present" needs no text; every other test does
  if (c.op !== "exists" && !c.value) ctx.addIssue({ code: "custom", path: ["value"], message: "Fill in what the condition looks for" });
  if (c.field === "header" && !HEADER_NAME.test(c.header ?? "")) ctx.addIssue({ code: "custom", path: ["header"], message: "Invalid header name" });
});
export const ruleSchema = z.object({
  id: z.string().max(40),
  name: z.string().max(80).default(""),
  enabled: z.boolean().default(true),
  match: z.enum(["all", "any"]).default("all"),
  conditions: z.array(condition).min(1).max(8),
  actions: z.array(z.object({ type: z.enum(["move", "copy", "read", "star", "label", "discard", "forward", "stop"]), value: z.string().max(MAX_ACTION_VALUE).default("") })).min(1).max(8),
});
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
export const configSchema = z.object({
  vacation: z.object({
    enabled: z.boolean().default(false), subject: z.string().max(200).default(""), body: z.string().max(5000).default(""),
    days: z.number().int().min(1).max(30).default(7), from: day.optional(), to: day.optional(),
  }).default({ enabled: false, subject: "", body: "", days: 7 }),
  rules: z.array(ruleSchema).max(50).default([]),
});
export type SieveConfig = z.infer<typeof configSchema>;
export const emptyConfig = (): SieveConfig => configSchema.parse({});

export const SCRIPT_NAME = "ncmail";
const q = (s: string) => `"${s.replace(/[\r\n]+/g, " ").replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
/** Escape * and ? so a :matches pattern means the text literally. */
const lit = (s: string) => s.replace(/[\\*?]/g, "\\$&");
const textBlock = (s: string) => `text:\r\n${s.replace(/\r?\n/g, "\r\n").split("\r\n").map((l) => (l.startsWith(".") ? "." + l : l)).join("\r\n")}\r\n.\r\n`;
/** The header (or headers) a field tests, as Sieve writes them. */
const headersOf = (c: { field: string; header?: string }) => c.field === "to-cc" ? '["to", "cc"]' : q(c.field === "header" ? c.header ?? "" : c.field);
/** A size condition's value as Sieve writes it: "5" is 5M, "500K" and "2M" as they are; at least 1. */
export function sizeOf(value: string): string {
  const m = /^\s*\+?(\d+)\s*([kmg]?)/i.exec(value);
  const n = Math.max(1, Math.min(Number(m?.[1] ?? 1) || 1, 999_999));
  return `${n}${(m?.[2] || "M").toUpperCase()}`;
}

/** One condition as a Sieve test; `need` collects the extensions it requires. */
function testOf(c: SieveConfig["rules"][number]["conditions"][number], need: Set<string>): string {
  if (c.field === "size") return `size :${c.op === "under" ? "under" : "over"} ${sizeOf(c.value)}`;
  // every message has a body, so "the text is present" is always true
  if (c.field === "body" && c.op === "exists") return "true";
  if (c.field === "body") need.add("body");
  const h = c.field === "body" ? "" : ` ${headersOf(c)}`;
  const test = c.field === "body" ? "body :text" : "header";
  switch (c.op) {
    case "address-is": return ADDRESS_FIELDS.includes(c.field) ? `address :is :all${h} ${q(c.value)}` : `${test} :is${h} ${q(c.value)}`;
    case "exists": return `exists${h}`;
    case "not-contains": return `not ${test} :contains${h} ${q(c.value)}`;
    case "is": return `${test} :is${h} ${q(c.value)}`;
    case "starts-with": return `${test} :matches${h} ${q(lit(c.value) + "*")}`;
    case "ends-with": return `${test} :matches${h} ${q("*" + lit(c.value))}`;
    case "matches": return `${test} :matches${h} ${q(c.value)}`;
    // (and "over" / "under" on a field that is not a size: as "contains")
    default: return `${test} :contains${h} ${q(c.value)}`;
  }
}

export function buildScript(cfg: SieveConfig, ownAddresses: string[]): string {
  const need = new Set<string>();
  const body: string[] = [];

  const v = cfg.vacation;
  if (v.enabled && v.body.trim()) {
    need.add("vacation");
    const addrs = ownAddresses.length ? ` :addresses [${ownAddresses.map(q).join(", ")}]` : "";
    const call = `vacation :days ${v.days}${v.subject.trim() ? ` :subject ${q(v.subject)}` : ""}${addrs} ${textBlock(v.body)};`;
    if (v.from || v.to) {
      need.add("date"); need.add("relational");
      const tests = [v.from && `currentdate :value "ge" "date" ${q(v.from)}`, v.to && `currentdate :value "le" "date" ${q(v.to)}`].filter(Boolean);
      body.push(`if allof(${tests.join(", ")}) {\r\n${call}\r\n}`);
    } else body.push(call);
  }

  for (const r of cfg.rules) {
    if (!r.enabled) continue;
    const tests = r.conditions.map((c) => testOf(c, need));
    const flags: string[] = [];
    let folder = "", discard = false, stop = false;
    const extra: string[] = [], copies: string[] = [];
    for (const a of r.actions) {
      if (a.type === "read") flags.push("\\Seen");
      else if (a.type === "star") flags.push("\\Flagged");
      else if (a.type === "label" && /^[a-z0-9-]{1,40}$/.test(a.value)) flags.push(`$ncl_${a.value}`);
      else if (a.type === "move" && a.value) folder = a.value;
      else if (a.type === "copy" && a.value) copies.push(a.value);
      else if (a.type === "discard") discard = true;
      else if (a.type === "forward" && /^[^\s@]+@[^\s@]+$/.test(a.value)) { need.add("copy"); extra.push(`redirect :copy ${q(a.value)};`); }
      else if (a.type === "stop") stop = true;
    }
    const acts: string[] = [];
    const fl = flags.length ? ` :flags [${flags.map(q).join(", ")}]` : "";
    if (flags.length) need.add("imap4flags");
    if (discard) acts.push("discard;", "stop;");
    else {
      if (folder) { need.add("fileinto"); need.add("mailbox"); acts.push(`fileinto :create${fl} ${q(folder)};`); }
      else if (flags.length) acts.push(`keep${fl};`);
      if (copies.length) for (const x of ["copy", "fileinto", "mailbox"]) need.add(x);
      for (const f of copies) acts.push(`fileinto :copy :create${fl} ${q(f)};`); // marked as the message is
      acts.push(...extra);
      if (stop || folder) acts.push("stop;"); // a message that was filed does not go on to later rules
    }
    const cond = tests.length === 1 ? tests[0]! : `${r.match === "all" ? "allof" : "anyof"}(${tests.join(", ")})`;
    body.push(`# ${r.name.replace(/[\r\n]/g, " ") || "Rule"}\r\nif ${cond} {\r\n  ${acts.join("\r\n  ")}\r\n}`);
  }

  const req = [...need].sort();
  const embed = (c: unknown) => Buffer.from(JSON.stringify(c)).toString("base64");
  // Versions before 0.14 don't know "copy" and would take the whole config for unreadable (and offer to start afresh): the
  // line they read has those actions left out, and a second line has everything.
  const old = withoutCopies(cfg);
  return [`# Managed by Mail. Change these rules in the app; edits made here are overwritten.`, `# ncmail:config:${embed(old ?? cfg)}`, old ? `# ncmail:config-full:${embed(cfg)}` : "", req.length ? `require [${req.map(q).join(", ")}];` : "", ...body].filter((x) => x !== "").join("\r\n") + "\r\n";
}

/** The settings stored in a script we wrote earlier. */
export function readConfig(script: string | null): SieveConfig | null {
  for (const re of [/^# ncmail:config-full:([A-Za-z0-9+/=]+)/m, /^# ncmail:config:([A-Za-z0-9+/=]+)/m]) {
    const m = script?.match(re);
    if (!m) continue;
    try { return configSchema.parse(JSON.parse(Buffer.from(m[1]!, "base64").toString())); } catch { /* the other line, then */ }
  }
  return null;
}

/** The rules without their "copy" actions, or null when there are none. A rule must keep an action: one that does nothing. */
function withoutCopies(cfg: SieveConfig) {
  if (!cfg.rules.some((r) => r.actions.some((a) => a.type === "copy"))) return null;
  return { ...cfg, rules: cfg.rules.map((r) => {
    const actions = r.actions.filter((a) => a.type !== "copy");
    return { ...r, actions: actions.length ? actions : [{ type: "label", value: "" }] };
  }) };
}

/**
 * What the filters can't do on a server that lacks some of the Sieve extensions the script requires, in plain sentences (one
 * per thing, then what to do); null when the server has them all, or doesn't list its extensions.
 */
export function unsupported(script: string, extensions: string[]): string | null {
  if (!extensions.length) return null;
  const required = [...(/^require \[(.*)\];/m.exec(script)?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1]!);
  const said = new Set(required.filter((x) => !extensions.includes(x)).map((x) => ({
    vacation: "Your mail server doesn't support automatic replies in filters.",
    date: NO_DATES, relational: NO_DATES, fileinto: NO_FOLDERS, mailbox: NO_FOLDERS,
    imap4flags: "Your mail server doesn't support filters that mark messages as read, starred or labelled.",
    copy: "Your mail server doesn't support filters that forward a copy or copy to a folder.",
    body: "Your mail server's filters can't look at the message text.",
  } as Record<string, string>)[x] ?? `Your mail server doesn't support the Sieve extension "${x}".`));
  return said.size ? [...said, "Change those settings and save again."].join(" ") : null;
}
const NO_DATES = "Your mail server doesn't support start and end dates for automatic replies.";
const NO_FOLDERS = "Your mail server doesn't support filters that move messages to folders.";
