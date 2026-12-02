import { describe, expect, it } from "vitest";
import { IMAP_HOST, IMAP_PORT, TEST_PASSWORD, user } from "./env.ts";

process.env.NCMAIL_PRIVATE_HOSTS = "allow"; // the test mail server is on 127.0.0.1
const { withImap } = await import("../src/mail.ts");
const cfg = { host: IMAP_HOST, port: IMAP_PORT, security: "none" as const, username: user(43), password: TEST_PASSWORD };

describe("the IMAP connection pool", () => {
  it("keeps below the server's per-user connection limit when many requests come at once", async () => {
    // a real server allows 10 per user by default (Dovecot): the pool must never open more than 6 at once for one login
    let now = 0, most = 0;
    const results = await Promise.allSettled(Array.from({ length: 15 }, () => withImap(cfg, async (c) => {
      most = Math.max(most, ++now);
      try { await c.noop(); await new Promise((r) => setTimeout(r, 1500)); return true; } finally { now--; }
    })));
    expect(results.filter((r) => r.status === "rejected")).toEqual([]);
    expect(most).toBeLessThanOrEqual(6);
  });

  it("lets work that holds a connection ask for another without waiting for itself", async () => {
    // six at once fill the cap; each then needs a second connection while it still holds its first (nested use): a plain
    // cap would make all six wait for each other forever
    const t0 = Date.now();
    const results = await Promise.all(Array.from({ length: 6 }, () => withImap(cfg, async (outer) => {
      await outer.noop();
      await new Promise((r) => setTimeout(r, 300));
      return withImap(cfg, async (inner) => { await inner.noop(); return true; });
    })));
    expect(results).toEqual([true, true, true, true, true, true]);
    expect(Date.now() - t0).toBeLessThan(10_000); // not stuck until the wait gives up
  });
});
