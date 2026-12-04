import { expect, test } from "@playwright/test";

/**
 * NCMail is mail: Calendar and Contacts are views of the desktop app only, which has no Nextcloud around it. In a browser
 * and inside Nextcloud there is no switch, and a view remembered from the desktop app is not opened.
 */

test("shows only mail outside the desktop app", async ({ page }) => {
  await page.addInitScript(() => { try { localStorage.setItem("ncmail.mode", "contacts"); } catch { /* fine */ } });
  await page.goto("/");
  await expect(page.getByRole("searchbox", { name: "Search mail" })).toBeVisible();
  await expect(page.getByRole("group", { name: "Mail, calendar or contacts" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Contacts", exact: true })).toHaveCount(0);
  await expect(page.getByRole("listbox", { name: "Contacts" })).toHaveCount(0);
});

test("offers Mail, Calendar and Contacts in the desktop app", async ({ page }) => {
  await page.addInitScript(() => { try { localStorage.setItem("ncmail.mode", "mail"); } catch { /* fine */ } });
  await page.route("**/api/auth/me", async (route) => {
    const r = await route.fetch();
    await route.fulfill({ response: r, json: { ...(await r.json()), desktop: true } });
  });
  await page.goto("/");
  const views = page.getByRole("group", { name: "Mail, calendar or contacts" });
  await expect(views.getByRole("button")).toHaveText([/Mail/, /Calendar/, /Contacts/]);
});

// The header over the sidebar belongs to it (macOS and GNOME colour it so): the switch must start over the content, in every
// theme and in the desktop app's own windows (the Mac's traffic lights, GNOME's title bar).
const THEMES = ["light", "dark", "macos", "kde", "gnome", "denim", "sapphire", "quartz", "indigo", "onyx"];
for (const [theme, platform] of [...THEMES.map((t) => [t, null] as const), ["macos", "darwin"] as const, ["gnome", "linux"] as const]) {
  test(`the switch starts past the sidebar: ${theme}${platform ? ` (${platform} window)` : ""}`, async ({ page }) => {
    await page.addInitScript(([theme, platform]) => {
      localStorage.setItem("ncmail.pref.theme", theme!); localStorage.setItem("ncmail.mode", "mail");
      (window as any).ncmailDesktop = { onNavigate() {}, ready() {}, setNativeLook() {}, native: platform ? { chrome: true, accent: null, platform } : undefined };
    }, [theme, platform]);
    await page.goto("/");
    const views = page.getByRole("group", { name: "Mail, calendar or contacts" });
    await expect(views).toBeVisible();
    const nav = (await page.getByRole("navigation", { name: "Folders" }).boundingBox())!;
    const sw = (await views.boundingBox())!;
    expect(sw.x).toBeGreaterThanOrEqual(nav.x + nav.width);
  });
}
