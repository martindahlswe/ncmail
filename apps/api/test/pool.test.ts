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
});
