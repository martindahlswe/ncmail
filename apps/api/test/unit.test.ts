import { beforeAll, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { deselect } from "../src/sync.ts";

// crypto.ts reads the key lazily; set it before the first use.
process.env.SECRET_KEY = Buffer.alloc(32, 9).toString("base64");

describe("search query parser", async () => {
  const { parseQuery } = await import("../src/search.ts");
  const parse = (q: string, opts?: { skipFree?: boolean }) => { const params: unknown[] = []; return { ...parseQuery(q, params, opts), params }; };

  it("treats plain words as free text matched as substrings", () => {
    const r = parse("Quarterly report");
    expect(r.freeTerms).toEqual(["Quarterly", "report"]);
    expect(r.params).toContain("%quarterly%");
    expect(r.params).toContain("%report%");
  });

  it("understands operators", () => {
    const r = parse("from:ada to:bob subject:invoice has:attachment is:unread in:sent");
    expect(r.hasIn).toBe(true);
    expect(r.freeTerms).toEqual([]);
    expect(r.params).toEqual(expect.arrayContaining(["%ada%", "%bob%", "%invoice%", "%sent%", "\\Sent"]));
    expect(r.conds.some((c) => c.includes("has_attachments"))).toBe(true);
    expect(r.conds.some((c) => c.includes("not ('\\Seen'"))).toBe(true);
  });

  it("keeps quoted phrases together and uses adjacency for the body index", () => {
    const r = parse('"quarterly invoice"');
    expect(r.freeTerms).toEqual(["quarterly invoice"]);
    expect(r.params).toContain("quarterly:* <-> invoice:*");
  });

  it("ANDs unquoted words in the body index query", () => {
    expect(parse("budget").params).toContain("budget:*");
  });

  it("negation does not count as a positive search term", () => {
    const r = parse("invoice -newsletter");
    expect(r.freeTerms).toEqual(["invoice"]);
    expect(r.conds.some((c) => c.startsWith("not ("))).toBe(true);
  });

  it("escapes LIKE wildcards so % and _ are literal", () => {
    const r = parse("100% a_b");
    expect(r.params).toContain("%100\\%%");
    expect(r.params).toContain("%a\\_b%");
  });

  it("validates dates and reports what it ignored", () => {
    const ok = parse("after:2026-01-31 before:2026-02-28");
    expect(ok.notes).toEqual([]);
    expect(ok.params).toEqual(expect.arrayContaining(["2026-01-31", "2026-02-28"]));
    expect(parse("before:soon").notes[0]).toMatch(/needs a date/);
    expect(parse("is:weird").notes[0]).toMatch(/Unknown is:/);
  });

  it("falls back to literal text for unknown operators", () => {
    expect(parse("foo:bar").freeTerms).toEqual(["foo:bar"]);
  });

  it("skips local free-text conditions in server-text mode but still collects the terms", () => {
    const r = parse("zebrafish from:ada", { skipFree: true });
    expect(r.freeTerms).toEqual(["zebrafish"]);
    expect(r.params).not.toContain("%zebrafish%");
    expect(r.params).toContain("%ada%");
  });

  it("never lets query text into the SQL itself (only into parameters)", () => {
    const evil = "'; drop table messages; --";
    const r = parse(`from:"${evil}" ${evil}`);
    expect(r.conds.join(" ")).not.toContain("drop table");
    expect(r.params.some((p) => String(p).includes("drop table"))).toBe(true);
  });
});

describe("plain-text part with signatures", async () => {
  const { toPlainText } = await import("../src/signature.ts");
  const sigHtml = '<div data-signature="true"><p><strong>Dev Team</strong></p><p>Platform Engineering</p></div>';

  it("uses the configured plain-text signature when the signature is untouched", () => {
    const text = toPlainText(`<p>Body</p>${sigHtml}`, { signatureHtml: "<p><strong>Dev Team</strong></p><p>Platform Engineering</p>", signatureText: "Dev Team | Platform Engineering" });
    expect(text).toBe("Body\n\n-- \nDev Team | Platform Engineering");
  });

  it("mirrors an edited signature instead of the configured one", () => {
    const edited = '<p>Body</p><div data-signature="true"><p>Dev Team</p><p>Edited for this mail</p></div>';
    const text = toPlainText(edited, { signatureHtml: "<p>Dev Team</p><p>Platform Engineering</p>", signatureText: "Dev Team | Platform Engineering" });
    expect(text).toContain("-- \nDev Team");
    expect(text).toContain("Edited for this mail");
    expect(text).not.toContain("Platform Engineering");
  });

  it("generates the plain signature from HTML when none is configured", () => {
    const text = toPlainText(`<p>Body</p>${sigHtml}`, { signatureHtml: "<p><strong>Dev Team</strong></p><p>Platform Engineering</p>" });
    expect(text).toMatch(/^Body\n\n-- \nDev Team\n\nPlatform Engineering$/);
  });

  it("recognises a signature configured as plain text only", () => {
    const html = '<p>Hi</p><div data-signature="true"><p>Line one<br>Line two</p></div>';
    expect(toPlainText(html, { signatureText: "Line one\nLine two" })).toBe("Hi\n\n-- \nLine one\nLine two");
  });

  it("finds a whole signature entered as HTML, with <div>s of its own, and uses its plain-text version", async () => {
    const sig = `<table><tr><td><div><b>Ada Lovelace</b></div><div>Analytical Engines</div></td></tr></table>`;
    const html = `<p>Hi</p><div data-signature="html">${sig}</div><blockquote><p>Earlier</p></blockquote>`;
    expect(toPlainText(html, { signatureHtml: sig, signatureText: "Ada Lovelace, Analytical Engines" }))
      .toBe("Hi\n\n-- \nAda Lovelace, Analytical Engines\n\n> Earlier");
    // without a plain-text version, the whole block is converted (not cut at its first </div>)
    const text = toPlainText(html, { signatureHtml: sig });
    expect(text).toContain("-- \nAda Lovelace");
    expect(text).toContain("Analytical Engines");
    expect(text).toContain("> Earlier");
  });

  it("adds no signature marker when the block is gone", () => {
    expect(toPlainText("<p>Just the body</p>", { signatureText: "Sig" })).toBe("Just the body");
  });

  it("writes link targets into the text part", () => {
    expect(toPlainText('<p>See <a href="https://example.com/docs">the docs</a></p>')).toContain("https://example.com/docs");
  });
});

describe("HTML sanitising", async () => {
  const { sanitizeEmailHtml } = await import("../src/content.ts");

  it("removes scripts, event handlers and javascript: links", () => {
    const { html } = sanitizeEmailHtml('<p onclick="x()">hi</p><script>alert(1)</script><a href="javascript:alert(1)">bad</a><iframe src="https://evil"></iframe>');
    expect(html).not.toMatch(/script|onclick|javascript:|iframe/i);
    expect(html).toContain("hi");
  });

  it("keeps harmless styling but drops risky CSS values", () => {
    const { html } = sanitizeEmailHtml('<p style="color:#00679e;background:url(javascript:alert(1));font-weight:bold">x</p>');
    expect(html).toContain("color:#00679e");
    expect(html).not.toContain("javascript");
  });

  it("keeps links only with an explicit scheme: no relative or protocol-relative hrefs", () => {
    const { html } = sanitizeEmailHtml('<a href="/api/accounts">a</a><a href="//evil.example/x">b</a><a href="evil.html">c</a><a href="https://ok.example/">d</a><a href="mailto:x@example.com">e</a><a href=" HTTP://up.example/">f</a>');
    expect(html).not.toMatch(/\/api\/accounts|evil/);
    expect(html).toContain('href="https://ok.example/"');
    expect(html).toContain('href="mailto:x@example.com"');
    expect(html).toMatch(/href=" ?HTTP:\/\/up\.example\/"/i);
    expect((html.match(/<a /g) ?? []).length).toBe(6); // the text stays, only the link goes
  });

  it("keeps the marker of an HTML signature (drafts are reopened through this) but nothing that runs", () => {
    const { html } = sanitizeEmailHtml('<div data-signature="html" data-x="1" onclick="x()"><b>Me</b></div>');
    expect(html).toBe('<div data-signature="html"><b>Me</b></div>');
  });

  it("keeps only images from the web or in the message, never an address on this app's own site", () => {
    const { html, hasRemoteImages } = sanitizeEmailHtml('<img src="/api/accounts"><img src="a.png"><img src="//tracker.example/p.png"><img src="blob:x"><img src="data:text/html,x"><img src="cid:logo">'
      + '<p style="background:url(/api/x)">1</p><p style="background:url(//tracker.example/y)">2</p><p style="background:image-set(\'z.png\' 1x)">3</p><p style="background:url(\'https://ok.example/a\'), url(b.png)">4</p><p style="background:url(cid:bg)">5</p>');
    expect(html.match(/src="[^"]*"/g)).toEqual(['src="cid:logo"']);
    expect(html.match(/url\([^)]*\)|image-set/g)).toEqual(["url(cid:bg)"]);
    expect(hasRemoteImages).toBe(false);
    expect(sanitizeEmailHtml('<p style="background:url(\'https://ok.example/a\'), url(data:image/png;base64,AA)">x</p>').hasRemoteImages).toBe(true);
  });

  it("shows mail nested beyond reason as text, without holding up the service", () => {
    const t0 = performance.now();
    const { html } = sanitizeEmailHtml(`${"<table><tr><td>".repeat(50_000)}Hello &amp; <b>welcome</b><script>x()</script> &lt;i&gt;`);
    expect(html).toBe('<div style="white-space:pre-wrap">Hello &amp; welcome &lt;i&gt;</div>');
    expect(performance.now() - t0).toBeLessThan(2000);
    expect(sanitizeEmailHtml(`${"<div>".repeat(200)}deep enough`).html).toContain("<div><div>");
  });

  it("flags remote images (the viewer blocks them) but not data: images", () => {
    expect(sanitizeEmailHtml('<img src="https://tracker.example/p.png">').hasRemoteImages).toBe(true);
    expect(sanitizeEmailHtml('<img src="data:image/png;base64,AAAA">').hasRemoteImages).toBe(false);
    expect(sanitizeEmailHtml('<img src="http://tracker.example/p.png">').hasRemoteImages).toBe(true);
  });

  it("counts CSS backgrounds from elsewhere as remote images, but not inline data: ones", () => {
    expect(sanitizeEmailHtml('<div style="background:url(http://tracker.example/bg.gif)">x</div>').hasRemoteImages).toBe(true);
    expect(sanitizeEmailHtml('<div style="background:url(&quot;https://tracker.example/bg.gif&quot;)">x</div>').hasRemoteImages).toBe(true);
    expect(sanitizeEmailHtml('<div style="background:url(data:image/png;base64,AAAA)">x</div>').hasRemoteImages).toBe(false);
    expect(sanitizeEmailHtml('<div style="color:red;font-family:Arial">x</div>').hasRemoteImages).toBe(false);
  });

  it("drops CSS values that use escapes", () => {
    const r = sanitizeEmailHtml('<div style="color:red;background:u\\72l(http://tracker.example/a)">x</div>');
    expect(r.html).not.toContain("tracker");
    expect(r.html).toContain("color:red");
  });

  it("opens links safely", () => {
    const { html } = sanitizeEmailHtml('<a href="https://example.com">x</a>');
    expect(html).toMatch(/rel="noopener noreferrer"/);
    expect(html).toMatch(/target="_blank"/);
  });
});

describe("download file names", async () => {
  const { contentDisposition } = await import("../src/disposition.ts");
  it("gives an ASCII fallback and the exact name as RFC 5987 filename*", () => {
    expect(contentDisposition("attachment", "Rapport år 2026 (1).pdf"))
      .toBe(`attachment; filename="Rapport _r 2026 (1).pdf"; filename*=UTF-8''Rapport%20%C3%A5r%202026%20%281%29.pdf`);
  });
  it("cannot break out of the header", () => {
    const h = contentDisposition("inline", 'a"b\\c\r\nSet-Cookie: x=1;.txt');
    expect(h).not.toMatch(/[\r\n]/);
    expect(h).toMatch(/^inline; filename="a_b_c Set-Cookie: x=1;\.txt"; filename\*=UTF-8''[^"; ]+$/);
  });
  it("names a nameless file", () => {
    expect(contentDisposition("attachment", "")).toBe(`attachment; filename="attachment"; filename*=UTF-8''attachment`);
  });
});

describe("vCard and iCalendar text values", async () => {
  const { escText } = await import("../src/nextcloud/link.ts");

  it("escapes separators and backslashes", () => {
    expect(escText("a,b;c\\d")).toBe("a\\,b\\;c\\\\d");
  });
  it("keeps every value on one content line", () => {
    for (const v of ["Bob\rEMAIL:x@example.org", "Bob\nEND:VCARD", "Bob\r\nX", "Bob\u0085X", "Bob\u2028X"]) {
      expect(escText(v)).not.toMatch(/[\r\n\u0085\u2028\u2029]/);
      expect(escText(v)).toMatch(/^Bob\\n/);
    }
    expect(escText("a\u0000b\u001bc\u007fd")).toBe("abcd");
    expect(escText("tab\there")).toBe("tab\there");
  });
});

describe("credential encryption", async () => {
  const { encrypt, decrypt } = await import("../src/crypto.ts");

  it("round-trips and never stores the plaintext", () => {
    const enc = encrypt("s3cret-password");
    expect(enc).not.toContain("s3cret");
    expect(decrypt(enc)).toBe("s3cret-password");
  });

  it("uses a fresh nonce each time", () => {
    expect(encrypt("same")).not.toBe(encrypt("same"));
  });

  it("detects tampering", () => {
    const buf = Buffer.from(encrypt("data"), "base64");
    buf[buf.length - 1] ^= 1;
    expect(() => decrypt(buf.toString("base64"))).toThrow();
  });

  it("refuses values too short to hold the nonce and a full tag", async () => {
    const { createCipheriv } = await import("node:crypto");
    expect(() => decrypt("v1:" + Buffer.alloc(27).toString("base64"))).toThrow(/could not be read/);
    expect(() => decrypt("")).toThrow(/could not be read/);
    // a value whose tag was cut to 4 bytes is not accepted, even though GCM could check a short tag
    const iv = Buffer.alloc(12, 1), c = createCipheriv("aes-256-gcm", Buffer.alloc(32, 9), iv);
    const enc = Buffer.concat([c.update("data"), c.final()]);
    expect(() => decrypt("v1:" + Buffer.concat([iv, c.getAuthTag().subarray(0, 4), enc]).toString("base64"))).toThrow(/could not be read/);
  });
});

describe("sharing mail text to Talk", async () => {
  const { noMentions } = await import("../src/nextcloud/integrations.ts");
  it("turns every @ into a look-alike that Talk does not read as a mention", () => {
    expect(noMentions("@all see a@b.example")).toBe("\uFF20all see a\uFF20b.example");
    expect(noMentions("no mentions")).toBe("no mentions");
  });
});

describe("outgoing message headers", async () => {
  const { buildRaw } = await import("../src/send.ts");
  const mail = { to: ["a@example.org"], cc: [], bcc: ["secret@example.org"], subject: "Hi", text: "body", references: [], attachments: [] };
  const head = (raw: Buffer) => raw.toString().split(/\r?\n\r?\n/)[0]!;

  it("does not put Bcc recipients into a sent message", async () => {
    expect(head(await buildRaw({} as any, { name: "Me", email: "me@example.test" }, mail))).not.toMatch(/^bcc:/im);
  });

  it("keeps Bcc in drafts so reopening them restores it", async () => {
    expect(head(await buildRaw({} as any, { name: "Me", email: "me@example.test" }, mail, { keepBcc: true }))).toMatch(/^Bcc: secret@example.org/m);
  });

  it("sends HTML as multipart/alternative with a text part", async () => {
    const raw = (await buildRaw({} as any, { name: "Me", email: "me@example.test" }, { ...mail, html: "<p>Hello <b>you</b></p>" })).toString();
    expect(raw).toMatch(/multipart\/alternative/);
    expect(raw).toMatch(/Content-Type: text\/plain/);
    expect(raw).toMatch(/Content-Type: text\/html/);
  });

  it("asks for a read receipt only when told to", async () => {
    const me = { name: "Me", email: "me@example.test" };
    expect(head(await buildRaw({} as any, me, { ...mail, readReceipt: true }))).toMatch(/^Disposition-Notification-To: me@example.test$/m);
    expect(head(await buildRaw({} as any, me, mail))).not.toMatch(/Disposition-Notification-To/i);
  });

  it("sends pictures in the text as inline cid parts, not data: URLs", async () => {
    const { simpleParser } = await import("mailparser");
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const html = `<p>Look <img src="data:image/png;base64,${png}" width="1"></p><div data-signature="true"><p><img src="data:image/png;base64,${png}"></p></div>`;
    const raw = (await buildRaw({} as any, { name: "Me", email: "me@example.test" }, { ...mail, html })).toString();
    expect(raw).toMatch(/multipart\/related/);
    expect(raw).not.toMatch(/data:image/);
    const p = await simpleParser(raw);
    expect(p.attachments).toHaveLength(1); // the same picture twice is sent once
    expect(p.attachments[0]!.related).toBe(true);
    expect(p.attachments[0]!.contentDisposition).toBe("inline");
  });
});

describe("pictures in the text", async () => {
  const { extractInlineImages } = await import("../src/inlineImages.ts");
  const gif = "R0lGODlhAQABAAAAACw=";

  it("replaces data: pictures with cid: references", () => {
    const r = extractInlineImages(`<p><img alt="a" src="data:image/gif;base64,${gif}"><img src='data:image/jpg;base64,${gif}'></p>`, "example.test");
    expect(r.images).toHaveLength(1);
    expect(r.images[0]!.cid).toMatch(/@example\.test$/);
    expect(r.html).toBe(`<p><img alt="a" src="cid:${r.images[0]!.cid}"><img src='cid:${r.images[0]!.cid}'></p>`);
    expect(r.images[0]!.content.equals(Buffer.from(gif, "base64"))).toBe(true);
  });

  it("leaves other addresses and non-picture data alone", () => {
    const html = `<img src="https://example.org/a.png"><img src="data:text/html;base64,PGI+"><a href="data:image/png;base64,AAAA">x</a>`;
    expect(extractInlineImages(html)).toEqual({ html, images: [] });
  });
});

describe("forgotten attachment hint", async () => {
  const { mentionsAttachment } = await import("@ncmail/shared");

  it("finds attachment words in several languages", () => {
    for (const t of ["See the attached file.", "Attachment follows", "Please find enclosed", "I'll attach it", "Se bifogad fil", "Här är bilagan", "Siehe Anhang", "anbei die Datei",
      "Voir la pièce jointe", "ci-joint", "Te envío el archivo adjunto", "in allegato", "zie bijlage", "Se vedlagt", "liitteenä", "segue em anexo"]) {
      expect(mentionsAttachment(t), t).toBe(true);
    }
  });

  it("ignores words that only contain one of them", () => {
    for (const t of ["", "I am attacking the problem", "enclosing the garden", "Detached house", "bilagd", "Thanks!", "joint venture"]) {
      expect(mentionsAttachment(t), t).toBe(false);
    }
  });

  it("is not fooled by case or punctuation", () => {
    expect(mentionsAttachment("ATTACHED:")).toBe(true);
    expect(mentionsAttachment("(bilaga)")).toBe(true);
  });
});

describe("background sync cadence", async () => {
  const { bgDue, bgConfig } = await import("../src/sync.ts");
  const cfg = { tickMs: 1000, healthyMs: 180_000, degradedMs: 60_000 };

  it("runs immediately the first time", () => {
    expect(bgDue(true, undefined, 1_000_000, cfg)).toBe(true);
  });

  it("waits longer while IDLE is healthy than while it is not", () => {
    const now = 1_000_000;
    expect(bgDue(true, now - 90_000, now, cfg)).toBe(false);   // 90 s ago: too soon when IDLE is up
    expect(bgDue(false, now - 90_000, now, cfg)).toBe(true);   // ...but due when IDLE is down
    expect(bgDue(true, now - 181_000, now, cfg)).toBe(true);
  });

  it("has sane defaults and honours overrides", () => {
    expect(bgConfig()).toMatchObject({ tickMs: 30_000, healthyMs: 180_000, degradedMs: 60_000 });
    process.env.NCMAIL_BG_HEALTHY_MS = "5000";
    expect(bgConfig().healthyMs).toBe(5000);
    delete process.env.NCMAIL_BG_HEALTHY_MS;
  });
});

describe("sign-in settings at startup", async () => {
  const { checkAuthConfig, isLoopbackAddress } = await import("../src/auth.ts");

  it("runs single-user only when listening on this machine", () => {
    expect(checkAuthConfig({})).toBe("single");
    expect(checkAuthConfig({ API_HOST: "127.0.0.1" })).toBe("single");
    expect(checkAuthConfig({ API_HOST: "::1" })).toBe("single");
    expect(checkAuthConfig({ NCMAIL_AUTH: "", API_HOST: "localhost" })).toBe("single");
    for (const h of ["0.0.0.0", "::", "192.168.1.10", "mail.example.test"]) expect(() => checkAuthConfig({ API_HOST: h }), h).toThrow(/NCMAIL_AUTH/);
  });

  it("allows an explicit NCMAIL_AUTH=off on any address", () => {
    expect(checkAuthConfig({ NCMAIL_AUTH: "off", API_HOST: "0.0.0.0" })).toBe("off");
  });

  it("needs a usable NEXTCLOUD_URL for NCMAIL_AUTH=nextcloud", () => {
    expect(checkAuthConfig({ NCMAIL_AUTH: "nextcloud", NEXTCLOUD_URL: "https://cloud.example.test", API_HOST: "0.0.0.0" })).toBe("nextcloud");
    for (const u of [undefined, "", "cloud.example.test", "ftp://cloud.example.test"]) expect(() => checkAuthConfig({ NCMAIL_AUTH: "nextcloud", NEXTCLOUD_URL: u }), String(u)).toThrow(/NEXTCLOUD_URL/);
  });

  it("rejects unknown NCMAIL_AUTH values", () => {
    for (const v of ["Nextcloud", "on", "true", "none"]) expect(() => checkAuthConfig({ NCMAIL_AUTH: v, NEXTCLOUD_URL: "https://cloud.example.test" }), v).toThrow(/not a known value/);
  });

  it("tells loopback connections from others", () => {
    for (const a of ["127.0.0.1", "127.1.2.3", "::1", "::ffff:127.0.0.1"]) expect(isLoopbackAddress(a), a).toBe(true);
    for (const a of ["", "10.0.0.1", "172.17.0.1", "::ffff:10.0.0.1", "203.0.113.7", "fe80::1"]) expect(isLoopbackAddress(a), a).toBe(false);
  });
});

describe("request gate without sign-in", async () => {
  const Fastify = (await import("fastify")).default;
  const { installAuth } = await import("../src/auth.ts");
  const { internalRoutes } = await import("../src/internal.ts");
  const app = Fastify();
  beforeAll(async () => {
    const saved = { auth: process.env.NCMAIL_AUTH, nc: process.env.NEXTCLOUD_URL };
    delete process.env.NCMAIL_AUTH; delete process.env.NEXTCLOUD_URL;
    installAuth(app);
    await app.register(internalRoutes);
    app.get("/api/messages/:id", async () => ({ ok: true }));
    await app.ready();
    return async () => {
      await app.close();
      for (const [k, v] of [["NCMAIL_AUTH", saved.auth], ["NEXTCLOUD_URL", saved.nc]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    };
  });
  const get = (url: string, remoteAddress: string, host = "localhost") => app.inject({ method: "GET", url, remoteAddress, headers: { host } });

  it("serves connections from this machine", async () => {
    expect((await get("/api/messages/1", "127.0.0.1")).statusCode).toBe(200);
    expect((await get("/api/messages/1", "::1", "[::1]:4000")).statusCode).toBe(200);
  });

  it("refuses connections from other machines whatever their Host header says", async () => {
    for (const a of ["203.0.113.7", "172.17.0.1", "::ffff:192.0.2.1"]) {
      const r = await get("/api/messages/1", a);
      expect(r.statusCode, a).toBe(403);
      expect(r.json().code).toBe("no-auth");
    }
  });

  it("requires Nextcloud's signature on internal routes however the path is spelled", async () => {
    for (const u of ["/api/internal/unread?uid=x", "/%61pi/internal/unread?uid=x", "/api/%69nternal/unread?uid=x"]) expect((await get(u, "127.0.0.1")).statusCode, u).toBe(401);
  });

  it("does not serve paths that only resemble API routes", async () => {
    for (const u of ["/api//messages/1", "/api%2Fmessages/1", "/API/messages/1"]) expect((await get(u, "127.0.0.1")).statusCode, u).toBe(404);
  });
});

describe("outbound address checks", async () => {
  const net = await import("node:net");
  const { isPrivateIp, canonicalIp, guardHost, pinnedLookup, guardedLookup, guardUrl } = await import("../src/netguard.ts");
  const withPolicy = async (v: string, fn: () => Promise<void>) => {
    const old = process.env.NCMAIL_PRIVATE_HOSTS;
    process.env.NCMAIL_PRIVATE_HOSTS = v;
    try { await fn(); } finally { if (old === undefined) delete process.env.NCMAIL_PRIVATE_HOSTS; else process.env.NCMAIL_PRIVATE_HOSTS = old; }
  };
  // a resolver stand-in that answers from a list and counts its calls; no DNS is used
  const stubResolver = (answers: string[][]) => {
    const r = Object.assign(async () => (answers[Math.min(r.calls++, answers.length - 1)] ?? []).map((address) => ({ address, family: net.isIP(address) })), { calls: 0 });
    return r;
  };

  it("classifies IPv6 addresses in any spelling", () => {
    for (const ip of ["0:0:0:0:0:ffff:127.0.0.1", "0:0:0:0:0:ffff:7f00:1", "0::1", "0:0:0:0:0:0:0:1", "0:0:0:0:0:ffff:169.254.169.254", "0::ffff:10.0.0.1",
      "::", "0.0.0.0", "::127.0.0.1", "::ffff:0:7f00:1", "64:ff9b::7f00:1", "2002:a00:1::", "fec0::1", "FE80::1%eth0", "ff02::1", "FD12:3456::1"]) expect(isPrivateIp(ip), ip).toBe(true);
    for (const ip of ["::ffff:8.8.8.8", "0:0:0:0:0:ffff:808:808", "64:ff9b::808:808", "2001:4860:4860::8888", "2606:4700:4700:0:0:0:0:1111"]) expect(isPrivateIp(ip), ip).toBe(false);
  });

  it("writes addresses in one canonical form", () => {
    expect(canonicalIp("0:0:0:0:0:ffff:7f00:1")).toBe("127.0.0.1");
    expect(canonicalIp("0::ffff:10.0.0.1")).toBe("10.0.0.1");
    expect(canonicalIp("2606:4700:4700::1111")).toBe("2606:4700:4700:0:0:0:0:1111");
    expect(canonicalIp("not-an-address")).toBeNull();
  });

  it("checks the name again for every connection", async () => {
    await withPolicy("block", async () => {
      const resolve = stubResolver([["93.184.216.34"], ["127.0.0.1"]]);
      expect(await guardHost("changing.example", "mail server", resolve)).toEqual([{ address: "93.184.216.34", family: 4 }]);
      await expect(guardHost("changing.example", "mail server", resolve)).rejects.toMatchObject({ statusCode: 400 });
      expect(resolve.calls).toBe(2);
    });
  });

  it("refuses a name when any of its addresses is private", async () => {
    await withPolicy("block", async () => {
      await expect(guardHost("mixed.example", "x", stubResolver([["93.184.216.34", "10.0.0.1"]]))).rejects.toThrow(/private or local network/);
      await expect(guardHost("0:0:0:0:0:ffff:7f00:1", "x", stubResolver([]))).rejects.toThrow(/private or local network/);
    });
  });

  it("keeps the allow-list and allow modes", async () => {
    await withPolicy("mail.internal,10.5.0.0/16", async () => {
      expect(await guardHost("mail.internal", "x", stubResolver([["10.1.2.3"]]))).toHaveLength(1);
      expect(await guardHost("other.internal", "x", stubResolver([["10.5.1.1"]]))).toHaveLength(1);
      await expect(guardHost("other.internal", "x", stubResolver([["10.6.1.1"]]))).rejects.toMatchObject({ statusCode: 400 });
    });
    await withPolicy("allow", async () => {
      const resolve = stubResolver([["127.0.0.1"]]);
      expect(await guardHost("anything.example", "x", resolve)).toBeNull();
      expect(await guardedLookup("anything.example", "x", resolve)).toBeUndefined();
      expect(resolve.calls).toBe(0);
    });
  });

  it("answers socket lookups only with the checked addresses", async () => {
    const lookup = pinnedLookup([{ address: "93.184.216.34", family: 4 }, { address: "2606:4700::1", family: 6 }])!;
    const ask = (opts: object) => new Promise<unknown[]>((res) => lookup("checked.example", opts as never, ((...a: unknown[]) => res(a)) as never));
    expect(await ask({})).toEqual([null, "93.184.216.34", 4]);
    expect(await ask({ family: 6 })).toEqual([null, "2606:4700::1", 6]);
    expect(await ask({ all: true })).toEqual([null, [{ address: "93.184.216.34", family: 4 }, { address: "2606:4700::1", family: 6 }]]);
    expect(pinnedLookup(null)).toBeUndefined();
  });

  it("lets calendars and contacts reach the configured Nextcloud on a private address, and nothing else there", async () => {
    const old = process.env.NEXTCLOUD_URL;
    process.env.NEXTCLOUD_URL = "http://127.0.0.1:8080/";
    try {
      await withPolicy("block", async () => {
        await expect(guardUrl(new URL("http://127.0.0.1:8080/remote.php/dav/"), "calendar", { nextcloud: true })).resolves.toBeUndefined();
        // the same address typed as an ordinary server, another port on that host, or another private host stay refused
        await expect(guardUrl(new URL("http://127.0.0.1:8080/remote.php/dav/"), "calendar")).rejects.toThrow(/private or local network/);
        await expect(guardUrl(new URL("http://127.0.0.1:8081/"), "calendar", { nextcloud: true })).rejects.toThrow(/private or local network/);
        await expect(guardUrl(new URL("http://10.0.0.5:8080/"), "calendar", { nextcloud: true })).rejects.toThrow(/private or local network/);
      });
    } finally { if (old === undefined) delete process.env.NEXTCLOUD_URL; else process.env.NEXTCLOUD_URL = old; }
  });

  it("connects to the address that was checked, not a fresh lookup of the name", async () => {
    await withPolicy("pinned.example", async () => {
      const server = net.createServer((s) => { s.on("error", () => {}); s.end("hello\r\n"); }).listen(0, "127.0.0.1");
      await new Promise((r) => server.once("listening", r));
      try {
        const lookup = await guardedLookup("pinned.example", "x", stubResolver([["127.0.0.1"]]));
        const port = (server.address() as { port: number }).port;
        const got = await new Promise<string>((res, rej) => {
          const s = net.connect({ host: "pinned.example", port, lookup }, () => { res(s.remoteAddress ?? ""); s.destroy(); });
          s.on("error", rej);
        });
        expect(got).toBe("127.0.0.1");
      } finally { server.close(); }
    });
  });
});

describe("HTML sanitising without remote content", async () => {
  const { sanitizeEmailHtml } = await import("../src/content.ts");

  it("removes remote images and CSS URLs but keeps data: images", () => {
    const r = sanitizeEmailHtml('<p style="color:red;background:url(https://t.example/b.png)">x</p><img src="https://t.example/p.png" alt="logo"><img src="data:image/png;base64,AAAA">', { allowRemote: false });
    expect(r.hasRemoteImages).toBe(true); // reported, so the reader can say they were removed
    expect(r.html).not.toContain("t.example");
    expect(r.html).toContain('alt="logo"');
    expect(r.html).toContain("data:image/png;base64,AAAA");
    expect(r.html).toContain("color:red");
  });
});

describe("S/MIME key files and signature trust", async () => {
  const { parseSmime, readSigned, smimeSign } = await import("../src/secure/smime.ts");
  const { makeCert, p12, patchInteger } = await import("./secure-fixtures.ts");
  const forge = (await import("node-forge")).default;
  const stored = (certPem: string, keyPem = "", extraPem = "") => {
    const k = parseSmime([{ name: "c.pem", data: Buffer.from(certPem + keyPem) }]).keys[0]!;
    return { ...k, id: k.fingerprint, publicData: k.publicData + extraPem };
  };
  const entity = Buffer.from("Content-Type: text/plain; charset=utf-8\r\n\r\nHello\r\n");
  const ITER = 65536, OVER_LIMIT = 0x7fffff; // same DER length, so the file stays well-formed

  it("refuses a PKCS#12 MAC iteration count above the limit before deriving any key", () => {
    const c = makeCert({ email: "p12@example.org", keyIndex: 1 });
    const data = patchInteger(p12(c, "pw", "3des", { count: ITER }), ITER, OVER_LIMIT);
    const t = Date.now();
    const r = parseSmime([{ name: "big.p12", data }]);
    expect(Date.now() - t).toBeLessThan(2000);
    expect(r.keys).toEqual([]);
    expect(r.needsPassword).toBe(false);
    expect(r.errors.join(" ")).toMatch(/iteration count/);
  });

  it("refuses PKCS#12 bag encryption above the limit, even with the right password", () => {
    const c = makeCert({ email: "p12@example.org", keyIndex: 1 });
    const data = patchInteger(p12(c, "pw", "3des", { count: ITER, useMac: false }), ITER, OVER_LIMIT);
    const t = Date.now();
    const r = parseSmime([{ name: "big.p12", data }], "pw");
    expect(Date.now() - t).toBeLessThan(2000);
    expect(r.keys).toEqual([]);
    expect(r.errors.join(" ")).toMatch(/iteration count/);
  });

  it("still reads PKCS#12 files with common iteration counts", () => {
    const c = makeCert({ email: "p12@example.org", keyIndex: 1 });
    for (const data of [p12(c, "pw"), p12(c, "pw", "aes256", { count: 10_000 })]) {
      const r = parseSmime([{ name: "ok.p12", data }], "pw");
      expect(r.errors).toEqual([]);
      expect(r.keys[0]).toMatchObject({ hasPrivate: true, emails: ["p12@example.org"] });
    }
  });

  it("refuses an encrypted PEM private key with an iteration count above the limit", () => {
    const c = makeCert({ email: "pem@example.org", keyIndex: 1 });
    const pem = forge.pki.encryptRsaPrivateKey(c.key, "pw", { algorithm: "aes256", count: ITER } as any);
    const der = Buffer.from(pem.replace(/-----[^-]+-----|\s/g, ""), "base64");
    const big = `-----BEGIN ENCRYPTED PRIVATE KEY-----\n${patchInteger(der, ITER, OVER_LIMIT).toString("base64")}\n-----END ENCRYPTED PRIVATE KEY-----\n`; // gitleaks:allow (key generated by the test)
    const r = parseSmime([{ name: "k.pem", data: Buffer.from(big) }, { name: "c.pem", data: Buffer.from(c.certPem) }], "pw");
    expect(r.keys.some((k) => k.hasPrivate)).toBe(false);
    expect(r.errors.join(" ")).toMatch(/iteration count/);
    const ok = parseSmime([{ name: "k.pem", data: Buffer.from(pem) }, { name: "c.pem", data: Buffer.from(c.certPem) }], "pw");
    expect(ok.keys[0]).toMatchObject({ hasPrivate: true });
  });

  it("a kept contact certificate vouches only for itself, not for certificates issued with its key", () => {
    const contact = makeCert({ email: "contact@example.org", cn: "Contact", keyUsage: null, keyIndex: 1 });
    const issued = makeCert({ email: "boss@example.org", cn: "Boss", keyIndex: 2, issuer: { cert: contact.cert, key: contact.key } });
    const known = [stored(contact.certPem)];
    const sig = smimeSign(entity, stored(issued.certPem, issued.keyPem, contact.certPem));
    expect(readSigned(sig).verify(entity, known, "boss@example.org").status).toBe("untrusted");
    const own = smimeSign(entity, stored(contact.certPem, contact.keyPem));
    expect(readSigned(own).verify(entity, known, "contact@example.org").status).toBe("valid");
  });

  it("counts a kept certificate only for the addresses it was kept for", () => {
    const multi = makeCert({ email: "sender@example.org", extraEmails: ["other@example.org"], keyIndex: 3 });
    const kept = { ...stored(multi.certPem), emails: ["sender@example.org"] };
    const sig = smimeSign(entity, stored(multi.certPem, multi.keyPem));
    expect(readSigned(sig).verify(entity, [kept], "sender@example.org").status).toBe("valid");
    expect(readSigned(sig).verify(entity, [kept], "other@example.org").status).toBe("untrusted");
    expect(readSigned(sig).verify(entity, [kept], "").status).toBe("mismatch"); // no sender: nothing to tie the signature to
  });

  it("reads certificate addresses from the certificate's structure, not from text in other fields", async () => {
    const { certEmails } = await import("../src/secure/smime.ts");
    const { X509Certificate } = await import("node:crypto");
    const c = makeCert({ email: "mallory@x.example", cn: "emailAddress=alice@bank.example", keyIndex: 4 });
    expect(certEmails(new X509Certificate(c.certPem))).toEqual(["mallory@x.example"]);
    const sig = smimeSign(entity, stored(c.certPem, c.keyPem));
    const kept = { ...stored(c.certPem), emails: ["alice@bank.example", "mallory@x.example"] };
    expect(readSigned(sig).verify(entity, [kept], "alice@bank.example").status).toBe("mismatch");
  });

  it("does not call a signature valid when the certificate is not meant for email, or the digest is SHA-1", async () => {
    const { createHash } = await import("node:crypto");
    /** A detached signature made with forge (so any certificate and digest can be used), and the certificate kept as a contact. */
    const signWith = (c: { cert: any; key: any; certPem: string; certDer: Buffer }, digest: string) => {
      const p7 = forge.pkcs7.createSignedData();
      p7.content = forge.util.createBuffer(entity.toString("latin1"));
      p7.addCertificate(c.cert);
      p7.addSigner({ key: c.key, certificate: c.cert, digestAlgorithm: digest, authenticatedAttributes: [
        { type: forge.pki.oids.contentType!, value: forge.pki.oids.data }, { type: forge.pki.oids.messageDigest! }] });
      p7.sign({ detached: true });
      const kept = { id: "k", kind: "smime" as const, hasPrivate: false, emails: ["sender@example.org"], name: "", keyIds: [],
        fingerprint: createHash("sha256").update(c.certDer).digest("hex").toUpperCase(), notBefore: null, notAfter: null,
        canSign: true, canEncrypt: false, publicData: c.certPem };
      return { sig: Buffer.from(forge.asn1.toDer(p7.toAsn1()).getBytes(), "binary"), kept };
    };
    const good = signWith(makeCert({ email: "sender@example.org", keyIndex: 6 }), forge.pki.oids.sha256!);
    expect(readSigned(good.sig).verify(entity, [good.kept], "sender@example.org").status).toBe("valid"); // control
    const web = signWith(makeCert({ email: "sender@example.org", eku: "server", keyIndex: 5 }), forge.pki.oids.sha256!);
    const w = readSigned(web.sig).verify(entity, [web.kept], "sender@example.org");
    expect(w.status).toBe("untrusted");
    expect(w.message).toMatch(/not meant for signing email/);
    const old = signWith(makeCert({ email: "sender@example.org", keyIndex: 6 }), forge.pki.oids.sha1!);
    const o = readSigned(old.sig).verify(entity, [old.kept], "sender@example.org");
    expect(o.status).toBe("untrusted");
    expect(o.message).toMatch(/SHA-1/);
  });

  it("reads the sender of a signed message the way the rest of the app does", async () => {
    const { fromAddress } = await import("../src/secure/types.ts");
    expect(fromAddress("Alice (<mallory@x.example>) <alice@bank.example>")).toBe("alice@bank.example");
    expect(fromAddress("(<mallory@x.example>) alice@bank.example")).toBe("alice@bank.example");
    expect(fromAddress("Alice <alice@bank.example>")).toBe("alice@bank.example");
  });

  /** A detached signature that claims to have been made at `when`. */
  const signedAt = (c: { cert: any; key: any }, when: Date) => {
    const p7 = forge.pkcs7.createSignedData();
    p7.content = forge.util.createBuffer(entity.toString("latin1"));
    p7.addCertificate(c.cert);
    p7.addSigner({ key: c.key, certificate: c.cert, digestAlgorithm: forge.pki.oids.sha256!, authenticatedAttributes: [
      { type: forge.pki.oids.contentType!, value: forge.pki.oids.data }, { type: forge.pki.oids.messageDigest! }, { type: forge.pki.oids.signingTime!, value: when as any },
    ] });
    p7.sign({ detached: true });
    return Buffer.from(forge.asn1.toDer(p7.toAsn1()).getBytes(), "latin1");
  };

  it("judges the signer's certificate now, not at the signing time the message claims", () => {
    const expired = makeCert({ email: "old@example.org", startDaysAgo: 30, days: -5, keyIndex: 1 });
    const sig = signedAt(expired, new Date(Date.now() - 10 * 86400_000)); // claims a time when it was still valid
    expect(readSigned(sig).verify(entity, [stored(expired.certPem)], "old@example.org").status).toBe("expired");
    // a certificate that starts a minute from now is accepted (clock skew), one that starts in an hour is not
    const soon = makeCert({ email: "new@example.org", startDaysAgo: -1 / 1440, keyIndex: 2 });
    expect(readSigned(signedAt(soon, new Date())).verify(entity, [stored(soon.certPem)], "new@example.org").status).toBe("valid");
    const later = makeCert({ email: "new@example.org", startDaysAgo: -1 / 24, keyIndex: 2 });
    expect(readSigned(signedAt(later, new Date())).verify(entity, [stored(later.certPem)], "new@example.org").status).toBe("expired");
  });

  it("decrypts AuthEnvelopedData (AES-GCM) and notices tampering", async () => {
    const { smimeDecrypt } = await import("../src/secure/smime.ts");
    const { openssl } = await import("./secure-fixtures.ts");
    const me = makeCert({ email: "me@example.org", keyIndex: 1 });
    const mine = [stored(me.certPem, me.keyPem)];
    for (const alg of ["-aes-256-gcm", "-aes-128-gcm"]) {
      const der = openssl(["cms", "-encrypt", alg, "-in", "@in.txt", "-outform", "DER", "@c.pem"], undefined, { "in.txt": "Content-Type: text/plain\r\n\r\nGCM hello\r\n", "c.pem": me.certPem });
      expect(String(smimeDecrypt(der, mine))).toContain("GCM hello");
      const bad = Buffer.from(der); bad[bad.length - 20] ^= 1;
      expect(() => smimeDecrypt(bad, mine)).toThrow(/could not be decrypted/);
    }
    const other = makeCert({ email: "x@example.org", keyIndex: 2 });
    const der = openssl(["cms", "-encrypt", "-aes-256-gcm", "-in", "@in.txt", "-outform", "DER", "@c.pem"], undefined, { "in.txt": "x", "c.pem": other.certPem });
    expect(smimeDecrypt(der, mine)).toBe("no-key");
  });

  it("refuses to decrypt content encrypted with single DES", async () => {
    const { smimeDecrypt } = await import("../src/secure/smime.ts");
    const me = makeCert({ email: "me@example.org", keyIndex: 1 });
    const p7: any = forge.pkcs7.createEnvelopedData();
    p7.addRecipient(me.cert); p7.content = forge.util.createBuffer("x"); p7.encrypt(undefined, forge.pki.oids["des-EDE3-CBC"]);
    p7.encryptedContent.algorithm = forge.pki.oids.desCBC; // what a single-DES message names
    expect(() => smimeDecrypt(Buffer.from(forge.asn1.toDer(p7.toAsn1()).getBytes(), "latin1"), [stored(me.certPem, me.keyPem)])).toThrow(/single DES/);
  });
});

describe("invitation to calendar object", async () => {
  const { toCalendarObject } = await import("../src/calendar/ics.ts");
  const invite = [
    "BEGIN:VCALENDAR", "VERSION:2.0", "METHOD:REQUEST", "BEGIN:VEVENT", "UID:u1@test", "DTSTART:20261201T100000Z", "SUMMARY:Review",
    "ATTACH;FMTTYPE=application/pdf:https://files.example.org/agenda.pdf", "ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:me@example.org",
    "BEGIN:VALARM", "ACTION:AUDIO", "TRIGGER:-PT15M", "ATTACH:https://files.example.org/sound.wav", "END:VALARM", "END:VEVENT", "END:VCALENDAR", ""].join("\r\n");

  it("drops alarms and attachments but keeps the event", () => {
    const o = toCalendarObject(invite, ["me@example.org"]);
    expect(o).not.toMatch(/VALARM|ATTACH|TRIGGER|^ACTION:/m);
    expect(o).toContain("SUMMARY:Review");
    expect(o).toContain("ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:me@example.org");
    expect(o).toMatch(/STATUS:TENTATIVE\r\nEND:VEVENT\r\nEND:VCALENDAR/);
  });
});

describe("folder rights", async () => {
  const { lacksRead, isNoPerm } = await import("../src/acl.ts");

  it("treats unknown rights as readable and lookup-only as not", () => {
    expect(lacksRead(null)).toBe(false);
    expect(lacksRead("lrs")).toBe(false);
    expect(lacksRead("l")).toBe(true);
    expect(lacksRead("")).toBe(true);
  });
  it("recognises a refusal for missing rights", () => {
    expect(isNoPerm({ serverResponseCode: "NOPERM" })).toBe(true);
    expect(isNoPerm({ response: { attributes: [{ section: [{ value: "NOPERM" }] }] } })).toBe(true);
    expect(isNoPerm({ responseText: "[NOPERM] Permission denied" })).toBe(true);
    expect(isNoPerm(new Error("Connection closed"))).toBe(false);
  });
});

describe("mirrored header values", async () => {
  const { toRow, capBytes } = await import("../src/sync.ts");
  const long = "é".repeat(5000);
  const row = toRow({
    uid: 1, internalDate: new Date(), flags: new Set(), size: 1,
    envelope: { subject: long, from: [{ name: long, address: "x@example.org" }], messageId: `<${"a".repeat(600)}@t>`, inReplyTo: "<p@t>" },
    headers: Buffer.from(`References: <${"b".repeat(600)}@t> <ok@t>\r\n`),
  });

  it("cuts long values on a character boundary", () => {
    expect(capBytes("aé", 2)).toBe("a");
    expect(capBytes("abc", 10)).toBe("abc");
    expect(Buffer.byteLength(row.subject)).toBeLessThanOrEqual(1500);
    expect(row.subject).toMatch(/^é+$/);
    expect(Buffer.byteLength(row.from_name)).toBeLessThanOrEqual(1500);
  });
  it("leaves over-long ids out of threading", () => {
    expect(row.message_id).toBeNull();
    expect(row.in_reply_to).toBe("<p@t>");
    expect(row.refs).toEqual(["<ok@t>"]);
  });
});

describe("sign-in tokens and signed calls from Nextcloud", async () => {
  const { claimsProblem, keyFetchAllowed, normalUrl, s2sMessage } = await import("../src/handoff.ts");
  const now = 1_800_000_000;
  const claims = (o: Record<string, unknown> = {}) => ({ uid: "alice", jti: "j1", iat: now, exp: now + 60, aud: "https://mail.example.test", ...o });

  it("accepts well-formed claims", () => {
    expect(claimsProblem(claims(), now, "")).toBeNull();
    expect(claimsProblem(claims(), now, "https://mail.example.test/")).toBeNull();
    expect(claimsProblem(claims({ aud: "https://MAIL.example.test:443/" }), now, "https://mail.example.test")).toBeNull();
  });
  it("requires an audience, and the configured one when NCMAIL_PUBLIC_URL is set", () => {
    expect(claimsProblem(claims({ aud: undefined }), now, "")).toBe("invalid");
    expect(claimsProblem(claims({ aud: "" }), now, "")).toBe("invalid");
    expect(claimsProblem(claims({ aud: "not a url" }), now, "")).toBe("invalid");
    expect(claimsProblem(claims({ aud: ["https://mail.example.test"] }), now, "")).toBe("invalid");
    expect(claimsProblem(claims({ aud: "https://other.example.test" }), now, "https://mail.example.test")).toBe("invalid");
    expect(claimsProblem(claims({ aud: "http://mail.example.test" }), now, "https://mail.example.test")).toBe("invalid");
  });
  it("requires numeric times within two minutes", () => {
    for (const iat of [undefined, null, String(now), NaN, now + 61]) expect(claimsProblem(claims({ iat }), now, ""), String(iat)).toBe("invalid");
    expect(claimsProblem(claims({ exp: String(now + 60) }), now, "")).toBe("invalid");
    expect(claimsProblem(claims({ exp: now + 600 }), now, "")).toBe("expired");
    expect(claimsProblem(claims({ iat: now - 600, exp: now - 540 }), now, "")).toBe("expired");
  });
  it("compares addresses by origin and path", () => {
    expect(normalUrl("https://Mail.Example.test:443/mail/")).toBe("https://mail.example.test/mail");
    expect(normalUrl("ftp://mail.example.test")).toBe("");
  });
  it("fetches the signing key over plain http only from local or private addresses, or when allowed", () => {
    for (const u of ["https://cloud.example.test", "http://localhost:8088", "http://nc.localhost", "http://127.0.0.1:8080", "http://[::1]:8080", "http://10.1.2.3", "http://192.168.0.5", "http://nextcloud"]) expect(keyFetchAllowed(u, {}), u).toBe(true);
    for (const u of ["http://cloud.example.test", "http://203.0.113.7", "ftp://cloud.example.test", ""]) expect(keyFetchAllowed(u, {}), u).toBe(false);
    expect(keyFetchAllowed("http://cloud.example.test", { NCMAIL_HANDOFF_KEY_HTTP: "1" })).toBe(true);
  });
  it("signs the target host", () => {
    const o = { method: "POST", url: "/api/internal/logout", ts: 1, nonce: "n", body: "{}" };
    expect(s2sMessage({ ...o, host: "Mail.Example.test:443" })).toBe(s2sMessage({ ...o, host: "mail.example.test" }));
    expect(s2sMessage({ ...o, host: "mail.example.test" })).not.toBe(s2sMessage({ ...o, host: "other.example.test" }));
    expect(s2sMessage({ ...o, host: "127.0.0.1:4000" }).split("\n").slice(0, 4)).toEqual(["ncmail-s2s-v2", "POST", "127.0.0.1:4000", "/api/internal/logout"]);
  });
});

describe("proxy hops", async () => {
  const { trustProxySetting } = await import("../src/auth.ts");
  it("trusts a number of hops, not every hop", () => {
    expect(trustProxySetting("")).toBe(false);
    expect(trustProxySetting("0")).toBe(false);
    const one = trustProxySetting("1") as (a: string, i: number) => boolean;
    expect([one("127.0.0.1", 0), one("203.0.113.7", 1)]).toEqual([true, false]);
    const two = trustProxySetting("2") as (a: string, i: number) => boolean;
    expect([two("10.0.0.1", 1), two("203.0.113.7", 2)]).toEqual([true, false]);
    expect(trustProxySetting("10.0.0.0/8, 127.0.0.1")).toBe("10.0.0.0/8, 127.0.0.1");
  });
  it("takes the client address from the entry the trusted proxy added", async () => {
    const Fastify = (await import("fastify")).default;
    const app = Fastify({ trustProxy: trustProxySetting("1") });
    app.get("/ip", async (req) => ({ ip: req.ip, host: req.host }));
    const r = await app.inject({ url: "/ip", remoteAddress: "127.0.0.1", headers: { "x-forwarded-for": "198.51.100.1, 203.0.113.9", "x-forwarded-host": "mail.example.test" } });
    expect(r.json()).toEqual({ ip: "203.0.113.9", host: "mail.example.test" });
    await app.close();
  });
});

describe("browser origin checks with sign-in", async () => {
  const Fastify = (await import("fastify")).default;
  const { installAuth } = await import("../src/auth.ts");
  const app = Fastify();
  beforeAll(async () => {
    const saved = { auth: process.env.NCMAIL_AUTH, nc: process.env.NEXTCLOUD_URL };
    process.env.NCMAIL_AUTH = "nextcloud"; process.env.NEXTCLOUD_URL = "https://cloud.example.test";
    installAuth(app);
    app.post("/api/messages/:id", async () => ({ ok: true }));
    await app.ready();
    return async () => {
      await app.close();
      for (const [k, v] of [["NCMAIL_AUTH", saved.auth], ["NEXTCLOUD_URL", saved.nc]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    };
  });
  // the session id is not a real one, so a request that passes the origin check ends at "Please sign in" (401)
  const post = (remoteAddress: string, headers: Record<string, string> = {}) =>
    app.inject({ method: "POST", url: "/api/messages/1", remoteAddress, headers: { host: "mail.example.test", cookie: "ncmail_session=x", ...headers } });

  it("refuses a cookie-carrying change with neither Sec-Fetch-Site nor Origin", async () => {
    const r = await post("203.0.113.7");
    expect(r.statusCode).toBe(403);
    expect(r.json().code).toBe("origin");
    expect((await post("127.0.0.1", { "x-forwarded-for": "203.0.113.7" })).statusCode).toBe(403); // through a proxy on this machine
  });
  it("lets the app's own requests through to the session check", async () => {
    expect((await post("203.0.113.7", { origin: "https://mail.example.test" })).statusCode).toBe(401);
    expect((await post("203.0.113.7", { "sec-fetch-site": "same-origin" })).statusCode).toBe(401);
    expect((await post("127.0.0.1")).statusCode).toBe(401); // tools on the server itself
    expect((await app.inject({ method: "POST", url: "/api/messages/1", remoteAddress: "203.0.113.7", headers: { host: "mail.example.test" } })).statusCode).toBe(401); // no cookie
  });
  it("still refuses other sites", async () => {
    expect((await post("203.0.113.7", { origin: "https://evil.example.test" })).statusCode).toBe(403);
    expect((await post("203.0.113.7", { "sec-fetch-site": "cross-site" })).statusCode).toBe(403);
  });
});

describe("Nextcloud login flow approved as another user", async () => {
  const Fastify = (await import("fastify")).default;
  const { createServer } = await import("node:http");
  const { ncRoutes } = await import("../src/nextcloud/link.ts");
  const revoked: string[] = [];
  const nc = createServer((req, res) => {
    const base = `http://${req.headers.host}`;
    if (req.method === "POST" && req.url === "/index.php/login/v2") return res.end(JSON.stringify({ poll: { token: "t", endpoint: `${base}/index.php/login/v2/poll` }, login: `${base}/login/v2/flow/t` }));
    if (req.method === "POST" && req.url === "/index.php/login/v2/poll") return res.end(JSON.stringify({ loginName: "mallory", appPassword: "minted-for-mallory" }));
    if (req.method === "DELETE" && req.url === "/ocs/v2.php/core/apppassword") { revoked.push(String(req.headers.authorization)); return res.end("{}"); }
    res.writeHead(404).end();
  });
  const app = Fastify();
  beforeAll(async () => {
    await new Promise<void>((r) => nc.listen(0, "127.0.0.1", r));
    const saved = process.env.NEXTCLOUD_URL;
    process.env.NEXTCLOUD_URL = `http://127.0.0.1:${(nc.address() as any).port}`;
    app.decorateRequest("owner", "");
    app.addHook("onRequest", async (req) => { req.owner = "alice"; });
    await app.register(ncRoutes);
    await app.ready();
    return async () => { await app.close(); nc.close(); if (saved === undefined) delete process.env.NEXTCLOUD_URL; else process.env.NEXTCLOUD_URL = saved; };
  });

  it("refuses the result and takes back the app password it produced", async () => {
    const { id } = (await app.inject({ method: "POST", url: "/api/nextcloud/connect" })).json();
    const r = await app.inject({ method: "POST", url: "/api/nextcloud/connect/poll", payload: { id } });
    expect(r.statusCode).toBe(400);
    expect(revoked).toEqual([`Basic ${Buffer.from("mallory:minted-for-mallory").toString("base64")}`]);
  });
});

describe("search query limits", async () => {
  const { checkQuery, MAX_SEARCH_TERMS, MAX_SEARCH_CHARS } = await import("../src/search.ts");
  const status = (q: string) => { try { checkQuery(q); return 200; } catch (e: any) { return e.statusCode; } };

  it("accepts ordinary queries up to the term limit", () => {
    expect(status('from:ada "quarterly report" -newsletter after:2026-01-01')).toBe(200);
    expect(status(Array.from({ length: MAX_SEARCH_TERMS }, (_, i) => `w${i}`).join(" "))).toBe(200);
  });

  it("refuses too many terms or operators, and overlong queries, with a 400", () => {
    expect(status(Array.from({ length: MAX_SEARCH_TERMS + 1 }, (_, i) => `from:w${i}`).join(" "))).toBe(400);
    expect(status("x".repeat(MAX_SEARCH_CHARS + 1))).toBe(400);
  });
});

describe("statement timeout setting", async () => {
  const { timeoutMs } = await import("../src/db.ts");
  it("reads milliseconds, allows 0 (off) and falls back on nonsense", () => {
    expect(timeoutMs(undefined, 30_000)).toBe(30_000);
    expect(timeoutMs("", 30_000)).toBe(30_000);
    expect(timeoutMs("5000", 30_000)).toBe(5000);
    expect(timeoutMs("0", 30_000)).toBe(0);
    expect(timeoutMs("-1", 30_000)).toBe(30_000);
    expect(timeoutMs("soon", 30_000)).toBe(30_000);
  });
});

describe("database pool size setting", async () => {
  const { poolSize } = await import("../src/db.ts");
  it("reads a whole number from 1 up and falls back on anything else", () => {
    expect(poolSize(undefined, 20)).toBe(20);
    expect(poolSize("", 20)).toBe(20);
    expect(poolSize("40", 20)).toBe(40);
    expect(poolSize("1", 20)).toBe(1);
    for (const v of ["0", "-3", "2.5", "lots"]) expect(poolSize(v, 20)).toBe(20);
  });
});

describe("heavy-sync gate fairness", async () => {
  const { Gate } = await import("../src/sync.ts");
  const tick = () => new Promise((r) => setTimeout(r, 0));

  it("lets one owner use every slot while nobody else waits", async () => {
    const g = new Gate(() => 2);
    await g.acquire("a"); await g.acquire("a");
    expect(g.running).toBe(2);
    g.release("a"); g.release("a");
    expect(g.running).toBe(0);
  });

  it("gives a freed slot to a waiting owner who holds none before the same owner's next import", async () => {
    const g = new Gate(() => 2);
    await g.acquire("a"); await g.acquire("a");
    const order: string[] = [];
    const a3 = g.acquire("a").then(() => order.push("a"));
    const b1 = g.acquire("b").then(() => order.push("b"));
    expect(g.waiting).toBe(2);
    g.release("a"); await tick();
    expect(order).toEqual(["b"]);
    g.release("a"); await tick();
    expect(order).toEqual(["b", "a"]);
    await Promise.all([a3, b1]);
    expect(g.running).toBe(2);
  });

  it("skips waiters whose owner already holds a slot while others wait", async () => {
    const g = new Gate(() => 2);
    await g.acquire("a"); await g.acquire("a");
    const order: string[] = [];
    const waits = ["a", "a", "b", "c"].map((o) => g.acquire(o).then(() => order.push(o)));
    g.release("a"); await tick();
    expect(order).toEqual(["b"]);
    g.release("b"); await tick(); // a still holds one, so c goes before a's queued imports
    expect(order).toEqual(["b", "c"]);
    g.release("a"); await tick();
    g.release("c"); await tick();
    expect(order).toEqual(["b", "c", "a", "a"]);
    await Promise.all(waits);
  });
});

describe("sealed mail data", async () => {
  const { seal, unseal, unsealWith, isSealed, sealText, unsealText, isSealedText } = await import("../src/crypto.ts");

  it("reads back what it sealed, only for the same purpose and place", () => {
    const b = seal("body", "Dear Ada", "42");
    expect(isSealed(b)).toBe(true);
    expect(b.includes(Buffer.from("Dear Ada"))).toBe(false);
    expect(unseal("body", b, "42").toString()).toBe("Dear Ada");
    expect(() => unseal("body", b, "43")).toThrow(); // moved to another message
    expect(() => unseal("outbox", b, "42")).toThrow(); // read as something else
    const changed = Buffer.from(b); changed[changed.length - 1]! ^= 1;
    expect(() => unseal("body", changed, "42")).toThrow();
    expect(isSealed(Buffer.from("From: someone"))).toBe(false);
    const t = sealText("x", "hello", "c");
    expect(isSealedText(t)).toBe(true);
    expect(unsealText("x", t, "c")).toBe("hello");
  });

  it("reads values sealed under a previous key, and says so", () => {
    const current = process.env.SECRET_KEY;
    const oldKey = Buffer.alloc(32, 7).toString("base64");
    process.env.SECRET_KEY = oldKey;
    const b = seal("outbox", Buffer.from("raw mail"), "acc");
    process.env.SECRET_KEY = current;
    expect(() => unseal("outbox", b, "acc")).toThrow();
    process.env.SECRET_KEY_OLD = oldKey;
    try {
      const r = unsealWith("outbox", b, "acc");
      expect(r.plain.toString()).toBe("raw mail");
      expect(r.current).toBe(false);
    } finally { delete process.env.SECRET_KEY_OLD; }
  });
});

describe("secret keys at start", async () => {
  const { loadKeys, unloadKeys, encrypt, decrypt, LOG_REDACT } = await import("../src/crypto.ts");
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const Fastify = (await import("fastify")).default;

  it("reads the key from a file, checks it, and removes it from the environment", () => {
    const dir = mkdtempSync(join(tmpdir(), "ncmail-key-"));
    const k = Buffer.alloc(32, 9).toString("base64");
    writeFileSync(join(dir, "key"), k + "\n");
    const env: NodeJS.ProcessEnv = { SECRET_KEY_FILE: join(dir, "key"), SECRET_KEY_OLD: "" };
    try {
      loadKeys(env);
      expect(env.SECRET_KEY).toBeUndefined();
      expect(env.SECRET_KEY_OLD).toBeUndefined();
      const blob = encrypt("pw");
      unloadKeys();
      const before = process.env.SECRET_KEY;
      process.env.SECRET_KEY = k;
      try { expect(decrypt(blob)).toBe("pw"); } finally { process.env.SECRET_KEY = before; }
      expect(() => loadKeys({ SECRET_KEY: "short" })).toThrow(/32 bytes/);
      expect(() => loadKeys({ SECRET_KEY_FILE: join(dir, "missing") })).toThrow(/SECRET_KEY_FILE/);
    } finally { unloadKeys(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("keeps secrets out of the log, wherever they are in a logged object", () => {
    const lines: string[] = [];
    const log = Fastify({ logger: { redact: LOG_REDACT, stream: { write: (l: string) => { lines.push(l); } } } }).log;
    log.error({ cfg: { imap: { host: "imap.example.org", password: "hunter2" } }, appPassword: "app-pw", headers: { cookie: "ncmail_session=abc" } }, "failed");
    expect(lines[0]).toContain("imap.example.org");
    expect(lines[0]).not.toMatch(/hunter2|app-pw|ncmail_session/);
  });
});

describe("key rotation script", async () => {
  const { rotateSecrets } = await import("../scripts/rotate-key.ts");
  const { encrypt } = await import("../src/crypto.ts");

  it("re-encrypts what it can, reports each value it cannot, and keeps going", async () => {
    const current = process.env.SECRET_KEY;
    const oldKey = Buffer.alloc(32, 3).toString("base64");
    process.env.SECRET_KEY = oldKey;
    const underOld = encrypt("old secret");
    process.env.SECRET_KEY = current;
    process.env.SECRET_KEY_OLD = oldKey;
    const rows: Record<string, { pk: string; v: string }[]> = {
      imap_password_enc: [{ pk: "a1", v: "v1:" + Buffer.alloc(40, 1).toString("base64") }, { pk: "a2", v: underOld }, { pk: "a3", v: encrypt("fine") }],
      private_enc: [{ pk: "k1", v: "garbage" }],
    };
    const updates: unknown[][] = [];
    const db = {
      query: async (sql: string, params?: unknown[]) => {
        if (sql.startsWith("update")) { updates.push(params!); return { rows: [] }; }
        const col = Object.keys(rows).find((c) => sql.includes(` ${c} as v`));
        return { rows: col ? rows[col]! : [] };
      },
    };
    const lines: string[] = [];
    try {
      const r = await rotateSecrets(db, (l) => lines.push(l));
      expect(r.changed).toBe(1);
      expect(r.kept).toBe(1);
      expect(r.failed).toEqual([
        { table: "accounts", column: "imap_password_enc", key: "a1" },
        { table: "crypto_keys", column: "private_enc", key: "k1" },
      ]);
      expect(updates.map((u) => u[1])).toEqual(["a2"]);
      expect(lines).toHaveLength(2);
      expect(lines[0]).toMatch(/accounts\.imap_password_enc where id = a1/);
    } finally { delete process.env.SECRET_KEY_OLD; }
  });

  it("re-encrypts calendar server passwords", async () => {
    const { decrypt } = await import("../src/crypto.ts");
    const current = process.env.SECRET_KEY;
    const oldKey = Buffer.alloc(32, 3).toString("base64");
    process.env.SECRET_KEY = oldKey;
    const pw = encrypt("dav secret");
    process.env.SECRET_KEY = current;
    process.env.SECRET_KEY_OLD = oldKey;
    const updates: { sql: string; params: unknown[] }[] = [];
    const db = {
      query: async (sql: string, params?: unknown[]) => {
        if (sql.startsWith("update")) { updates.push({ sql, params: params! }); return { rows: [] }; }
        if (sql.includes("from dav_accounts")) return { rows: [{ pk: "d1", v: pw }] };
        return { rows: [] };
      },
    };
    try {
      const r = await rotateSecrets(db, () => {});
      expect(r).toMatchObject({ changed: 1, failed: [] });
      const dav = updates.find((u) => u.sql.includes("dav_accounts"))!;
      delete process.env.SECRET_KEY_OLD; // what was written must be readable with the current key alone
      expect(decrypt(dav.params[0] as string)).toBe("dav secret");
    } finally { delete process.env.SECRET_KEY_OLD; }
  });
});

describe("key rotation and list previews", async () => {
  const { rotateSecrets } = await import("../scripts/rotate-key.ts");
  const { seal, unseal } = await import("../src/crypto.ts");

  it("seals list previews again under the current key, and drops one it cannot read", async () => {
    const current = process.env.SECRET_KEY;
    const oldKey = Buffer.alloc(32, 4).toString("base64");
    process.env.SECRET_KEY = oldKey;
    const underOld = seal("preview", "Hello there", "7");
    process.env.SECRET_KEY = current;
    process.env.SECRET_KEY_OLD = oldKey;
    const updates: { sql: string; params: unknown[] }[] = [];
    const db = {
      query: async (sql: string, params?: unknown[]) => {
        if (sql.startsWith("update")) { updates.push({ sql, params: params! }); return { rows: [] }; }
        if (sql.includes("from message_text")) return { rows: [{ pk: "7", v: underOld }, { pk: "8", v: seal("preview", "moved", "9") }] };
        return { rows: [] };
      },
    };
    try {
      await rotateSecrets(db, () => {});
      delete process.env.SECRET_KEY_OLD;
      const resealed = updates.find((u) => u.params[1] === "7")!;
      expect(unseal("preview", resealed.params[0] as Buffer, "7").toString()).toBe("Hello there");
      expect(updates.find((u) => u.params[0] === "8")?.sql).toMatch(/preview_sealed = null/);
    } finally { delete process.env.SECRET_KEY_OLD; }
  });
});

describe("recipients are exactly one address", async () => {
  const { parseRecipient, formatRecipient } = await import("../src/recipients.ts");
  it("accepts plain and named addresses and writes them in one canonical form", () => {
    expect(parseRecipient("anna@example.org")).toEqual({ name: "", address: "anna@example.org" });
    expect(parseRecipient("Anna Svensson <anna@example.org>")).toEqual({ name: "Anna Svensson", address: "anna@example.org" });
    expect(formatRecipient(parseRecipient('"Doe, \\"J\\"" <j@example.org>')!)).toBe('"Doe, \\"J\\"" <j@example.org>');
  });
  it("refuses anything a parser could read as a different or second address", () => {
    for (const bad of ["x <evil@x.test> <friend@y.test>", "a@b.test, c@d.test", "Team: a@b.test, c@d.test;", "root", "<evil@x.test> friend@y.test",
      '"x <friend@y.test>" <evil@x.test>', "anna@example.org\r\nBcc: x@y.test", "no address <>"]) {
      expect(parseRecipient(bad), bad).toBeNull();
    }
  });
});

describe("which Authentication-Results are believed", async () => {
  const { parseAuth, senderAuthenticated, authservId } = await import("../src/phishing.ts");
  const { trustFrom } = await import("../src/authserv.ts");
  const account = (authserv_ids: string[] = []) => trustFrom({ imap_host: "imap.example.com", authserv_ids, authserv_seen: null });
  const planted = "evil.example; dmarc=pass header.from=bank.example";
  const own = "mx.example.com 1; dmarc=fail header.from=bank.example";
  it("reads the authserv-id of a header", () => {
    expect(authservId(own)).toBe("mx.example.com");
    expect(authservId(" (comment) mx.example.com; spf=pass")).toBe("mx.example.com");
  });
  it("believes no name it was not given, and the account's own when it was", () => {
    expect(senderAuthenticated(parseAuth([planted], undefined, account()), "bank.example")).toBe(false);
    expect(parseAuth([planted, own], undefined, account(["mx.example.com"])).dmarc).toBe("fail");
  });
  it("with NCMAIL_AUTHSERV_ID, believes only the receiving server's own header, whatever the account says", () => {
    process.env.NCMAIL_AUTHSERV_ID = "mx.example.com, mx2.example.com";
    try {
      expect(senderAuthenticated(parseAuth([planted], undefined, account(["evil.example"])), "bank.example")).toBe(false); // planted only
      expect(parseAuth([planted, own], undefined, account()).dmarc).toBe("fail"); // the server's own header below a planted one
      expect(parseAuth([planted], "pass (sender is allowed)", account()).present).toBe(true);
      expect(senderAuthenticated(parseAuth([planted], "pass", account()), "bank.example")).toBe(false); // Received-SPF alone confirms nothing
    } finally { delete process.env.NCMAIL_AUTHSERV_ID; }
  });
});

describe("size limits on answers from user-chosen servers", async () => {
  const { downloadRaw } = await import("../src/mail.ts");
  const { discoverCalendars, MAX_DAV_XML } = await import("../src/calendar/caldav.ts");
  const { createServer } = await import("node:http");
  /** A fake IMAP client whose download yields `total` bytes in 64 KiB chunks (as a server that ignores the reported size would). */
  const client = (total: number) => ({
    download: async () => ({ content: (async function* () { for (let n = 0; n < total; n += 65536) yield Buffer.alloc(Math.min(65536, total - n), 97); })() }),
  }) as any;

  it("refuses a raw message larger than the limit, by default and when the caller sets one", async () => {
    process.env.NCMAIL_MAX_MESSAGE_MB = "1";
    try {
      expect((await downloadRaw(client(512 * 1024), 1)).length).toBe(512 * 1024);
      await expect(downloadRaw(client(3 * 1024 * 1024), 1)).rejects.toMatchObject({ statusCode: 413 });
      await expect(downloadRaw(client(300 * 1024), 1, 200 * 1024)).rejects.toMatchObject({ statusCode: 413 });
    } finally { delete process.env.NCMAIL_MAX_MESSAGE_MB; }
  });

  it("refuses a calendar list larger than a calendar answer can be, and still reads a normal one", async () => {
    const before = process.env.NCMAIL_PRIVATE_HOSTS;
    process.env.NCMAIL_PRIVATE_HOSTS = "allow"; // the fake server is on this machine
    let big = false;
    const ok = '<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:response><d:href>/remote.php/dav/calendars/u/cal/</d:href><d:propstat><d:prop><d:displayname>NAME</d:displayname><d:resourcetype><d:collection/><c:calendar/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>';
    const srv = createServer((_req, res) => { res.writeHead(207, { "content-type": "application/xml" }); res.end(ok.replace("NAME", big ? "A".repeat(MAX_DAV_XML + 1) : "Work")); });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const cfg = { baseUrl: `http://127.0.0.1:${(srv.address() as any).port}`, username: "u", password: "p" };
    try {
      expect((await discoverCalendars(cfg)).map((c) => c.name)).toEqual(["Work"]);
      big = true;
      await expect(discoverCalendars(cfg)).rejects.toMatchObject({ statusCode: 502, message: expect.stringMatching(/more data/) });
    } finally {
      srv.close();
      if (before === undefined) delete process.env.NCMAIL_PRIVATE_HOSTS; else process.env.NCMAIL_PRIVATE_HOSTS = before;
    }
  });
});

describe("absolute deadline for IMAP work", async () => {
  const { withDeadline } = await import("../src/mail.ts");
  it("closes the connection and gives up when the work does not finish in time", async () => {
    let closed = 0;
    const c = { close: () => { closed++; } } as any;
    const never = () => new Promise<never>(() => {}); // a server that keeps a command open forever
    await expect(withDeadline(c, 50, never, "too slow")).rejects.toMatchObject({ message: "too slow", code: "Deadline" });
    expect(closed).toBe(1);
  });
  it("returns the result and leaves the connection alone when the work is quick", async () => {
    let closed = 0;
    const c = { close: () => { closed++; } } as any;
    expect(await withDeadline(c, 1000, async () => 42)).toBe(42);
    await new Promise((r) => setTimeout(r, 20));
    expect(closed).toBe(0);
  });
});

describe("ManageSieve replies from an untrusted server", async () => {
  const { ManageSieve, MAX_RESPONSE } = await import("../src/sieve/managesieve.ts");
  const { EventEmitter } = await import("node:events");
  /** A client wired to a fake socket; returns the pending read and a way to send server bytes. */
  const fake = () => {
    const m = new ManageSieve() as any;
    const sock = Object.assign(new EventEmitter(), { write: () => true, destroyed: false, destroy() { this.destroyed = true; this.emit("close"); } });
    m.attach(sock);
    const reply = m.read() as Promise<any>;
    reply.catch(() => {});
    return { reply, sock, send: (b: string | Buffer) => sock.emit("data", Buffer.from(b)) };
  };

  it("reads quoted strings with escapes, atoms and literals", async () => {
    const { reply, send } = fake();
    send('"IMPLEMENTATION" "Dove\\"cot \\\\ x"\r\n{5}\r\nhello\r\n{3+}\r\nabc\r\nOK "done"\r\n');
    const r = await reply;
    expect(r.status).toBe("OK");
    expect(r.lines).toEqual([["IMPLEMENTATION", 'Dove"cot \\ x'], ["hello"], ["abc"]]);
  });

  it("refuses negative, non-numeric and oversized literal lengths instead of looping", async () => {
    for (const bad of ["{-6}\r\n", "{x}\r\n", "{1e3}\r\n", `{${MAX_RESPONSE + 1}}\r\n`, "{99999999999}\r\n", "{5}xxhello\r\n"]) {
      const { reply, send } = fake();
      send(bad);
      await expect(reply).rejects.toThrow(/malformed literal/);
    }
  });

  it("stops a reply that grows past the limit, without quadratic parsing", async () => {
    const { reply, send, sock } = fake();
    const chunk = Buffer.alloc(64 * 1024, 97);
    const t0 = Date.now();
    send('"');
    for (let n = 0; n < 40 && !sock.destroyed; n++) { send(chunk); await new Promise((r) => setImmediate(r)); }
    await expect(reply).rejects.toThrow(/more than a reply can hold/);
    expect(sock.destroyed).toBe(true);
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it("gives up on a server that trickles a reply past the deadline", async () => {
    process.env.NCMAIL_SIEVE_DEADLINE_MS = "300";
    try {
      const { reply, send } = fake();
      const timer = setInterval(() => send("a"), 30);
      send('"');
      await expect(reply).rejects.toThrow(/took too long/);
      clearInterval(timer);
    } finally { delete process.env.NCMAIL_SIEVE_DEADLINE_MS; }
  });
});

describe("reply to list (List-Post)", async () => {
  const { parseListPost } = await import("../src/listunsub.ts");
  const post = (v: string) => parseListPost([{ key: "list-post", line: `List-Post: ${v}` }]);

  it("takes the first mailto address, without its subject or other parts", () => {
    expect(post("<mailto:dev@lists.example.org?subject=hello>")).toBe("dev@lists.example.org");
    expect(post("<https://lists.example.org/post>,\r\n <mailto:dev@lists.example.org>")).toBe("dev@lists.example.org");
  });

  it("offers nothing for lists nobody may post to, web-only lists or no header", () => {
    expect(post("NO (posting not allowed on this list)")).toBeNull();
    expect(post("<https://lists.example.org/post>")).toBeNull();
    expect(post("<mailto:not-an-address>")).toBeNull();
    expect(parseListPost([])).toBeNull();
  });
});

describe("read receipts (RFC 8098)", async () => {
  const { buildMdn, parseReceiptRequest, receiptOffer, encodeHeaderText } = await import("../src/mdn.ts");
  const { simpleParser } = await import("mailparser");
  // as delivered: the receiving server's Return-Path first, then the message's own headers
  const req = (dnt: string, rp?: string) => parseReceiptRequest([
    ...(rp !== undefined ? [{ key: "return-path", line: `Return-Path: ${rp}` }] : []),
    { key: "disposition-notification-to", line: `Disposition-Notification-To: ${dnt}` },
  ]);
  const inbox = { flags: [] as string[], folderSpecial: "\\Inbox", fromMine: false };

  it("reads the receipt address and the envelope sender", () => {
    expect(req("Ann (work) <ann@example.com>, other@example.com", "<bounce@example.com>")).toEqual({ to: "ann@example.com", returnPath: "bounce@example.com" });
    expect(req("ann@example.com", "<>")).toEqual({ to: "ann@example.com", returnPath: "" });
    expect(req("ann@example.com")).toEqual({ to: "ann@example.com", returnPath: null });
    expect(req("not an address", "<a@example.com>")).toBeNull();
    expect(parseReceiptRequest([])).toBeNull();
  });

  it("offers an answer only when the receipt goes to the envelope sender's domain", () => {
    expect(receiptOffer(req("ann@Example.com", "<bounce@example.com>"), inbox)).toBe("ann@Example.com");
    expect(receiptOffer(req("ann@elsewhere.example", "<bounce@example.com>"), inbox)).toBeNull();
    expect(receiptOffer(req("ann@example.com"), inbox)).toBeNull(); // no Return-Path
    expect(receiptOffer(req("ann@example.com", "<>"), inbox)).toBeNull(); // null sender
  });

  it("does not ask again, and never in Junk, Sent or Drafts or for your own mail", () => {
    const r = req("ann@example.com", "<ann@example.com>");
    expect(receiptOffer(r, { ...inbox, flags: ["\\Seen", "$MDNSent"] })).toBeNull();
    for (const folderSpecial of ["\\Junk", "\\Sent", "\\Drafts"]) expect(receiptOffer(r, { ...inbox, folderSpecial })).toBeNull();
    expect(receiptOffer(r, { ...inbox, fromMine: true })).toBeNull();
    expect(receiptOffer(r, { ...inbox, folderSpecial: null })).toBe("ann@example.com");
  });

  it("builds a multipart/report with a note for people and the disposition fields", async () => {
    const raw = buildMdn({ from: { name: "Zoë Example", email: "zoe@example.org" }, to: "ann@example.com", subject: "Plans für Mai",
      originalMessageId: "<abc@example.com>", originalDate: new Date("2026-11-01T10:00:00Z") });
    const text = raw.toString();
    expect(text).toMatch(/^Content-Type: multipart\/report; report-type=disposition-notification; boundary="/m);
    expect(text).not.toMatch(/[^\r]\n/); // CRLF line ends throughout
    const p = await simpleParser(raw);
    expect(p.subject).toBe("Read: Plans für Mai");
    expect(p.from?.value[0]).toEqual({ name: "Zoë Example", address: "zoe@example.org" });
    expect(p.to && !Array.isArray(p.to) ? p.to.value[0]!.address : "").toBe("ann@example.com");
    expect(p.inReplyTo).toBe("<abc@example.com>");
    expect(p.text).toContain('with the subject "Plans für Mai"');
    const report = p.attachments.find((a) => a.contentType === "message/disposition-notification")!.content.toString();
    expect(report).toContain("Reporting-UA: example.org; NCMail\r\n");
    expect(report).toContain("Final-Recipient: rfc822; zoe@example.org\r\n");
    expect(report).toContain("Original-Message-ID: <abc@example.com>\r\n");
    expect(report).toContain("Disposition: manual-action/MDN-sent-manually; displayed\r\n");
  });

  it("encodes header text that is not ASCII in short pieces", () => {
    expect(encodeHeaderText("Plain")).toBe("Plain");
    const enc = encodeHeaderText("ü".repeat(60));
    expect(enc.split("\r\n ").every((w) => w.length <= 75 && /^=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=$/.test(w))).toBe(true);
  });
});

describe("images from allowed senders", async () => {
  const { imagesTrustable } = await import("../src/imagesenders.ts");
  const ok = { folderSpecial: "\\Inbox", authWarnings: 0, unverified: false, authenticated: true };

  it("applies only outside Junk, when the sender checks passed and the content is verified", () => {
    expect(imagesTrustable(ok)).toBe(true);
    expect(imagesTrustable({ ...ok, authenticated: false })).toBe(false); // no failed check is not the same as a confirmed sender
    expect(imagesTrustable({ ...ok, folderSpecial: null })).toBe(true);
    expect(imagesTrustable({ ...ok, folderSpecial: "\\Junk" })).toBe(false);
    expect(imagesTrustable({ ...ok, authWarnings: 1 })).toBe(false);
    expect(imagesTrustable({ ...ok, unverified: true })).toBe(false);
  });
});

describe("forward as attachment", async () => {
  const { emlName } = await import("../src/uploads.ts");
  it("names the file after the subject", () => {
    expect(emlName("Re: Plans / May?")).toBe("Re_ Plans _ May_.eml");
    expect(emlName("")).toBe("message.eml");
    expect(emlName("x".repeat(200))).toBe(`${"x".repeat(80)}.eml`);
  });
});

describe("checking a mail server's connection", async () => {
  const net = await import("node:net");
  const { check } = await import("../src/mailprobe.ts");
  /** A tiny stand-in that greets like an IMAP or SMTP server. */
  const fake = (greeting: string) => new Promise<{ port: number; close: () => void }>((resolve) => {
    const srv = net.createServer((sock) => { sock.on("error", () => {}); sock.write(greeting); });
    srv.listen(0, "127.0.0.1", () => resolve({ port: (srv.address() as any).port, close: () => srv.close() }));
  });
  const closedPort = async () => { const s = await fake(""); s.close(); return s.port; };

  it("suggests a usual port that answers when the chosen one does not", async () => {
    const imap = await fake("* OK IMAP ready\r\n");
    try {
      const r = await check("imap", { host: "127.0.0.1", port: await closedPort(), security: "none" }, [{ port: imap.port, security: "none" }]);
      expect(r).toMatchObject({ ok: false, message: expect.stringMatching(/Nothing answers/), suggestion: { port: imap.port, security: "none" } });
    } finally { imap.close(); }
  });

  it("does not suggest a port where another kind of server answers", async () => {
    const smtp = await fake("220 smtp ready\r\n");
    try {
      const r = await check("imap", { host: "127.0.0.1", port: await closedPort(), security: "none" }, [{ port: smtp.port, security: "none" }]);
      expect(r.ok).toBe(false);
      expect(r.suggestion).toBeUndefined();
    } finally { smtp.close(); }
  });

  it("warns about a server that answers without encryption", async () => {
    const smtp = await fake("220 smtp ready\r\n");
    try {
      expect(await check("smtp", { host: "127.0.0.1", port: smtp.port, security: "none" }, [])).toMatchObject({ ok: true, warning: "plain" });
    } finally { smtp.close(); }
  });

  it("closes a connection upgraded with STARTTLS without crashing", async () => {
    const tls = await import("node:tls");
    const { makeCert } = await import("./secure-fixtures.ts");
    const c = makeCert({ cn: "localhost", eku: "server", email: null });
    const ctx = tls.createSecureContext({ key: c.keyPem, cert: c.certPem });
    // a ManageSieve stand-in: greeting, OK to STARTTLS, then TLS on the same connection
    const srv = net.createServer((raw) => {
      raw.on("error", () => {});
      raw.write('"IMPLEMENTATION" "fake"\r\n"STARTTLS"\r\nOK "ready"\r\n');
      raw.once("data", () => {
        raw.write('OK "go"\r\n');
        new tls.TLSSocket(raw, { isServer: true, secureContext: ctx }).on("error", () => {});
      });
    });
    const port = await new Promise<number>((r) => srv.listen(0, "127.0.0.1", () => r((srv.address() as any).port)));
    // the certificate is self-signed: accept it here, so the handshake completes (the crash needed a finished handshake)
    const before = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
    try {
      const r = await check("sieve", { host: "127.0.0.1", port, security: "starttls" }, []);
      expect(r).toMatchObject({ ok: true, message: expect.stringMatching(/certificate is valid/) });
      await new Promise((res) => setTimeout(res, 100)); // the crash came as the sockets closed
    } finally {
      if (before === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED; else process.env.NODE_TLS_REJECT_UNAUTHORIZED = before;
      srv.close();
    }
  });
});

describe("one folder-list change per account at a time", async () => {
  const { withAccountLock } = await import("../src/sync.ts");
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  it("runs changes to the same account one after another, and other accounts alongside", async () => {
    const log: string[] = [];
    const job = (acct: string, name: string, ms: number) => withAccountLock(acct, async () => { log.push(`${name} start`); await wait(ms); log.push(`${name} end`); });
    await Promise.all([job("a", "sync", 40), job("a", "rename", 1), job("b", "other", 1)]);
    expect(log.indexOf("rename start")).toBeGreaterThan(log.indexOf("sync end"));
    expect(log.indexOf("other end")).toBeLessThan(log.indexOf("sync end"));
  });
  it("keeps going after a change fails", async () => {
    await expect(withAccountLock("c", async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    expect(await withAccountLock("c", async () => "next")).toBe("next");
  });
});

describe("Nextcloud app and mail service versions", async () => {
  const { compareVersions, noteAppVersion, MIN_APP_VERSION } = await import("../src/compat.ts");
  it("compares versions numerically and ignores pre-release tags", () => {
    expect(compareVersions("0.10.0", "0.9.3")).toBe(1);
    expect(compareVersions("0.4.1", "0.4.1-ci")).toBe(0);
    expect(compareVersions("v1.0", "1.0.0")).toBe(0);
    expect(compareVersions("0.4.0", "0.4.1")).toBe(-1);
  });
  it("warns once about an app that is too old, sends no version, or is out of step", () => {
    const warnings: string[] = [];
    const log = { warn: (_: object, m: string) => warnings.push(m) };
    noteAppVersion(undefined, log); noteAppVersion(undefined, log);
    noteAppVersion("0.0.9", log); noteAppVersion("0.0.9", log);
    noteAppVersion("99.0.0", log);
    expect(warnings).toHaveLength(3);
    expect(warnings[0]).toMatch(/does not say its version/);
    expect(warnings[1]).toMatch(/too old/);
    expect(warnings[2]).toMatch(/different versions/);
    expect(MIN_APP_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });
});

describe("second security review", async () => {
  const { senderAuthenticated, parseAuth } = await import("../src/phishing.ts");
  const { oneClickTrusted } = await import("../src/listunsub.ts");
  const { parseReceiptRequest } = await import("../src/mdn.ts");
  const { parseAutoconfig, publicHost } = await import("../src/discover.ts");
  const { extractInlineImages } = await import("../src/inlineImages.ts");
  const net = await import("node:net");
  const { probe } = await import("../src/mailprobe.ts");

  it("loads a trusted sender's images only when the receiving server confirmed the From domain", () => {
    const auth = (s: string) => parseAuth([`mx.example.test; ${s}`], undefined, { names: ["mx.example.test"], host: "", hostSeen: false });
    expect(senderAuthenticated(auth("dmarc=pass header.from=bank.example"), "bank.example")).toBe(true);
    expect(senderAuthenticated(auth("dkim=pass header.d=news.bank.example"), "bank.example")).toBe(true);
    expect(senderAuthenticated(auth("spf=pass smtp.mailfrom=bounce@bank.example"), "bank.example")).toBe(true);
    // a forged From: no results at all, or results for the attacker's own domain only
    expect(senderAuthenticated(parseAuth([], undefined, { names: ["mx.example.test"], host: "", hostSeen: false }), "bank.example")).toBe(false);
    expect(senderAuthenticated(auth("spf=pass smtp.mailfrom=x@attacker.example; dkim=pass header.d=attacker.example; dmarc=none"), "bank.example")).toBe(false);
  });

  it("does not let a planted parent-domain signature vouch for one-click unsubscribe", () => {
    const u = { oneClick: true, http: "https://victim-thirdparty.com/u", signatures: [{ d: "com", covers: true }, { d: "attacker.com", covers: false }] } as any;
    expect(oneClickTrusted(u, { dkimPass: ["attacker.com"] }, "attacker.com")).toBe(false);
    const real = { oneClick: true, http: "https://lists.example.org/u", signatures: [{ d: "example.org", covers: true }] } as any;
    expect(oneClickTrusted(real, { dkimPass: ["example.org"] }, "example.org")).toBe(true);
  });

  it("takes the envelope sender only from a topmost Return-Path, and only printable receipt addresses", () => {
    const dnt = { key: "disposition-notification-to", line: "Disposition-Notification-To: ann@example.com" };
    const rp = { key: "return-path", line: "Return-Path: <bounce@example.com>" };
    expect(parseReceiptRequest([rp, dnt])).toEqual({ to: "ann@example.com", returnPath: "bounce@example.com" });
    expect(parseReceiptRequest([dnt, rp])).toEqual({ to: "ann@example.com", returnPath: null }); // the sender's own, further down
    expect(parseReceiptRequest([{ key: "disposition-notification-to", line: "Disposition-Notification-To: an\u0000n@example.com" }])).toBeNull();
  });

  it("ignores looked-up servers that are addresses or single names (they can only point inwards)", () => {
    for (const h of ["127.0.0.1", "localhost", "10.0.0.5", "a..b.example"]) expect(publicHost(h)).toBe(false);
    expect(publicHost("imap.example.org")).toBe(true);
    const xml = (host: string) => `<clientConfig><incomingServer type="imap"><hostname>${host}</hostname><port>993</port><socketType>SSL</socketType></incomingServer><outgoingServer type="smtp"><hostname>smtp.example.org</hostname><port>465</port><socketType>SSL</socketType></outgoingServer></clientConfig>`;
    expect(parseAutoconfig(xml("127.0.0.1"), "example.org")).toBeNull();
    expect(parseAutoconfig(xml("imap.example.org"), "example.org")?.imap.host).toBe("imap.example.org");
  });

  it("finds pictures in linear time, even in crafted HTML", () => {
    const t = Date.now();
    extractInlineImages(`<img src='data:image/png;base64,A"`.repeat(300_000));
    expect(Date.now() - t).toBeLessThan(2000); // was minutes, freezing the service for everybody
    const r = extractInlineImages(`<p>x</p><img alt="a" src="data:image/png;base64,iVBORw0KGgo="><img src="https://x">`);
    expect(r.images).toHaveLength(1);
    expect(r.html).toMatch(/^<p>x<\/p><img alt="a" src="cid:[0-9a-f]+@ncmail.local"><img src="https:\/\/x">$/);
  });

  it("gives up on a server that floods its greeting", async () => {
    const srv = net.createServer((sock) => { sock.on("error", () => {}); const flood = () => { if (sock.writable && sock.write("220-x\r\n".repeat(500))) setImmediate(flood); }; flood(); sock.on("drain", flood); });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    try {
      const r = await probe("smtp", { host: "127.0.0.1", port: (srv.address() as any).port, security: "none" });
      expect(r).toMatchObject({ ok: false, message: expect.stringMatching(/far more than/) });
    } finally { srv.close(); }
  });
});

describe("leaving a mailbox without expunging it", () => {
  const fake = (caps: string[]) => {
    const calls: string[] = [];
    return { calls, client: {
      mailbox: { path: "INBOX" }, capabilities: new Map(caps.map((c) => [c, true])),
      run: async (cmd: string, o: any) => { calls.push(`${cmd}${o?.unselect ? ":unselect" : ""}`); },
      mailboxOpen: async (path: string, o: any) => { calls.push(`open ${path}${o?.readOnly ? " read-only" : ""}`); },
    } as any };
  };
  it("uses UNSELECT where the server has it", async () => {
    const f = fake(["IMAP4rev1", "UNSELECT"]);
    await deselect(f.client);
    expect(f.calls).toEqual(["CLOSE:unselect"]);
  });
  it("never sends CLOSE (which expunges) to a server without UNSELECT: it reopens the mailbox read-only instead", async () => {
    const f = fake(["IMAP4rev1"]);
    await deselect(f.client);
    expect(f.calls).toEqual(["open INBOX read-only"]);
  });
});

describe("Talk links in the web app (apps/web/src/talkLink.ts)", async () => {
  const { talkLinkIn, isTalkLink } = await import("../../web/src/talkLink.ts");
  const base = "https://cloud.example.com/nc";
  it("counts only conversations on the user's own Nextcloud", () => {
    expect(talkLinkIn(base, "Join at https://cloud.example.com/nc/index.php/call/abc123xy please")).toBe("https://cloud.example.com/nc/index.php/call/abc123xy");
    expect(talkLinkIn(base, "https://evil.example/call/abc123xy")).toBeNull();
    expect(talkLinkIn(base, "https://cloud.example.com.evil.example/nc/call/abc123xy")).toBeNull();
    expect(talkLinkIn(base, "https://cloud.example.com/other/call/abc123xy")).toBeNull(); // the same host, but not this Nextcloud
    expect(talkLinkIn("", "https://cloud.example.com/nc/call/abc123xy")).toBeNull(); // no Nextcloud, no Talk
    // a look-alike first does not hide the real one after it
    expect(talkLinkIn(base, "https://evil.example/call/aaaa1111", "x https://cloud.example.com/nc/call/bbbb2222")).toBe("https://cloud.example.com/nc/call/bbbb2222");
  });
  it("tells a clicked link that is exactly a conversation", () => {
    expect(isTalkLink("https://cloud.example.com/nc/call/abc123xy", base)).toBe(true);
    expect(isTalkLink("https://evil.example/call/abc123xy", base)).toBe(false);
    expect(isTalkLink("https://cloud.example.com/nc/call/abc123xy?next=https://evil.example", base)).toBe(false);
  });
});

describe("people on the user's Nextcloud (src/nextcloud/people.ts)", async () => {
  const { directRoom, plausible, statusOf, userIn } = await import("../src/nextcloud/people.ts");
  const user = (id: string, email: string, source = "users") => ({ id, label: id.toUpperCase(), source, shareWithDisplayNameUnique: email });
  it("counts an address as someone's only on an exact match", () => {
    const found = [user("anna", "Anna.L@example.com"), user("annab", "anna.b@example.com"), user("team", "anna.l@example.com", "groups")];
    expect(userIn(found, "anna.l@example.com", "me")).toEqual({ id: "anna", name: "ANNA" });
    expect(userIn(found, "anna@example.com", "me")).toBeNull();
    expect(userIn(found, "anna.l@example.com", "anna")).toBeNull(); // never oneself
    expect(userIn([user("a1", "a@example.com"), user("a2", "a@example.com")], "a@example.com", "me")).toBeNull(); // no guessing between two
    expect(userIn([user("anna", "anna")], "anna@example.com", "me")).toBeNull(); // a Nextcloud that shows user ids instead
    expect(userIn(null, "a@example.com", "me")).toBeNull();
  });
  it("shows invisible, unknown and missing statuses as offline", () => {
    for (const s of [{ status: "invisible" }, { status: "something-new", message: "" }, null, []]) expect(statusOf(s)).toEqual({ status: "offline", message: null, icon: null, clearAt: null });
    expect(statusOf({ status: "busy", message: "x".repeat(500), icon: "🏖️", clearAt: null })).toEqual({ status: "busy", message: "x".repeat(200), icon: "🏖️", clearAt: null });
  });
  it("finds the one-to-one conversation by the other person's user id", () => {
    const rooms = [{ token: "grp12345", type: 2, name: "anna" }, { token: "old12345", type: 1, name: "bo", readOnly: 1 }, { token: "dir12345", type: 1, name: "anna" }];
    expect(directRoom(rooms, "anna").token).toBe("dir12345");
    expect(directRoom(rooms, "bo")).toBeUndefined();
  });
  it("asks only about addresses", () => {
    expect(["a@example.com", "a.b+c@example.co.uk"].every(plausible)).toBe(true);
    expect(["", "a", "a@b", "a@@example.com", "a b@example.com", "a@example.com,b@example.com", `${"x".repeat(250)}@example.com`].some(plausible)).toBe(false);
  });
});

describe("searching the settings (apps/web/src/settingsSearch.ts)", async () => {
  const { SEARCH, SEARCH_PAGES, placeLabel, searchSettings } = await import("../../web/src/settingsSearch.ts");
  const cards = (q: string, o?: Parameters<typeof searchSettings>[1]) => searchSettings(q, o).map((e) => e.card);
  /** The settings screens: Settings.tsx and the components it shows, with the titles of their cards. */
  const src = new URL("../../web/src/", import.meta.url);
  const read = (f: string) => readFileSync(new URL(f, src), "utf8");
  const files = ["Settings.tsx"];
  for (const f of files) for (const m of read(f).matchAll(/from "\.\/(\w+\.tsx)"/g)) if (!files.includes(m[1]!) && /className="card|<(FoldCard|ServerFields) /.test(read(m[1]!))) files.push(m[1]!);
  const titles = files.flatMap((f) => [
    ...[...read(f).matchAll(/<h3[^>]*>(?:<Icon[^>]*\/>)?\s*([^<{]*?)\s*[<{]/g)].map((m) => m[1]!),
    ...[...read(f).matchAll(/<(?:FoldCard|ServerFields) title="([^"]+)"/g)].map((m) => m[1]!),
  ].filter(Boolean).map((title) => ({ f, title })));

  it("has an entry for every card on the settings pages, and none for a card that is gone", () => {
    // cards that aren't settings of their own: steps on the way, and what stands in for a card that can't be shown
    const not = new Set(["Your key is ready", "Connect a CalDAV or CardDAV server", "Calendars and contacts", "Filters are not available"]);
    expect(files).toEqual(expect.arrayContaining(["AccountForm.tsx", "DavSettings.tsx", "CalendarSettings.tsx", "EncryptionSetup.tsx", "FilterSettings.tsx", "NotifySettings.tsx"]));
    const known = new Set(SEARCH.map((e) => e.card)), shown = new Set(titles.map((t) => t.title));
    expect(titles.filter((t) => !known.has(t.title) && !not.has(t.title))).toEqual([]);
    expect(SEARCH.filter((e) => !shown.has(e.card) || (e.otherwise && !shown.has(e.otherwise)))).toEqual([]);
    // a card whose title the scan can't read would slip through: every card has one it can (or names it with data-card)
    const cardsIn = files.reduce((n, f) => n + (read(f).match(/<section className="card|<(FoldCard|ServerFields) title="/g) ?? []).length, 0);
    const unread = 3; // AccountForm: ServerFields' own card and "Your account" (a new account); DavSettings: a server's, by its name
    expect(titles.length).toBe(cardsIn - unread);
  });
  it("covers every page, and only pages there are", () => {
    const pages = new Set(SEARCH.map((e) => (e.at.kind === "account" ? `account:${e.at.tab}` : e.at.kind)));
    expect([...pages].sort()).toEqual([...SEARCH_PAGES].sort());
  });
  it("finds by title, by other words, by page and by the start of a word; the title counts most", () => {
    expect(cards("quiet")[0]).toBe("Quiet hours");
    expect(cards("do not disturb")[0]).toBe("Quiet hours");
    expect(cards("dark")[0]).toBe("Theme");
    expect(cards("imap")[0]).toBe("Incoming mail (IMAP)");
    expect(cards("vacat")).toContain("Out of office");
    expect(cards("signature")[0]).toBe("Signatures");
    expect(cards("signature")).toContain("Sender addresses");
    expect(cards("E-Mail address")).toContain("Account");
    expect(cards("privacy images")).toEqual(["Privacy"]);
    for (const q of ["quiet imap", "   ", "zzzz", "“”"]) expect(cards(q)).toEqual([]);
  });
  it("leaves out what isn't there: accounts, Nextcloud, a sign-in", () => {
    expect(cards("imap", { accounts: false })).toEqual([]);
    expect(cards("disconnect", { nextcloud: false })).toEqual([]);
    expect(cards("quiet", { signedIn: false })).toEqual([]);
    expect(cards("vip", { accounts: false, nextcloud: false, signedIn: false })).toEqual(["VIPs"]);
  });
  it("says which page each is on", () => {
    expect(placeLabel(searchSettings("quiet")[0]!.at)).toBe("Notifications");
    expect(placeLabel(searchSettings("imap")[0]!.at)).toBe("Account and servers");
    expect(placeLabel(searchSettings("caldav")[0]!.at)).toBe("Calendars and contacts");
  });
});

describe("Teams and Google Meet meetings in the web app (apps/web/src/meetingLink.ts)", async () => {
  const { meetingIn, notesWithout, placeWithout } = await import("../../web/src/meetingLink.ts");
  const RULE = "_".repeat(80), MEET_RULE = `-::~${":~".repeat(40)}::-`;
  const TEAMS_URL = "https://teams.microsoft.com/l/meetup-join/19%3ameeting_ZmFrZS1tZWV0aW5nLWlk%40thread.v2/0?context=%7b%22Tid%22%3a%2200000000-0000-0000-0000-000000000000%22%7d";
  // Outlook's text: links in angle brackets after their words
  const teamsNew = [
    "Agenda: Q1 goals, hiring plan, budget.", "", RULE, "Microsoft Teams meeting", "Join on your computer, mobile app or room device",
    `Click here to join the meeting<${TEAMS_URL}>`, "Meeting ID: 345 678 901 234", "Passcode: aB3cD4",
    "Download Teams<https://www.microsoft.com/microsoft-teams/download-app> | Join on the web<https://www.microsoft.com/microsoft-teams/join-a-meeting>",
    "Or call in (audio only)", "+46 8 123 456 78,,123456789#<tel:+4681234567812345678#>   Sweden, Stockholm",
    "Phone Conference ID: 123 456 789#", "Find a local number<https://dialin.teams.microsoft.com/local> | Reset PIN<https://dialin.teams.microsoft.com/usp/pstnconferencing>",
    "Learn More<https://aka.ms/JoinTeamsMeeting> | Meeting options<https://teams.microsoft.com/meetingOptions/>", RULE,
  ].join("\r\n");
  // the older layout, with the link on a line of its own and no angle brackets
  const teamsOld = [
    "Please read the attached plan first.", RULE, "Join Microsoft Teams Meeting", TEAMS_URL, "+1 555-0100   United States, Seattle (Toll)",
    "Conference ID: 987 654 321#", "Local numbers | Reset PIN | Learn more about Teams | Meeting options", RULE, "", "Thanks!",
  ].join("\n");
  const meet = [
    "Walk through the new onboarding screens.", "", MEET_RULE, "Join with Google Meet: https://meet.google.com/abc-defg-hij",
    "Or dial: (SE) +46 8-123 456 78 PIN: 123 456 789#", "More phone numbers: https://tel.meet/abc-defg-hij?pin=123456789",
    "Learn more about Meet at: https://support.google.com/a/users/answer/9282720", "", "Please do not edit this section.", MEET_RULE,
  ].join("\n");

  it("reads a Teams invitation: the link, its ID and passcode, and the dial-in", () => {
    const m = meetingIn("Microsoft Teams Meeting", teamsNew)!;
    expect(m).toMatchObject({ service: "teams", name: "Microsoft Teams meeting", url: TEAMS_URL, shown: "teams.microsoft.com", meetingId: "345 678 901 234", passcode: "aB3cD4",
      dialIn: { number: "+46 8 123 456 78", label: "Conference ID", code: "123 456 789#" } });
    expect(notesWithout(teamsNew, m)).toBe("Agenda: Q1 goals, hiring plan, budget.");
    expect(placeWithout("Microsoft Teams Meeting", m)).toBe("");
    expect(placeWithout("Room 4; Microsoft Teams Meeting", m)).toBe("Room 4");
    const old = meetingIn("", teamsOld)!;
    expect(old).toMatchObject({ url: TEAMS_URL, dialIn: { number: "+1 555-0100", label: "Conference ID", code: "987 654 321#" } });
    expect(old.meetingId).toBeUndefined();
    expect(notesWithout(teamsOld, old)).toBe("Please read the attached plan first.\n\nThanks!");
    expect(meetingIn("https://teams.live.com/meet/9876543210123?p=AbCdEf", "")).toMatchObject({ url: "https://teams.live.com/meet/9876543210123?p=AbCdEf", shown: "teams.live.com" });
    expect(meetingIn(`Join: ${"https://teams.microsoft.com/meet/34567890123?p=xyz"}.`, "")!.url).toBe("https://teams.microsoft.com/meet/34567890123?p=xyz");
  });

  it("reads a Google Meet invitation", () => {
    const m = meetingIn("", meet)!;
    expect(m).toMatchObject({ service: "meet", name: "Google Meet", url: "https://meet.google.com/abc-defg-hij", shown: "meet.google.com/abc-defg-hij",
      dialIn: { number: "+46 8-123 456 78", label: "PIN", code: "123 456 789#" } });
    expect(notesWithout(meet, m)).toBe("Walk through the new onboarding screens.");
    expect(placeWithout("https://meet.google.com/abc-defg-hij", m)).toBe("");
    expect(placeWithout("Café Lund", m)).toBe("Café Lund");
    expect(meetingIn("https://meet.google.com/abc-defg-hij?authuser=1", "")!.url).toBe("https://meet.google.com/abc-defg-hij");
  });

  it("leaves text in a layout it does not know as it is", () => {
    const m = meetingIn("", teamsNew)!;
    const own = `Bring the numbers.\n${RULE}\nSigned, the board\n${RULE}\nJoin: ${TEAMS_URL}`; // rules, but not around the invitation
    expect(notesWithout(own, meetingIn("", own))).toBe(own);
    expect(notesWithout(`Talk at ${TEAMS_URL}`, m)).toBe(`Talk at ${TEAMS_URL}`); // no rules at all
    expect(notesWithout("Lunch at noon.", null)).toBe("Lunch at noon.");
    expect(meetingIn("Room 4", "Lunch at noon.")).toBeNull();
  });

  it("counts only the services' own links", () => {
    for (const t of [
      "https://teams.microsoft.com.evil.example/l/meetup-join/19%3ameeting_x", "https://evil.example/teams.microsoft.com/l/meetup-join/x",
      "http://teams.microsoft.com/l/meetup-join/19%3ameeting_x", "https://teams.microsoft.com/settings", "https://teams.microsoft.com@evil.example/l/meetup-join/x",
      "https://meet.google.com.evil.example/abc-defg-hij", "https://meet.google.com/abc-defg-hijk", "https://meet.google.com/lookup/abc", "https://evilmeet.google.com/abc-defg-hij",
      "Microsoft Teams Meeting", "Google Meet",
    ]) expect(meetingIn(t, ""), t).toBeNull();
  });
});

describe("HTTP requests to other servers (netguard httpRequest)", async () => {
  const http = await import("node:http");
  const { httpRequest } = await import("../src/netguard.ts");
  // a server that starts its answer and then sends it slowly, like a server building a large address book
  const slow = http.createServer((_req, res) => {
    res.writeHead(207, { "content-type": "application/xml" });
    res.write("<x>");
    const t = setInterval(() => res.write("."), 50);
    res.on("close", () => clearInterval(t));
  });
  // one that hangs up halfway through its answer
  const rude = http.createServer((req, res) => { res.writeHead(200, { "content-length": "100" }); res.write("half"); setTimeout(() => req.socket.destroy(), 20); });
  const listen = (s: import("node:http").Server) => new Promise<number>((ok) => s.listen(0, "127.0.0.1", () => ok((s.address() as any).port)));
  let slowPort = 0, rudePort = 0;
  beforeAll(async () => { slowPort = await listen(slow); rudePort = await listen(rude); return () => { slow.close(); rude.close(); }; });

  it("says the time ran out when the answer takes too long, rather than that the connection closed", async () => {
    const r = await httpRequest(new URL(`http://127.0.0.1:${slowPort}/`), { method: "GET", timeoutMs: 300 });
    expect(r.status).toBe(207);
    await expect(r.text()).rejects.toMatchObject({ code: "TIMEOUT" });
  });

  it("says the connection closed when the server hangs up", async () => {
    const r = await httpRequest(new URL(`http://127.0.0.1:${rudePort}/`), { method: "GET", timeoutMs: 5000 });
    await expect(r.text()).rejects.toThrow(/connection closed/);
  });
});


describe("list previews (src/preview.ts)", async () => {
  const { previewOf, PREVIEW_CHARS } = await import("../src/preview.ts");

  it("keeps the message's own words on one line, without quotes, the quoted message or the signature", () => {
    expect(previewOf("Hi Lina,\n\nThe slides  are attached.\n\nOn Tue, 8 Dec 2026, Bo wrote:\n> old text")).toBe("Hi Lina, The slides are attached.");
    expect(previewOf("> quoted first\nMy answer\n-- \nBo Ek\n070-123")).toBe("My answer");
    expect(previewOf("Short.\n---------- Forwarded message ---------\nFrom: x")).toBe("Short.");
    expect(previewOf("Hej!\n\nDen tis 8 dec. 2026 kl. 10:00 skrev Bo Ek <bo@example.com>:\n> gammalt")).toBe("Hej!");
    expect(previewOf("Ja.\n-----Original Message-----\nFrom: x")).toBe("Ja.");
    expect(previewOf("She wrote this:\nSee you.")).toBe("She wrote this: See you.");
    expect(previewOf("")).toBe("");
  });

  it("is cut at a word's end with an ellipsis", () => {
    const p = previewOf("word ".repeat(100));
    expect([...p].length).toBeLessThanOrEqual(PREVIEW_CHARS);
    expect(p.endsWith("…")).toBe(true);
    expect(previewOf("ö".repeat(300)).length).toBe(PREVIEW_CHARS);
  });
});

describe("the list's Not verified tag (phishing.ts: senderVerdict, isUnverified)", async () => {
  const { senderVerdict: verdict, isUnverified, domainOf } = await import("../src/phishing.ts");
  const senderVerdict = (results: string[], from: string, count = 1) => verdict(results, from, count, { names: ["mx.example.net"], host: "", hostSeen: false });
  const own = { ownFolder: false, checked: true, ownDomains: new Set(["example.test"]) };

  it("confirms a sender by DMARC or an aligned DKIM signature in the receiving server's results", () => {
    expect(senderVerdict(["mx.example.net; dmarc=pass header.from=bank.test"], "a@bank.test")).toEqual({ present: true, confirmed: true });
    expect(senderVerdict(["mx.example.net; dkim=pass header.d=mail.bank.test"], "a@bank.test").confirmed).toBe(true);
    expect(senderVerdict(["mx.example.net; dkim=pass header.d=elsewhere.test"], "a@bank.test")).toEqual({ present: true, confirmed: false });
    expect(senderVerdict([], "a@bank.test")).toEqual({ present: false, confirmed: false });
    // a message naming two senders is never confirmed
    expect(senderVerdict(["mx.example.net; dmarc=pass header.from=bank.test"], "a@bank.test", 2).confirmed).toBe(false);
  });

  it("tags unconfirmed mail only once the server is known to check, never your own folders or unchecked mail from your own domain", () => {
    const failed = senderVerdict(["mx.example.net; dmarc=fail header.from=bank.test"], "a@bank.test");
    const none = senderVerdict([], "a@bank.test");
    expect(isUnverified(failed, "a@bank.test", own)).toBe(true);
    expect(isUnverified(none, "a@bank.test", own)).toBe(true);
    expect(isUnverified(none, "colleague@example.test", own)).toBe(false);
    expect(isUnverified(failed, "colleague@example.test", own)).toBe(true); // results that fail count, own domain or not
    expect(isUnverified(failed, "a@bank.test", { ...own, ownFolder: true })).toBe(false);
    expect(isUnverified(failed, "a@bank.test", { ...own, checked: false })).toBe(false);
    expect(isUnverified(senderVerdict(["mx.example.net; dmarc=pass header.from=bank.test"], "a@bank.test"), "a@bank.test", own)).toBe(false);
    expect(domainOf(" Ann@Mail.Example.TEST. ")).toBe("mail.example.test");
    expect(domainOf("nobody")).toBe("");
  });

  it("reads the results and the references from the header block fetched with each message", async () => {
    const { toRow } = await import("../src/sync.ts");
    const { headerValues } = await import("../src/phishing.ts");
    const block = "From: a@bank.test\r\nReferences: <a@t>\r\n <b@t>\r\nAuthentication-Results: mx.example.net;\r\n dmarc=fail header.from=bank.test (policy <none>)\r\nAuthentication-Results: other; dmarc=pass\r\n";
    expect(headerValues(block, "authentication-results")).toEqual(["mx.example.net; dmarc=fail header.from=bank.test (policy <none>)", "other; dmarc=pass"]);
    const row = toRow({ uid: 1, internalDate: new Date(), flags: new Set(), size: 1, envelope: { subject: "x", from: [{ name: "A", address: "a@bank.test" }] }, headers: Buffer.from(block) });
    expect(row.refs).toEqual(["<a@t>", "<b@t>"]); // (not the angle brackets in the results' comment)
    expect(row.auth_results).toHaveLength(2);
    expect(row.from_count).toBe(1);
  });
});

describe("the message list's columns and date headings (apps/web/src/listColumns.ts)", async () => {
  const {
    COLS, DEFAULT_COLS, DEFAULT_SHOW, MAX_WIDTH, colWidth, dateGroup, moveCol, moveColTo, parseCols, parseShow, resetWidth, setWidth, shownCols, stringifyCols, tableTemplate, toggleCol,
  } = await import("../../web/src/listColumns.ts");

  it("gives the default columns for nothing stored, or something broken", () => {
    for (const raw of [null, "", "nonsense", "[]", "42", "null", '{"order":[]}', '{"order":["to","cc"]}', '{"order":"from"}']) expect(parseCols(raw)).toEqual(DEFAULT_COLS);
    expect(shownCols(parseCols(""))).toEqual(["attach", "from", "subject", "labels", "date", "size"]);
  });

  it("keeps a stored choice: unknown columns go, missing ones come back, Subject cannot be hidden", () => {
    const c = parseCols(JSON.stringify({ order: ["date", "from", "to", "subject", "date"], hidden: ["subject", "size", "bogus"], widths: {} }));
    expect(c.order).toEqual(["attach", "date", "size", "from", "subject", "labels", "account", "folder"]);
    expect(c.order.length).toBe(Object.keys(COLS).length);
    expect(c.hidden).toEqual(["size"]);
    expect(parseCols('{"order":["from","subject"]}').hidden).toEqual(DEFAULT_COLS.hidden);
  });

  it("clamps stored widths; Subject and fixed columns have none", () => {
    const c = parseCols(JSON.stringify({ order: DEFAULT_COLS.order, hidden: [], widths: { from: 5, date: 99999, size: "60", subject: 300, attach: 40, labels: 130.6, nope: 1 } }));
    expect(c.widths).toEqual({ from: COLS.from.min, date: MAX_WIDTH, labels: 131 });
  });

  it("builds the grid template: the star, then each column shown in order; Subject takes the rest", () => {
    expect(tableTemplate(DEFAULT_COLS)).toBe("16px 16px 200px minmax(0, 1fr) 120px 110px 64px");
    let c = setWidth(DEFAULT_COLS, "from", 260);
    c = toggleCol(c, "labels");
    c = toggleCol(c, "account");
    c = moveColTo(c, "date", "from", "before");
    expect(tableTemplate(c)).toBe("16px 16px 110px 260px minmax(0, 1fr) 120px 64px");
    expect(shownCols(c)).toEqual(["attach", "date", "from", "subject", "account", "size"]);
  });

  it("resizes within the column's limits, and double-click goes back to the default", () => {
    const narrow = setWidth(DEFAULT_COLS, "date", 10);
    expect(colWidth(narrow, "date")).toBe(COLS.date.min);
    expect(colWidth(resetWidth(narrow, "date"), "date")).toBe(COLS.date.width);
    expect(colWidth(setWidth(DEFAULT_COLS, "size", 5000), "size")).toBe(MAX_WIDTH);
    expect(parseCols(stringifyCols(narrow))).toEqual(narrow);
  });

  it("hides and reorders", () => {
    expect(toggleCol(DEFAULT_COLS, "subject")).toBe(DEFAULT_COLS);
    expect(toggleCol(DEFAULT_COLS, "size").hidden).toContain("size");
    expect(toggleCol(DEFAULT_COLS, "account").hidden).not.toContain("account");
    expect(moveCol(DEFAULT_COLS, "from", -1).order.slice(0, 2)).toEqual(["from", "attach"]);
    expect(moveCol(DEFAULT_COLS, "attach", -1)).toBe(DEFAULT_COLS);
    expect(moveCol(DEFAULT_COLS, "size", 1)).toBe(DEFAULT_COLS);
    expect(moveColTo(DEFAULT_COLS, "size", "from", "after").order.slice(0, 3)).toEqual(["attach", "from", "size"]);
  });

  it("reads each layout's row fields, a broken value taking its default", () => {
    for (const raw of [null, "", "{", "[]", "7"]) expect(parseShow(raw)).toEqual(DEFAULT_SHOW);
    const s = parseShow(JSON.stringify({ compact: { size: true, labels: "no" }, preview: "x", table: { size: true } }));
    expect(s.compact.size).toBe(true);
    expect(s.compact.labels).toBe(DEFAULT_SHOW.compact.labels);
    expect(s.preview).toEqual(DEFAULT_SHOW.preview);
    expect("table" in s).toBe(false);
  });

  it("puts each date under its heading; weeks start on Monday", () => {
    const now = new Date(2026, 11, 16, 15, 0); // Wednesday 16 December 2026
    const at = (m: number, d: number, h = 9, y = 2026) => new Date(y, m, d, h).toISOString();
    expect(dateGroup(at(11, 16), now)).toEqual({ kind: "today" });
    expect(dateGroup(at(11, 15, 23), now)).toEqual({ kind: "yesterday" });
    expect(dateGroup(at(11, 14, 0), now)).toEqual({ kind: "week" }); // Monday
    expect(dateGroup(at(11, 13, 23), now)).toEqual({ kind: "lastWeek" }); // Sunday
    expect(dateGroup(at(11, 7, 0), now)).toEqual({ kind: "lastWeek" });
    expect(dateGroup(at(11, 6, 23), now)).toEqual({ kind: "month" });
    expect(dateGroup(at(10, 30), now)).toEqual({ kind: "older", year: 2026, month: 10 });
    expect(dateGroup(at(11, 30, 9, 2025), now)).toEqual({ kind: "older", year: 2025, month: 11 });
    expect(dateGroup("not a date", now)).toEqual({ kind: "none" });
  });
});

describe("follow-up reminders, VIPs and the smart folders (followups.ts, vips.ts, unified.ts)", async () => {
  const { messageIdOf, withDate, keyOf } = await import("../src/followups.ts");
  const { vipAddress } = await import("../src/vips.ts");
  const { parseScope } = await import("../src/unified.ts");
  const raw = (head: string, body = "Hello\r\n") => Buffer.from(`${head.replace(/\n/g, "\r\n")}\r\n\r\n${body}`, "latin1");

  it("finds a message's Message-ID, also folded onto a second line, and only in the header", () => {
    expect(messageIdOf(raw("From: a@x.test\nMessage-ID: <abc@x.test>\nSubject: Hi"))).toBe("<abc@x.test>");
    expect(messageIdOf(raw("Message-Id:\n <folded@x.test>\nSubject: Hi"))).toBe("<folded@x.test>");
    expect(messageIdOf(raw("Subject: Hi", "Message-ID: <in-the-body@x.test>\r\n"))).toBe("");
    expect(keyOf(" <ABC@X.test> ")).toBe("<abc@x.test>");
  });

  it("dates a copy anew: replaces the Date header (with its folded lines), or adds one", () => {
    const at = new Date(Date.UTC(2026, 11, 16, 8, 30, 5));
    const out = withDate(raw("From: a@x.test\nDate: Mon, 1 Jun 2026\n 09:00:00 +0200\nSubject: Hi", "Date: in the body stays\r\n"), at).toString("latin1");
    expect(out).toBe("From: a@x.test\r\nDate: Wed, 16 Dec 2026 08:30:05 +0000\r\nSubject: Hi\r\n\r\nDate: in the body stays\r\n");
    expect(withDate(raw("Subject: Hi"), at).toString("latin1").startsWith("Date: Wed, 16 Dec 2026 08:30:05 +0000\r\nSubject: Hi\r\n\r\n")).toBe(true);
    // bytes that are not text pass through unchanged
    const bin = Buffer.concat([Buffer.from("Subject: x\r\n\r\n"), Buffer.from([0xff, 0xfe, 0x00, 0xe5])]);
    expect(withDate(bin, at).subarray(-4)).toEqual(Buffer.from([0xff, 0xfe, 0x00, 0xe5]));
  });

  it("keeps a VIP by address in lower case, and refuses what is not an address", () => {
    expect(vipAddress("  Boss@Example.COM ")).toBe("boss@example.com");
    for (const bad of ["", "boss", "boss@", "@example.com", "Boss <boss@example.com>", "a b@example.com"]) expect(vipAddress(bad)).toBeNull();
  });

  it("knows the lists across accounts", () => {
    expect(parseScope(undefined)).toBe("inbox");
    expect(parseScope("starred")).toBe("starred");
    expect(parseScope("unread")).toBe("unread");
    expect(parseScope("drafts")).toBeNull();
  });
});

describe("follow-up times in the composer (apps/web/src/followUps.ts)", async () => {
  const { followUpDue, FOLLOW_UP_LABELS } = await import("../../web/src/followUps.ts");

  it("counts days from when the message goes, at 08:00; a set time stays as it is", () => {
    const sendAt = new Date(2026, 11, 16, 15, 20);
    expect(followUpDue("1d", sendAt)).toEqual(new Date(2026, 11, 17, 8, 0));
    expect(followUpDue("3d", sendAt)).toEqual(new Date(2026, 11, 19, 8, 0));
    expect(followUpDue("7d", sendAt)).toEqual(new Date(2026, 11, 23, 8, 0));
    expect(followUpDue("2027-01-04T10:00:00.000Z", sendAt).toISOString()).toBe("2027-01-04T10:00:00.000Z");
    expect(Object.values(FOLLOW_UP_LABELS)).toEqual(["Tomorrow", "In 3 days", "Next week"]);
  });
});

describe("the split inbox's kinds of mail (category.ts)", async () => {
  const { classify, isNoReply, offersUnsubscribe, signalsOf } = await import("../src/category.ts");
  const none = { listId: null, listUnsubscribe: null, precedence: null, autoSubmitted: null };
  const with_ = (o: Partial<typeof none>) => ({ ...none, ...o });

  it("a person writing is people", () => {
    expect(classify("anna@example.test", none)).toBe("people");
    // Auto-Submitted: no is a person, as is a header left empty
    expect(classify("anna@example.test", with_({ autoSubmitted: "no" }))).toBe("people");
    expect(classify("anna@example.test", with_({ listId: "  " }))).toBe("people");
    expect(classify("anna@example.test", with_({ precedence: "first-class" }))).toBe("people");
    // a name that only starts like a no-reply word is a person
    expect(classify("notifyme.anna@example.test", none)).toBe("people");
    expect(isNoReply("not an address")).toBe(false);
  });

  it("machines are notifications", () => {
    for (const auto of ["auto-generated", "auto-replied", 'Auto-Notified; owner-email="x@y"']) expect(classify("anna@example.test", with_({ autoSubmitted: auto }))).toBe("notification");
    for (const a of ["noreply@shop.test", "no-reply@github.test", "DoNotReply@bank.test", "do-not-reply@x.test", "notifications@github.test",
      "notification@x.test", "MAILER-DAEMON@mx.test", "postmaster@x.test", "noreply+abc@x.test", "noreply-billing@x.test"]) expect(classify(a, none)).toBe("notification");
    // a notification wins over the list headers it often carries too
    expect(classify("noreply@shop.test", with_({ listUnsubscribe: "<https://x.test/u>" }))).toBe("notification");
  });

  it("lists and bulk mail are newsletters", () => {
    expect(classify("news@shop.test", with_({ listUnsubscribe: "<mailto:u@shop.test>" }))).toBe("newsletter");
    expect(classify("anna@example.test", with_({ listId: "Users <users.list.test>" }))).toBe("newsletter");
    for (const p of ["bulk", "List", " junk "]) expect(classify("news@shop.test", with_({ precedence: p }))).toBe("newsletter");
  });

  it("reads the signals from the header block, and whether there is a way to unsubscribe", () => {
    const s = signalsOf("From: News <news@shop.test>\r\nList-Unsubscribe: <https://shop.test/u?x=1>,\r\n <mailto:u@shop.test>\r\nPrecedence: bulk\r\n\r\n");
    expect(s).toEqual({ listId: null, listUnsubscribe: "<https://shop.test/u?x=1>, <mailto:u@shop.test>", precedence: "bulk", forwardedByRule: false, autoSubmitted: null });
    expect(offersUnsubscribe(s.listUnsubscribe)).toBe(true);
    expect(offersUnsubscribe("<mailto:u@shop.test>")).toBe(true);
    expect(offersUnsubscribe("<javascript:alert(1)>")).toBe(false);
    expect(offersUnsubscribe(null)).toBe(false);
  });
});

describe("the Screener (screener.ts)", async () => {
  const { addRefusal, addressOf, parseTab, removeRefusal, ruleId, tabSql } = await import("../src/screener.ts");
  const { buildScript, configSchema, readConfig } = await import("../src/sieve/script.ts");

  it("keeps decisions by address, in lower case", () => {
    expect(addressOf(" Ann@B.test ")).toBe("ann@b.test");
    for (const bad of ["nobody", "@b.test", "a@", "a@b@c.test", "a b@c.test"]) expect(addressOf(bad)).toBeNull();
    expect(parseTab("screener")).toBe("screener");
    expect(parseTab("all")).toBeNull();
  });

  it("a VIP's mail is always Important, and the other tabs leave it out", () => {
    for (const tab of ["newsletters", "notifications"] as const) expect(tabSql("m", tab, "$2")).toContain("and not (lower(m.from_addr) in (select address from vips where owner = $2))");
    expect(tabSql("m", "important", "$2").startsWith("((lower(m.from_addr) in (select address from vips")).toBe(true);
    // the Screener: from a person, unknown, undecided, not a VIP, its sender confirmed
    const s = tabSql("m", "screener", "$2");
    expect(s).toContain("m.category = 'people' and not m.unverified");
  });

  it("a No is one filter rule, first, testing the sender's address exactly", () => {
    const cfg = configSchema.parse({ rules: [{ id: "r1", name: "Lists", conditions: [{ field: "list-id", op: "contains", value: "dev" }], actions: [{ type: "move", value: "Lists" }] }] });
    expect(addRefusal(cfg, "spam@y.test", "Junk")).toBe(true);
    expect(addRefusal(cfg, "spam@y.test", "Junk")).toBe(false);
    expect(cfg.rules[0]).toMatchObject({ id: ruleId("spam@y.test"), name: "Screener: spam@y.test", conditions: [{ field: "from", op: "address-is", value: "spam@y.test" }] });
    expect(ruleId("spam@y.test")).toBe(ruleId("spam@y.test"));
    expect(ruleId("spam@y.test").length).toBeLessThanOrEqual(40);
    const text = buildScript(cfg, []);
    // the address exactly: "jumbo@y.test" or "spam@y.test.evil" is not the sender said No to
    expect(text).toContain('if address :is :all "from" "spam@y.test" {');
    expect(text).toContain('fileinto :create "Junk";');
    expect(text).not.toContain('header :contains "from" "spam@y.test"');
    const back = readConfig(text)!;
    expect(back).toEqual(configSchema.parse(cfg));
    // a filter of your own that tests the same address is not the Screener's
    back.rules.push({ id: "r2", name: "Bo", enabled: true, match: "all", conditions: [{ field: "from", op: "address-is", value: "spam@y.test" }], actions: [{ type: "star", value: "" }] });
    expect(removeRefusal(back, "spam@y.test")).toBe(true);
    expect(removeRefusal(back, "spam@y.test")).toBe(false);
    expect(back.rules.map((r) => r.id)).toEqual(["r1", "r2"]);
  });
});

describe("plain text in the composer (apps/web/src/plainText.ts)", async () => {
  const { findPlainSignature, fontKey, FONTS, hasFormatting, plainToHtml, quotePlain, replacePlainSignature, toHexColor, writtenPlain } = await import("../../web/src/plainText.ts");

  it("quotes lines one level deeper", () => {
    expect(quotePlain("Hi\n\n> earlier\nBo")).toBe("> Hi\n>\n>> earlier\n> Bo");
  });

  it("turns plain text into paragraphs, line breaks and quotes, escaped", () => {
    expect(plainToHtml("Hi Bo,\nhow are you?\n\nAnna")).toBe("<p>Hi Bo,<br>how are you?</p><p>Anna</p>");
    expect(plainToHtml("Reply\n\nOn Monday, Bo wrote:\n> Hi\n> >> older\n>\n> <b>x</b>")).toBe(
      "<p>Reply</p><p>On Monday, Bo wrote:</p><blockquote><p>Hi</p><blockquote><blockquote><p>older</p></blockquote></blockquote><p>&lt;b&gt;x&lt;/b&gt;</p></blockquote>");
    expect(plainToHtml("")).toBe("<p></p>");
  });

  it("finds the signature after its -- line: the sender's whole, else up to the next blank line", () => {
    const text = "Hi\n\n-- \nAnna Berg\n\nExample Ltd\n\nOn Monday, Bo wrote:\n> Hi";
    const known = findPlainSignature(text, "Anna Berg\n\nExample Ltd");
    expect(known && text.slice(known.start, known.end)).toBe("-- \nAnna Berg\n\nExample Ltd");
    expect(findPlainSignature(text)?.signature).toBe("Anna Berg");
    expect(findPlainSignature("-- \nAnna")?.start).toBe(0);
    expect(findPlainSignature("No signature --\nhere")).toBeNull();
    expect(findPlainSignature("Hi\n> -- \n> Bo")).toBeNull();
  });

  it("swaps, removes or adds the plain signature when the sender changes", () => {
    expect(replacePlainSignature("Hi\n\n-- \nAnna", "Anna", "Bo\nExample", false)).toBe("Hi\n\n-- \nBo\nExample");
    expect(replacePlainSignature("Hi\n\n-- \nAnna\n\nOn Monday, Bo wrote:\n> x", "Anna", "", false)).toBe("Hi\n\nOn Monday, Bo wrote:\n> x");
    expect(replacePlainSignature("\n\nOn Monday, Bo wrote:\n\n> x", "", "Anna", true)).toBe("\n\n-- \nAnna\n\nOn Monday, Bo wrote:\n\n> x");
    expect(replacePlainSignature("Hi", "", "Anna", true)).toBe("Hi\n\n-- \nAnna");
    expect(replacePlainSignature("Hi", "", "Anna", false)).toBe("Hi");
  });

  it("tells what was written apart from the quote, the signature and a forwarded message", () => {
    expect(writtenPlain("See the attached file\n\n-- \nAnna\n\nOn Monday, Bo wrote:\n> the attachment").trim()).toBe("See the attached file");
    expect(writtenPlain("Hi\n> attached\nthere").trim()).toBe("Hi\nthere");
    expect(writtenPlain("FYI\n\n---------- Forwarded message ----------\nattached").trim()).toBe("FYI");
  });

  it("notices formatting that plain text would lose", () => {
    expect(hasFormatting('<p>Hi</p><blockquote><p>x</p></blockquote><div data-signature="true"><p>Anna</p></div>')).toBe(false);
    for (const h of ["<p><strong>Hi</strong></p>", "<ul><li>x</li></ul>", '<p style="text-align: center">x</p>', '<p><a href="https://x.test">x</a></p>', '<div data-signature="html"></div>']) {
      expect(hasFormatting(h), h).toBe(true);
    }
  });

  it("recognises the fonts however the browser writes them back, and colours as #rrggbb", () => {
    const times = FONTS.find((f) => f.label === "Times")!.value;
    expect(fontKey("\"Times New Roman\", Times, serif")).toBe(times);
    expect(fontKey("Georgia,serif")).toBe("Georgia, serif");
    expect(fontKey("Comic Sans MS")).toBe("");
    expect(fontKey(null)).toBe("");
    expect(toHexColor("rgb(192, 57, 43)")).toBe("#c0392b");
    expect(toHexColor("#ABC")).toBe("#aabbcc");
    expect(toHexColor("red")).toBeNull();
  });

  it("the toolbar's fonts, sizes, colours and alignment survive the HTML sanitiser", async () => {
    const { sanitizeEmailHtml } = await import("../src/content.ts");
    for (const f of FONTS.filter((x) => x.value)) {
      const { html } = sanitizeEmailHtml(`<p><span style="font-family: ${f.value}">x</span></p>`);
      expect(html, f.label).toContain("font-family");
    }
    const { html } = sanitizeEmailHtml('<p style="text-align: center"><span style="font-size: 24px">a</span><span style="color: #c0392b">b</span></p><p style="text-align: right">c</p>');
    expect(html).toContain("text-align:center");
    expect(html).toContain("text-align:right");
    expect(html).toContain("font-size:24px");
    expect(html).toContain("color:#c0392b");
  });
});

describe("the composer's encryption hint (apps/web/src/encryptSuggest.ts)", async () => {
  const { canEncryptTo, encryptSuggestion } = await import("../../web/src/encryptSuggest.ts");
  const caps = (sign: { pgp: boolean; smime: boolean }, recipients: { email: string; pgp: boolean; smime: boolean }[]) => ({ from: "me@example.test", sign, recipients });

  it("suggests a kind everyone has a key for, and you have a key of yourself", () => {
    const both = { pgp: true, smime: true };
    expect(encryptSuggestion(caps(both, [{ email: "a@example.test", pgp: true, smime: false }, { email: "b@example.test", pgp: true, smime: true }]))).toBe("pgp");
    expect(encryptSuggestion(caps(both, [{ email: "a@example.test", pgp: true, smime: true }]), "smime")).toBe("smime");
    expect(encryptSuggestion(caps(both, [{ email: "a@example.test", pgp: true, smime: false }, { email: "b@example.test", pgp: false, smime: true }]))).toBeNull();
    // no key of your own: nothing to suggest
    expect(encryptSuggestion(caps({ pgp: false, smime: false }, [{ email: "a@example.test", pgp: true, smime: true }]))).toBeNull();
    expect(encryptSuggestion(caps(both, []))).toBeNull();
    expect(encryptSuggestion(null)).toBeNull();
  });

  it("puts a lock on a recipient only when you could encrypt to them", () => {
    const c = caps({ pgp: true, smime: false }, [{ email: "A@example.test", pgp: true, smime: false }, { email: "b@example.test", pgp: false, smime: true }]);
    expect(canEncryptTo(c, "a@example.test")).toBe(true);
    expect(canEncryptTo(c, "b@example.test")).toBe(false);
    expect(canEncryptTo(c, "c@example.test")).toBe(false);
  });
});

describe("the command palette's matching and order (apps/web/src/fuzzy.ts)", async () => {
  const { fuzzyMatch, rank, remember } = await import("../../web/src/fuzzy.ts");
  const titles = (r: { item: { title: string } }[]) => r.map((x) => x.item.title);
  const item = (title: string, words?: string) => ({ key: title, title, words });

  it("finds the letters typed, in order, anywhere in the name; case and accents do not matter", () => {
    expect(fuzzyMatch("arc", "Archive")).toBeTruthy();
    expect(fuzzyMatch("ARC", "archive")).toBeTruthy();
    expect(fuzzyMatch("mvt", "Move to…")).toBeTruthy();
    expect(fuzzyMatch("ko", "Kö")).toBeTruthy();
    expect(fuzzyMatch("kö", "Ko")).toBeTruthy();
    expect(fuzzyMatch("xyz", "Archive")).toBeNull();
    expect(fuzzyMatch("evihcra", "Archive")).toBeNull(); // order matters
    expect(fuzzyMatch("archives", "Archive")).toBeNull();
  });

  it("needs every word to match, in any order", () => {
    expect(fuzzyMatch("to move", "Move to…")).toBeTruthy();
    expect(fuzzyMatch("move zz", "Move to…")).toBeNull();
    expect(fuzzyMatch("   ", "Archive")).toEqual({ score: 0, indices: [] });
  });

  it("gives the matched letters for highlighting, preferring the starts of words", () => {
    expect(fuzzyMatch("arc", "Archive")!.indices).toEqual([0, 1, 2]);
    expect(fuzzyMatch("ra", "Reply all")!.indices).toEqual([0, 6]);
    expect(fuzzyMatch("gti", "Go to Inbox")!.indices).toEqual([0, 3, 6]);
  });

  it("counts starts of words and letters together more than scattered ones", () => {
    expect(fuzzyMatch("inb", "Inbox")!.score).toBeGreaterThan(fuzzyMatch("inb", "Find in Bin")!.score);
    expect(fuzzyMatch("ma", "Mark as read")!.score).toBeGreaterThan(fuzzyMatch("ma", "Format")!.score);
    expect(fuzzyMatch("sent", "Sent")!.score).toBeGreaterThan(fuzzyMatch("sent", "Sent items of last year")!.score);
  });

  it("ranks the best first, ties in the given order, other words below the title", () => {
    const items = [item("Mark as unread"), item("Mark as read"), item("Archive"), item("Delete", "trash remove"), item("Trash")];
    expect(titles(rank(items, "read"))).toEqual(["Mark as read", "Mark as unread"]);
    expect(titles(rank(items, "trash"))).toEqual(["Trash", "Delete"]);
    expect(titles(rank(items, "zzz"))).toEqual([]);
    expect(titles(rank(items, ""))).toEqual(items.map((i) => i.title));
  });

  it("puts recent choices first, the latest first, but only among what matches", () => {
    const items = [item("Archive"), item("Reply"), item("Forward"), item("Reply all")];
    expect(titles(rank(items, "", ["Forward", "Reply"]))).toEqual(["Forward", "Reply", "Archive", "Reply all"]);
    expect(titles(rank(items, "rep", []))).toEqual(["Reply", "Reply all"]);
    expect(titles(rank(items, "rep", ["Reply all"]))).toEqual(["Reply all", "Reply"]);
    expect(titles(rank(items, "arch", ["Reply all"]))).toEqual(["Archive"]);
    expect(remember(["a", "b", "c"], "b")).toEqual(["b", "a", "c"]);
    expect(remember(["a", "b"], "z", 2)).toEqual(["z", "a"]);
  });

  it("finds a thing by its other words only by the starts of words", () => {
    const items = [item("Write a new message", "new message compose"), item("Delete", "trash remove")];
    expect(titles(rank(items, "acme"))).toEqual([]);
    expect(titles(rank(items, "tras"))).toEqual(["Delete"]);
    expect(titles(rank(items, "comp"))).toEqual(["Write a new message"]);
  });
});

describe("keyboard shortcuts (apps/web/src/shortcuts.ts)", async () => {
  const {
    COMMAND, COMMANDS, CUSTOMIZABLE, RESERVED, allConflicts, comboFromEvent, combosFromEvent, conflictsOf, defaultKeys, effectiveMap, formatShortcut, hintOf, lookup, lookupEvent,
    normalizeCombo, parseCustom, parseShortcut, withHint, worksInFields,
  } = await import("../../web/src/shortcuts.ts");
  const ids = CUSTOMIZABLE.map((d) => d.id);

  it("writes keys one way: modifiers in order, letters lower case, Shift only where it says something", () => {
    expect(normalizeCombo("e")).toBe("e");
    expect(normalizeCombo("I")).toBe("Shift+i");
    expect(normalizeCombo("shift+I")).toBe("Shift+i");
    expect(normalizeCombo("Shift+Ctrl+K")).toBe("Mod+Shift+k");
    expect(normalizeCombo("cmd+k")).toBe("Mod+k");
    expect(normalizeCombo("Shift+#")).toBe("#");
    expect(normalizeCombo("esc")).toBe("Escape");
    expect(normalizeCombo("shift+down")).toBe("Shift+ArrowDown");
    expect(normalizeCombo("Mod++")).toBe("Mod+Plus");
    expect(normalizeCombo("f5")).toBe("F5");
    expect(normalizeCombo("Ctrl+Cmd+a")).toBe("Mod+Ctrl+a");
    expect(normalizeCombo("Ctrl+a")).toBe("Mod+a");
    expect(normalizeCombo("Hyper+k")).toBeNull();
    expect(normalizeCombo("Mod+")).toBeNull();
    expect(normalizeCombo("Banana")).toBeNull();
  });

  it("takes sequences of up to three keys and refuses what is not a key", () => {
    expect(parseShortcut("g  i")).toBe("g i");
    expect(parseShortcut("g Shift+I")).toBe("g Shift+i");
    expect(parseShortcut("g nope")).toBeNull();
    expect(parseShortcut("")).toBeNull();
    expect(parseShortcut("a b c d")).toBeNull();
  });

  it("reads a key press as the key it is written as, on a Mac and elsewhere", () => {
    expect(comboFromEvent({ key: "e" })).toBe("e");
    expect(comboFromEvent({ key: "I", shiftKey: true })).toBe("Shift+i");
    expect(comboFromEvent({ key: "#", shiftKey: true })).toBe("#");
    expect(comboFromEvent({ key: "?", shiftKey: true })).toBe("?");
    expect(comboFromEvent({ key: "k", metaKey: true }, true)).toBe("Mod+k");
    expect(comboFromEvent({ key: "k", ctrlKey: true }, false)).toBe("Mod+k");
    expect(comboFromEvent({ key: "K", ctrlKey: true, shiftKey: true }, false)).toBe("Mod+Shift+k");
    expect(comboFromEvent({ key: "k", ctrlKey: true }, true)).toBeNull(); // a Mac's Ctrl K is the text field's
    expect(comboFromEvent({ key: "a", metaKey: true, ctrlKey: true }, true)).toBe("Mod+Ctrl+a");
    expect(comboFromEvent({ key: "ArrowDown", shiftKey: true })).toBe("Shift+ArrowDown");
    expect(comboFromEvent({ key: " " })).toBe("Space");
    expect(comboFromEvent({ key: "Shift", shiftKey: true })).toBeNull();
    expect(comboFromEvent({ key: "Dead" })).toBeNull();
    // every default is something a key press can give
    for (const d of COMMANDS) for (const k of [...d.keys, ...(d.mac ?? [])]) expect(parseShortcut(k), `${d.id}: ${k}`).toBe(k);
  });

  it("reads [ and ] typed with Option (Mac) or AltGr (Windows), as on Nordic and German keyboards", () => {
    expect(combosFromEvent({ key: "[", altKey: true }, true)).toEqual(["Alt+[", "["]);
    expect(combosFromEvent({ key: "]", altKey: true, ctrlKey: true }, false)).toEqual(["Mod+Alt+]", "]"]);
    expect(combosFromEvent({ key: "[" }, true)).toEqual(["["]);
    expect(combosFromEvent({ key: "p", altKey: true }, true)).toEqual(["Alt+p"]);
    const map = effectiveMap();
    expect(lookupEvent(map, ids, [], ["Alt+[", "["])).toEqual({ combo: "[", exact: ["prevTab"], prefix: false });
    expect(lookupEvent(effectiveMap({ archive: ["Alt+["] }), ids, [], ["Alt+[", "["])!.combo).toBe("Alt+[");
  });

  it("shows shortcuts as the list of shortcuts writes them", () => {
    expect(formatShortcut("Mod+k", true)).toBe("⌘ K");
    expect(formatShortcut("Mod+k", false)).toBe("Ctrl K");
    expect(formatShortcut("Shift+i", false)).toBe("Shift I");
    expect(formatShortcut("g i", false)).toBe("g then i");
    expect(formatShortcut("Escape", false)).toBe("Esc");
    expect(formatShortcut("Mod+Ctrl+a", true)).toBe("⌃ ⌘ A");
  });

  it("lets only Mod or Alt keys (and function keys) work while typing in a field", () => {
    expect(worksInFields("Mod+k")).toBe(true);
    expect(worksInFields("Alt+p")).toBe(true);
    expect(worksInFields("F2")).toBe(true);
    expect(worksInFields("p")).toBe(false);
    expect(worksInFields("Shift+p")).toBe(false);
    expect(worksInFields("Escape")).toBe(false);
  });

  it("keeps the shortcuts Mail always had, and adds no default the browser keeps for itself", () => {
    const map = effectiveMap({}, false);
    const is = (keys: string, id: string) => expect(lookup(map, ids, keys.split(" ")), keys).toEqual({ exact: [id], prefix: false });
    for (const [k, id] of [["j", "next"], ["k", "prev"], ["Enter", "open"], ["Escape", "close"], ["/", "search"], ["g i", "goInbox"], ["g s", "goSent"], ["g d", "goDrafts"],
      ["g a", "goArchive"], ["g t", "goTrash"], ["g j", "goJunk"], ["[", "prevTab"], ["]", "nextTab"], ["?", "help"], ["c", "compose"], ["r", "reply"], ["a", "replyAll"],
      ["l", "replyList"], ["f", "forward"], ["e", "archive"], ["#", "delete"], ["Delete", "delete"], ["Backspace", "delete"], ["!", "spam"], ["Shift+i", "read"], ["u", "unread"],
      ["s", "star"], ["b", "snooze"], ["m", "mute"], ["v", "move"], ["x", "select"], ["Shift+ArrowDown", "extendDown"], ["Mod+a", "selectAll"], ["z", "undo"]]) is(k!, id!);
    // and the new ones
    for (const [k, id] of [["Mod+k", "palette"], ["Mod+o", "openWindow"], ["Mod+/", "help"], ["Mod+Shift+f", "forward"], ["Mod+Backspace", "delete"], ["Shift+u", "unread"],
      ["Mod+Shift+u", "toggleRead"], ["Mod+Shift+l", "star"], ["Shift+l", "replyList"], ["Mod+z", "undo"]]) is(k!, id!);
    expect(lookup(effectiveMap({}, true), ids, ["Mod+Ctrl+a"]).exact).toEqual(["archive"]);
    expect(lookup(map, ids, ["Mod+Ctrl+a"]).exact).toEqual([]);
    for (const mac of [true, false]) for (const d of COMMANDS) for (const k of defaultKeys(d, mac)) expect(RESERVED[k], `${d.id}: ${k}`).toBeUndefined();
  });

  it("has defaults that do not clash, on a Mac or elsewhere", () => {
    expect(allConflicts(effectiveMap({}, true))).toEqual([]);
    expect(allConflicts(effectiveMap({}, false))).toEqual([]);
    // the composer's ⌘K (a link) is not the palette's: the composer keeps it
    expect(conflictsOf("palette", effectiveMap())).toEqual([]);
    expect(new Set(COMMANDS.map((d) => d.id)).size).toBe(COMMANDS.length);
  });

  it("reads what Settings kept safely: unknown commands, fixed ones and keys that are not keys are dropped", () => {
    expect(parseCustom(JSON.stringify({ archive: ["y", "nope nope nope nope"], send: ["Mod+j"], gone: ["x"], delete: [], star: "s" }))).toEqual({ archive: ["y"], delete: [] });
    expect(parseCustom("not json")).toEqual({});
    expect(parseCustom("[1]")).toEqual({});
    expect(parseCustom("")).toEqual({});
    const map = effectiveMap({ archive: ["y"], delete: [] }, false);
    expect(map.archive).toEqual(["y"]);
    expect(map.delete).toEqual([]);
    expect(map.reply).toEqual(["r"]);
    expect(effectiveMap({ send: ["Mod+j"] }).send).toEqual(["Mod+Enter"]); // the composer's keys stay
    expect(effectiveMap({}, true).archive).toEqual(["e", "Mod+Ctrl+a"]);
    expect(defaultKeys(COMMAND.get("archive")!, false)).toEqual(["e"]);
  });

  it("finds clashes: the same keys, one sequence starting another, keys the browser keeps", () => {
    const same = conflictsOf("archive", effectiveMap({ archive: ["r"] }));
    expect(same.map((c) => [c.other, c.reason])).toEqual([["reply", "same"]]);
    const prefix = conflictsOf("archive", effectiveMap({ archive: ["g"] }));
    expect(prefix.length).toBeGreaterThanOrEqual(6);
    expect(prefix.every((c) => c.reason === "prefix" && c.other.startsWith("go"))).toBe(true);
    expect(conflictsOf("archive", effectiveMap({ archive: ["Mod+r"] })).map((c) => c.reason)).toEqual(["reserved"]);
    expect(conflictsOf("archive", effectiveMap({ archive: ["Mod+c"] })).map((c) => c.reason)).toEqual(["reserved"]);
    // a list key does not clash with the composer's own (never pressed in the same place)
    expect(conflictsOf("archive", effectiveMap({ archive: ["Mod+s"] }))).toEqual([]);
    // a pair is reported once
    expect(allConflicts(effectiveMap({ archive: ["r"] })).length).toBe(1);
  });

  it("knows what a key pressed means: a command, or the start of a sequence", () => {
    const map = effectiveMap();
    expect(lookup(map, ids, ["e"])).toEqual({ exact: ["archive"], prefix: false });
    expect(lookup(map, ids, ["g"])).toEqual({ exact: [], prefix: true });
    expect(lookup(map, ids, ["g", "a"])).toEqual({ exact: ["goArchive"], prefix: false });
    expect(lookup(map, ["reply"], ["e"])).toEqual({ exact: [], prefix: false }); // only among what can run here
    const custom = effectiveMap({ archive: ["y"] });
    expect(lookup(custom, ids, ["y"]).exact).toEqual(["archive"]);
    expect(lookup(custom, ids, ["e"]).exact).toEqual([]);
  });

  it("shows the keys as they are now in tooltips", () => {
    expect(hintOf("archive", effectiveMap(), false)).toBe("e");
    expect(hintOf("read", effectiveMap(), false)).toBe("Shift I");
    expect(hintOf("goInbox", effectiveMap(), false)).toBe("g then i");
    const changed = effectiveMap(parseCustom(JSON.stringify({ archive: ["Mod+Shift+a"], reply: [], delete: ["d", "Delete"] })), false);
    expect(hintOf("archive", changed, true)).toBe("⌘ Shift A");
    expect(hintOf("reply", changed, false)).toBe("");
    expect(hintOf("delete", changed, false)).toBe("d");
    expect(withHint("Archive", hintOf("archive", changed, false))).toBe("Archive (Ctrl Shift A)");
    expect(withHint("Reply", "")).toBe("Reply");
  });
});

describe("filter conditions in the Sieve script (src/sieve/script.ts)", async () => {
  const { buildScript, configSchema, readConfig, sizeOf, unsupported } = await import("../src/sieve/script.ts");
  const rule = (conditions: object[], o: object = {}) => configSchema.parse({ rules: [{ id: "r1", name: "Rule", conditions, actions: [{ type: "read" }], ...o }] });

  it("tests any header, the message text, wildcards, presence and sizes both ways", () => {
    const cfg = rule([
      { field: "header", header: "X-Spam-Flag", op: "is", value: "YES" },
      { field: "header", header: "X-Mailer", op: "exists" },
      { field: "subject", op: "matches", value: "[*] ?eport" },
      { field: "body", op: "contains", value: "unsubscribe" },
      { field: "body", op: "not-contains", value: "invoice" },
      { field: "size", op: "under", value: "500K" },
      { field: "size", op: "over", value: "2" },
    ]);
    const s = buildScript(cfg, []);
    expect(s).toContain('require ["body", "imap4flags"];');
    for (const t of ['header :is "X-Spam-Flag" "YES"', 'exists "X-Mailer"', 'header :matches "subject" "[*] ?eport"',
      'body :text :contains "unsubscribe"', 'not body :text :contains "invoice"', "size :under 500K", "size :over 2M"]) expect(s).toContain(t);
  });

  it("tests To and Cc together, as headers or as the address exactly", () => {
    const s = buildScript(rule([{ field: "to-cc", op: "address-is", value: "me@example.org" }, { field: "to-cc", op: "contains", value: "team" }], { match: "any" }), []);
    expect(s).toContain('anyof(address :is :all ["to", "cc"] "me@example.org", header :contains ["to", "cc"] "team")');
  });

  it("starts-with and ends-with take the text literally; the body needs no extension to merely be present", () => {
    const s = buildScript(rule([{ field: "body", op: "starts-with", value: "Hi *" }, { field: "body", op: "exists" }]), []);
    expect(s).toContain('body :text :matches "Hi \\\\**"');
    expect(s).toContain("true");
    expect(buildScript(rule([{ field: "body", op: "exists" }]), [])).not.toContain('"body"');
    expect(buildScript(rule([{ field: "body", op: "contains", value: "x" }], { enabled: false }), [])).not.toContain("require");
  });

  it("copies to folders, marked as the message is, and the message goes on to later rules", () => {
    const conditions = [{ field: "from", op: "contains", value: "x" }];
    const s = buildScript(rule(conditions, { actions: [{ type: "copy", value: "Arkiv/Räkningar" }, { type: "read" }, { type: "copy", value: "Two" }] }), []);
    expect(s).toContain('require ["copy", "fileinto", "imap4flags", "mailbox"];');
    expect(s).toContain('  keep :flags ["\\\\Seen"];\r\n  fileinto :copy :create :flags ["\\\\Seen"] "Arkiv/Räkningar";\r\n  fileinto :copy :create :flags ["\\\\Seen"] "Two";\r\n}');
    const moved = buildScript(rule(conditions, { actions: [{ type: "copy", value: "Two" }, { type: "move", value: "One" }] }), []);
    expect(moved).toContain('  fileinto :create "One";\r\n  fileinto :copy :create "Two";\r\n  stop;');
  });

  it("stays readable for versions that don't know copies, and reads their scripts", () => {
    const conditions = [{ field: "from", op: "contains", value: "x" }];
    const cfg = rule(conditions, { actions: [{ type: "copy", value: "Two" }] });
    const s = buildScript(cfg, []);
    expect(readConfig(s)).toEqual(cfg);
    // the line older versions read: no action they don't know, and still at least one per rule
    const old = JSON.parse(Buffer.from(/^# ncmail:config:([A-Za-z0-9+/=]+)/m.exec(s)![1]!, "base64").toString());
    expect(old.rules[0].actions).toEqual([{ type: "label", value: "" }]);
    expect(configSchema.safeParse(old).success).toBe(true);
    // without copies there is only that line, as before
    const plain = rule(conditions);
    expect(buildScript(plain, [])).not.toContain("config-full");
    expect(readConfig(buildScript(plain, []))).toEqual(plain);
  });

  it("says in plain words what the server's filters can't do", () => {
    const s = buildScript(rule([{ field: "body", op: "contains", value: "x" }], { actions: [{ type: "move", value: "A" }, { type: "forward", value: "a@example.org" }] }), []);
    expect(unsupported(s, [])).toBeNull(); // (the server doesn't list its extensions)
    expect(unsupported(s, ["body", "copy", "fileinto", "mailbox"])).toBeNull();
    expect(unsupported(s, ["vacation"])).toBe("Your mail server's filters can't look at the message text. Your mail server doesn't support filters that forward a copy or copy to a folder. Your mail server doesn't support filters that move messages to folders. Change those settings and save again.");
  });

  it("reads sizes in MB by default, or with K, M and G", () => {
    expect(sizeOf("5")).toBe("5M");
    expect(sizeOf(" 500 k")).toBe("500K");
    expect(sizeOf("2G")).toBe("2G");
    expect(sizeOf("nothing")).toBe("1M");
    expect(sizeOf("0")).toBe("1M");
  });

  it("round-trips the new conditions through the script", () => {
    const cfg = rule([{ field: "header", header: "List-Unsubscribe", op: "exists" }, { field: "body", op: "matches", value: "*order ?*" }, { field: "size", op: "under", value: "10" }]);
    expect(readConfig(buildScript(cfg, []))).toEqual(cfg);
  });

  it("refuses a header name with a space or colon, and a test with no text (but not 'is present')", () => {
    const bad = (c: object) => !configSchema.safeParse({ rules: [{ id: "r", conditions: [c], actions: [{ type: "read" }] }] }).success;
    expect(bad({ field: "header", header: "X-Bad: header", op: "contains", value: "x" })).toBe(true);
    expect(bad({ field: "header", header: "X Bad", op: "contains", value: "x" })).toBe(true);
    expect(bad({ field: "header", op: "contains", value: "x" })).toBe(true);
    expect(bad({ field: "subject", op: "contains", value: "" })).toBe(true);
    expect(bad({ field: "header", header: "X-Mailer", op: "exists" })).toBe(false);
  });

  it("still reads rules saved before these conditions existed", () => {
    const old = { vacation: { enabled: false, subject: "", body: "", days: 7 }, rules: [{ id: "a", name: "Big", enabled: true, match: "all", conditions: [{ field: "size", op: "over", value: "5" }, { field: "from", op: "address-is", value: "x@y.z" }], actions: [{ type: "move", value: "Big" }] }] };
    const script = `# ncmail:config:${Buffer.from(JSON.stringify(old)).toString("base64")}\r\n`;
    expect(readConfig(script)?.rules[0]?.conditions).toEqual(old.rules[0]!.conditions);
  });
});

describe("making a filter from a message (apps/web/src/filterDraft.ts, src/sieve/hints.ts)", async () => {
  const { bareSubject, draftOf, firstPicks, picksOf } = await import("../../web/src/filterDraft.ts");
  const { cameTo, headerValues, listIdOf } = await import("../src/sieve/hints.ts");
  const { configSchema } = await import("../src/sieve/script.ts");
  const hints = { accountId: "7", from: "news@lists.example.org", fromName: "The News", to: "me@example.org", subject: "Re: Fwd: Weekly digest", listId: "weekly.lists.example.org" };

  it("offers the sender, the address it came to, the list and the subject", () => {
    expect(picksOf(hints).map((p) => [p.key, p.field, p.op, p.value])).toEqual([
      ["from", "from", "address-is", "news@lists.example.org"],
      ["to", "to-cc", "address-is", "me@example.org"],
      ["list", "list-id", "contains", "weekly.lists.example.org"],
      ["subject", "subject", "contains", "Weekly digest"],
    ]);
    expect(picksOf({ ...hints, to: null, listId: null, subject: "" }).map((p) => p.key)).toEqual(["from"]);
  });

  it("ticks the list for list mail, the sender otherwise", () => {
    expect(firstPicks(hints)).toEqual(["list"]);
    expect(firstPicks({ ...hints, listId: null })).toEqual(["from"]);
    expect(firstPicks({ ...hints, from: "", listId: null })).toEqual([]);
  });

  it("makes the rule the filter editor opens with, named after the list or the sender, and valid for the server", () => {
    const d = draftOf(hints, ["from", "subject"], true, 1)!;
    expect(d).toEqual({ n: 1, name: "The News", match: "any", conditions: [
      { field: "from", op: "address-is", value: "news@lists.example.org" }, { field: "subject", op: "contains", value: "Weekly digest" }] });
    expect(draftOf(hints, ["list"], true, 2)).toMatchObject({ name: "List weekly.lists.example.org", match: "all" });
    expect(draftOf(hints, ["subject"], false, 3)?.name).toBe("Weekly digest");
    expect(draftOf(hints, [], false)).toBeNull();
    expect(configSchema.safeParse({ rules: [{ id: "x", name: d.name, match: d.match, conditions: d.conditions, actions: [{ type: "read" }] }] }).success).toBe(true);
  });

  it("strips reply and forward prefixes from the subject", () => {
    expect(bareSubject("RE: AW: Sv: Lunch")).toBe("Lunch");
    expect(bareSubject("Fw:  Plans ")).toBe("Plans");
    expect(bareSubject("Research")).toBe("Research");
  });

  it("reads the list's id and the address the message came to", () => {
    expect(listIdOf("Rust users <rust-users.lists.example.org>")).toBe("rust-users.lists.example.org");
    expect(listIdOf("plain.example.org")).toBe("plain.example.org");
    expect(listIdOf("")).toBeNull();
    expect(headerValues("List-Id: Team\r\n <team.example.org>\r\nX-Other: 1\r\n").get("list-id")).toBe("Team <team.example.org>");
    const me = ["Me@Example.org"];
    expect(cameTo([{ address: "all@example.org" }], [{ address: "me@example.org" }], me)).toBe("me@example.org");
    expect(cameTo([{ address: "all@example.org" }], [], me)).toBe("all@example.org");
    expect(cameTo(null, null, me)).toBeNull();
  });
});

describe("new-mail notification rules", async () => {
  const { announces, isQuiet, clockIn, quietAt, quietOf, minutes, DEFAULT_QUIET } = await import("../src/notifyRules.ts");
  const SUN = 0, MON = 1, FRI = 5, SAT = 6;
  const at = (h: number, m = 0) => h * 60 + m;
  const q = (o: Partial<typeof DEFAULT_QUIET>) => ({ ...DEFAULT_QUIET, on: true, ...o });

  it("reads times as HH:MM", () => {
    expect(minutes("07:30")).toBe(450);
    expect(minutes("7:05")).toBe(425);
    expect(minutes("24:00")).toBeNull();
    expect(minutes("12:60")).toBeNull();
    expect(minutes("noon")).toBeNull();
  });

  it("is never quiet while switched off", () => {
    expect(isQuiet({ ...DEFAULT_QUIET, on: false, allDay: [0, 1, 2, 3, 4, 5, 6] }, MON, at(3))).toBe(false);
  });

  it("keeps the hours of an evening that runs past midnight with the day they start on", () => {
    const fridays = q({ from: "22:00", to: "07:00", days: [FRI], allDay: [] });
    expect(isQuiet(fridays, FRI, at(23))).toBe(true);
    expect(isQuiet(fridays, SAT, at(3))).toBe(true); // the morning after a quiet evening
    expect(isQuiet(fridays, SAT, at(7))).toBe(false); // the hours end at 07:00
    expect(isQuiet(fridays, FRI, at(3))).toBe(false); // Thursday evening was not quiet
    expect(isQuiet(fridays, FRI, at(21, 59))).toBe(false);
    expect(isQuiet(fridays, SAT, at(22))).toBe(false);
  });

  it("handles hours within one day, and the same time at both ends as none", () => {
    const lunch = q({ from: "12:00", to: "13:00", days: [MON], allDay: [] });
    expect(isQuiet(lunch, MON, at(12, 30))).toBe(true);
    expect(isQuiet(lunch, MON, at(13))).toBe(false);
    expect(isQuiet(lunch, SUN, at(12, 30))).toBe(false);
    expect(isQuiet(q({ from: "09:00", to: "09:00", days: [MON], allDay: [] }), MON, at(9))).toBe(false);
  });

  it("is quiet all day on the days chosen, whatever the hours", () => {
    const weekend = q({ from: "22:00", to: "07:00", days: [], allDay: [SAT, SUN] });
    expect(isQuiet(weekend, SAT, at(12))).toBe(true);
    expect(isQuiet(weekend, SUN, at(23, 59))).toBe(true);
    expect(isQuiet(weekend, MON, at(3))).toBe(false); // Sunday evening is not one of the evenings
  });

  it("reads the clock in the rule's own time zone", () => {
    const t = new Date("2026-12-18T22:30:00Z"); // a Friday
    expect(clockIn("UTC", t)).toEqual({ weekday: FRI, minute: at(22, 30) });
    expect(clockIn("Europe/Stockholm", t)).toEqual({ weekday: FRI, minute: at(23, 30) });
    expect(clockIn("Asia/Tokyo", t)).toEqual({ weekday: SAT, minute: at(7, 30) });
    expect(clockIn("Not/AZone", t)).toEqual({ weekday: FRI, minute: at(22, 30) }); // an unknown zone: UTC
    const evenings = q({ from: "23:00", to: "07:00", days: [FRI], allDay: [], timeZone: "Europe/Stockholm" });
    expect(quietAt(evenings, t)).toBe(true);
    expect(quietAt({ ...evenings, timeZone: "UTC" }, t)).toBe(false);
  });

  it("fills in the defaults for stored rules", () => {
    expect(quietOf(null)).toEqual(DEFAULT_QUIET);
    expect(quietOf({ on: true, from: "20:00" })).toEqual({ ...DEFAULT_QUIET, on: true, from: "20:00" });
  });

  const base = { mode: "all" as const, folderOn: true, splitInbox: false, important: false, vip: false, quiet: false, vipsThrough: true };
  it("follows the account's choice: all, only VIPs, none", () => {
    expect(announces(base)).toBe(true);
    expect(announces({ ...base, mode: "none" })).toBe(false);
    expect(announces({ ...base, mode: "none", vip: true })).toBe(false);
    expect(announces({ ...base, mode: "vips" })).toBe(false);
    expect(announces({ ...base, mode: "vips", vip: true })).toBe(true);
  });

  it("only announces folders that notify", () => {
    expect(announces({ ...base, folderOn: false })).toBe(false);
    expect(announces({ ...base, folderOn: false, vip: true })).toBe(false);
  });

  it("with the split inbox, only announces Important mail, and a VIP's always", () => {
    expect(announces({ ...base, splitInbox: true })).toBe(false);
    expect(announces({ ...base, splitInbox: true, important: true })).toBe(true);
    expect(announces({ ...base, splitInbox: true, vip: true })).toBe(true);
  });

  it("holds new mail back in quiet hours, unless it is from a VIP and they still get through", () => {
    expect(announces({ ...base, quiet: true })).toBe(false);
    expect(announces({ ...base, quiet: true, vip: true })).toBe(true);
    expect(announces({ ...base, quiet: true, vip: true, vipsThrough: false })).toBe(false);
    expect(announces({ ...base, quiet: true, important: true })).toBe(false);
  });
});

describe("Autocrypt headers (secure/autocrypt.ts)", async () => {
  const { parseAutocrypt, pickAutocrypt, autocryptValue, autocryptUpdate, autocryptCurrent, STALE_MS } = await import("../src/secure/autocrypt.ts");
  const KEY = Buffer.from("\x98\x33not-really-a-key-but-bytes", "latin1");

  it("builds a folded header and reads it back", () => {
    const v = autocryptValue("Alice@Example.org", true, KEY);
    expect(v.startsWith("addr=alice@example.org; prefer-encrypt=mutual; keydata=")).toBe(true);
    expect(`Autocrypt: ${v}`.split("\r\n").every((l) => l.length <= 78)).toBe(true);
    expect(parseAutocrypt(v.replace(/\r\n/g, ""))).toEqual({ addr: "alice@example.org", preferEncrypt: true, keydata: KEY });
    const long = autocryptValue("a@b.se", false, Buffer.alloc(600, 7));
    expect(long.split("\r\n").length).toBeGreaterThan(5);
    expect(long).not.toContain("prefer-encrypt");
    expect(parseAutocrypt(long)!.keydata).toEqual(Buffer.alloc(600, 7));
  });

  it("refuses invalid headers", () => {
    expect(parseAutocrypt("addr=a@b.se")).toBeNull(); // no keydata
    expect(parseAutocrypt("keydata=AAAA")).toBeNull(); // no addr
    expect(parseAutocrypt("addr=a@b.se; keydata=!!!")).toBeNull(); // not base64
    expect(parseAutocrypt("addr=a@b.se; type=1; keydata=AAAA")).toBeNull(); // an unknown critical attribute
    expect(parseAutocrypt("addr=a@b.se; _venue=x; keydata=AAAA")).not.toBeNull(); // non-critical ones are skipped
    expect(parseAutocrypt("addr=a@b.se; prefer-encrypt=nopreference; keydata=AAAA")!.preferEncrypt).toBe(false);
  });

  it("takes only one header, and only for the sender", () => {
    const a = "addr=a@b.se; keydata=AAAA", b = "addr=a@b.se; keydata=BBBB";
    expect(pickAutocrypt([a], "A@B.se")).not.toBeNull();
    expect(pickAutocrypt([a], "c@b.se")).toBeNull();
    expect(pickAutocrypt([a, b], "a@b.se")).toBeNull();
    expect(pickAutocrypt([a, "garbage"], "a@b.se")).not.toBeNull();
  });

  it("follows Autocrypt's rules for keeping a key", () => {
    const h = { addr: "a@b.se", preferEncrypt: true, keydata: KEY };
    const first = { lastSeen: 100, autocryptTimestamp: 100, preferEncrypt: true };
    expect(autocryptUpdate(null, h, 100)).toEqual({ kind: "key", state: first });
    expect(autocryptUpdate(null, null, 100)).toEqual({ kind: "nothing" });
    expect(autocryptUpdate(first, h, 50)).toEqual({ kind: "nothing" }); // older mail changes nothing
    expect(autocryptUpdate(first, null, 50)).toEqual({ kind: "nothing" });
    expect(autocryptUpdate(first, null, 200)).toEqual({ kind: "seen", at: 200 });
    const seen = { ...first, lastSeen: 200 };
    expect(autocryptUpdate(seen, { ...h, preferEncrypt: false }, 300)).toEqual({ kind: "key", state: { lastSeen: 300, autocryptTimestamp: 300, preferEncrypt: false } });
    expect(autocryptUpdate(seen, h, 150)).toEqual({ kind: "nothing" });
    expect(autocryptCurrent(first)).toBe(true);
    expect(autocryptCurrent({ ...first, lastSeen: 100 + STALE_MS })).toBe(true);
    expect(autocryptCurrent({ ...first, lastSeen: 101 + STALE_MS })).toBe(false);
  });
});

describe("Web Key Directory addresses (secure/wkd.ts)", async () => {
  const { wkdHash, zbase32, wkdUrls, submissionAddressUrls, readSubmissionAddress, reservedDomain, parseWks, confirmationResponse } = await import("../src/secure/wkd.ts");

  it("hashes local parts as the draft's example does", () => {
    // draft-koch-openpgp-webkey-service, section 3.1
    expect(wkdHash("Joe.Doe")).toBe("iy9q119eutrkn8s1mk4r39qejnbu3n5q");
    expect(wkdHash("joe.doe")).toBe("iy9q119eutrkn8s1mk4r39qejnbu3n5q");
    expect(zbase32(new Uint8Array())).toBe("");
    expect(wkdHash("a")).toHaveLength(32);
  });

  it("builds both URLs, and refuses what is not an address", () => {
    const u = wkdUrls("Joe.Doe@Example.ORG")!;
    expect(u.advanced).toBe("https://openpgpkey.example.org/.well-known/openpgpkey/example.org/hu/iy9q119eutrkn8s1mk4r39qejnbu3n5q?l=Joe.Doe");
    expect(u.direct).toBe("https://example.org/.well-known/openpgpkey/hu/iy9q119eutrkn8s1mk4r39qejnbu3n5q?l=Joe.Doe");
    expect(wkdUrls("a+b c@x.se")).toBeNull();
    expect(wkdUrls("a+b@x.se")!.direct.endsWith("?l=a%2Bb")).toBe(true);
    expect(wkdUrls("nobody")).toBeNull();
    expect(wkdUrls("a@localhost")).toBeNull();
    expect(wkdUrls("a@exa_mple.com")).toBeNull();
    expect(wkdUrls("a@evil.com/x?y")).toBeNull();
  });

  it("finds submission addresses", () => {
    expect(submissionAddressUrls("Example.org")[0]).toBe("https://openpgpkey.example.org/.well-known/openpgpkey/example.org/submission-address");
    expect(submissionAddressUrls("example.org")[1]).toBe("https://example.org/.well-known/openpgpkey/submission-address");
    expect(readSubmissionAddress("\n key-submission@Example.org\n")).toBe("key-submission@example.org");
    expect(readSubmissionAddress("<html>")).toBeNull();
    expect(reservedDomain("example.com") && reservedDomain("mail.test") && reservedDomain("sub.example.org")).toBe(true);
    expect(reservedDomain("posteo.de")).toBe(false);
  });

  it("reads a confirmation request and answers it", () => {
    const req = parseWks("type: confirmation-request\nsender: key-submission@example.org\naddress: joe@example.org\nfingerprint: abcd\nnonce: 123\n")!;
    expect(req.type).toBe("confirmation-request");
    expect(req.fingerprint).toBe("ABCD");
    const back = confirmationResponse(req);
    expect(back.startsWith("type: confirmation-response\n")).toBe(true);
    expect(back).toContain("nonce: 123\n");
    expect(back).toContain("address: joe@example.org\n");
    expect(parseWks("hello")).toBeNull();
  });
});

describe("when encrypting is suggested or switched on (apps/web/src/encryptSuggest.ts)", async () => {
  const { encryptSuggestion, autoEncryptNow, lockOf, lockText, unverifiedOf, canEncryptTo } = await import("../../web/src/encryptSuggest.ts");
  const caps = (recipients: any[], extra: any = {}) => ({ from: "me@x.se", sign: { pgp: true, smime: false }, recipients, ...extra });
  const good = { email: "a@x.se", pgp: true, smime: false };
  const fromMail = { email: "b@x.se", pgp: true, smime: false, pgpFrom: "autocrypt", pgpUnverified: true };
  const fromProvider = { email: "c@x.se", pgp: true, smime: false, pgpFrom: "wkd" };

  it("suggests only when everyone has a key nobody needs to vouch for", () => {
    expect(encryptSuggestion(caps([good, fromProvider]))).toBe("pgp");
    expect(encryptSuggestion(caps([good, fromMail]))).toBeNull();
    expect(encryptSuggestion(caps([fromMail]))).toBeNull();
    expect(encryptSuggestion(caps([]))).toBeNull();
    expect(encryptSuggestion(caps([good], { sign: { pgp: false, smime: false } }))).toBeNull();
    // an unverified key can still be used by hand
    expect(canEncryptTo(caps([fromMail]), "B@x.se")).toBe(true);
    expect(unverifiedOf([good, fromMail])).toEqual(["b@x.se"]);
  });

  it("switches encryption on by itself only when asked to, and once", () => {
    expect(autoEncryptNow(caps([good], { autoEncrypt: true }), false, false)).toBe("pgp");
    expect(autoEncryptNow(caps([good], { autoEncrypt: false }), false, false)).toBeNull();
    expect(autoEncryptNow(caps([good], { autoEncrypt: true }), true, false)).toBeNull(); // already encrypting
    expect(autoEncryptNow(caps([good], { autoEncrypt: true }), false, true)).toBeNull(); // switched off again: it sticks
    expect(autoEncryptNow(caps([fromMail], { autoEncrypt: true }), false, false)).toBeNull(); // never for an unverified key
  });

  it("says why a chip's lock looks as it does", () => {
    expect(lockOf(good)).toBe("verified");
    expect(lockOf(fromMail)).toBe("unverified");
    expect(lockOf({ ...fromMail, smime: true })).toBe("verified");
    expect(lockOf({ email: "d@x.se", pgp: false, smime: false, looking: true })).toBe("looking");
    expect(lockOf({ email: "d@x.se", pgp: false, smime: false })).toBe("none");
    expect(lockText(fromProvider)).toContain("key found at their mail provider");
    expect(lockText({ ...fromMail, pgpStale: true })).toContain("may be out of date");
  });
});

describe("names and subjects as they may be shown (shown.ts)", async () => {
  const { shownName, shownSubject } = await import("../src/shown.ts");
  it("drops what turns the text around and control characters, keeps what names need", () => {
    expect(shownName("report\u202efdp.exe")).toBe("reportfdp.exe");
    expect(shownName("a\u2066b\u2069\u200ec\u0000\u0085\td\r\ne")).toBe("abc d  e");
    expect(shownName("می\u200cخواهم 👩\u200d💻")).toBe("می\u200cخواهم 👩\u200d💻"); // joiners stay
    expect(shownSubject("\u202eabc\u200f!\n")).toBe("abc\u200f! ");
  });
  it("applies to every message row", async () => {
    const { toRow } = await import("../src/sync.ts");
    const r = toRow({ uid: 1, internalDate: new Date(), flags: new Set(), size: 1, headers: Buffer.from(""), envelope: { subject: "in\u202evoice", from: [{ name: "An\u202en", address: "a\u200e@b.test" }], to: [{ name: "T\u2067o", address: "t@b.test" }] } });
    expect(r).toMatchObject({ subject: "invoice", from_name: "Ann", from_addr: "a@b.test" });
    expect(JSON.stringify(r)).not.toMatch(/[\u202a-\u202e\u2066-\u2069\u200e]/);
  });
});

describe("where a link in a message goes (apps/web/src/linkCheck.ts, linkUnwrap.ts)", async () => {
  const { analyzeLinks, checkLink } = await import("../../web/src/linkCheck.ts");
  const { unwrapLink } = await import("../../web/src/linkUnwrap.ts");
  const same = (a: unknown, b: unknown, what?: string) => expect(a, what).toEqual(b);
  const matches = (a: string, re: RegExp, what?: string) => expect(a, what).toMatch(re);
  const enc = encodeURIComponent;
  const b64url = (s: string) => Buffer.from(s, "utf8").toString("base64url");
  // sample wrapped links, built here in each service's shape (no real mail)
  const safelinks = (u: string, region = "eur02") => `https://${region}.safelinks.protection.outlook.com/?url=${enc(u)}&data=05%7C02%7Cx%40example.test%7Cabc%7C0&sdata=AbC%2Bd%3D&reserved=0`;
  const ppV2 = (u: string) => `https://urldefense.proofpoint.com/v2/url?u=${enc(u).replace(/%/g, "-").replace(/\//g, "_")}&d=DwMFaQ&c=abc&r=def&m=ghi&s=jkl&e=`;
  const barracuda = (u: string) => `https://linkprotect.cudasvc.com/url?a=${enc(u)}&c=E,1,AbCdEf,&typo=1`;
  const cisco = (u: string) => `https://secure-web.cisco.com/1IhMDvC_ap7q0pHdJYlUMs2eLayIaSowon_3Qb8bMIgAO/${enc(u)}`;
  const fireeye = (u: string) => `https://protect2.fireeye.com/v1/url?k=00bf92e9-5f24adeb-00beb0cd-0cc47aa88f82-a1f32e4f84d91cbe&q=1&e=221919da-9d68-429a-a70e-9d8d836ca107&u=${enc(u)}`;
  const google = (u: string) => `https://www.google.com/url?q=${enc(u)}&sa=D&source=editors&ust=1&usg=AOvVaw0`;

  it("each service's wrapped links are decoded to where they go", () => {
    const to = "https://www.shop.test/kontakt?a=1&b=2";
    for (const [wrapped, service] of [
      [safelinks(to), "Microsoft Defender Safe Links"],
      [safelinks(to, "gcc02").replace("protection.outlook.com", "protection.office365.us"), "Microsoft Defender Safe Links"],
      [ppV2(to), "Proofpoint URL Defense"],
      [`https://urldefense.proofpoint.com/v1/url?u=${enc(to)}&k=abc%3D%0A&r=x&m=y&s=z`, "Proofpoint URL Defense"],
      [barracuda(to), "Barracuda Link Protection"],
      [cisco(to), "Cisco Secure Email"],
      [fireeye(to), "Trellix (FireEye)"],
      [google(to), "Google"],
    ] as const) same(unwrapLink(wrapped), { url: to, via: [service] }, wrapped);
  });

  it("Proofpoint v3: the kept characters go back in place of * and **X runs", () => {
    // "*" takes one kept character, "**A" a run of two, "**B" three
    const v3 = `https://urldefense.com/v3/__https://www.shop.test/s?q=a*b**Ac**Bd__;${b64url("&+=åäö")}!!AbCdEfGh!Ij_kLmNo$`;
    same(unwrapLink(v3), { url: "https://www.shop.test/s?q=a&b+=cåäöd", via: ["Proofpoint URL Defense"] });
    // nothing replaced: no kept characters
    same(unwrapLink("https://urldefense.com/v3/__https://www.shop.test/__;!!AbC!dEf$").url, "https://www.shop.test/");
    // a single slash after the scheme gets its second slash back; percent-escapes are decoded
    same(unwrapLink("https://urldefense.com/v3/__https:/www.shop.test/a%20b__;!!AbC!dEf$").url, "https://www.shop.test/a b");
    // the shape of the urldefense.us test in Palo Alto Cortex XSOAR's FormatURLApiModule
    same(unwrapLink("https://urldefense.us/v3/__https://google.com:443/search?q=a*test&gs=ps__;Kw!-612Flbf0JvQ3kNJkRi5Jg!Ue6tQudNKaShHg93trcdjqDP8se2ySE65jyCIe2K1D_uNjZ1Lnf6YLQERujngZv9UWf66ujQIQ$").url,
      "https://google.com:443/search?q=a+test&gs=ps");
  });

  it("wrappers inside wrappers are decoded up to three layers", () => {
    const to = "https://www.shop.test/";
    same(unwrapLink(safelinks(ppV2(to))), { url: to, via: ["Microsoft Defender Safe Links", "Proofpoint URL Defense"] });
    same(unwrapLink(google(barracuda(cisco(to)))).via, ["Google", "Barracuda Link Protection", "Cisco Secure Email"]);
    same(unwrapLink(google(barracuda(cisco(to)))).url, to);
    // a fourth layer is left as it is: the check then sees the wrapper's own host
    same(new URL(unwrapLink(safelinks(google(barracuda(cisco(to))))).url).hostname, "secure-web.cisco.com");
  });

  it("other addresses at a wrapper's host are ordinary links", () => {
    for (const u of ["https://www.google.com/search?q=shop", "https://linkprotect.cudasvc.com/", "https://secure-web.cisco.com/", "https://urldefense.com/", "https://www.shop.test/url?q=https://evil.test/"])
      same(unwrapLink(u), { url: u, via: [] }, u);
  });

  it("a matching wrapped link has no warning, and its hover shows where it goes", () => {
    for (const wrapped of [ppV2("https://www.shop.test/about"), safelinks("https://shop.test/"), cisco("https://www.shop.test/")]) {
      const v = checkLink(wrapped, "www.shop.test");
      same(v?.reason, undefined, wrapped);
      matches(v?.title ?? "", /^Goes to https:\/\/(www\.)?shop\.test\/.* \(the link passes through /);
    }
    // link text that is itself the wrapped address (Cisco can rewrite the text too)
    const c = cisco("https://www.shop.test/");
    same(checkLink(c, c)?.reason, undefined);
  });

  it("a wrapped link that goes elsewhere names the real destination, not the wrapper", () => {
    for (const wrapped of [ppV2("https://login.evil.test/shop"), safelinks("https://login.evil.test/"), barracuda("https://login.evil.test/"), fireeye("https://login.evil.test/"), google("https://login.evil.test/"),
      `https://urldefense.com/v3/__https://login.evil.test/x__;!!AbC!dEf$`]) {
      const v = checkLink(wrapped, "www.shop.test");
      same(v?.to, "login.evil.test", wrapped);
      same(v?.reason, "The link says shop.test but goes to login.evil.test.");
    }
    // the other checks run on the decoded address too
    matches(checkLink(safelinks("https://10.0.0.5/admin"), "Admin")?.reason ?? "", /numeric address \(10\.0\.0\.5\)/);
    matches(checkLink(ppV2("https://www.shop.test@evil.test/"), "Click")?.reason ?? "", /behind a user name/);
    matches(checkLink(barracuda("https://xn--shp-0na.test/"), "Click")?.reason ?? "", /unusual characters/);
  });

  it("a wrapper hiding something that is not a web address keeps a warning", () => {
    for (const wrapped of [
      safelinks("javascript:alert(1)"), safelinks("file:///etc/passwd"), safelinks("not a url"),
      `https://urldefense.com/v3/__https://www.shop.test/*__;!!AbC!dEf$`, // a "*" with nothing kept for it
      `https://urldefense.com/v3/__https://www.shop.test/**A__;${b64url("&")}!!AbC!dEf$`, // a run longer than what is kept
      `https://urldefense.com/v3/__https://www.shop.test/*__;$$$$!!AbC!dEf$`, // not base64
      "https://urldefense.com/v3/__https://www.shop.test/", // cut short
      "https://urldefense.proofpoint.com/v2/url?d=x", // no address
    ]) {
      const v = checkLink(wrapped, "www.shop.test");
      matches(v?.reason ?? "", /^The link goes through .+, but the address inside it is not a normal web address\.$/, wrapped);
    }
  });

  it("Mimecast and Sophos links get a quiet note instead of a mismatch warning", () => {
    for (const [u, service] of [
      ["https://protect-eu.mimecast.com/s/AbCdEfGhIjKlMn?domain=shop.test", "Mimecast"],
      ["https://protect-au.mimecast.com/s/x", "Mimecast"],
      ["https://url.uk.m.mimecastprotect.com/s/AbCdEf?domain=shop.test", "Mimecast"],
      ["https://eu-central-1.protection.sophos.com?d=shop.test&u=aHR0cHM6Ly93d3cuc2hvcC50ZXN0&i=x&t=y&h=z", "Sophos"],
    ] as const) same(checkLink(u, "www.shop.test"), { opaque: service }, u);
    // a decodable wrapper around an opaque one
    same(checkLink(safelinks("https://protect-eu.mimecast.com/s/AbC"), "www.shop.test"), { opaque: "Mimecast" });
    // the other checks still apply to what can be seen
    matches(checkLink("https://user@protect-eu.mimecast.com/s/AbC", "www.shop.test")?.reason ?? "", /behind a user name/);
    // look-alike hosts are not wrappers
    matches(checkLink("https://protect-eu.mimecast.com.evil.test/s/x", "www.shop.test")?.reason ?? "", /goes to protect-eu\.mimecast\.com\.evil\.test/);
    matches(checkLink("https://evilsafelinks.protection.outlook.com.evil.test/?url=https%3A%2F%2Fwww.shop.test", "www.shop.test")?.reason ?? "", /goes to evilsafelinks/);
  });

  it("plain links are checked as before", () => {
    same(checkLink("https://www.shop.test/", "www.shop.test"), null);
    same(checkLink("https://www.shop.test/", "Read more"), null);
    same(checkLink("mailto:a@shop.test", "a@shop.test"), null);
    same(checkLink("/relative", "x"), null);
    same(checkLink("https://evil.test/", "www.shop.test")?.reason, "The link says shop.test but goes to evil.test.");
    // however many slashes the address is written with, it is checked as the site it opens
    for (const scheme of ["https:", "https:/", "https:\\", "https:///", "HTTPS:/", " https:/", "http:/"]) {
      same(checkLink(`${scheme}evil.test/`, "www.shop.test")?.reason, "The link says shop.test but goes to evil.test.", scheme);
      same(checkLink(`${scheme}www.shop.test/`, "www.shop.test"), null, scheme);
    }
    matches(checkLink("https:/www.shop.test@evil.test/", "Open")?.reason ?? "", /behind a user name/);
    matches(checkLink("https:10.0.0.5/", "Open")?.reason ?? "", /numeric address/);
    matches(checkLink("//evil.test/", "www.shop.test")?.reason ?? "", /goes to evil\.test/);
  });

  /** A small stand-in for the browser's DOMParser: enough for <a href="…">text</a>. */
  class FakeDOMParser {
    parseFromString(html: string) {
      const parts: (string | { href: string | null; text: string; attrs: Record<string, string> })[] = [];
      let last = 0;
      for (const m of html.matchAll(/<a href="([^"]*)">([^<]*)<\/a>/g)) {
        parts.push(html.slice(last, m.index), { href: m[1]!.replace(/&amp;/g, "&"), text: m[2]!, attrs: {} });
        last = m.index! + m[0].length;
      }
      parts.push(html.slice(last));
      const anchors = parts.filter((p) => typeof p !== "string").map((p) => ({
        textContent: p.text,
        getAttribute: (n: string) => (n === "href" ? p.href : p.attrs[n] ?? null),
        setAttribute: (n: string, v: string) => { p.attrs[n] = v; },
        removeAttribute: () => { p.href = null; }, // only ever the href
      }));
      return {
        querySelectorAll: () => anchors,
        body: { get innerHTML() { return parts.map((p) => (typeof p === "string" ? p : `<a${p.href == null ? "" : ` href="${p.href}"`}${Object.entries(p.attrs).map(([k, v]) => ` ${k}="${v}"`).join("")}>${p.text}</a>`)).join(""); } },
      };
    }
  }

  it("the check never goes on the network", () => {
    const g = globalThis as Record<string, unknown>;
    const saved = { fetch: g.fetch, XMLHttpRequest: g.XMLHttpRequest, DOMParser: g.DOMParser };
    let calls = 0;
    g.fetch = () => { calls++; throw new Error("the link check must never fetch"); };
    g.XMLHttpRequest = class { constructor() { calls++; throw new Error("the link check must never use XMLHttpRequest"); } };
    g.DOMParser = FakeDOMParser;
    try {
      const html = [ppV2("https://www.shop.test/"), safelinks("https://login.evil.test/"), "https://protect-eu.mimecast.com/s/AbC", safelinks("javascript:alert(1)"), "https://www.shop.test/"]
        .map((h) => `<p><a href="${h.replace(/&/g, "&amp;")}">www.shop.test</a></p>`).join("");
      const r = analyzeLinks(html);
      same(calls, 0);
      same(r.issues.map((i) => i.to), ["login.evil.test", "javascript:alert(1)"]);
      same(r.notes, [{ service: "Mimecast" }]);
      matches(r.html, /title="Goes to https:\/\/www\.shop\.test\/ \(the link passes through Proofpoint URL Defense\)"/);
      matches(r.html, /data-ncmail-warn="The link says shop\.test but goes to login\.evil\.test\."/);
    } finally { Object.assign(g, saved); }
  });
});

describe("answers with names in them (apps/web/src/bidi.ts)", async () => {
  const { isolated, parseAnswer } = await import("../../web/src/bidi.ts");
  it("shows names, addresses and file names without direction characters, and leaves the mail's text alone", () => {
    const a = { fromName: "A\u202eb", fromAddr: "a\u200e@b.test", subject: "S\u2066x\u200f!", text: "t\u202ex", names: ["n\u202e"], to: [{ name: "T\u202eo", address: "t@b.test" }], attachments: [{ filename: "x\u202egpj.exe" }], name: "F\u202e" };
    const clean = { fromName: "Ab", fromAddr: "a@b.test", subject: "Sx\u200f!", text: "t\u202ex", names: ["n"], to: [{ name: "To", address: "t@b.test" }], attachments: [{ filename: "xgpj.exe" }], name: "F\u202e" };
    expect(parseAnswer(JSON.stringify(a))).toEqual(clean);
    expect(parseAnswer(JSON.stringify(a).replace(/[\u200e-\u2069]/g, (c) => `\\u${c.charCodeAt(0).toString(16)}`))).toEqual(clean);
    expect(isolated("Ann Ärlig")).toBe("Ann Ärlig");
    expect(isolated("דנה")).toBe("\u2068דנה\u2069");
  });
});

describe("a message's own style rules (src/messageStyles.ts)", async () => {
  const { sanitizeEmailHtml } = await import("../src/content.ts");
  const clean = (html: string) => sanitizeEmailHtml(html).html;
  const OUTLOOK = `<html><head><style><!--
@font-face {font-family:"Cambria Math"; panose-1:2 4 5 3 5 4 6 3 2 4;}
p.MsoNormal, li.MsoNormal, div.MsoNormal {margin:0cm; font-size:11.0pt; font-family:"Calibri",sans-serif;}
a:link, span.MsoHyperlink {color:#0563C1;}
@media only screen and (max-width:600px) { p {margin:20px} }
body {margin:40px}
--></style><!--[if gte mso 9]><style>p {margin:30px}</style><![endif]--></head><body><div class=WordSection1>
<p class="MsoNormal">Kind regards<o:p></o:p></p>
<p class=MsoNormal style="color:red">Pat</p>
<p>A paragraph of its own</p></div></body></html>`;

  it("take the blank lines out of Outlook mail", () => {
    const out = clean(OUTLOOK);
    expect(out).toContain('<p style="margin:0cm;font-size:11.0pt;font-family:&quot;Calibri&quot;,sans-serif">Kind regards</p>');
    expect(out).toContain('font-family:&quot;Calibri&quot;,sans-serif;color:red">Pat');
    expect(out).toContain("<p>A paragraph of its own</p>"); // not the rules for small screens, nor those for Outlook alone
    expect(out).not.toContain("MsoNormal");
  });

  it("the more specific rule wins, then the later one, then the element's own style", () => {
    const out = clean('<style>.a{color:blue} p{color:green;margin:1px} p.a{color:red} /* p{color:pink} */</style><p class="b a">x</p><p>y</p><span class="A">z</span><p class="a" style="color:black">w</p>');
    expect(out).toContain('<p style="margin:1px;color:red">x');
    expect(out).toContain('<p style="color:green;margin:1px">y');
    expect(out).toContain('<span style="color:blue">z');
    expect(out).toMatch(/color:black">w/);
  });

  it("are cleaned like any inline style", () => {
    const out = clean('<style>p{position:fixed;top:0;color:expression(alert(1));margin:0} .x{width:\\65xpression(1)} p.b{background:url("https://t.example/x.png")}</style><p class="x">x</p>');
    expect(out).toBe('<p style="margin:0">x</p>');
    expect(sanitizeEmailHtml('<style>p{background:url(https://t.example/x.png)}</style><p>x</p>').hasRemoteImages).toBe(true);
    const local = sanitizeEmailHtml('<style>p{background:url(https://t.example/x.png);margin:0}</style><p>x</p>', { allowRemote: false });
    expect(local).toEqual({ html: '<p style="margin:0">x</p>', hasRemoteImages: false });
    // broken CSS doesn't take the element's own style with it
    expect(clean(`<style>p{color:"red;margin:0}</style><p style="color:blue">x</p>`)).toContain("color:blue");
    expect(clean('<style>p{margin:0}</style><p title="</p><script>alert(1)</script>">x</p>')).toBe('<p style="margin:0">x</p>');
  });

  it("have limits, and a hostile block costs no time", () => {
    const start = Date.now();
    const many = (n: number) => Array.from({ length: n }, (_, i) => `a${"abcdefghij"[i % 10]}:x${i};`).join("");
    expect(clean(`<style>p{${many(20_000)}color:red}</style><p>x</p>`)).toBe("<p>x</p>"); // too many declarations
    expect(clean(`<style>${"p{color:red}".repeat(2001)}</style><p>x</p>`)).toBe("<p>x</p>"); // too many rules
    const long = `<style>p{color:red;font-family:${"x".repeat(50_000)}}</style>${"<p>x</p>".repeat(500)}`;
    expect(clean(long)).toBe("<p>x</p>".repeat(500)); // would grow past the limit
    for (const bad of ["@;".repeat(30_000), "/*".repeat(30_000), "x ".repeat(30_000), "{".repeat(60_000), "@media{".repeat(9000)]) clean(`<style>${bad}</style><p>x</p>`);
    clean("<style>".repeat(50_000)); clean("<!--".repeat(50_000) + "<style"); clean("<style>a</style>".repeat(40_000));
    expect(Date.now() - start).toBeLessThan(5000);
  });
});

describe("where a password may go without encryption (src/netguard.ts)", async () => {
  const { passwordMayGoPlain } = await import("../src/netguard.ts");
  it("only to addresses on this machine or the local network", () => {
    for (const ip of ["127.0.0.1", "127.8.8.8", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.1.1", "100.64.0.1", "100.127.255.255", "::1", "::ffff:10.0.0.1", "fc00::1", "fd12:3456::1", "fe80::1", "fe80::1%en0"])
      expect(passwordMayGoPlain(ip), ip).toBe(true);
    for (const ip of [undefined, "", "8.8.8.8", "172.32.0.1", "172.15.0.1", "192.169.0.1", "100.63.255.255", "100.128.0.1", "11.0.0.1", "0.0.0.0", "2001:db8::1", "::ffff:8.8.8.8", "2002:a00:1::1", "64:ff9b::a00:1", "fec0::1", "::", "mail.example.org"])
      expect(passwordMayGoPlain(ip), String(ip)).toBe(false);
  });
});

describe("finding a domain's mail servers (src/discover.ts)", async () => {
  const d = await import("../src/discover.ts");
  type Srv = import("../src/discover.ts").Srv;
  const config = (imapHost: string, o: { type?: string; login?: string } = {}) => `<?xml version="1.0"?><clientConfig version="1.1"><emailProvider id="x">
    <incomingServer type="imap"><hostname>${imapHost}</hostname><port>993</port><socketType>${o.type ?? "SSL"}</socketType><username>${o.login ?? "%EMAILADDRESS%"}</username></incomingServer>
    <outgoingServer type="smtp"><hostname>smtp.example.com</hostname><port>465</port><socketType>${o.type ?? "SSL"}</socketType></outgoingServer></emailProvider></clientConfig>`;
  const AUTODISCOVER = `<?xml version="1.0" encoding="utf-8"?><Autodiscover xmlns="http://schemas.microsoft.com/exchange/autodiscover/responseschema/2006">
    <Response><User><DisplayName>Kim Akers</DisplayName></User><Account>
    <Protocol><Type>POP3</Type><Server>pop.contoso.com</Server><Port>995</Port><SSL>on</SSL></Protocol>
    <Protocol><Type>IMAP</Type><Server>imap.contoso.com</Server><Port>143</Port><LoginName>kim</LoginName><SSL>on</SSL><Encryption>TLS</Encryption></Protocol>
    <Protocol><Type>IMAP</Type><Server>imap.contoso.com</Server><Port>993</Port><LoginName>kim</LoginName><SSL>on</SSL></Protocol>
    <Protocol><Type>SMTP</Type><Server>10.0.0.1</Server><Port>25</Port><SSL>off</SSL></Protocol>
    <Protocol><Type>SMTP</Type><Server>smtp.contoso.com</Server><Port>587</Port><SSL>on</SSL><Encryption>Auto</Encryption></Protocol>
    </Account></Response></Autodiscover>`;
  /** A network with only what is given; `asked` is everything that was sent. */
  const net = (o: { pages?: Record<string, string>; redirects?: Record<string, string>; srv?: Record<string, Srv[]>; mx?: string; answers?: string[] } = {}) => {
    const asked: { url: string; body?: string }[] = [];
    return { asked,
      fetch: async (url: string, body: string | undefined) => {
        asked.push({ url, ...(body === undefined ? {} : { body }) });
        const key = url.split("?")[0]!;
        return o.redirects?.[key] ? { status: 302, location: o.redirects[key]!, text: "" } : o.pages?.[key] ? { status: 200, location: null, text: o.pages[key]! } : null;
      },
      srv: async (name: string) => o.srv?.[name] ?? [],
      mx: async () => (o.mx ? [{ priority: 20, exchange: "backup.example.net" }, { priority: 10, exchange: o.mx }] : []),
      answers: async (_: string, s: { host: string; port: number }) => !!o.answers?.includes(`${s.host}:${s.port}`),
    };
  };
  const rec = (name: string, port: number, priority = 0, weight = 0): Srv => ({ name, port, priority, weight });

  it("reads an autoconfig file as they really are, and never offers an unencrypted server", () => {
    const quirky = config("IMAP.%EMAILDOMAIN%").replace('type="imap"', "type = 'imap' ").replace("<socketType>SSL", "<sockettype> ssl ").replace("</socketType>", "</SocketType>");
    expect(d.parseAutoconfig(quirky, "example.com")?.imap).toEqual({ host: "imap.%emaildomain%".replace("%emaildomain%", "example.com"), port: 993, security: "tls" });
    expect(d.parseAutoconfig(config("imap.example.com", { type: "plain" }), "example.com")).toBeNull();
    // an element whose name only starts the same is another element
    expect(d.parseAutoconfig(config("a.example.com").replaceAll("incomingServer", "incomingServers"), "example.com")).toBeNull();
    const login = (l: string) => d.parseAutoconfig(config("a.example.com", { login: l }), "example.com")!.username;
    for (const [l, want] of [["%EMAILLOCALPART%", "local"], [" %EMAILLOCALPART% ", "local"], ["user", "local"], ["%EMAILADDRESS%", "email"], ["%EMAILLOCALPART%@other.example", "email"], ["user@example.com", "email"]]) expect(login(l!), l).toBe(want);
    const start = Date.now();
    d.parseAutoconfig("<incomingServer type=".repeat(10_000), "example.com"); d.parseAutoconfig("<incomingServer".repeat(13_000) + ">", "example.com");
    expect(Date.now() - start).toBeLessThan(2000);
  });

  it("reads Microsoft's autodiscover, and asks with the address only", () => {
    expect(d.parseAutodiscover(AUTODISCOVER, "kim@contoso.com")).toEqual({
      imap: { host: "imap.contoso.com", port: 993, security: "tls" }, smtp: { host: "smtp.contoso.com", port: 587, security: "starttls" }, username: "local", name: "Kim Akers" });
    expect(d.parseAutodiscover(AUTODISCOVER.replace("<SSL>on</SSL><Encryption>Auto</Encryption>", "<SSL>off</SSL>"), "kim@contoso.com")).toBeNull();
    expect(d.autodiscoverRequest("kim&co@contoso.com")).toContain("<EMailAddress>kim&amp;co@contoso.com</EMailAddress>");
    expect(d.autodiscoverRedirect("https://mail.contoso.com/a")).toBe("https://mail.contoso.com/a");
    for (const bad of ["http://mail.contoso.com/a", "https://10.0.0.1/a", "https://localhost/a", "https://[::1]/a", "https://u:p@mail.contoso.com/a", "/a", null]) expect(d.autodiscoverRedirect(bad), String(bad)).toBeNull();
  });

  it("tries SRV records by priority, then by weight", () => {
    const records = [rec("c.example.com", 1, 20, 100), rec("a.example.com", 1, 10, 0), rec("b.example.com", 1, 10, 3), rec("d.example.com", 1, 10, 1)];
    const order = (random: (n: number) => number) => d.srvOrder(records, random).map((r) => r.name[0]).join("");
    expect(order(() => 0)).toBe("abdc"); // a draw of 0 takes the weight-0 one
    expect(order((n) => n)).toBe("dbac");
    const first: Record<string, number> = {};
    for (let i = 0; i < 4000; i++) { const n = d.srvOrder([rec("b", 1, 0, 3), rec("d", 1, 0, 1)])[0]!.name; first[n] = (first[n] ?? 0) + 1; }
    expect(first.b! / 4000).toBeGreaterThan(0.68); expect(first.b! / 4000).toBeLessThan(0.82);
    expect(d.pickSrv([rec(".", 0)])).toBe("none");
    expect(d.pickSrv([rec("", 0, 5), rec("IMAP.example.com.", 993, 9)])).toEqual({ name: "imap.example.com", port: 993 });
    expect(d.pickSrv([rec("localhost", 993), rec("10.0.0.1", 993)])).toBeNull();
  });

  it("asks in order: the domain, Thunderbird's list (then the mail provider's entry), DNS, autodiscover, a guess", async () => {
    const list = "https://autoconfig.thunderbird.net/v1.1/";
    const srv = { "_imaps._tcp.example.com": [rec("imap.example.com", 993)], "_submissions._tcp.example.com": [rec("smtp.example.com", 465)] };
    const all = { pages: { "https://example.com/.well-known/autoconfig/mail/config-v1.1.xml": config("own.example.com"), [`${list}example.com`]: config("listed.example.com") }, srv, answers: ["imap.example.com:993", "smtp.example.com:465"] };
    expect(await d.discover("example.com", "kim@example.com", net(all))).toMatchObject({ source: "autoconfig", from: "example.com", imap: { host: "own.example.com" } });
    expect(await d.discover("example.com", "kim@example.com", net({ ...all, pages: { [`${list}example.com`]: config("listed.example.com") } }))).toMatchObject({ source: "ispdb", imap: { host: "listed.example.com" } });
    const hosted = net({ ...all, pages: { [`${list}provider.co.uk`]: config("imap.provider.co.uk") }, mx: "mx1.in.provider.co.uk." });
    expect(await d.discover("example.com", "kim@example.com", hosted)).toMatchObject({ source: "ispdb", from: expect.stringContaining("provider.co.uk, which takes mail for example.com") });
    expect(await d.discover("example.com", "kim@example.com", net({ ...all, pages: {} }))).toMatchObject({ source: "srv", from: "DNS records of example.com" });
    const guess = net({ answers: ["mail.example.com:993", "smtp.example.com:587"] });
    expect(await d.discover("example.com", "kim@example.com", guess)).toMatchObject({ source: "guess", imap: { host: "mail.example.com", port: 993, security: "tls" }, smtp: { host: "smtp.example.com", port: 587, security: "starttls" } });
    expect(await d.discover("example.com", "kim@example.com", net())).toBeNull();
    // the address goes to autodiscover only, over https, and only when a person asks
    expect(guess.asked.filter((a) => JSON.stringify(a).includes("kim")).map((a) => a.url)).toEqual(["https://example.com/autodiscover/autodiscover.xml", "https://autodiscover.example.com/autodiscover/autodiscover.xml"]);
    const admin = net(); await d.discover("example.com", undefined, admin);
    expect(admin.asked.some((a) => a.url.includes("autodiscover"))).toBe(false);
    process.env.NCMAIL_ISPDB = "0";
    try { const off = net({ mx: "mx.provider.example" }); await d.discover("example.com", undefined, off); expect(off.asked.some((a) => a.url.includes("thunderbird"))).toBe(false); }
    finally { delete process.env.NCMAIL_ISPDB; }
  });

  it("marks servers that only an unprotected answer put outside the domain, and respects a domain without mail", async () => {
    const srv = { "_imaps._tcp.example.com": [rec("imap.elsewhere.example", 993)], "_submission._tcp.example.com": [rec("smtp.example.com", 587)] };
    expect(await d.discover("example.com", undefined, net({ srv }))).toMatchObject({ source: "srv-elsewhere", smtp: { security: "starttls" } });
    const none = { "_imaps._tcp.example.com": [rec(".", 0)], "_imap._tcp.example.com": [rec(".", 0)] };
    expect(await d.discover("example.com", undefined, net({ srv: none, answers: ["imap.example.com:993", "smtp.example.com:465"] }))).toBeNull();
    const to = "https://mail.hoster.example/autodiscover/autodiscover.xml", http = "http://autodiscover.contoso.com/autodiscover/autodiscover.xml";
    const away = net({ redirects: { [http]: to }, pages: { [to]: AUTODISCOVER } });
    expect(await d.discover("contoso.com", "kim@contoso.com", away)).toMatchObject({ source: "autodiscover-elsewhere", from: "mail.hoster.example" });
    expect(away.asked.find((a) => a.url === http)).toEqual({ url: http }); // nothing is sent over http
    expect(await d.discover("contoso.com", "kim@contoso.com", net({ pages: { "https://contoso.com/autodiscover/autodiscover.xml": AUTODISCOVER } }))).toMatchObject({ source: "autodiscover", from: "contoso.com" });
    expect(await d.discover("contoso.com", "kim@contoso.com", net({ srv: { "_autodiscover._tcp.contoso.com": [rec("mail.contoso.com", 8443)] }, pages: { "https://mail.contoso.com:8443/autodiscover/autodiscover.xml": AUTODISCOVER } }))).toMatchObject({ source: "autodiscover", from: "mail.contoso.com" });
  });
});

describe("rights on older mail servers (src/acl.ts)", async () => {
  const { legacyRights, modernRights } = await import("../src/acl.ts");
  it("reads and writes the letters of RFC 2086", () => {
    expect(modernRights("lrswipcda")).toBe("lrswipkxtea");
    expect(modernRights("lrd")).toBe("lrtex");
    expect(modernRights("lrkxtecd")).toBe("lrkxtecd"); // a newer server's own summary letters change nothing
    expect(legacyRights("lrswipkxtea")).toBe("lrswipcda");
  });
});

describe("what goes into an outgoing message", async () => {
  const { addressNamedMailbox, parseRecipient, quoteAddressName, recipientText } = await import("../src/recipients.ts");
  const { cleanMessageId, cleanReferences, checkSubject } = await import("../src/send.ts");
  const { emlName, fileType, messagePart, shortFilename } = await import("../src/uploads.ts");
  const { mailtoSubject } = await import("../src/listunsub.ts");
  const { withDate } = await import("../src/followups.ts");

  it("leaves out a name that only repeats the address, and takes one out of its quotes", () => {
    for (const s of ['"anna@example.org" <anna@example.org>', "'anna@example.org' <anna@example.org>", "Anna@Example.org <anna@example.org>"]) {
      expect(parseRecipient(s), s).toEqual({ name: "", address: "anna@example.org" });
    }
    expect(parseRecipient('"other@example.org" <anna@example.org>')).toBeNull();
    expect(parseRecipient('"\\"Doe, Jane\\"" <jane@example.org>')).toEqual({ name: "Doe, Jane", address: "jane@example.org" });
    expect(parseRecipient('"Doe, Jane" <jane@example.org>')).toEqual({ name: "Doe, Jane", address: "jane@example.org" });
  });
  it("reads an address written as the name without quotes, and no other odd form", async () => {
    expect(quoteAddressName("help@x.test <ticket+1@y.test>")).toBe('"help@x.test" <ticket+1@y.test>');
    expect(addressNamedMailbox(" help@x.test  <ticket+1@y.test> ")).toEqual({ name: "help@x.test", address: "ticket+1@y.test" });
    expect(parseRecipient("help@x.test <ticket+1@y.test>")).toBeNull(); // never sent without a look: the name says another address
    for (const s of ["Anna <a@x.test>", "a@x.test", "a@x.test <b@y.test> <c@z.test>", "a@x.test, b@y.test <c@z.test>", "=?utf-8?q?a=40x.test?= <b@y.test>", "a@x.test (c <b@y.test>", "a@x.test <b@y.test", '"a@x.test <b@y.test>'])
      expect(addressNamedMailbox(s), s).toBeNull();
    const { parseSource } = await import("../src/content.ts");
    const replyTo = async (v: string) => (await parseSource(Buffer.from(`From: a@x.test\r\nReply-To: ${v}\r\nSubject: s\r\n\r\nhi`))).cache.headers.replyTo;
    expect(await replyTo("help@x.test\r\n <ticket+1@y.test>")).toEqual([{ name: "help@x.test", address: "ticket+1@y.test" }]);
    expect(await replyTo("Help <help@x.test>, b@y.test")).toEqual([{ name: "Help", address: "help@x.test" }, { name: "", address: "b@y.test" }]);
    expect(await replyTo("nobody")).toEqual([]); // the reply goes to the sender
  });
  it("reads a draft's recipients as ones that can be sent to", () => {
    expect(recipientText({ name: "jane@example.org", address: "jane@example.org" })).toBe("jane@example.org");
    expect(recipientText({ name: '"Doe, Jane"', address: "jane@example.org" })).toBe('"Doe, Jane" <jane@example.org>');
    expect(recipientText({ name: "x <other@example.org>", address: "jane@example.org" })).toBe("jane@example.org"); // never another address in the name
    for (const name of ["jane@example.org", 'Jane "JD" Doe', "a <b", "Doe, Jane\\"]) expect(parseRecipient(recipientText({ name, address: "jane@example.org" }))?.address).toBe("jane@example.org");
  });
  it("keeps the first and the latest 20 clean ids of a long conversation", () => {
    const ids = Array.from({ length: 60 }, (_, i) => `<m${i}@x.test>`);
    expect(cleanReferences(ids)).toEqual([ids[0], ...ids.slice(-20)]);
    expect(cleanReferences(["<a@x>", "b@x", "", "two words", "<c@x>\r\nBcc: y@z", "<d@x> <e@x>"])).toEqual(["<a@x>", "<b@x>", "<d@x>", "<e@x>"]);
    expect(cleanMessageId("<a@x")).toBeNull();
    expect(cleanMessageId(undefined)).toBeNull();
  });
  it("says when a subject is too long", () => {
    expect(() => checkSubject("x".repeat(998))).not.toThrow();
    expect(() => checkSubject("x".repeat(999))).toThrow(/at most 998 characters/);
  });
  it("shortens a long file name but keeps its extension", () => {
    const long = shortFilename(`${"å".repeat(400)}.pdf`);
    expect([...long]).toHaveLength(255);
    expect(long.endsWith("å.pdf")).toBe(true);
    expect(shortFilename("a\r\nb.txt")).toBe("a  b.txt");
    expect(shortFilename("x".repeat(300))).toBe("x".repeat(255));
    expect(emlName(`${"x".repeat(79)} and more`)).toBe(`${"x".repeat(79)}.eml`); // no space before .eml after the cut
  });
  it("takes a file's type only when it is one", () => {
    expect(fileType("Text/Plain; charset=\"utf-8\"; name=x")).toBe("text/plain; charset=utf-8");
    expect(fileType("application/pdf")).toBe("application/pdf");
    for (const bad of [undefined, "", "pdf", "text/", "a/b/c", "text/pl ain", "text/x\r\nBcc: a@b"]) expect(fileType(bad), String(bad)).toBe("application/octet-stream");
  });
  it("attaches a whole message with CRLF line ends, or as a file when mail can't carry it so", () => {
    const ok = messagePart("a.eml", Buffer.from("Subject: x\n\nhello\r\nthere\r"));
    expect([ok.contentType, ok.content.toString()]).toEqual(["message/rfc822", "Subject: x\r\n\r\nhello\r\nthere\r\n"]);
    expect(messagePart("a.eml", Buffer.from(`Subject: x\r\n\r\n${"y".repeat(998)}\r\n`)).contentType).toBe("message/rfc822");
    for (const raw of [`Subject: x\r\n\r\n${"y".repeat(999)}\r\n`, "Subject: x\r\n\r\na\0b"]) {
      const m = messagePart("a", Buffer.from(raw));
      expect([m.contentType, m.filename, m.content.toString()]).toEqual(["application/octet-stream", "a.eml", raw]);
    }
  });
  it("unsubscribes with the subject the list asks for, when it is a plain line", () => {
    expect(mailtoSubject("mailto:a@b.test?subject=remove%20me&body=x")).toBe("remove me");
    expect(mailtoSubject("mailto:a@b.test?body=x&Subject=u-123")).toBe("u-123");
    for (const m of ["mailto:a@b.test", "mailto:a@b.test?subject=", "mailto:a@b.test?subject=a%0D%0ABcc:x@y.test", `mailto:a@b.test?subject=${"x".repeat(201)}`, "mailto:a@b.test?subject=%E0%A4%A"]) expect(mailtoSubject(m), m).toBe("unsubscribe");
  });
  it("dates a message without touching what follows its headers", () => {
    const inner = Buffer.concat([Buffer.from("\r\n\r\n--b\r\nDate: inside\r\n\r\n"), Buffer.from([0, 200, 255, 10, 10])]);
    const d = new Date("2026-05-04T10:00:00Z");
    const out = withDate(Buffer.concat([Buffer.from("Subject: x\r\nDate: Wed, 01 Jan 2020 10:00:00\r\n +0000\r\nTo: a@b.test"), inner]), d);
    expect(out.subarray(-inner.length).equals(inner)).toBe(true);
    expect(out.subarray(0, -inner.length).toString()).toBe("Subject: x\r\nDate: Mon, 04 May 2026 10:00:00 +0000\r\nTo: a@b.test");
  });
});

describe("trying a queued message again", async () => {
  const { nextTry } = await import("../src/outbox.ts");
  const MIN = 60_000;
  it("waits longer each time, then half an hour", () => {
    expect([1, 2, 3, 4, 5, 6, 7].map((n) => nextTry(n, 0, 0)! / MIN)).toEqual([1, 2, 5, 10, 30, 30, 30]);
  });
  it("stops after a day", () => {
    let now = 0, n = 0;
    for (let at; (at = nextTry(n + 1, 0, now)) !== null;) { now = at; n++; }
    expect(n).toBeGreaterThan(47); expect(n).toBeLessThan(53);
    expect(now).toBeLessThanOrEqual(24 * 60 * MIN);
  });
});

describe("shared mailboxes offered as a sender address", async () => {
  const { addressesIn, mailboxAddress, sentFolderIn, sharedMailboxes } = await import("../src/sharedSenders.ts");
  const f = (path: string, kind: "personal" | "other" | "shared", flaggedSent = false) => ({ path, name: path.split("/").pop()!, delimiter: "/", kind, selectable: true, flaggedSent });
  const list = [f("INBOX", "personal"), f("Sent", "personal", true), f("Shared/support/INBOX", "other"), f("Shared/support/Sent Items", "other"), f("Shared/support/Archive/Sent", "other"),
    f("Shared/bo/Team", "other"), f("Shared/eva", "other"), f("Public/sales", "shared"), f("Public/sales/Skickat", "shared"), f("Public/news", "shared")];
  it("are those with an Inbox or a Sent folder", () => {
    expect(sharedMailboxes(list).map((m) => [m.root, m.inbox, m.name])).toEqual([["Public/sales", "Public/sales", "sales"], ["Shared/eva", "Shared/eva", "eva"], ["Shared/support", "Shared/support/INBOX", "support"]]);
  });
  it("keep sent mail in the flagged folder, else one named Sent right under the top", () => {
    expect(sentFolderIn("Shared/support", list)).toBe("Shared/support/Sent Items");
    expect(sentFolderIn("Public/sales", list)).toBe("Public/sales/Skickat");
    expect(sentFolderIn("Shared/support", [...list, f("Shared/support/Sent", "other")])).toBe("Shared/support/Sent");
    expect(sentFolderIn("Shared/support", [...list, f("Shared/support/Out", "other", true)])).toBe("Shared/support/Out");
    expect(sentFolderIn("Shared/bo", list)).toBeNull();
    expect(sentFolderIn("Shared/support", [f("Shared/supporters/Sent", "other")])).toBeNull();
  });
  it("have the address most of their mail went to, or none", () => {
    const own = new Set(["me@example.test"]);
    const m = (delivered: string[], to: string[]) => ({ delivered, to });
    const mail = [m(["support@example.test"], ["list@x.test"]), m(["support@example.test"], ["me@example.test", "bo@x.test"]), m([], ["support@example.test", "me@example.test"]), m([], ["Support@example.test"])];
    expect(mailboxAddress(mail, own)).toBe("support@example.test");
    expect(mailboxAddress(mail.slice(0, 2), own)).toBeNull(); // too little to tell
    expect(mailboxAddress(Array(4).fill(m([], ["me@example.test"])), own)).toBeNull();
    expect(mailboxAddress(Array(4).fill(m([], ["a@x.test", "b@x.test"])), own)).toBeNull();
    expect(mailboxAddress([...Array(3).fill(m([], ["a@x.test"])), ...Array(2).fill(m([], ["b@x.test"]))], own)).toBeNull();
    expect(mailboxAddress(Array(5).fill(m(["x@y"], ["undisclosed-recipients:;"])), own)).toBeNull();
  });
  it("are told by their delivery headers, however they are written", () => {
    expect(addressesIn("Delivered-To: <Support@example.test>\r\nX-Other: no@x.test\r\nTo: \"A, B\" <a@x.test>,\r\n b@x.test\r\n", ["delivered-to", "to"])).toEqual(["support@example.test", "a@x.test", "b@x.test"]);
  });
});

describe("sending, as the web app words and handles it", async () => {
  const { inQuotedName, parseRecipients, recipient, emlName } = await import("../../web/src/api.ts");
  const { sentCopyNote, sentFolderChoices } = await import("../../web/src/sentCopy.ts");
  const { identityOfFolder } = await import("../../web/src/replies.ts");
  const { chipLock } = await import("../../web/src/encryptSuggest.ts");
  const { inOutbox, needsLook, retryLabel } = await import("../../web/src/outbox.ts");

  it("keeps a comma inside a quoted name with its recipient", () => {
    const list = parseRecipients('"Doe, Jane" <jane@example.org>; bo@example.org, "A \\"B\\" C" <c@example.org>');
    expect(list.map((r) => [r.label, r.address, r.valid])).toEqual([["Doe, Jane", "jane@example.org", true], ["bo@example.org", "bo@example.org", true], ['A "B" C', "c@example.org", true]]);
    // a quote nobody closed does not swallow the rest
    expect(parseRecipients('5" pipe <p@example.org>, bo@example.org').map((r) => r.address)).toEqual(["p@example.org", "bo@example.org"]);
    expect([inQuotedName('"Doe,'), inQuotedName('"Doe, Jane"'), inQuotedName('"a \\"b,')]).toEqual([true, false, true]);
  });
  it("writes a person so that it reads back as the same one", () => {
    expect(recipient("jane@example.org", "Jane@example.org")).toBe("Jane@example.org");
    expect(recipient("Jane Doe", "jane@example.org")).toBe("Jane Doe <jane@example.org>");
    for (const name of ["Doe, Jane", 'Jane "JD" Doe', "a; b\\"]) {
      expect(parseRecipients(recipient(name, "jane@example.org")).map((r) => [r.label, r.address])).toEqual([[name, "jane@example.org"]]);
    }
    expect(emlName(`${"x".repeat(79)} and more`)).toBe(`${"x".repeat(79)}.eml`);
  });
  it("says a message went, and where its copy is", () => {
    const e = { type: "sentCopy" as const, accountId: "1", folder: "Shared/info/Sent", saved: false };
    expect(sentCopyNote({ ...e, reason: "rights", saved: true }).message).toBe("Sent. The copy is in your own Sent folder, not in Shared/info/Sent: you may not add mail to that folder.");
    expect(sentCopyNote({ ...e, folder: "Sent", reason: "failed", error: "Over quota.", draftKept: true }).message).toBe("Sent, but the copy could not be saved in Sent. Over quota. Your draft stays in Drafts as a copy.");
    expect(sentCopyNote({ ...e, reason: "missing" }).message).toBe("Sent, but no copy was saved: that folder isn't on the server (Shared/info/Sent).");
    expect(sentCopyNote({ ...e, folder: "", reason: "none" }).message).toBe("Sent, but no copy was saved: this account has no Sent folder.");
  });
  it("offers the folders sent mail can go to", () => {
    const f = (path: string, more: object = {}) => ({ path, delimiter: "/", specialUse: null as string | null, selectable: true, namespace: "personal", ...more });
    const list = [f("INBOX", { specialUse: "\\Inbox" }), f("Sent", { specialUse: "\\Sent" }), f("Work"), f("Shared/info/Sent", { namespace: "other", specialUse: "\\Sent", rights: "lrswi" }), f("Shared/info/Read", { namespace: "other", rights: "lrs" }), f("Top", { selectable: false })];
    expect(sentFolderChoices(list).map((c) => c.value)).toEqual(["", "Shared/info/Sent", "Work"]);
    expect(sentFolderChoices(list, "Gone").at(-1)).toEqual({ value: "Gone", label: "Gone (can't be used now)" });
  });
  it("answers mail in a shared mailbox as that mailbox", () => {
    const ids = [{ id: "me", sentFolder: "" }, { id: "info", sentFolder: "Shared/info/Sent" }, { id: "loose", sentFolder: "Shared/Sent" }];
    const at = (path: string, namespace = "other") => identityOfFolder(ids, { path, delimiter: "/", namespace })?.id;
    expect([at("Shared/info"), at("Shared/info/INBOX"), at("Shared/information"), at("Shared/bo/INBOX"), at("Shared/info/INBOX", "personal")]).toEqual(["info", "info", undefined, undefined, undefined]);
  });
  it("shows an open lock for someone without a key, once encryption is in play", () => {
    const caps = (pgp: boolean) => ({ from: "me@x.test", sign: { pgp, smime: false }, recipients: [] });
    const none = { email: "a@x.test", pgp: false, smime: false }, key = { ...none, pgp: true };
    expect([chipLock(caps(true), none, false), chipLock(caps(false), none, false), chipLock(caps(false), none, true)]).toEqual(["none", null, "none"]);
    expect([chipLock(caps(true), key, false), chipLock(caps(false), key, true)]).toEqual(["verified", null]); // a key you can't use yourself: no lock, not "no key"
  });
  it("shows in the outbox what waits, not what is on its way", () => {
    const o = (more: object) => ({ id: "1", subject: "", to: [], sendAt: new Date().toISOString(), status: "pending", ...more });
    expect([o({}), o({ scheduled: true }), o({ retry: "later" }), o({ status: "failed" }), o({ status: "sending" })].map(inOutbox)).toEqual([false, true, true, true, false]);
    expect([o({ scheduled: true }), o({ retry: "offline" }), o({ status: "failed" })].map(needsLook)).toEqual([false, true, true]);
    expect(retryLabel(o({ retry: "offline" }))).toBe("Waiting for the connection");
    vi.stubGlobal("localStorage", { getItem: () => null }); // (the time format is a preference)
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 11, 1, 23, 58) });
    try {
      expect(retryLabel(o({ retry: "later" }))).toMatch(/^Will try again at /);
      expect(retryLabel(o({ retry: "later", sendAt: new Date(2026, 11, 2, 0, 3).toISOString() }))).toMatch(/^Will try again tomorrow at /);
    } finally { vi.useRealTimers(); vi.unstubAllGlobals(); }
  });
});
