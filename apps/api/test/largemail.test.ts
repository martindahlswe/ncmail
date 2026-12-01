import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { API_URL, user } from "./env.ts";
import { addAccount, api, buildRaw, imap, messages, resetMailbox, syncFolder, type Acct } from "./helpers.ts";
import { dbQuery } from "./server.ts";
import { SANITIZE_VERSION } from "../src/content.ts";

// the test server's key (server.ts), so the sealed cache can be read and changed here
process.env.SECRET_KEY = Buffer.alloc(32, 7).toString("base64");
const { seal, unseal } = await import("../src/crypto.ts");

const U = user(28);
let acct: Acct;
let inbox: any;
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
const big = randomBytes(3 * 1024 * 1024 + 123);
const twinA = randomBytes(4000), twinB = randomBytes(4000);
const find = async (subject: string) => (await messages(inbox.id)).find((m) => m.subject === subject)!;
const download = async (id: string, idx: number) => { const r = await fetch(`${API_URL}/api/messages/${id}/attachments/${idx}`); return { r, bytes: Buffer.from(await r.arrayBuffer()) }; };
const cached = async (id: string) => {
  const [row] = await dbQuery("ncmail_test", "select sealed from message_bodies where message_id = $1", [id]);
  return row ? JSON.parse(unseal("body", row.sealed, String(id)).toString("utf8")) : undefined;
};
const writeCache = (id: string, body: unknown) => dbQuery("ncmail_test", "update message_bodies set sealed = $2 where message_id = $1", [id, seal("body", JSON.stringify(body), String(id))]);
const dropCache = (id: string) => dbQuery("ncmail_test", "delete from message_bodies where message_id = $1", [id]);

// A Latin-1, quoted-printable text part and HTML with an inline picture, next to a large attachment.
const latin1 = Buffer.concat([Buffer.from([
  "From: Alice <alice@example.org>", `To: ${U}`, "Subject: Large latin1", "MIME-Version: 1.0", "Content-Type: multipart/mixed; boundary=OUT", "",
  "--OUT", "Content-Type: multipart/alternative; boundary=ALT", "",
  "--ALT", "Content-Type: text/plain; charset=iso-8859-1", "Content-Transfer-Encoding: quoted-printable", "", "Gr=FC=DFe aus K=F6ln", "",
  "--ALT", "Content-Type: multipart/related; boundary=REL", "",
  "--REL", "Content-Type: text/html; charset=iso-8859-1", "Content-Transfer-Encoding: quoted-printable", "", "<p>Gr=FC=DFe <img src=3D\"cid:pic1\"></p>", "",
  "--REL", "Content-Type: image/png", "Content-ID: <pic1>", "Content-Transfer-Encoding: base64", "", png.toString("base64"), "--REL--", "--ALT--", "",
  "--OUT", "Content-Type: application/octet-stream; name=\"data.bin\"", "Content-Disposition: attachment; filename=\"data.bin\"", "Content-Transfer-Encoding: base64", "",
  "",
].join("\r\n")), Buffer.from(big.toString("base64").replace(/.{76}/g, "$&\r\n") + "\r\n--OUT--\r\n")]);

beforeAll(async () => {
  await resetMailbox(U);
  const inner = await buildRaw({ subject: "inner", text: "inner text", attachments: [{ filename: "inner.bin", content: big }] }, U);
  const raws = [
    latin1,
    await buildRaw({ subject: "Large with picture", text: "Plain body ü", html: '<p>Hello <b>big</b> ü <img src="cid:logo"><img src="https://tracker.example/p.png"></p><script>x()</script>',
      attachments: [{ filename: "logo.png", content: png, contentType: "image/png", cid: "logo" }, { filename: "big.bin", content: big }, { filename: "notes.txt", content: "small notes\n", contentType: "text/plain" }] }, U),
    await buildRaw({ subject: "Large forward", text: "see attached", attachments: [{ filename: "fwd.eml", content: inner, contentType: "message/rfc822" }, { filename: "after.bin", content: big }] }, U),
    await buildRaw({ subject: "Twins", text: "two files", attachments: [{ filename: "a.bin", content: twinA }, { filename: "b.bin", content: twinB }] }, U),
    await buildRaw({ subject: "Sanitised once", html: '<p onclick="steal()">Hi <i>there</i></p><img src="https://tracker.example/x.png">' }, U),
  ];
  await imap(U, async (c) => { for (const r of raws) await c.append("INBOX", r); });
  acct = await addAccount(U);
  inbox = await acct.folder("INBOX");
  await syncFolder(inbox.id);
});
afterAll(async () => { if (acct) await api(`/accounts/${acct.id}`, { method: "DELETE" }); });

describe("large messages", () => {
  it("opens a large message from its text parts only, with the attachment list from the server's structure", async () => {
    const row = await find("Large with picture");
    expect(row.size).toBeGreaterThan(3 * 1024 * 1024);
    await dropCache(row.id); // the background prefetch skips large mail, but be sure
    const m = await api(`/messages/${row.id}`);
    expect(m.text).toContain("Plain body ü");
    expect(m.html).toContain("<b>big</b> ü");
    expect(m.html).toMatch(/src="data:image\/png;base64,/);
    expect(m.html).not.toMatch(/script|onclick|cid:/i);
    expect(m.hasRemoteImages).toBe(true);
    expect(m.attachments.map((a: any) => [a.filename, a.contentType])).toEqual([["big.bin", "application/octet-stream"], ["notes.txt", "text/plain"]]);
    expect(Object.keys(m.attachments[0]).sort()).toEqual(["contentType", "filename", "idx", "inline", "size"]); // the reader's shape, no part numbers
    expect(Math.abs(m.attachments[0].size - big.length)).toBeLessThan(big.length * 0.01);
    // the big attachment was not downloaded: its size is the server's estimate
    const body = await cached(row.id);
    expect(body.attachments.find((a: any) => a.filename === "big.bin")).toMatchObject({ approx: true, part: "2" });
  });

  it("decodes the charset of text parts it fetched on their own", async () => {
    const row = await find("Large latin1");
    await dropCache(row.id);
    const m = await api(`/messages/${row.id}`);
    expect(m.text).toContain("Grüße aus Köln");
    expect(m.html).toContain("Grüße");
    expect(m.html).toMatch(/src="data:image\/png;base64,/);
    expect(m.attachments).toMatchObject([{ filename: "data.bin" }]);
    expect((await cached(row.id)).attachments.at(-1)).toMatchObject({ approx: true });
  });

  it("downloads one attachment, byte for byte, also when the message was not opened first", async () => {
    const row = await find("Large with picture");
    const m = await api(`/messages/${row.id}`);
    const a = m.attachments.find((x: any) => x.filename === "big.bin");
    const { r, bytes } = await download(row.id, a.idx);
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("application/octet-stream");
    expect(r.headers.get("content-disposition")).toBe(`attachment; filename="big.bin"; filename*=UTF-8''big.bin`);
    expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    expect(bytes.equals(big)).toBe(true);
    const notes = m.attachments.find((x: any) => x.filename === "notes.txt");
    expect((await download(row.id, notes.idx)).bytes.toString()).toBe("small notes\n");

    const other = await find("Large latin1");
    await dropCache(other.id);
    const d = await download(other.id, 1); // idx 0 is the inline picture
    expect(d.bytes.equals(big)).toBe(true);
    expect((await cached(other.id)).attachments[1]).toMatchObject({ approx: true }); // the download made the light body, not a full parse
  });

  it("fetches the part the cached body names, and parses the whole message when the part is not what it said", async () => {
    const row = await find("Twins");
    const m = await api(`/messages/${row.id}`);
    expect((await download(row.id, 0)).bytes.equals(twinA)).toBe(true);
    const body = await cached(row.id);
    const [a, b] = body.attachments;
    expect([a.part, b.part]).toEqual(["2", "3"]);
    // the cache pointing at the other part (same type and size) shows the part fetch is used
    await writeCache(row.id, { ...body, attachments: [{ ...a, part: b.part }, { ...b, part: a.part }] });
    expect((await download(row.id, 0)).bytes.equals(twinB)).toBe(true);
    // a part that does not match the parse (another type, a size that differs, no such part): the full parse answers
    for (const wrong of [{ part: "1" }, { size: a.size + 1 }, { part: "9" }, { part: undefined }]) {
      await writeCache(row.id, { ...body, attachments: [{ ...a, ...wrong }, b] });
      expect((await download(row.id, 0)).bytes.equals(twinA)).toBe(true);
    }
    expect(m.attachments).toHaveLength(2);
    expect((await download(row.id, 7)).r.status).toBe(404);
  });

  it("leaves a message with an attached message to the full download", async () => {
    const row = await find("Large forward");
    await dropCache(row.id);
    const m = await api(`/messages/${row.id}`);
    expect(m.text).toContain("see attached");
    const body = await cached(row.id);
    expect(body.attachments.some((a: any) => a.approx)).toBe(false); // parsed in full
    const after = m.attachments.find((a: any) => a.filename === "after.bin");
    const inner = m.attachments.find((a: any) => a.filename === "inner.bin");
    expect((await download(row.id, after.idx)).bytes.equals(big)).toBe(true);
    expect((await download(row.id, inner.idx)).bytes.equals(big)).toBe(true); // inside the attached message: full parse
  });
});

describe("sanitised HTML in the body cache", () => {
  it("keeps the sanitised HTML sealed with the body and uses it on the next open, until the sanitiser version changes", async () => {
    const row = await find("Sanitised once");
    const first = await api(`/messages/${row.id}`);
    expect(first.html).toContain("<i>there</i>");
    expect(first.html).not.toContain("onclick");
    const [raw] = await dbQuery("ncmail_test", "select sealed from message_bodies where message_id = $1", [row.id]);
    expect(raw.sealed.toString("latin1")).not.toContain("there");
    const body = await cached(row.id);
    expect(body.safe).toEqual({ v: SANITIZE_VERSION, html: first.html, hasRemoteImages: true });

    await writeCache(row.id, { ...body, safe: { ...body.safe, html: "<p>from the cache</p>", hasRemoteImages: false } });
    const second = await api(`/messages/${row.id}`);
    expect(second.html).toBe("<p>from the cache</p>");
    expect(second.hasRemoteImages).toBe(false);

    // an older sanitiser's copy is made again, and stored again
    await writeCache(row.id, { ...body, safe: { v: SANITIZE_VERSION - 1, html: "<p>stale</p>", hasRemoteImages: false } });
    const third = await api(`/messages/${row.id}`);
    expect(third.html).toBe(first.html);
    expect(third.hasRemoteImages).toBe(true);
    expect((await cached(row.id)).safe).toEqual({ v: SANITIZE_VERSION, html: first.html, hasRemoteImages: true });

    // a body cached before this change (no copy at all) gets one
    const { safe: _, ...old } = body;
    await writeCache(row.id, old);
    expect((await api(`/messages/${row.id}`)).html).toBe(first.html);
    expect((await cached(row.id)).safe?.v).toBe(SANITIZE_VERSION);
  });
});
