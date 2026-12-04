import { describe, expect, it } from "vitest";
import { buildCard, parseCard, summaryOf } from "../src/dav/vcard.ts";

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
