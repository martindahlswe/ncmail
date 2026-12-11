import { describe, expect, it } from "vitest";
import { parseCard, splitList, summaryOf } from "../src/dav/vcard.ts";

/** Contact cards read (dav/vcard.ts), with the vCard dialects other apps write. No servers. */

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

describe("contact groups", () => {
  const card = (extra: string, version = "3.0") => `BEGIN:VCARD\r\nVERSION:${version}\r\nUID:u1\r\nFN:Alex Example\r\n${extra}END:VCARD\r\n`;

  it("reads groups: escaped commas, backslashes, several lines, each name once", () => {
    expect(splitList("Family,Board\\, Inc, Book club ,,")).toEqual(["Family", "Board, Inc", "Book club"]);
    expect(splitList("a\\\\,b")).toEqual(["a\\", "b"]); // an escaped backslash, then a real comma
    expect(parseCard(card("CATEGORIES:Family,Board\\, Inc\r\nCATEGORIES:Family,Running\r\n")).categories).toEqual(["Family", "Board, Inc", "Running"]);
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
});
