import { createServer } from "node:net";
import { describe, expect, it } from "vitest";
import { fakeSmtp } from "./fakeSmtp.ts";

/** Handing a message to the outgoing server: who was refused, and whether a failure may have delivered it (src/smtp.ts). */
process.env.NCMAIL_PRIVATE_HOSTS = "allow"; // the fake servers are on 127.0.0.1
const { connectFirst, envelopeAddress, offlineOrNot, refused, refusedRecipients, SendError, sendRaw, MAYBE_SENT } = await import("../src/smtp.ts");

const RAW = Buffer.from("From: me@example.test\r\nTo: a@example.org\r\nSubject: Hi\r\n\r\nHello\r\n.a line with a dot\r\n");
const at = (port: number, host = "127.0.0.1") => ({ host, port, security: "none" as const, username: "u", password: "test" });
const failure = async (p: Promise<unknown>) => {
  const e = await p.then(() => { throw new Error("it was sent"); }, (e) => e);
  expect(e).toBeInstanceOf(SendError);
  return e as InstanceType<typeof SendError>;
};

describe("sending one message", () => {
  it("goes to everyone, once per address", async () => {
    const s = await fakeSmtp();
    try {
      await sendRaw(at(s.port), "me@example.test", ['"Doe, Jane" <a@example.org>', "A@example.org", "b@example.org"], RAW);
      expect(s.taken).toEqual([{ from: "me@example.test", to: ["A@example.org", "b@example.org"], raw: RAW.toString() }]);
    } finally { s.close(); }
  });

  for (const pipelining of [true, false]) {
    it(`goes to no one when one recipient is refused (${pipelining ? "with" : "without"} pipelining)`, async () => {
      const s = await fakeSmtp({ pipelining, rcpt: (a) => (a === "gone@example.org" ? "550 5.1.1 User unknown" : undefined) });
      try {
        const e = await failure(sendRaw(at(s.port), "me@example.test", ["a@example.org", "gone@example.org", "b@example.org"], RAW));
        expect(e.failure).toBe("permanent");
        expect(e.message).toBe("The server refused gone@example.org: no such address. Check the address, then send it again.");
        await expect.poll(() => s.dropped).toEqual([""]); // the server asked for the message, and got nothing of it
        expect(s.taken).toEqual([]);
      } finally { s.close(); }
    });
  }

  it("names every refused recipient, and a busy answer may pass", async () => {
    const s = await fakeSmtp({ rcpt: (a) => (a.startsWith("grey") ? "451 4.7.1 Greylisted, try again" : a.startsWith("bad") ? "550 5.7.1 Not allowed" : undefined) });
    try {
      const grey = await failure(sendRaw(at(s.port), "me@example.test", ["a@example.org", "grey@example.org"], RAW));
      expect([grey.failure, grey.message]).toEqual(["temporary", "The outgoing mail server is busy or can't take the message for grey@example.org right now (the server said: 4.7.1 Greylisted, try again)."]);
      const all = await failure(sendRaw(at(s.port), "me@example.test", ["grey@example.org"], RAW)); // everyone refused: the DATA command is too
      expect(all.failure).toBe("temporary");
      const two = await failure(sendRaw(at(s.port), "me@example.test", ["bad1@example.org", "grey@example.org", "bad2@example.org"], RAW));
      expect(two.failure).toBe("permanent");
      expect(two.message).toContain("bad1@example.org");
      expect(two.message).toContain("bad2@example.org");
      expect(two.message).not.toContain("grey@");
      expect(s.taken).toEqual([]);
    } finally { s.close(); }
  });

  it("may have been delivered when the connection breaks after the message, or no answer comes", async () => {
    let how = "hang up";
    const s = await fakeSmtp({ message: () => how });
    try {
      const lost = await failure(sendRaw(at(s.port), "me@example.test", ["a@example.org"], RAW));
      expect(lost.failure).toBe("maybe");
      expect(lost.message).toContain(MAYBE_SENT);
      how = "silent";
      const late = await failure(sendRaw(at(s.port), "me@example.test", ["a@example.org"], RAW, { dataMs: 300 }));
      expect([late.failure, late.message]).toEqual(["maybe", `The outgoing mail server 127.0.0.1 did not confirm the message in time. ${MAYBE_SENT}`]);
      how = "354 more?";
      expect((await failure(sendRaw(at(s.port), "me@example.test", ["a@example.org"], RAW))).failure).toBe("maybe");
    } finally { s.close(); }
  });

  it("was not delivered when the server answers no to the message", async () => {
    let answer = "554 5.7.1 Looks like spam";
    const s = await fakeSmtp({ message: () => answer });
    try {
      const no = await failure(sendRaw(at(s.port), "me@example.test", ["a@example.org"], RAW));
      expect([no.failure, no.message]).toEqual(["permanent", "The outgoing mail server refused the message (the server said: 5.7.1 Looks like spam)."]);
      answer = "452 4.3.1 Out of space";
      expect((await failure(sendRaw(at(s.port), "me@example.test", ["a@example.org"], RAW))).failure).toBe("temporary");
    } finally { s.close(); }
  });

  it("was not delivered when it breaks before the message", async () => {
    const s = await fakeSmtp({ data: () => "hang up" });
    const quiet = await fakeSmtp({ data: () => "silent" });
    const small = await fakeSmtp({ size: 20 });
    try {
      const e = await failure(sendRaw(at(s.port), "me@example.test", ["a@example.org"], RAW));
      expect(e.failure).toBe("temporary");
      expect(e.message).not.toContain(MAYBE_SENT);
      const late = await failure(sendRaw(at(quiet.port), "me@example.test", ["a@example.org"], RAW, { beforeDataMs: 300 }));
      expect([late.failure, late.message]).toEqual(["temporary", "The outgoing mail server 127.0.0.1 did not answer in time."]);
      const big = await failure(sendRaw(at(small.port), "me@example.test", ["a@example.org"], RAW));
      expect([big.failure, big.message]).toEqual(["permanent", "The message is too large for the outgoing mail server. Remove or shrink attachments (or share them as a link), then send it again."]);
    } finally { s.close(); quiet.close(); small.close(); }
  });

  it("says when the server can't be reached", async () => {
    const s = await fakeSmtp();
    s.close();
    const e = await failure(sendRaw(at(s.port), "me@example.test", ["a@example.org"], RAW));
    expect([e.failure, e.message]).toEqual(["temporary", `The outgoing mail server 127.0.0.1 refused the connection on port ${s.port}. Check the port.`]);
    const gone = await failure(sendRaw(at(25, "smtp.no-such-host.invalid"), "me@example.test", ["a@example.org"], RAW));
    expect([gone.failure, gone.message]).toEqual(["offline", 'The outgoing mail server address "smtp.no-such-host.invalid" could not be found.']);
    // the network is there when the incoming server's name can be looked up
    expect((await offlineOrNot(gone, "localhost")).failure).toBe("temporary");
    expect((await offlineOrNot(gone, "imap.no-such-host.invalid")).failure).toBe("offline");
  });
});

describe("connecting", () => {
  it("tries the next address when the first can't be reached", async () => {
    const server = createServer((s) => s.end()).listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    const port = (server.address() as { port: number }).port;
    try {
      const s = await connectFirst([{ address: "::1" }, { address: "127.0.0.1" }], port);
      expect(s.remoteAddress).toBe("127.0.0.1");
      s.destroy();
      await expect(connectFirst([{ address: "::1" }], port)).rejects.toMatchObject({ code: "ECONNREFUSED" });
      await expect(connectFirst([], port)).rejects.toMatchObject({ code: "ENOTFOUND" });
    } finally { server.close(); }
  });
});

describe("a server's answers in plain words", () => {
  it("sign-in, size, sender and unknown addresses", () => {
    expect(refused(535, "5.7.8 Authentication failed").message).toMatch(/^The outgoing mail server did not accept the sign-in\./);
    expect(refused(552, "5.3.4 Message size exceeds fixed limit").message).toMatch(/too large/);
    expect(refused(421, "").message).toBe("The outgoing mail server is busy or can't take the message right now.");
    expect(refused(553, "sorry, relaying denied for ann@y.test").message).toMatch(/^The server refused ann@y\.test \(the server said:/);
    expect(refused(550, "No such user here").message).toMatch(/^The server refused a recipient: no such address/);
    expect(refusedRecipients([{ recipient: "a@x.test", code: 450, said: "busy" }, { recipient: "b@x.test", code: 451, said: "later" }]).failure).toBe("temporary");
  });
  it("addresses go without their names, with the domain in ASCII", () => {
    expect(envelopeAddress('"Doe, Jane" <jane@example.org>')).toBe("jane@example.org");
    expect(envelopeAddress("jane@bücher.example")).toBe("jane@xn--bcher-kva.example");
  });
});
