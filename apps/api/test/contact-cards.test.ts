import { describe, expect, it } from "vitest";
import { buildCard, joinList, newGroupCard, parseCard, patchGroupCard, patchGroups, splitList, summaryOf } from "../src/dav/vcard.ts";

/** Contact cards read and written (dav/vcard.ts), with the vCard dialects other apps write. No servers. */

const fields = (o: Partial<Parameters<typeof buildCard>[0]> = {}) => ({
  name: "", given: "", family: "", nickname: "", org: "", title: "", emails: [], phones: [], addresses: [], urls: [], birthday: "", note: "", ...o,
});

describe("reading cards", () => {
  it("reads vCard 4.0 as Nextcloud writes it", () => {
    const c = parseCard("BEGIN:VCARD\r\nVERSION:4.0\r\nUID:x\r\nFN:Kim Ström\r\nN:Ström;Kim;;;\r\nEMAIL;TYPE=work,pref:kim@example.org\r\nTEL;TYPE=\"cell,voice\";VALUE=uri:tel:+46701234567\r\nBDAY:--0412\r\nPHOTO:data:image/jpeg;base64,/9j/4AAQ\r\nEND:VCARD\r\n");
    expect(c).toMatchObject({ uid: "x", version: "4.0", name: "Kim Ström", given: "Kim", family: "Ström", birthday: "--04-12", photo: "data:image/jpeg;base64,/9j/4AAQ" });
    expect(c.emails).toEqual([{ type: "work", value: "kim@example.org" }]);
    expect(c.phones).toEqual([{ type: "mobile", value: "+46701234567" }]);
  });
  it("reads vCard 2.1 and 3.0 quirks: bare types, folded lines, Apple's year 1604", () => {
    const c = parseCard("BEGIN:VCARD\nVERSION:2.1\nN:Lund;Eva\nTEL;WORK;VOICE:08-123 45\nEMAIL;INTERNET:eva@exa\n mple.org\nBDAY;X-APPLE-OMIT-YEAR=1604:1604-12-24\nEND:VCARD\n");
    expect(c).toMatchObject({ name: "Eva Lund", birthday: "--12-24", phones: [{ type: "work", value: "08-123 45" }], emails: [{ type: "", value: "eva@example.org" }] });
  });
  it("never fetches a photo from a web address", () => {
    expect(parseCard("BEGIN:VCARD\r\nVERSION:3.0\r\nFN:A\r\nPHOTO;VALUE=uri:https://tracker.example/p.jpg\r\nEND:VCARD\r\n").photo).toBeNull();
  });
  it("names a card without a name after its company or address", () => {
    expect(parseCard("BEGIN:VCARD\r\nVERSION:3.0\r\nORG:Acme\r\nEND:VCARD\r\n").name).toBe("Acme");
    expect(summaryOf("BEGIN:VCARD\r\nVERSION:3.0\r\nEMAIL:X@Example.org\r\nEMAIL:x@example.org\r\nEND:VCARD\r\n")).toMatchObject({ name: "X@Example.org", emails: ["x@example.org"] });
  });
});

describe("writing cards", () => {
  it("writes a new card as vCard 3.0, escaped and folded at 75 octets", () => {
    const text = buildCard(fields({ given: "Åsa", family: "Öberg", note: "a;b,c\\d\nline two " + "ö".repeat(60), emails: [{ type: "home", value: "asa@example.org" }] }), { uid: "u1", now: new Date("2026-12-04T10:00:00Z") });
    expect(text.startsWith("BEGIN:VCARD\r\nVERSION:3.0\r\nUID:u1\r\n")).toBe(true);
    expect(text).toContain("FN:Åsa Öberg\r\nN:Öberg;Åsa;;;\r\n");
    expect(text).toContain("EMAIL;TYPE=INTERNET,HOME:asa@example.org");
    expect(text).toContain("REV:20261204T100000Z");
    for (const l of text.split("\r\n")) expect(Buffer.byteLength(l)).toBeLessThanOrEqual(75);
    expect(parseCard(text).note).toBe("a;b,c\\d\nline two " + "ö".repeat(60));
  });
  it("keeps everything it does not edit, and the card's own version", () => {
    const old = "BEGIN:VCARD\r\nVERSION:4.0\r\nUID:keep\r\nFN:Old\r\nEMAIL;TYPE=work:old@example.org\r\nX-SOCIALPROFILE;TYPE=mastodon:https://social.example/@x\r\nCATEGORIES:friends\r\nEND:VCARD\r\n";
    const text = buildCard(fields({ given: "New", emails: [{ type: "work", value: "new@example.org" }] }), { existing: old });
    expect(text).toContain("VERSION:4.0\r\n");
    expect(text).toContain("\r\nUID:keep\r\n");
    expect(text).toContain("X-SOCIALPROFILE;TYPE=mastodon:https://social.example/@x");
    expect(text).toContain("CATEGORIES:friends");
    expect(text).toContain("EMAIL;TYPE=work:new@example.org");
    expect(text).not.toContain("old@example.org");
    expect(text.match(/^UID:/gm)).toHaveLength(1);
  });
  it("writes a label of the user's own as Apple does, and reads it back", () => {
    const text = buildCard(fields({ given: "A", phones: [{ type: "Boat", value: "+1 555" }] }), { existing: "BEGIN:VCARD\r\nVERSION:3.0\r\nitem1.X-ABDATE:2020-01-01\r\nitem1.X-ABLabel:_$!<Anniversary>!$_\r\nEND:VCARD\r\n" });
    expect(text).toContain("item2.TEL:+1 555\r\nitem2.X-ABLabel:Boat\r\n");
    expect(text).toContain("item1.X-ABDATE:2020-01-01");
    expect(parseCard(text).phones).toEqual([{ type: "Boat", value: "+1 555" }]);
  });
  it("writes a birthday without a year the way each version can", () => {
    expect(buildCard(fields({ given: "A", birthday: "--03-09" }))).toContain("BDAY;X-APPLE-OMIT-YEAR=1604:1604-03-09");
    expect(buildCard(fields({ given: "A", birthday: "--03-09" }), { existing: "BEGIN:VCARD\r\nVERSION:4.0\r\nEND:VCARD\r\n" })).toContain("BDAY:--0309");
    expect(parseCard(buildCard(fields({ given: "A", birthday: "--03-09" }))).birthday).toBe("--03-09");
  });
  it("leaves out control characters and an invalid birthday", () => {
    const text = buildCard(fields({ given: "Bad\u0000Name\u0007", birthday: "next tuesday" }));
    expect(text).toContain("FN:BadName\r\n");
    expect(text).not.toContain("BDAY");
  });
});

describe("contact groups", () => {
  const card = (extra: string, version = "3.0") => `BEGIN:VCARD\r\nVERSION:${version}\r\nUID:u1\r\nFN:Alex Example\r\n${extra}END:VCARD\r\n`;
  const NOW = new Date("2026-12-08T09:00:00Z");

  it("reads groups: escaped commas, backslashes, several lines, each name once", () => {
    expect(splitList("Family,Board\\, Inc, Book club ,,")).toEqual(["Family", "Board, Inc", "Book club"]);
    expect(splitList("a\\\\,b")).toEqual(["a\\", "b"]); // an escaped backslash, then a real comma
    expect(parseCard(card("CATEGORIES:Family,Board\\, Inc\r\nCATEGORIES:Family,Running\r\n")).categories).toEqual(["Family", "Board, Inc", "Running"]);
    expect(joinList(["Board, Inc", "R&D; ops", "a\\b"])).toBe("Board\\, Inc,R&D\\; ops,a\\\\b");
    for (const names of [["Board, Inc"], ["x\\,y", "z"], ["Ünïcödé, ö"]]) expect(splitList(joinList(names))).toEqual(names);
  });

  it("joins and leaves a group without touching anything else on the card", () => {
    const old = card("X-SOCIALPROFILE;TYPE=mastodon:https://social.example/@alex\r\nCATEGORIES:Family,Board\\, Inc\r\nitem1.EMAIL:alex@example.com\r\nitem1.X-ABLabel:Boat\r\nREV:20200101T000000Z\r\n");
    const joined = patchGroups(old, { add: ["Running"] }, NOW);
    expect(joined.changed).toBe(true);
    expect(joined.categories).toEqual(["Family", "Board, Inc", "Running"]);
    expect(joined.text).toContain("CATEGORIES:Family,Board\\, Inc,Running\r\n");
    expect(joined.text).toContain("X-SOCIALPROFILE;TYPE=mastodon:https://social.example/@alex\r\n");
    expect(joined.text).toContain("item1.EMAIL:alex@example.com\r\nitem1.X-ABLabel:Boat\r\n");
    expect(joined.text).toContain("REV:20261208T090000Z");
    expect(joined.text.match(/^REV:/gm)).toHaveLength(1);
    const left = patchGroups(joined.text, { remove: ["Board, Inc", "Family", "Running"] }, NOW);
    expect(left.categories).toEqual([]);
    expect(left.text).not.toContain("CATEGORIES");
    // nothing to do: the card is not written
    expect(patchGroups(old, { add: ["Family"] }).changed).toBe(false);
    // rename: out of the old name and into the new one in one change
    expect(patchGroups(old, { remove: ["Family"], add: ["Relatives"] }).categories).toEqual(["Board, Inc", "Relatives"]);
  });

  it("writes groups chosen in the editor and keeps the card's own when none are given", () => {
    const old = card("CATEGORIES:Family\r\n");
    const base = { name: "Alex Example", given: "", family: "", nickname: "", org: "", title: "", emails: [], phones: [], addresses: [], urls: [], birthday: "", note: "" };
    expect(buildCard(base, { existing: old })).toContain("CATEGORIES:Family\r\n");
    const t = buildCard({ ...base, categories: ["Board, Inc", " Board, Inc ", "Book\nclub"] }, { existing: old });
    expect(parseCard(t).categories).toEqual(["Board, Inc", "Book club"]);
    expect(t.match(/^CATEGORIES:/gm)).toHaveLength(1);
    expect(buildCard({ ...base, categories: [] }, { existing: old })).not.toContain("CATEGORIES");
  });

  it("reads Apple's group cards in both formats and the preferred address", () => {
    const v3 = parseCard("BEGIN:VCARD\r\nVERSION:3.0\r\nUID:g1\r\nFN:Board\r\nN:Board;;;;\r\nX-ADDRESSBOOKSERVER-KIND:GROUP\r\nX-ADDRESSBOOKSERVER-MEMBER:urn:uuid:a\r\nX-ADDRESSBOOKSERVER-MEMBER:urn:uuid:b\r\nEND:VCARD\r\n");
    expect(v3).toMatchObject({ kind: "group", name: "Board", members: ["a", "b"] });
    const v4 = parseCard("BEGIN:VCARD\r\nVERSION:4.0\r\nUID:g2\r\nFN:Choir\r\nKIND:group\r\nMEMBER:urn:uuid:c\r\nMEMBER:mailto:sam@example.com\r\nEND:VCARD\r\n");
    expect(v4).toMatchObject({ kind: "group", members: ["c", "mailto:sam@example.com"] });
    expect(parseCard(card("")).kind).toBe("");
    expect(summaryOf(card("EMAIL:first@example.com\r\nEMAIL;TYPE=INTERNET,pref:Second@example.com\r\n")).emails).toEqual(["second@example.com", "first@example.com"]);
    expect(summaryOf(card("EMAIL:first@example.com\r\nEMAIL;PREF=1:second@example.com\r\n", "4.0")).emails[0]).toBe("second@example.com");
  });

  it("changes an Apple group card's members and name the way the card writes them", () => {
    const v3 = "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:g1\r\nFN:Board\r\nN:Board;;;;\r\nX-ADDRESSBOOKSERVER-KIND:group\r\nX-ADDRESSBOOKSERVER-MEMBER:urn:uuid:a\r\nX-CUSTOM:keep\r\nEND:VCARD\r\n";
    const r = patchGroupCard(v3, { add: ["b", "a"], remove: ["a"], name: "Board, new" }, NOW);
    expect(r.members).toEqual(["b"]);
    expect(r.text).toContain("X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:b\r\n");
    expect(r.text).not.toContain("urn:uuid:a");
    expect(r.text).toContain("FN:Board\\, new\r\nN:Board\\, new;;;;\r\n");
    expect(r.text).toContain("X-CUSTOM:keep");
    expect(parseCard(r.text)).toMatchObject({ kind: "group", name: "Board, new", members: ["b"] });
    const v4 = patchGroupCard("BEGIN:VCARD\r\nVERSION:4.0\r\nUID:g2\r\nFN:Choir\r\nKIND:group\r\nEND:VCARD\r\n", { add: ["c"] }, NOW);
    expect(v4.text).toContain("MEMBER:urn:uuid:c\r\n");
    expect(v4.text).not.toContain("X-ADDRESSBOOKSERVER");
    expect(patchGroupCard(v3, { add: ["a"] }).changed).toBe(false);
    expect(() => patchGroupCard(card(""), { add: ["a"] })).toThrow(/not a group/);
  });

  it("writes a new group as a vCard 3.0 group card in the form Apple's Contacts and Nextcloud keep", () => {
    const t = newGroupCard("g9", "Lunch, Friday", ["urn:uuid:a", "b", "a", ""], NOW);
    expect(t).toMatch(/^BEGIN:VCARD\r\nVERSION:3\.0\r\nUID:g9\r\n/);
    expect(t).toContain("FN:Lunch\\, Friday\r\nN:Lunch\\, Friday;;;;\r\nX-ADDRESSBOOKSERVER-KIND:group\r\n");
    expect(t.match(/X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:\w+/g)).toEqual(["X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:a", "X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:b"]);
    expect(t.endsWith("END:VCARD\r\n")).toBe(true);
    expect(parseCard(t)).toMatchObject({ kind: "group", name: "Lunch, Friday", members: ["a", "b"] });
    expect(parseCard(newGroupCard("g0", "Empty", [], NOW))).toMatchObject({ kind: "group", members: [] });
  });
});
