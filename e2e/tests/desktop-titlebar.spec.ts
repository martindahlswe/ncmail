import { expect, test, type Page } from "@playwright/test";

/**
 * In a desktop app on a Mac the page's header is the window's title bar in every theme: the traffic lights at its start,
 * then the app's icon and name (the desktop app's own, when it gives them), the header moves the window and its controls
 * stay clickable. A place in the header (`data-ncmail-slot="header-end"`) is the desktop app's to fill; the page never
 * renders into it. Outside a desktop app nothing of this shows.
 */
const ICON = "data:image/svg+xml," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 22 22"><rect width="22" height="22" fill="#4a7"/></svg>');
const row = (page: Page, subject: string) => page.getByRole("region", { name: "Messages" }).getByText(subject, { exact: true });
const region = (page: Page, sel: string) => page.locator(sel).first().evaluate((el) => {
  const cs = getComputedStyle(el) as any;
  return cs.webkitAppRegion ?? cs.getPropertyValue("-webkit-app-region");
});

async function desktopApp(page: Page, theme: string, native: Record<string, unknown>) {
  await page.addInitScript(([t, n]) => {
    localStorage.setItem("ncmail.mode", "mail");
    localStorage.setItem("ncmail.pref.theme", t as string);
    (window as any).ncmailDesktop = { native: n, onNavigate() {}, ready() {}, setNativeLook() {}, onAccent() {} };
  }, [theme, native] as const);
  // Calendar and Contacts are views of the desktop app (views.spec.ts): the service says it runs as one
  await page.route("**/api/auth/me", async (route) => { const r = await route.fetch(); await route.fulfill({ response: r, json: { ...(await r.json()), desktop: true } }); });
  await page.route("**/api/addressbook/**", (route) => {
    const u = new URL(route.request().url());
    if (u.pathname.endsWith("/books")) return route.fulfill({ json: [] });
    if (u.pathname.endsWith("/cards")) return route.fulfill({ json: { cards: [], errors: [] } });
    return route.continue();
  });
  await page.goto("/");
  await expect(row(page, "Lunch on Friday?")).toBeVisible();
}

for (const theme of ["light", "dark", "auto", "macos", "kde", "gnome", "quartz", "denim", "sapphire", "indigo", "onyx"]) {
  test(`on a Mac, the header is the title bar in the ${theme} theme, with the app's icon and name`, async ({ page, browserName }) => {
    test.skip(browserName !== "chromium", "the desktop app is Chromium");
    await desktopApp(page, theme, { chrome: true, accent: null, platform: "darwin", appName: "Example Mail", appIcon: ICON });
    const header = page.locator("header.header");
    const h = await header.evaluate((el) => { const cs = getComputedStyle(el); return { pl: cs.paddingLeft, height: el.getBoundingClientRect().height }; });
    // room for the traffic lights, and as tall as the macOS theme's toolbar, so the lights sit in its middle
    expect(h.pl).toBe("86px");
    expect(h.height).toBe(52);
    expect(await region(page, "header.header")).toBe("drag");
    expect(await region(page, 'header.header button[aria-label="Keyboard shortcuts"]')).toBe("no-drag");
    // the app's own icon and name, after the lights; its box ends where the sidebar does, so the view switch is over the content
    const brand = header.locator(".brand");
    await expect(brand).toBeVisible();
    await expect(brand).toHaveText("Example Mail");
    await expect(brand.locator("img")).toHaveAttribute("src", ICON);
    const b = (await brand.boundingBox())!;
    expect(Math.round(b.x)).toBe(86);
    const nav = (await page.locator(".nav").first().boundingBox())!;
    expect(Math.round(b.x + b.width)).toBe(Math.round(nav.width));
    expect(await brand.locator("img").evaluate((el) => el.getBoundingClientRect().width)).toBe(22);
  });
}

test("the desktop app's place in the header: empty until it fills it, never redrawn, the same in every view", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "the desktop app is Chromium");
  await desktopApp(page, "light", { chrome: true, accent: null, platform: "darwin" });
  const slot = page.locator('header .header-actions [data-ncmail-slot="header-end"]');
  await expect(slot).toHaveCount(1);
  // just before the keyboard shortcuts button, and no room while it is empty
  expect(await slot.evaluate((el) => (el.nextElementSibling as HTMLElement | null)?.getAttribute("aria-label"))).toBe("Keyboard shortcuts");
  expect(await slot.evaluate((el) => getComputedStyle(el).display)).toBe("none");
  // without its own name and icon, the brand is the page's
  await expect(page.locator("header .brand")).toHaveText("Mail");
  await expect(page.locator("header .brand img")).toHaveAttribute("src", "/brand/icon.svg");

  // the desktop app puts a button of its own there (in a shadow root, as it does)
  await slot.evaluate((el) => {
    const host = document.createElement("span");
    host.id = "desktop-update";
    host.attachShadow({ mode: "open" }).innerHTML = '<button style="height:28px">Update to 9.9.9</button>';
    el.appendChild(host);
    (window as any).__slot = el;
  });
  // shown now (an item of the header's row: inline-flex counts as flex there), with what the app put in it
  expect(await slot.evaluate((el) => getComputedStyle(el).display)).toMatch(/^(inline-)?flex$/);
  expect((await slot.boundingBox())!.width).toBeGreaterThan(40);
  expect(await region(page, '[data-ncmail-slot="header-end"]')).toBe("no-drag");
  const kept = () => page.evaluate(() => { const el = document.querySelector('[data-ncmail-slot="header-end"]'); return el === (window as any).__slot && !!el?.querySelector("#desktop-update"); });

  // still there, the same element, after the page redraws: another message, Calendar, Contacts, Mail again
  await row(page, "Holiday plans").click();
  expect(await kept()).toBe(true);
  for (const view of ["Calendar", "Contacts", "Mail"]) {
    await page.getByRole("group", { name: "Mail, calendar or contacts" }).getByRole("button", { name: view }).click();
    await expect(page.locator("header .brand")).toHaveText(view);
    expect(await kept(), `after switching to ${view}`).toBe(true);
  }
});

test("on Linux and Windows, and outside a desktop app, the header is as before", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "one engine is enough");
  await desktopApp(page, "light", { chrome: false, accent: null, platform: "linux", appName: "Example Mail", appIcon: ICON });
  expect(await page.locator("header.header").evaluate((el) => getComputedStyle(el).paddingLeft)).toBe("16px");
  expect(await region(page, "header.header")).not.toBe("drag");
  await expect(page.locator("header .brand")).toHaveText("Example Mail"); // the app's own name and icon all the same
  await expect(page.locator('[data-ncmail-slot="header-end"]')).toHaveCount(1);
});

test("in a browser there is no desktop place, and the brand is the page's", async ({ page }) => {
  await page.goto("/");
  await expect(row(page, "Lunch on Friday?")).toBeVisible();
  await expect(page.locator("[data-ncmail-slot]")).toHaveCount(0);
  await expect(page.locator("header .brand")).toHaveText("Mail");
  expect(await page.locator("header.header").evaluate((el) => getComputedStyle(el).paddingLeft)).toBe("16px");
});
