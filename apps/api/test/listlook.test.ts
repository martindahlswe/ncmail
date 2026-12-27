import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { user } from "./env.ts";
import { addAccount, api, deliver, messages, resetMailbox, syncFolder, waitFor, type Acct, type Msg } from "./helpers.ts";

/** What the message list shows besides the headers: the start of each message's text (preview=1) and the Not verified tag. */
const U = user(44);
const MX = "mx.example.net";
let acct: Acct;
let inbox: any;
let minute = 0;
const m = (o: Msg): Msg => ({ date: new Date(Date.UTC(2026, 5, 1, 8, minute++)), ...o });
const ar = (v: string) => ({ "Authentication-Results": `${MX}; ${v}` });
const bySubject = (items: any[]) => Object.fromEntries(items.map((i) => [i.subject, i]));

beforeAll(async () => {
  await resetMailbox(U);
  await deliver(U, "INBOX", [
    m({ subject: "Confirmed", from: "Bank <news@bank.test>", headers: ar("dmarc=pass header.from=bank.test"), text: "Your statement is ready.\n\n-- \nThe bank" }),
    m({ subject: "Failed checks", from: "Bank <alerts@bank.test>", headers: ar("dmarc=fail header.from=bank.test"), text: "Please confirm your password here." }),
    m({ subject: "No results", from: "Someone <someone@other.test>", text: "Hello from nowhere in particular." }),
    m({ subject: "From a colleague", from: `Colleague <colleague@example.test>`, text: "Lunch at noon?\n\nOn Mon, 1 Jun 2026, you wrote:\n> Lunch?" }),
    m({ subject: "Long one", from: "Writer <writer@bank.test>", headers: ar("dkim=pass header.d=bank.test"), text: "word ".repeat(120) }),
  ]);
  await deliver(U, "Sent", m({ subject: "My own", from: `Me <${U}>`, headers: ar("dmarc=fail header.from=example.test"), text: "Sent by me.", seen: true }));
  acct = await addAccount(U, { authserv: MX });
  inbox = await acct.folder("INBOX");
  await syncFolder(inbox.id);
});
afterAll(async () => { if (acct) await api(`/accounts/${acct.id}`, { method: "DELETE" }); });

describe("Not verified", () => {
  it("marks mail whose sender the receiving server did not confirm, once it is known to check", async () => {
    const rows = bySubject(await messages(inbox.id, "&threads=0"));
    expect(rows["Confirmed"].unverified).toBeUndefined();
    expect(rows["Long one"].unverified).toBeUndefined();
    expect(rows["Failed checks"].unverified).toBe(true);
    expect(rows["No results"].unverified).toBe(true);
    // a server often delivers between its own users without checking: no results from your own domain is no reason to doubt
    expect(rows["From a colleague"].unverified).toBeUndefined();
  });

  it("never marks your own Sent mail", async () => {
    const sent = await acct.folder("Sent");
    await syncFolder(sent.id);
    const [mine] = await messages(sent.id, "&threads=0");
    expect(mine.subject).toBe("My own");
    expect(mine.unverified).toBeUndefined();
  });

  it("marks new mail too, in conversations and in the unified inbox", async () => {
    await deliver(U, "INBOX", m({ subject: "Arrived later", from: "Bank <support@bank.test>", headers: ar("spf=fail smtp.mailfrom=bank.test") }));
    await syncFolder(inbox.id);
    expect(bySubject(await messages(inbox.id, "&threads=1"))["Arrived later"].unverified).toBe(true);
    const unified = bySubject((await api(`/unified/messages?limit=100`)).items);
    expect(unified["Arrived later"].unverified).toBe(true);
  });
});

describe("previews", () => {
  it("are only sent when asked for, and empty while the account's text index is off", async () => {
    const plain = await messages(inbox.id, "&threads=0");
    expect(plain.every((i) => !("preview" in i))).toBe(true);
    const asked = await messages(inbox.id, "&threads=0&preview=1");
    expect(asked.every((i) => i.preview === "")).toBe(true);
  });

  it("come from the text index: the message's own words, without the signature or the quoted message", async () => {
    await api(`/accounts/${acct.id}/index`, { method: "PATCH", body: { enabled: true } });
    await waitFor(async () => { const s = await api(`/accounts/${acct.id}/index`); return s.indexed === s.total && !s.running; }, { what: "the index to finish" });
    const rows = bySubject(await messages(inbox.id, "&threads=0&preview=1"));
    expect(rows["Confirmed"].preview).toBe("Your statement is ready.");
    expect(rows["From a colleague"].preview).toBe("Lunch at noon?");
    expect(rows["Long one"].preview.length).toBeLessThanOrEqual(200);
    expect(rows["Long one"].preview.endsWith("…")).toBe(true);
    // conversations show the newest message's
    expect(bySubject(await messages(inbox.id, "&threads=1&preview=1"))["Failed checks"].preview).toBe("Please confirm your password here.");
  });

  it("are gone with the index when it is turned off", async () => {
    await api(`/accounts/${acct.id}/index`, { method: "PATCH", body: { enabled: false } });
    expect((await messages(inbox.id, "&threads=0&preview=1")).every((i) => i.preview === "")).toBe(true);
  });
});
