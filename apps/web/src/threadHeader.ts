// What the header above an opened conversation says: its title, and who takes part (Reader.tsx shows it).

const REPLY = /^\s*(re|fwd?|aw|sv|vs|wg)(\[\d+\])?\s*:\s*/i;
/** A mark many mail servers put before the subject of mail from outside the organisation: "[External]", "[EXT]", "[Extern]". */
const EXTERNAL = /^\s*\[\s*(external|externt|extern|ext)(\s+(e-?mail|mail|sender))?\s*\]\s*:?\s*/i;

/** A conversation's title: the subject without "Re:", "Fwd:" and a mail server's [External] mark, in whatever order
 *  they were put before it; the mark is told on its own. */
export function threadTitle(subject: string): { title: string; external: boolean } {
  let rest = subject, external = false;
  for (;;) {
    const mark = EXTERNAL.exec(rest), cut = mark ?? REPLY.exec(rest);
    if (!cut) break;
    if (mark) external = true;
    rest = rest.slice(cut[0].length);
  }
  return { title: rest.trim() || (external ? "" : subject.trim()), external };
}

export interface ThreadPerson { name: string; address: string; me: boolean }

/** Who wrote in a conversation, once each, in the order they came in; you last. `mine`: your own addresses. */
export function threadPeople(items: { fromName: string; fromAddr: string }[], mine: Iterable<string>): ThreadPerson[] {
  const own = new Set([...mine].map((a) => a.toLowerCase()));
  const all = new Map<string, ThreadPerson>();
  for (const m of items) {
    const key = (m.fromAddr || m.fromName).toLowerCase();
    const had = all.get(key);
    if (!had) all.set(key, { name: m.fromName.trim() || m.fromAddr, address: m.fromAddr, me: own.has(m.fromAddr.toLowerCase()) });
    else if (had.name === had.address && m.fromName.trim()) had.name = m.fromName.trim();
  }
  const list = [...all.values()];
  return [...list.filter((p) => !p.me), ...list.filter((p) => p.me).slice(0, 1)];
}

/** "Anna" of "Anna Lind" and of "Lind, Anna"; an address as it is. */
const firstName = (name: string) => (name.includes("@") ? name : ((name.split(",")[1] ?? name).trim().split(/\s+/)[0] || name));

/** The people in words: one or two others by their whole names, more by their first names ("Anna, Jonas, Maria and
 *  you"), and past three of them how many more. Two with the same first name keep their whole names. */
export function peopleInWords(people: ThreadPerson[]): string {
  const others = people.filter((p) => !p.me), me = people.some((p) => p.me);
  if (!others.length) return "Only you";
  const shown = others.slice(0, 3), more = others.length - shown.length;
  const first = shown.map((p) => firstName(p.name));
  const words = others.length <= 2 ? shown.map((p) => p.name)
    : first.map((n, i) => (first.filter((x) => x === n).length > 1 ? shown[i]!.name : n));
  if (more) words.push(`${more.toLocaleString()} ${more === 1 ? "other" : "others"}`);
  if (me) words.push("you");
  return new Intl.ListFormat("en", { type: "conjunction" }).format(words);
}

/** An opened conversation's messages (kept oldest first) in the order the "threadOrder" setting shows them: as they are, or
 *  newest at the top. A copy when reversed, so the list it was given is left alone. */
export const inThreadOrder = <T,>(oldestFirst: T[], order: "oldest" | "newest"): T[] => (order === "newest" ? [...oldestFirst].reverse() : oldestFirst);
