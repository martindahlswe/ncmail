import { connect, createServer, type Server, type Socket } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { IMAP_HOST, IMAP_PORT, TEST_PASSWORD, user } from "./env.ts";
import { addAccount, api, deliver, messages, syncFolder, waitFor, type Acct } from "./helpers.ts";

/**
 * Mail servers, firewalls and NAT boxes drop IMAP connections that have been quiet for a while, and the app only finds
 * out when it next uses one. A relay to the test server stands in for that: it cuts a connection when the app sends a
 * chosen command on it.
 */
const U = user(22);
let relay: Server;
const sockets: Socket[] = [];
let cutsLeft = 0;
let cutOn = / (SELECT|EXAMINE) /i; // which command gets its connection cut
let acct: Acct;
let inboxId: string;

beforeAll(async () => {
  relay = createServer((app) => {
    const server = connect(IMAP_PORT, IMAP_HOST);
    sockets.push(app, server);
    app.on("error", () => {}); server.on("error", () => {});
    server.pipe(app);
    app.on("data", (chunk) => {
      if (cutsLeft > 0 && cutOn.test(chunk.toString("latin1"))) { cutsLeft--; app.destroy(); server.destroy(); return; }
      server.write(chunk);
    });
    app.on("close", () => server.destroy());
    server.on("close", () => app.destroy());
  });
  await new Promise<void>((r) => relay.listen(0, "127.0.0.1", r));
  const port = (relay.address() as { port: number }).port;
  acct = await addAccount(U, { imap: { host: "127.0.0.1", port, security: "none", username: U, password: TEST_PASSWORD } });
  inboxId = (await acct.folders()).find((f) => f.specialUse === "\\Inbox").id;
});
afterAll(() => { for (const s of sockets) s.destroy(); relay?.close(); });

describe("a connection the mail server dropped", () => {
  it("does not stop a folder from syncing: it is tried again on a fresh connection", async () => {
    await deliver(U, "INBOX", { subject: "Arrived while the connection was dropped" });
    cutOn = / (SELECT|EXAMINE) /i; cutsLeft = 1; // dropped in the middle of a sync
    await syncFolder(inboxId);
    expect(cutsLeft).toBe(0); // the connection really was cut
    expect((await api(`/folders/${inboxId}`)).syncError).toBeNull();
    expect((await messages(inboxId)).map((m) => m.subject)).toContain("Arrived while the connection was dropped");
  });

  it("does not show a connection lost twice as an error, and brings the mail in a moment later", async () => {
    await deliver(U, "INBOX", { subject: "Arrived while the network was down" });
    cutOn = / (SELECT|EXAMINE) /i; cutsLeft = 2; // the sync and its immediate retry on a fresh connection are both cut
    await syncFolder(inboxId).catch(() => {});
    expect((await api(`/folders/${inboxId}`)).syncError).toBeNull(); // not recorded: it is tried again shortly
    // the folder counts as syncing until the retry has run, so waiting for the sync waits for the retry too
    expect((await messages(inboxId)).some((m) => m.subject === "Arrived while the network was down")).toBe(true);
    expect(cutsLeft).toBe(0);
    expect((await api(`/folders/${inboxId}`)).syncError).toBeNull();
  });

  it("does show a connection that keeps being lost, and clears it once the server is back", async () => {
    cutOn = / (SELECT|EXAMINE) /i; cutsLeft = 1000; // every attempt is cut
    await syncFolder(inboxId).catch(() => {});
    const err = await waitFor(async () => (await api(`/folders/${inboxId}`)).syncError, { what: "the error, after the retries", timeout: 20_000 });
    expect(err).toMatch(/connection to the mail server was lost/);
    cutsLeft = 0;
    await syncFolder(inboxId);
    expect((await api(`/folders/${inboxId}`)).syncError).toBeNull();
  });

  it("checks a kept connection before using it, so one dropped while idle is replaced", async () => {
    // armed before the mail arrives: the new-mail notification may start a sync on a kept connection at once
    cutOn = /^\S+ [A-Z]/; cutsLeft = 1; // whatever the app sends next on a kept connection
    await deliver(U, "INBOX", { subject: "Second arrival" });
    await api(`/accounts/${acct.id}/sync`, { method: "POST" });
    await waitFor(async () => cutsLeft === 0 && (await messages(inboxId)).some((m) => m.subject === "Second arrival"), { what: "the new message, after the cut" });
    expect((await api(`/folders/${inboxId}`)).syncError).toBeNull();
  });
});
