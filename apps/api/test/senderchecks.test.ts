import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { IMAP_HOST, user } from "./env.ts";
import { addAccount, api, apiRaw, deliver, messages, resetMailbox, syncFolder, waitFor, type Acct, type Msg } from "./helpers.ts";
import { dbQuery } from "./server.ts";
import {
  authservId, newestSeen, parseAuth, parseServerNames, passedDkim, seenOf, senderAuthenticated, senderVerdict, suggestServerName, writesHost, type Seen, type Trust,
} from "../src/phishing.ts";

/** Which sender checks are believed, how they are read, and what follows from them. */
const MX = "mx.example.net";
const named: Trust = { names: [MX], host: "", hostSeen: false };
const auth = (s: string, trust = named) => parseAuth([`${MX}; ${s}`], undefined, trust);

describe("reading Authentication-Results", () => {
  it("takes the server's name from in front, whatever surrounds it", () => {
    expect(authservId("mx.example.com 1; dmarc=pass")).toBe("mx.example.com");
    expect(authservId(" (a (nested) comment) MX.example.com. ; spf=pass")).toBe("mx.example.com");
    expect(authservId('"mx.example.com"; spf=pass')).toBe("mx.example.com");
    expect(authservId("spf=pass smtp.mailfrom=a.test; dkim=none")).toBe(""); // names no server
  });
  it("finds no result in a comment or a quoted string", () => {
    expect(auth("spf=none (x (y) ; dmarc=pass header.from=bank.test)").dmarc).toBe("");
    expect(auth('spf=none smtp.mailfrom="a; dmarc=pass header.from=bank.test; b"@c.test')).toMatchObject({ dmarc: "", spfDomain: "c.test" });
    expect(auth("spf=none (\\) ; dmarc=pass header.from=bank.test)").dmarc).toBe("");
    expect(passedDkim(`${MX}; dkim=fail reason="x; dkim=pass header.d=bank.test"`)).toEqual([]);
  });
  it("keeps each property with its own result", () => {
    const a = auth("spf=pass smtp.mailfrom=other.test; dkim=fail header.d=bank.test; dkim=pass header.i=@other.test; dmarc=none header.from=bank.test");
    expect(a).toMatchObject({ spf: "pass", dkim: "fail", dmarc: "none", spfDomain: "other.test", dkimDomain: "bank.test", dkimPass: ["other.test"] });
    expect(senderAuthenticated(a, "bank.test")).toBe(false);
  });
  it("reads a method's version and a value with an equals sign in it", () => {
    expect(auth("dkim/1=pass header.d=bank.test").dkimPass).toEqual(["bank.test"]);
    expect(auth("spf=pass smtp.mailfrom=prvs=123=ann@bank.test").spfDomain).toBe("bank.test");
    expect(auth("spf = pass (ok) smtp.mailfrom = bank.test")).toMatchObject({ spf: "pass", spfDomain: "bank.test" });
  });
});

describe("what confirms a sender", () => {
  it("DMARC counts for the domain it was checked for only", () => {
    expect(senderAuthenticated(auth("dmarc=pass header.from=bank.test"), "bank.test")).toBe(true);
    expect(senderAuthenticated(auth("dmarc=pass header.from=Bank.Test."), "BANK.test")).toBe(true);
    expect(senderAuthenticated(auth("dmarc=pass header.from=other.test"), "bank.test")).toBe(false);
    expect(senderAuthenticated(auth("dmarc=pass"), "bank.test")).toBe(false);
    expect(senderAuthenticated(auth("dmarc=pass header.from=bücher.test"), "xn--bcher-kva.test")).toBe(true); // written either way
  });
  it("a message with several From addresses never counts", () => {
    const a = parseAuth([`${MX}; dmarc=pass header.from=bank.test`], undefined, named, 2);
    expect(senderAuthenticated(a, "bank.test")).toBe(false);
    expect(senderVerdict([`${MX}; dmarc=pass header.from=bank.test`], "a@bank.test", 2, named)).toEqual({ present: true, confirmed: false });
  });
  it("a signature counts within one organisation, not across a suffix others share", () => {
    const ok = (d: string, from: string) => senderAuthenticated(auth(`dkim=pass header.d=${d}`), from);
    expect(ok("mail.shop.test", "shop.test")).toBe(true);
    expect(ok("shop.co.uk", "news.shop.co.uk")).toBe(true);
    expect(ok("co.uk", "shop.co.uk")).toBe(false);
    expect(ok("github.io", "ann.github.io")).toBe(false);
    expect(ok("ann.github.io", "www.ann.github.io")).toBe(true);
    expect(ok("test", "shop.test")).toBe(false);
  });
});

describe("whose results are believed", () => {
  const host: Trust = { names: [], host: "mail.example.net", hostSeen: false };
  const pass = "mail.example.net; dmarc=pass header.from=bank.test", fail = "mail.example.net; dmarc=fail header.from=bank.test";
  it("a name that is set, wherever it stands, and no other", () => {
    expect(parseAuth(["other.test; dmarc=pass header.from=bank.test"], undefined, named).present).toBe(false);
    expect(parseAuth(["other.test; dmarc=pass header.from=bank.test", `${MX}; dmarc=fail header.from=bank.test`], undefined, named).dmarc).toBe("fail");
  });
  it("the mail server's own name confirms only once it is known to write it, and only on top", () => {
    expect(senderAuthenticated(parseAuth([pass], undefined, host), "bank.test")).toBe(false);
    expect(senderAuthenticated(parseAuth([pass], undefined, { ...host, hostSeen: true }), "bank.test")).toBe(true);
    expect(parseAuth(["other.test; spf=pass", pass], undefined, { ...host, hostSeen: true }).present).toBe(false);
  });
  it("before that a failed check still counts, without what passed", () => {
    expect(parseAuth([fail], undefined, host)).toMatchObject({ present: true, dmarc: "fail", dkimPass: [] });
    expect(parseAuth(["mail.example.net; spf=fail; dkim=none; dmarc=pass header.from=bank.test"], undefined, host)).toMatchObject({ spf: "fail", dmarc: "" });
    expect(parseAuth([pass], undefined, host).present).toBe(false);
  });
  it("recent mail shows the name: 10 messages, 5 sender domains, 9 in 10", () => {
    const seen = (n: number, domains: number, id = "mail.example.net"): Seen[] => Array.from({ length: n }, (_, i) => [i, id, `d${i % domains}.test`]);
    expect(writesHost(seen(10, 5), "Mail.Example.net")).toBe(true);
    expect(writesHost(seen(9, 5), "mail.example.net")).toBe(false);
    expect(writesHost(seen(30, 4), "mail.example.net")).toBe(false);
    expect(writesHost([...seen(18, 6), ...seen(2, 2, "")], "mail.example.net")).toBe(true);
    expect(writesHost([...seen(17, 6), ...seen(3, 3, "")], "mail.example.net")).toBe(false);
  });
  it("another name on most mail is suggested: 5 messages, 3 sender domains, more than half", () => {
    const seen = (n: number, domains: number, id: string): Seen[] => Array.from({ length: n }, (_, i) => [i, id, `d${i % domains}.test`]);
    expect(suggestServerName(seen(5, 3, "mx.google.com"))).toBe("mx.google.com");
    expect(suggestServerName(seen(4, 3, "mx.google.com"))).toBeNull();
    expect(suggestServerName(seen(8, 2, "mx.google.com"))).toBeNull();
    expect(suggestServerName([...seen(5, 3, "mx.google.com"), ...seen(5, 5, "")])).toBeNull();
    expect(suggestServerName(seen(9, 5, "not a name"))).toBeNull();
  });
  it("keeps the newest 50 messages, each once, also when several came at the same moment", () => {
    const same: Seen[] = [[5, "mx.test", "a.test"], [5, "mx.test", "a.test"]];
    expect(newestSeen([], same)).toHaveLength(2);
    expect(newestSeen(same, [same[0]!, null, [4, "", "b.test"]])).toEqual([[4, "", "b.test"], ...same]);
    expect(newestSeen([], Array.from({ length: 60 }, (_, i): Seen => [i, "", "a.test"])).map((s) => s[0])).toEqual(Array.from({ length: 50 }, (_, i) => i + 10));
  });
  it("leaves out unchecked mail between the server's own users", () => {
    expect(seenOf(1, [], "ann@own.test", new Set(["own.test"]))).toBeNull();
    expect(seenOf(1, [], "ann@other.test", new Set(["own.test"]))).toEqual([1, "", "other.test"]);
  });
  it("takes names as typed, and refuses what is none", () => {
    expect(parseServerNames(" MX.example.com. , mx2.example.com,mx.example.com")).toEqual(["mx.example.com", "mx2.example.com"]);
    expect(parseServerNames("")).toEqual([]);
    for (const bad of ["mx example.com", "mx.test\r\nX: y", ".mx.test", "a,b,c,d,e,f", "x".repeat(254)]) expect(() => parseServerNames(bad), bad).toThrow();
  });
});

// ---------------------------------------------------------------- on real mail
const U = user(58);
let acct: Acct, inbox = "", minute = 0;
const at = () => new Date(Date.UTC(2026, 5, 1, 8, minute++));
const m = (subject: string, from: string, results: string | null, o: Partial<Msg> = {}): Msg =>
  ({ subject, from, date: at(), ...(results ? { headers: { "Authentication-Results": results } } : {}), ...o });
const open = async (subject: string) => api<any>(`/messages/${(await messages(inbox, "&threads=0")).find((x) => x.subject === subject)!.id}`);
const row = async (subject: string) => (await messages(inbox, "&threads=0")).find((x) => x.subject === subject)!;
const kinds = (x: any) => x.warnings.map((w: any) => w.kind);
const setName = (ids: string) => api(`/accounts/${acct.id}/authserv`, { method: "PUT", body: { ids } });

describe("an account's mail server name", () => {
  beforeAll(async () => {
    await resetMailbox(U);
    await deliver(U, "INBOX", [
      ...Array.from({ length: 6 }, (_, i) => m(`Regular ${i}`, `S <s@d${i % 4}.test>`, `${MX}; dmarc=pass header.from=d${i % 4}.test`)),
      m("From the bank", "Bank <news@bank.test>", `${MX}; dmarc=pass header.from=bank.test`, { html: '<img src="https://pics.test/a.png">' }),
      m("Another domain", "Bank <news@bank.test>", `${MX}; dmarc=pass header.from=other.test`),
    ]);
    acct = await addAccount(U);
    inbox = (await acct.folder("INBOX")).id;
    await syncFolder(inbox);
  });
  afterAll(async () => { if (acct) await api(`/accounts/${acct.id}`, { method: "DELETE" }); });

  it("is suggested from recent mail and confirms nobody until it is set", async () => {
    expect(await api(`/accounts/${acct.id}/authserv`)).toEqual({ ids: [], host: IMAP_HOST, environment: [], suggestion: MX, trusted: [] });
    const x = await open("From the bank");
    expect(x.imagesTrustable).toBe(false);
    expect(x.unverified).toBeUndefined(); // nobody is doubted either
    expect(x.warnings).toEqual([]);
    expect((await dbQuery("ncmail_test", "select senders_checked from accounts where id = $1", [acct.id]))[0].senders_checked).toBe(false);
  });

  it("holds for mail read before once it is set, and for new mail", async () => {
    expect(await setName(MX.toUpperCase())).toEqual({ ids: [MX], host: IMAP_HOST, environment: [], suggestion: null, trusted: [MX] });
    expect((await open("From the bank")).imagesTrustable).toBe(true);
    expect((await open("Another domain")).imagesTrustable).toBe(false);
    await deliver(U, "INBOX", [m("New and confirmed", "Bank <news@bank.test>", `${MX}; dmarc=pass header.from=bank.test`), m("New and not", "Bank <news@bank.test>", "planted.test; dmarc=pass header.from=bank.test")]);
    await syncFolder(inbox);
    expect((await row("New and confirmed")).unverified).toBeUndefined();
    expect((await row("New and not")).unverified).toBe(true);
  });

  it("the reader says when a sender could not be confirmed", async () => {
    const x = await open("New and not");
    expect(kinds(x)).toContain("unverified");
    expect(x.warnings.find((w: any) => w.kind === "unverified")).toMatchObject({ level: "warn",
      message: "Your mail server could not confirm that this message comes from news@bank.test. Anyone can write a sender's address, so it may not be from who it says." });
    expect(kinds(await open("New and confirmed"))).not.toContain("unverified");
    // several senders: nobody is confirmed, in the list and in the reader
    await deliver(U, "INBOX", m("Two senders", "Bank <news@bank.test>, Other <x@other.test>", `${MX}; dmarc=pass header.from=bank.test`));
    await syncFolder(inbox);
    expect((await row("Two senders")).unverified).toBe(true);
    const two = await open("Two senders");
    expect(two.imagesTrustable).toBe(false);
    expect(kinds(two)).toContain("unverified");
    // a failed check says worse, and once
    await deliver(U, "INBOX", m("Failed", "Bank <news@bank.test>", `${MX}; dmarc=fail header.from=bank.test`));
    await syncFolder(inbox);
    expect(kinds(await open("Failed"))).toEqual(["auth"]);
  });

  it("a sender confirmed after the name was corrected is not doubted any longer", async () => {
    await deliver(U, "INBOX", m("From the second server", "Shop <a@shop.test>", "mx2.example.net; dmarc=pass header.from=shop.test"));
    await syncFolder(inbox);
    expect((await row("From the second server")).unverified).toBe(true);
    await setName(`${MX}, mx2.example.net`);
    expect(kinds(await open("From the second server"))).not.toContain("unverified");
    expect((await row("From the second server")).unverified).toBeUndefined();
  });

  it("refuses a name that is none, and another account's", async () => {
    expect((await apiRaw(`/accounts/${acct.id}/authserv`, { method: "PUT", body: { ids: "not a name" } })).status).toBe(400);
    expect((await apiRaw(`/accounts/${acct.id}/authserv`, { method: "PUT", body: {} })).status).toBe(400);
    expect((await apiRaw(`/accounts/00000000-0000-0000-0000-000000000000/authserv`)).status).toBe(404);
  });

  it("mail synced before names were kept is looked at once, so senders are confirmed again by themselves", async () => {
    // as an upgraded service finds it: nothing known of the mail, no name set, the mirror full
    await setName("");
    await deliver(U, "INBOX", [
      ...Array.from({ length: 50 }, (_, i) => m(`By host ${i}`, `S <s@h${i % 7}.test>`, `${IMAP_HOST}; dmarc=pass header.from=h${i % 7}.test`)),
    ]);
    await syncFolder(inbox);
    await dbQuery("ncmail_test", "update accounts set authserv_seen = null, senders_checked = false where id = $1", [acct.id]);
    await syncFolder(inbox); // (no new mail)
    expect((await api(`/accounts/${acct.id}/authserv`)).trusted).toEqual([IMAP_HOST]);
    expect((await dbQuery("ncmail_test", "select senders_checked from accounts where id = $1", [acct.id]))[0].senders_checked).toBe(true);
    const x = await open("By host 3");
    expect(x.auth).toMatchObject({ present: true, dmarc: "pass" });
    expect(x.imagesTrustable).toBe(true);
  });
});

describe("address books someone shares with you", () => {
  let server: Server, davId = "";
  const card = (who: string) => `BEGIN:VCARD\r\nVERSION:3.0\r\nUID:${who}\r\nFN:${who}\r\nEMAIL:${who}@books.test\r\nEND:VCARD\r\n`;
  const books: Record<string, { owner: string; who: string }> = { mine: { owner: "/p/me/", who: "mine" }, theirs: { owner: "/p/ann/", who: "theirs" } };
  beforeAll(async () => {
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (d) => { body += d; }).on("end", () => {
        const ms = (inner: string) => res.writeHead(207, { "content-type": "application/xml" }).end(`<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:card="urn:ietf:params:xml:ns:carddav" xmlns:c="urn:ietf:params:xml:ns:caldav">${inner}</d:multistatus>`);
        const r = (href: string, props: string) => `<d:response><d:href>${href}</d:href><d:propstat><d:prop>${props}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
        const book = req.url!.match(/^\/books\/(\w+)\/$/)?.[1];
        const me = "<d:current-user-principal><d:href>/p/me/</d:href></d:current-user-principal>";
        if (book && body.includes("addressbook-multiget")) return ms(r(`/books/${book}/1.vcf`, `<d:getetag>1</d:getetag><card:address-data>${card(books[book]!.who)}</card:address-data>`));
        if (book) return ms(r(`/books/${book}/`, "<d:resourcetype><d:collection/></d:resourcetype>") + r(`/books/${book}/1.vcf`, "<d:getetag>1</d:getetag><d:resourcetype/>"));
        if (req.url === "/books/") return ms(Object.entries(books).map(([k, b]) => r(`/books/${k}/`,
          `<d:resourcetype><d:collection/><card:addressbook/></d:resourcetype><d:displayname>${k}</d:displayname><d:owner><d:href>${b.owner}</d:href></d:owner>${me}<d:current-user-privilege-set><d:privilege><d:write/></d:privilege></d:current-user-privilege-set>`)).join(""));
        if (req.url === "/p/me/") return ms(r("/p/me/", "<card:addressbook-home-set><d:href>/books/</d:href></card:addressbook-home-set>"));
        return ms(r(req.url!, me));
      });
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  });
  afterAll(async () => { if (davId) await api(`/dav/accounts/${davId}`, { method: "DELETE" }).catch(() => {}); server.close(); });

  it("make nobody a sender you know", async () => {
    const a = await api<any>("/dav/accounts", { body: { url: `http://127.0.0.1:${(server.address() as any).port}/`, username: "me", password: "test", name: "Shared books" } });
    davId = a.id;
    const known = async () => {
      const { knownByYouSql } = await import("../src/screener.ts");
      return (await dbQuery("ncmail_test", `select x from unnest(array['mine@books.test', 'theirs@books.test']) x where ${knownByYouSql("x", "$1")}`, [""])).map((r) => r.x);
    };
    await waitFor(async () => (await dbQuery("ncmail_test", "select 1 from dav_contacts where 'theirs@books.test' = any(emails)")).length > 0, { what: "the cards" });
    expect(await known()).toEqual(["mine@books.test"]);
    // a book connected before this was kept is asked about when its contacts are copied next
    await dbQuery("ncmail_test", "update dav_collections set shared = null where dav_account_id = $1", [davId]);
    await api(`/dav/collections/${a.addressBooks[0].id}`, { method: "PATCH", body: { enabled: true } });
    expect(await known()).toEqual(["mine@books.test"]);
  });
});
