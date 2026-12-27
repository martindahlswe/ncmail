import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { user } from "./env.ts";
import { addAccount, api, deliver, messages, resetMailbox, syncFolder, waitFor, type Acct, type Msg } from "./helpers.ts";
import { dbQuery } from "./server.ts";

/** Conversations and mail whose sender was not confirmed: it joins one conversation at most, and brings none together. */
const U = user(59);
const MX = "mx.example.net";
let acct: Acct, inbox = "", minute = 0;
const ok = (from: string) => ({ "Authentication-Results": `${MX}; dmarc=pass header.from=${from.split("@")[1]}` });
const msg = (id: string, o: { irt?: string; refs?: string[]; from?: string; confirmed?: boolean; subject?: string } = {}): Msg => {
  const from = o.from ?? "ann@friends.test";
  return { subject: o.subject ?? `Subject ${id}`, messageId: `<${id}@t>`, inReplyTo: o.irt && `<${o.irt}@t>`, references: o.refs?.map((r) => `<${r}@t>`), from,
    date: new Date(Date.UTC(2026, 3, 1, 9, minute++)), headers: o.confirmed === false ? { "Authentication-Results": `${MX}; dmarc=none` } : ok(from) };
};
const put = async (...m: Msg[]) => { await deliver(U, "INBOX", m); await syncFolder(inbox); };
/** The conversation of each message, by Message-ID, as letters: "aab" is two conversations. */
const threads = async (...ids: string[]) => {
  const rows = await dbQuery("ncmail_test", "select m.message_id, m.thread_id, m.unverified from messages m join folders f on f.id = m.folder_id where f.account_id = $1", [acct.id]);
  const of = ids.map((i) => String(rows.find((r) => r.message_id === `<${i}@t>`)?.thread_id));
  const names = [...new Set(of)];
  return of.map((t) => "abcdefgh"[names.indexOf(t)]).join("");
};

beforeAll(async () => {
  await resetMailbox(U);
  acct = await addAccount(U);
  await api(`/accounts/${acct.id}/authserv`, { method: "PUT", body: { ids: MX } });
  inbox = (await acct.folder("INBOX")).id;
  await put(msg("p1"), msg("p2", { irt: "p1", refs: ["p1"] }), msg("q1"), msg("q2", { irt: "q1", refs: ["q1"] }));
});
afterAll(async () => { if (acct) await api(`/accounts/${acct.id}`, { method: "DELETE" }); });

describe("mail that was not confirmed", () => {
  it("joins the conversation it replies to and leaves the others alone", async () => {
    expect(await threads("p1", "p2", "q1", "q2")).toBe("aabb");
    await put(msg("u1", { irt: "p2", refs: ["q1", "q2", "p1", "p2"], confirmed: false }));
    expect(await threads("p1", "p2", "q1", "q2", "u1")).toBe("aabba");
    // without In-Reply-To, the last reference it can place
    await put(msg("u2", { refs: ["p1", "q1", "nowhere"], confirmed: false }));
    expect(await threads("p1", "q1", "u2")).toBe("abb");
  });

  it("brings no conversations together in the same delivery either", async () => {
    await put(msg("r1"), msg("s1"), msg("u3", { irt: "r1", refs: ["s1", "r1"], confirmed: false }));
    expect(await threads("r1", "s1", "u3")).toBe("aba");
  });

  it("does not keep its other references for later mail", async () => {
    await put(msg("u4", { irt: "later1", refs: ["later2", "later1"], confirmed: false }));
    await put(msg("later1"), msg("later2"));
    expect(await threads("later1", "later2", "u4")).toBe("aba");
    // ...nor while it joins a conversation that is here
    await put(msg("u5", { irt: "p1", refs: ["later3", "p1"], confirmed: false }));
    await put(msg("later3"));
    expect(await threads("p1", "later3", "u5")).toBe("aba");
  });

  it("still makes an ordinary conversation, whichever order it comes in", async () => {
    const [a, b, c] = [msg("v1", { confirmed: false }), msg("v2", { irt: "v1", refs: ["v1"], confirmed: false }), msg("v3", { irt: "v2", refs: ["v1", "v2"], confirmed: false })];
    await put(c!, a!, b!);
    expect(await threads("v1", "v2", "v3")).toBe("aaa");
    const [d, e, f] = [msg("w1", { confirmed: false }), msg("w2", { irt: "w1", refs: ["w1"], confirmed: false }), msg("w3", { irt: "w2", refs: ["w1", "w2"], confirmed: false })];
    await put(f!); await put(e!); await put(d!);
    expect(await threads("w1", "w2", "w3")).toBe("aaa");
  });

  it("a confirmed sender's reply brings conversations together as before", async () => {
    await put(msg("x1"), msg("y1"), msg("z1", { irt: "x1", refs: ["y1", "x1"] }));
    expect(await threads("x1", "y1", "z1")).toBe("aaa");
  });
});

describe("muting", () => {
  it("does not spread to a conversation through mail that was not confirmed", async () => {
    await put(msg("m1"), msg("n1"));
    const m1 = (await messages(inbox, "&threads=0")).find((x) => x.subject === "Subject m1");
    await api("/threads/mute", { body: { messageIds: [m1.id], muted: true } });
    await put(msg("u6", { irt: "n1", refs: ["m1", "n1"], confirmed: false }));
    await put(msg("n2", { irt: "u6", refs: ["n1", "u6"] }));
    await new Promise((r) => setTimeout(r, 1500)); // (muting works after the sync has let go of the folder)
    await syncFolder(inbox);
    const left = await waitFor(async () => (await messages(inbox, "&threads=0")).map((x) => x.subject), { what: "the list" });
    expect(left).toContain("Subject n1");
    expect(left).toContain("Subject n2");
    expect(await threads("m1", "n1")).toBe("ab");
  });
});
