import { expect, test } from "@playwright/test";

/**
 * A desktop app's own menu (File > New Message, a mailto: link it was asked to open) reaches the page through
 * `ncmailDesktop.onNavigate`: `{ compose: "" }` is an empty new message, `{ compose: address }` one to that address.
 * The desktop app is played by the test.
 */
test.beforeEach(({ browserName }) => { test.skip(browserName !== "chromium", "the desktop app is Chromium"); });

test("File > New Message opens an empty composer, and a mailto: link one to its address", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("ncmail.mode", "mail");
    const w = window as any;
    w.ncmailDesktop = { native: { chrome: false, accent: null, platform: "linux" }, onNavigate(fn: (open: unknown) => void) { w.__navigate = fn; }, ready() {}, setNativeLook() {}, onAccent() {} };
  });
  await page.route("**/api/auth/me", async (route) => { const r = await route.fetch(); await route.fulfill({ response: r, json: { ...(await r.json()), desktop: true } }); });
  await page.goto("/");
  await expect(page.getByRole("region", { name: "Messages" }).getByText("Lunch on Friday?", { exact: true })).toBeVisible();
  const composer = page.getByRole("dialog", { name: "New message" });

  await page.evaluate(() => (window as any).__navigate({ compose: "" })); // File > New Message (Cmd+N)
  await expect(composer).toBeVisible();
  await expect(composer.locator(".rcpt-chip")).toHaveCount(0);
  await expect(composer.getByRole("textbox", { name: "Subject" })).toHaveValue("");
  await composer.getByRole("button", { name: /^(Close|Discard)/ }).first().click();
  await expect(composer).toHaveCount(0);

  await page.evaluate(() => (window as any).__navigate({ compose: "anna@example.org", subject: "Hello" })); // a mailto: link
  await expect(composer).toBeVisible();
  await expect(composer.locator(".rcpt-chip", { hasText: "anna@example.org" })).toBeVisible();
  await expect(composer.getByRole("textbox", { name: "Subject" })).toHaveValue("Hello");
  await composer.getByRole("button", { name: /^(Close|Discard)/ }).first().click();
  await expect(composer).toHaveCount(0);
});
