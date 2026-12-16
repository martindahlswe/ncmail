/**
 * "Make a filter from this message": what a rule made from a message can test, and the rule the filter editor is opened
 * with. Pure (no React, no page), so it is tested on its own (apps/api/test/unit.test.ts).
 */

/** What the server says about the message (GET /api/messages/:id/filter). */
export interface FilterHints { accountId: string; from: string; fromName: string; to: string | null; subject: string; listId: string | null }
/** One condition the dialog offers to tick. */
export interface FilterPick { key: string; label: string; field: string; op: string; value: string }
export type FilterCond = { field: string; op: string; value: string; header?: string };
/** A rule to add in the filter editor; `n` tells one request from the next (the same rule asked for twice is added twice). */
export interface FilterDraft { n: number; name: string; match: "all" | "any"; conditions: FilterCond[] }

/** "Re: Fwd: Lunch" is "Lunch": a rule on the subject should catch the next message of the conversation too. */
export const bareSubject = (s: string) => s.replace(/^\s*((re|fwd?|aw|sv|vs|wg|antw)\s*:\s*)+/i, "").trim().slice(0, 200);

/** The sender, the mailing list, the address it came to and the subject (each where the message has one). */
export function picksOf(h: FilterHints): FilterPick[] {
  const out: FilterPick[] = [];
  // the sender's address exactly (as the Screener does): "contains" would also catch jumbo@x.test for bo@x.test
  if (h.from) out.push({ key: "from", label: "From", field: "from", op: "address-is", value: h.from });
  if (h.to) out.push({ key: "to", label: "To or Cc", field: "to-cc", op: "address-is", value: h.to });
  if (h.listId) out.push({ key: "list", label: "Mailing list", field: "list-id", op: "contains", value: h.listId });
  const subject = bareSubject(h.subject);
  if (subject) out.push({ key: "subject", label: "Subject", field: "subject", op: "contains", value: subject });
  return out;
}

/** What is ticked at first: a mailing list's mail is best told by its list, other mail by who sent it. */
export const firstPicks = (h: FilterHints, picks = picksOf(h)): string[] =>
  [h.listId ? "list" : "from"].filter((k) => picks.some((p) => p.key === k));

/** The rule the ticked conditions make, named after the list or the sender. Null when nothing is ticked. */
export function draftOf(h: FilterHints, keys: Iterable<string>, any: boolean, n = Date.now()): FilterDraft | null {
  const on = new Set(keys);
  const chosen = picksOf(h).filter((p) => on.has(p.key));
  if (!chosen.length) return null;
  const name = chosen.some((p) => p.key === "list") ? `List ${h.listId}` : chosen.some((p) => p.key === "from") ? h.fromName || h.from : chosen[0]!.value;
  return { n, name: name.slice(0, 80), match: any && chosen.length > 1 ? "any" : "all", conditions: chosen.map((p) => ({ field: p.field, op: p.op, value: p.value })) };
}
