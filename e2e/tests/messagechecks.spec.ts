import { expect, test, type Page } from "@playwright/test";
import { E2E_PORT } from "../fixtures.ts";

/**
 * Signed and encrypted mail in the reader, the composer and Settings: forwards of an encrypted message start encrypted, what
 * was not checked is said, and a revoked key is marked. The verdicts themselves come from a stand-in answer.
 */
const DECRYPTED = { protocol: "pgp", status: "decrypted", message: "Decrypted with your key." };
const signer = { name: "Alex Example", email: "alex@example.org", fingerprint: "AB12", emails: ["alex@example.org"] };

const list = (page: Page) => page.getByRole("region", { name: "Messages" });
const row = (page: Page, subject: string) => list(page).getByText(subject, { exact: true });

/** The mailbox is shared with the other files, and opening a message marks it read: afterwards all is as it was. */
const API = `http://127.0.0.1:${E2E_PORT}/api`;
let unread: string[] = [];
const inbox = async (): Promise<any[]> => {
  const [acct] = await (await fetch(`${API}/accounts`)).json();
  const folder = (await (await fetch(`${API}/accounts/${acct.id}/folders`)).json()).find((f: any) => f.specialUse === "\\Inbox");
  return (await (await fetch(`${API}/folders/${folder.id}/messages?threads=0&limit=200`)).json()).items;
};
test.beforeEach(async () => { unread = (await inbox()).filter((m) => !m.seen).map((m) => m.id); });
test.afterEach(async ({ page }) => {
  await page.goto("about:blank"); // (nothing open that would mark mail read meanwhile)
  const now = await inbox();
  const messageIds = unread.filter((id) => now.some((m) => m.id === id && m.seen));
  if (messageIds.length) await fetch(`${API}/messages/bulk`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "unread", messageIds }) });
});

/** The messages with these subjects are shown with this security verdict. */
async function verdicts(page: Page, by: Record<string, unknown>) {
  await page.route("**/api/messages/*", async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const r = await route.fetch({ headers: { ...route.request().headers(), "accept-encoding": "identity" } });
    const m = await r.json();
    await route.fulfill({ response: r, json: by[m?.subject] ? { ...m, security: by[m.subject] } : m });
  });
  await page.goto("/");
  await expect(row(page, "Holiday plans")).toBeVisible();
}

async function expectEncrypt(page: Page, on: boolean) {
  const composer = page.getByRole("dialog", { name: "New message" });
  await expect(composer).toBeVisible();
  if (!on) await composer.getByRole("button", { name: "Security" }).click(); // (already open when something is on)
  const box = composer.getByRole("checkbox", { name: /Encrypt/ });
  await (on ? expect(box).toBeChecked() : expect(box).not.toBeChecked());
}

for (const [what, subject, on] of [["an encrypted", "Lunch on Friday?", true], ["an ordinary", "Holiday plans", false]] as const) {
  for (const how of ["Forward", "Forward as attachment"]) {
    test(`${how}: ${what} message starts ${on ? "encrypted" : "as usual"}`, async ({ page }) => {
      await verdicts(page, { "Lunch on Friday?": { encryption: DECRYPTED } });
      await row(page, subject).click({ button: "right" });
      await page.locator(".ctx").getByRole("menuitem", { name: how, exact: true }).click();
      await expectEncrypt(page, on);
    });
  }
}

test("the reader says what a signature is worth, and what was not checked", async ({ page }) => {
  await verdicts(page, {
    "Lunch on Friday?": { signature: { protocol: "smime", status: "valid", message: "The signature is correct.", signer, canSave: true, revocationUnchecked: true } },
    "Holiday plans": { signature: { protocol: "pgp", status: "untrusted", message: "The signature is correct, but the key only came with the sender's mail.", signer, canSave: false } },
  });
  await row(page, "Lunch on Friday?").click();
  await expect(page.getByText("Signed by Alex Example (S/MIME)")).toBeVisible();
  await expect(page.getByText(/Whether it has been revoked since was not checked/)).toBeVisible();
  await row(page, "Holiday plans").click();
  await expect(page.getByText("The signature is correct, but the signer is not trusted")).toBeVisible();
  await expect(page.getByText(/revoked since was not checked/)).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Trust this certificate/ })).toHaveCount(0);
});

test("a revoked key is marked in Settings", async ({ page }) => {
  await page.route(/\/api\/accounts\/[^/]+\/keys$/, async (route) => {
    const r = await route.fetch({ headers: { ...route.request().headers(), "accept-encoding": "identity" } });
    const j = await r.json();
    await route.fulfill({ response: r, json: { ...j, contacts: [{ id: "00000000-0000-0000-0000-000000000001", kind: "pgp", hasPrivate: false, name: "Rita", emails: ["rita@example.net"], fingerprint: "AB12CD34",
      notBefore: "2026-01-01T00:00:00.000Z", notAfter: null, canSign: false, canEncrypt: false, status: "revoked", info: {}, origin: null, unverified: false, hasBackup: false }] } });
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Account & settings" }).click();
  const settings = page.getByRole("dialog", { name: "Settings" });
  await settings.getByRole("navigation", { name: "Settings" }).getByRole("button", { name: "Encryption", exact: true }).click();
  const key = settings.locator(".list-row", { hasText: "rita@example.net" });
  await expect(key.getByText("Revoked", { exact: true })).toBeVisible();
  await expect(key.getByText(/Its owner revoked this key/)).toBeVisible();
  await expect(key.getByText("Valid", { exact: true })).toHaveCount(0);
});
