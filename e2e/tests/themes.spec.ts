import { expect, test, type Page } from "@playwright/test";

/**
 * Every theme, as a picture: Mail with a message open, in light and dark where the theme follows the system. A change to
 * the shared styles (styles.css) or to the themes' files (apps/web/src/themes/) shows up here as a difference from the
 * pictures next to this file.
 *
 * The pictures are made on GitHub's Linux runners (CI), where the fonts are the same each time, so the test only runs on
 * Linux. To update them after an intended change: run CI, download the browser test report and replace the pictures in
 * themes.spec.ts-snapshots/ with the "actual" ones, or run `pnpm test:e2e --update-snapshots` on Linux.
 * NCMAIL_SCREENSHOTS=1 runs it elsewhere too (its pictures there are named for that system and are not kept).
 */
test.skip(process.platform !== "linux" && !process.env.NCMAIL_SCREENSHOTS, "screenshots are compared on Linux (CI)");
test.skip(({ browserName }) => browserName !== "chromium", "one engine is enough for the pictures");
test.use({ viewport: { width: 1280, height: 800 }, timezoneId: "UTC", locale: "en-US" });

type Look = { theme: string; dark?: boolean };
const FOLLOW = ["auto"]; // light or dark as the system is set
const FIXED = ["light", "dark", "denim", "sapphire", "quartz", "indigo", "onyx"];
const LOOKS: Look[] = [
  ...FOLLOW.flatMap((theme) => [{ theme }, { theme, dark: true }]),
  ...FIXED.map((theme) => ({ theme })),
];
const name = (l: Look) => `${l.theme}${l.dark ? "-dark" : ""}`;

async function open(page: Page, look: Look) {
  await page.clock.setFixedTime(new Date("2026-11-20T15:00:00Z")); // the seeded mail is from that morning
  await page.emulateMedia({ colorScheme: look.dark ? "dark" : "light" });
  await page.addInitScript((theme) => {
    localStorage.setItem("ncmail.pref.theme", theme);
    // the pictures predate the Starred and Unread smart folders in the sidebar
    localStorage.setItem("ncmail.pref.smartStarred", "0");
    localStorage.setItem("ncmail.pref.smartUnread", "0");
  }, look.theme);
  await page.goto("/");
  await page.getByRole("region", { name: "Messages" }).getByText("Holiday plans", { exact: true }).click();
  await expect(page.frameLocator('iframe[title="Message"]').getByText("last week of December")).toBeVisible();
  await page.mouse.move(0, 0); // no hover
}

for (const look of LOOKS) {
  test(`Mail: ${name(look)}`, async ({ page }) => {
    await open(page, look);
    // the count next to the folder name says "syncing…" for as long as the service is still at it: hidden (its place kept),
    // as it is not part of the look and its length changes
    await page.addStyleTag({ content: ".list-head .hint { visibility: hidden; }" });
    await expect(page).toHaveScreenshot(`mail-${name(look)}.png`, { maxDiffPixelRatio: 0.002 });
  });
}
