import { expect, test, type Page } from "@playwright/test";

/**
 * Messages follow the theme. In a dark theme the colours a message sets itself (made for white paper) are turned around,
 * and the reader can still show it as written; a message whose text lies over a picture keeps its own colours.
 */
const NEWSLETTER = `<div style="background:#f2f2f2;padding:12px"><table bgcolor="#ffffff" width="100%" style="border:1px solid #dddddd">
  <tr><td style="color:#333333;padding:10px">Your weekly summary, with a <a href="https://example.org/more" style="color:#0645ad">link to more</a>.</td></tr></table></div>`;
const OVER_PICTURE = `<div style="background:url(https://example.org/bg.png) #ffffff;padding:40px;color:#111111">Text laid over a picture</div>`;

async function open(page: Page, theme: string, html: string) {
  await page.addInitScript((t) => localStorage.setItem("ncmail.pref.theme", t), theme);
  await page.route("**/api/messages/*", async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const r = await route.fetch();
    const m = await r.json();
    await route.fulfill({ response: r, json: m?.subject === "Invoice 1042" ? { ...m, html } : m });
  });
  await page.goto("/");
  await page.getByRole("region", { name: "Messages" }).getByText("Invoice 1042", { exact: true }).click();
  return page.frameLocator('iframe[title="Message"]');
}
const lum = (rgb: string) => {
  const [r, g, b] = rgb.match(/[\d.]+/g)!.map(Number).map((c) => { const v = c / 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
};

test("a dark theme turns a message's colours around, and Show original shows it as written", async ({ page }) => {
  const frame = await open(page, "onyx", NEWSLETTER);
  const cell = frame.locator("td");
  await expect(cell).toContainText("weekly summary");
  await expect.poll(async () => lum(await cell.evaluate((e) => getComputedStyle(e.closest("table")!).backgroundColor))).toBeLessThan(0.1);
  expect(lum(await cell.evaluate((e) => getComputedStyle(e).color))).toBeGreaterThan(0.5);
  expect(lum(await frame.locator("a").evaluate((e) => getComputedStyle(e).color))).toBeGreaterThan(0.2);

  await page.getByRole("button", { name: "Show original" }).click();
  await expect(page.locator("iframe.reader-frame.sheet")).toBeVisible();
  await expect.poll(async () => lum(await frame.locator("table").evaluate((e) => getComputedStyle(e).backgroundColor))).toBeGreaterThan(0.9);
  await page.getByRole("button", { name: "Show in theme colours" }).click();
  await expect(page.locator("iframe.reader-frame.sheet")).toHaveCount(0);
});

test("a message with text over a picture keeps its own colours", async ({ page }) => {
  await open(page, "dark", OVER_PICTURE);
  await expect(page.getByText("Shown in its own colours")).toBeVisible();
  await expect(page.locator("iframe.reader-frame.sheet")).toBeVisible();
});

test("a light theme shows messages in its colours, with nothing to switch", async ({ page }) => {
  const frame = await open(page, "denim", NEWSLETTER);
  await expect(frame.locator("td")).toContainText("weekly summary");
  await expect(page.getByRole("button", { name: "Show original" })).toHaveCount(0);
  expect(lum(await frame.locator("table").evaluate((e) => getComputedStyle(e).backgroundColor))).toBeGreaterThan(0.9);
});
