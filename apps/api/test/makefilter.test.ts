import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { user } from "./env.ts";
import { addAccount, api, apiRaw, deliver, messages, resetMailbox, syncFolder, waitFor, type Acct } from "./helpers.ts";

/**
 * "Make a filter from this message" (what the server tells the dialog about a message), the filter conditions on a real
 * Sieve server, and muted conversations in search results.
 */
const U = user(51);
let acct: Acct;
let inbox = "";

beforeAll(async () => {
  await resetMailbox(U);
  await deliver(U, "INBOX", [
    { from: "The List <list@lists.example.org>", to: "team@example.org", cc: U, subject: "Re: [team] Weekly notes", headers: { "List-Id": "Team notes <team.lists.example.org>" }, messageId: "<mf-1@example.org>" },
    { from: "Bo <bo@example.org>", subject: "Lunch plans", messageId: "<mf-2@example.org>" },
  ]);
  acct = await addAccount(U);
  inbox = (await acct.folder("INBOX")).id;
  await syncFolder(inbox);
});
afterAll(async () => { if (acct) await api(`/accounts/${acct.id}`, { method: "DELETE" }); });

const idOf = async (subject: string) => waitFor(async () => (await messages(inbox, "&threads=0")).find((m) => m.subject === subject)?.id, { what: subject });

describe("what a filter made from a message can test", () => {
  it("names the sender, your address it came to, the mailing list and the subject", async () => {
    const h = await api(`/messages/${await idOf("Re: [team] Weekly notes")}/filter`);
    expect(h).toEqual({ accountId: acct.id, from: "list@lists.example.org", fromName: "The List", to: U, subject: "Re: [team] Weekly notes", listId: "team.lists.example.org" });
  });
  it("has no list for mail that came from no list, and the first To address", async () => {
    const h = await api(`/messages/${await idOf("Lunch plans")}/filter`);
    expect(h).toMatchObject({ from: "bo@example.org", to: U, listId: null });
  });
  it("is not there for a message that is not yours", async () => {
    expect((await apiRaw("/messages/999999999/filter")).status).toBe(404);
  });
});

describe("the new conditions on the mail server", () => {
  it("says the server's filters can look at the message text, and it accepts every new test", async () => {
    await api(`/accounts/${acct.id}/sieve/connection`, { method: "PUT", body: { host: "", port: 14190, security: "none" } });
    const g = await api<any>(`/accounts/${acct.id}/sieve`);
    expect(g).toMatchObject({ available: true, body: true });
    const rules = [{ id: "n1", name: "Everything new", match: "any", conditions: [
      { field: "header", header: "X-Spam-Flag", op: "is", value: "YES" }, { field: "header", header: "X-Mailer", op: "exists", value: "" },
      { field: "subject", op: "matches", value: "[*] ?eport" }, { field: "body", op: "contains", value: "unsubscribe" },
      { field: "to-cc", op: "address-is", value: U }, { field: "size", op: "under", value: "500K" }], actions: [{ type: "read" }] }];
    const r = await api<any>(`/accounts/${acct.id}/sieve`, { method: "PUT", body: { rules } });
    expect(r.script).toContain('body :text :contains "unsubscribe"');
    const back = await api<any>(`/accounts/${acct.id}/sieve`);
    expect(back.config.rules[0].conditions).toEqual(rules[0]!.conditions);
    await api(`/accounts/${acct.id}/sieve/disable`, { method: "POST" });
  });
});

describe("search results", () => {
  it("show that a conversation is muted", async () => {
    const id = await idOf("Lunch plans");
    await api("/threads/mute", { body: { messageIds: [id], muted: true } });
    const found = await waitFor(async () => (await api(`/accounts/${acct.id}/search?q=${encodeURIComponent("subject:lunch")}`)).items.find((m: any) => m.subject === "Lunch plans" && m.muted), { what: "the muted search result" });
    expect(found.muted).toBe(true);
    await api("/threads/mute", { body: { messageIds: [id], muted: false } });
  });
});
