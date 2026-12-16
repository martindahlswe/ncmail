import { expect, test, type Page } from "@playwright/test";
import { E2E_USER } from "../fixtures.ts";

/**
 * Settings › account › Encryption, made easy: make a key with one button and save its backup file, choose how keys are
 * found and shared, and see encryption switched on by itself in the composer. Unverified keys in the composer come from a
 * stand-in security check.
 */
const TEST_PASSPHRASE = "e2e only passphrase"; // gitleaks:allow (a passphrase for a key made and deleted in this test)
const DEFAULTS = { lookUpKeys: false, keepAutocryptKeys: true, sendAutocrypt: true, autoEncrypt: false };

const accountId = async (page: Page) => ((await (await page.request.get("/api/accounts")).json()) as { id: string; email: string }[]).find((a) => a.email === E2E_USER)!.id;

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => { try { localStorage.setItem("ncmail.pref.undoSend", "0"); } catch { /* fine */ } });
});

test.afterEach(async ({ page }) => {
  // leave no key behind, and the choices as they were
  const id = await accountId(page);
  const keys = await (await page.request.get(`/api/accounts/${id}/keys`)).json();
  for (const i of keys.identities) for (const k of i.keys) if (k.origin === "created") await page.request.delete(`/api/keys/${k.id}`);
  await page.request.patch(`/api/accounts/${id}/encryption`, { data: DEFAULTS });
});

async function openEncryption(page: Page) {
  await page.goto("/");
  await page.getByRole("button", { name: "Account & settings" }).click();
  const settings = page.getByRole("dialog", { name: "Settings" });
  await settings.getByRole("navigation", { name: "Settings" }).getByRole("button", { name: "Encryption", exact: true }).click();
  await expect(settings.getByRole("heading", { level: 2, name: /Encryption$/ })).toBeVisible();
  return settings;
}

test("make a key, save its backup, and choose how keys are found and shared", async ({ page }) => {
  const settings = await openEncryption(page);
  const id = await accountId(page);
  await expect(settings.getByRole("heading", { name: "Encrypt your mail" })).toBeVisible();
  await settings.getByRole("button", { name: "Create my key" }).click();
  await expect(settings.getByText("Choose a passphrase. It locks the backup file of your key; without it the backup can't be opened, so keep it safe.")).toBeVisible();
  const pass = settings.getByPlaceholder("Passphrase (at least 8 characters)");
  const again = settings.getByRole("textbox", { name: "Passphrase again" });
  const create = settings.getByRole("button", { name: "Create my key" });
  await pass.fill("short");
  await expect(settings.getByText("At least 8 characters.")).toBeVisible();
  await expect(create).toBeDisabled();
  await pass.fill(TEST_PASSPHRASE);
  await again.fill(`${TEST_PASSPHRASE}!`);
  await expect(settings.getByText("The two passphrases are not the same.")).toBeVisible();
  await expect(create).toBeDisabled();
  await again.fill(TEST_PASSPHRASE);
  await create.click();

  await expect(settings.getByRole("heading", { name: "Your key is ready" })).toBeVisible({ timeout: 20_000 });
  await expect(settings.getByRole("heading", { name: "Encrypt your mail" })).toHaveCount(0);
  const download = page.waitForEvent("download");
  await settings.getByRole("button", { name: "Save backup file…" }).first().click();
  const file = await download;
  // (WebKit turns the spaces of a downloaded file's name into underscores)
  expect(file.suggestedFilename().replace(/_/g, " ")).toBe(`${E2E_USER} secret key backup.asc`);
  const text = await (await file.createReadStream()).toArray().then((c) => Buffer.concat(c).toString("utf8"));
  expect(text).toContain("-----BEGIN PGP PRIVATE KEY BLOCK-----");
  await settings.getByRole("button", { name: "Done" }).click();
  await expect(settings.getByRole("heading", { name: "Your key is ready" })).toHaveCount(0);
  // the key is listed as yours, made here
  await expect(settings.getByText("Made here").first()).toBeVisible();

  // a test domain has no key directory: said plainly, with nothing to press
  const publish = settings.locator("section", { has: page.getByRole("heading", { name: "Publish your key" }) });
  await expect(publish.getByText("Your mail provider has no key directory to publish your key in.").first()).toBeVisible();
  await expect(publish.getByRole("button", { name: /^(Publish|Send again)$/ })).toHaveCount(0);

  // the choices: saved as soon as they change
  const sharing = settings.locator("section", { has: page.getByRole("heading", { name: "Finding and sharing keys" }) });
  await expect(sharing.getByText("When everyone you write to can get encrypted mail, encryption is switched on by itself. You can still switch it off for a message.")).toBeVisible();
  await expect(sharing.getByText("Looks up keys at each recipient's mail provider when you write to them, which tells that provider whom you're writing to.")).toBeVisible();
  await expect(sharing.getByText(/Nobody has confirmed such a key, so it is marked unverified/)).toBeVisible();
  const look = sharing.getByRole("checkbox", { name: /Look up keys at mail providers/ });
  const auto = sharing.getByRole("checkbox", { name: /Encrypt automatically/ });
  const keep = sharing.getByRole("checkbox", { name: /Keep keys that come with mail/ });
  const send = sharing.getByRole("checkbox", { name: /Send my key with my mail/ });
  await expect(look).not.toBeChecked();
  await expect(auto).not.toBeChecked();
  await expect(keep).toBeChecked();
  await expect(send).toBeChecked();
  await look.check();
  await auto.check();
  await keep.uncheck();
  await expect.poll(async () => (await (await page.request.get(`/api/accounts/${id}/encryption`)).json()).settings)
    .toEqual({ lookUpKeys: true, keepAutocryptKeys: false, sendAutocrypt: true, autoEncrypt: true });

  // with "Encrypt automatically", writing to someone who can get encrypted mail (here: yourself) switches it on
  await page.keyboard.press("Escape");
  await expect(settings).toHaveCount(0);
  await page.getByRole("button", { name: "New message" }).click();
  const composer = page.getByRole("dialog", { name: "New message" });
  const to = composer.getByRole("textbox", { name: "To" });
  await expect(async () => {
    if (!(await composer.locator(".rcpt-chip", { hasText: E2E_USER }).count())) { await to.fill(E2E_USER); await to.press("Enter"); }
    await expect(composer.locator(".rcpt-chip", { hasText: E2E_USER })).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout: 10_000 });
  const encrypt = composer.getByRole("checkbox", { name: /Encrypt/ });
  await expect(encrypt).toBeChecked();
  // switched off for this message, it stays off (and is offered again)
  await encrypt.click();
  await expect(composer.getByRole("status").filter({ hasText: "can get encrypted mail" })).toBeVisible();
  await page.waitForTimeout(800);
  await composer.getByRole("button", { name: "Security" }).click();
  await expect(encrypt).not.toBeChecked();
  await page.keyboard.press("Escape");
});

test("a key that only came with mail is marked unverified, never suggested, and can still be used", async ({ page }) => {
  await page.route(/\/api\/accounts\/[^/]+\/security\?/, async (route) => {
    const to = new URL(route.request().url()).searchParams.get("to") ?? "";
    const recipients = to.split(",").filter(Boolean).map((email) => email.startsWith("ac")
      ? { email, pgp: true, smime: false, pgpFrom: "autocrypt", pgpUnverified: true }
      : { email, pgp: true, smime: false, pgpFrom: "wkd", pgpUnverified: false });
    await route.fulfill({ json: { from: "me@example.test", sign: { pgp: true, smime: false }, drafts: { pgp: true, smime: false }, recipients, autoEncrypt: true } });
  });
  await page.goto("/");
  await page.getByRole("button", { name: "New message" }).click();
  const composer = page.getByRole("dialog", { name: "New message" });
  const to = composer.getByRole("textbox", { name: "To" });
  await expect(async () => {
    if (!(await composer.locator(".rcpt-chip", { hasText: "ac@example.net" }).count())) { await to.fill("ac@example.net"); await to.press("Enter"); }
    await expect(composer.locator(".rcpt-chip", { hasText: "ac@example.net" })).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout: 10_000 });
  const lock = composer.locator(".rcpt-chip", { hasText: "ac@example.net" }).getByRole("img", { name: /^Unverified key for ac@example\.net/ });
  await expect(lock).toBeVisible();
  await page.waitForTimeout(800);
  // neither suggested nor switched on by itself
  await expect(composer.getByRole("status").filter({ hasText: "can get encrypted mail" })).toHaveCount(0);
  await composer.getByRole("button", { name: "Security" }).click();
  const encrypt = composer.getByRole("checkbox", { name: /Encrypt/ });
  await expect(encrypt).not.toBeChecked();
  // ...but it can be used by hand, with a note
  await encrypt.check();
  await expect(composer.getByText("Unverified keys for ac@example.net: they came with their mail, and nobody has confirmed they are theirs.")).toBeVisible();
  // a key from their provider's directory is as good as any
  await to.fill("dir@example.net"); await to.press("Enter");
  await expect(composer.locator(".rcpt-chip", { hasText: "dir@example.net" }).getByRole("img", { name: "dir@example.net can get encrypted mail (key found at their mail provider)" })).toBeVisible();
  await page.keyboard.press("Escape");
});
