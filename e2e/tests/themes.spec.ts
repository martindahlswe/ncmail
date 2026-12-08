import { expect, test, type Page, type Route } from "@playwright/test";

/**
 * Every theme, as a picture: Mail with a message open and Contacts with a card, in light and dark where the theme follows
 * the system, and the desktop app's native window for the macOS and GNOME looks. A change to the shared styles (styles.css)
 * or to one theme's file (apps/web/src/themes/) shows up here as a difference from the pictures next to this file.
 *
 * The pictures are made on GitHub's Linux runners (CI), where the fonts are the same each time, so the test only runs on
 * Linux. To update them after an intended change: run CI, download the browser test report and replace the pictures in
 * themes.spec.ts-snapshots/ with the "actual" ones, or run `pnpm test:e2e --update-snapshots` on Linux.
 * NCMAIL_SCREENSHOTS=1 runs it elsewhere too (its pictures there are named for that system and are not kept).
 */
test.skip(process.platform !== "linux" && !process.env.NCMAIL_SCREENSHOTS, "screenshots are compared on Linux (CI)");
test.skip(({ browserName }) => browserName !== "chromium", "one engine is enough for the pictures");
test.use({ viewport: { width: 1280, height: 800 }, timezoneId: "UTC", locale: "en-US" });

type Look = { theme: string; dark?: boolean; native?: "darwin" | "linux" };
const FOLLOW = ["auto", "macos", "kde", "gnome"]; // light or dark as the system is set
const FIXED = ["light", "dark", "denim", "sapphire", "quartz", "indigo", "onyx"];
const LOOKS: Look[] = [
  ...FOLLOW.flatMap((theme) => [{ theme }, { theme, dark: true }]),
  ...FIXED.map((theme) => ({ theme })),
  { theme: "macos", native: "darwin" }, { theme: "macos", dark: true, native: "darwin" }, { theme: "gnome", native: "linux" },
  // the header is the title bar on a Mac in the other themes too
  { theme: "light", native: "darwin" }, { theme: "dark", native: "darwin" },
];
const name = (l: Look) => `${l.theme}${l.dark ? "-dark" : ""}${l.native ? "-native" : ""}`;

const BOOKS = [
  { id: "b1", name: "Contacts", account: "Nextcloud", nextcloud: true, enabled: true, readOnly: false, count: 4, syncedAt: null },
  { id: "b2", name: "Company directory", account: "Nextcloud", nextcloud: true, enabled: true, readOnly: true, count: 1, syncedAt: null },
];
const ROWS = [
  { id: "c-anna", bookId: "b1", name: "Anna Berg", emails: ["anna.berg@example.org"], phones: [], org: "Atlas AB" },
  { id: "c-arvid", bookId: "b1", name: "Arvid Holm", emails: ["arvid@example.org"], phones: [], org: "" },
  { id: "c-bo", bookId: "b1", name: "Bo Ek", emails: ["bo@example.org"], phones: [], org: "" },
  { id: "c-cecilia", bookId: "b1", name: "Cecilia Nord", emails: [], phones: ["+46 8 123 456"], org: "" },
  { id: "c-dir", bookId: "b2", name: "Doris Director", emails: ["doris@example.org"], phones: [], org: "Head office" },
];
const ANNA = {
  id: "c-anna", bookId: "b1", readOnly: false, etag: "\"e1\"", uid: "anna-1", name: "Anna Berg", given: "Anna", family: "Berg", nickname: "", org: "Atlas AB", title: "Sales lead",
  emails: [{ type: "work", value: "anna.berg@example.org" }], phones: [{ type: "mobile", value: "+46 70 111 22 33" }],
  addresses: [{ type: "home", street: "Storgatan 1", city: "Uppsala", region: "", postcode: "753 20", country: "Sweden" }],
  urls: [{ type: "", value: "https://atlas.example" }], birthday: "1990-04-12", note: "Likes tea.", photo: null,
};

async function open(page: Page, look: Look, view: "mail" | "contacts") {
  await page.clock.setFixedTime(new Date("2026-11-20T15:00:00Z")); // the seeded mail is from that morning
  await page.emulateMedia({ colorScheme: look.dark ? "dark" : "light" });
  await page.addInitScript(([theme, native, dark]) => {
    localStorage.setItem("ncmail.mode", "mail");
    localStorage.setItem("ncmail.pref.theme", theme as string);
    if (native) {
      // the desktop app's window: the page is transparent over the window, which shows what is behind it (here a fixed stand-in)
      (window as any).ncmailDesktop = { native: { chrome: true, accent: null, platform: native }, onNavigate() {}, ready() {}, setNativeLook() {}, onAccent() {} };
      document.addEventListener("DOMContentLoaded", () => {
        document.documentElement.style.background = dark ? "linear-gradient(135deg, #3a3f4b, #2a2530)" : "linear-gradient(135deg, #c9d3e6, #e7d8e2)";
      });
    }
  }, [look.theme, look.native ?? "", !!look.dark] as const);
  if (view === "contacts") {
    const json = (route: Route, body: unknown) => route.fulfill({ contentType: "application/json", body: JSON.stringify(body) });
    await page.route("**/api/auth/me", async (route) => { const r = await route.fetch(); await route.fulfill({ response: r, json: { ...(await r.json()), desktop: true } }); });
    await page.route("**/api/addressbook/**", (route) => {
      const u = new URL(route.request().url());
      if (u.pathname.endsWith("/books")) return json(route, BOOKS);
      if (u.pathname.endsWith("/cards")) return json(route, { cards: ROWS, errors: [] });
      if (u.pathname.endsWith("/card")) return json(route, ANNA);
      return route.continue();
    });
  }
  await page.goto("/");
  if (view === "mail") {
    await page.getByRole("region", { name: "Messages" }).getByText("Holiday plans", { exact: true }).click();
    await expect(page.frameLocator('iframe[title="Message"]').getByText("last week of December")).toBeVisible();
  } else {
    await page.getByRole("button", { name: "Contacts", exact: true }).click();
    await page.getByRole("listbox", { name: "Contacts" }).getByRole("option", { name: /Anna Berg/ }).click();
    await expect(page.getByRole("heading", { name: "Anna Berg" })).toBeVisible();
  }
  await page.mouse.move(0, 0); // no hover
}

for (const look of LOOKS) {
  test(`Mail: ${name(look)}`, async ({ page }) => {
    await open(page, look, "mail");
    // the count next to the folder name says "syncing…" for as long as the service is still at it: hidden (its place kept),
    // as it is not part of the look and its length changes
    await page.addStyleTag({ content: ".list-head .hint { visibility: hidden; }" });
    await expect(page).toHaveScreenshot(`mail-${name(look)}.png`, { maxDiffPixelRatio: 0.002 });
  });
}
// Contacts is a view of the desktop app (views.spec.ts): its looks there, and once in a plain light and dark theme
for (const look of LOOKS.filter((l) => FOLLOW.includes(l.theme))) {
  test(`Contacts: ${name(look)}`, async ({ page }) => {
    await open(page, look, "contacts");
    await expect(page).toHaveScreenshot(`contacts-${name(look)}.png`, { maxDiffPixelRatio: 0.002 });
  });
}
