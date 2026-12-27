import { expect, test, type Page } from "@playwright/test";

/** The settings window: preferences, connections and accounts, each page in its place and nothing lost on the way. */
const SHOTS = process.env.SETTINGS_SHOTS; // a folder: screenshots of every page, for looking at the layout

test("every settings page opens, grouped as Preferences, Connections and Accounts", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  await page.goto("/");
  await page.getByRole("button", { name: "Account & settings" }).click();
  const settings = page.getByRole("dialog", { name: "Settings" });
  const nav = settings.getByRole("navigation", { name: "Settings" });
  const shot = async (name: string) => { if (SHOTS) await settings.screenshot({ path: `${SHOTS}/${name}.png` }); };

  // it opens on the account in use, at its first page: the account and its servers together
  await expect(settings.getByRole("heading", { level: 2, name: /· Account and servers$/ })).toBeVisible();
  await expect(settings.getByRole("heading", { name: "Remove account" })).toBeVisible();
  for (const tab of ["Sender addresses", "Filters and vacation", "Labels and saved searches", "Encryption", "Sync and search"]) await expect(nav.getByRole("button", { name: tab })).toBeVisible();
  await expect(nav.getByRole("button", { name: /^Security$|^Servers$|^Calendar$/ })).toHaveCount(0);
  await shot("account");

  const open = async (label: string, expectText: RegExp | string) => {
    await nav.getByRole("button", { name: label, exact: true }).click();
    await expect(settings.getByRole("heading", { level: 2, name: label })).toBeVisible();
    await expect(settings.getByText(expectText).first()).toBeVisible();
    await shot(label.replace(/\W+/g, "-").toLowerCase());
  };
  await open("Reading", "Group messages into conversations");
  await open("Writing", "Undo send");
  await expect(settings.getByRole("heading", { name: "Templates" })).toBeVisible();
  // signatures live with the sender addresses: one click away from here
  await settings.getByRole("button", { name: /Sender addresses$/ }).first().click();
  await expect(settings.getByRole("heading", { level: 2, name: /· Sender addresses$/ })).toBeVisible();
  await open("Notifications", "VIPs");
  await open("Privacy", "Remember my last view");
  await open("Appearance", "Message list");
  await expect(settings.getByRole("radiogroup", { name: "Theme" })).toBeVisible();
  await expect(settings.getByRole("heading", { name: "Dates and times" })).toBeVisible();
  await expect(settings.getByRole("heading", { name: "Keyboard shortcuts" })).toHaveCount(0);
  await open("Keyboard", "Keyboard shortcuts");
  await open("Calendars and contacts", "Other servers");
  await expect(settings.getByRole("button", { name: "Connect a CalDAV or CardDAV server" })).toBeVisible();
});

test("changes wait in a save bar, and leaving with them asks first", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Account & settings" }).click();
  const settings = page.getByRole("dialog", { name: "Settings" });
  const nav = settings.getByRole("navigation", { name: "Settings" });
  const name = settings.getByRole("textbox", { name: "Account name" });
  const bar = settings.getByRole("group", { name: "Unsaved changes" });
  const original = await name.inputValue();
  const edited = `${original} (edited)`;
  await expect(bar).toHaveCount(0);

  // an edit brings up the bar; Discard puts the stored value back
  await name.fill(edited);
  await expect(bar).toContainText("You have unsaved changes");
  await bar.getByRole("button", { name: "Discard" }).click();
  await expect(name).toHaveValue(original);
  await expect(bar).toHaveCount(0);

  // Esc with an edit asks; Keep editing stays with it
  await name.fill(edited);
  await page.keyboard.press("Escape");
  const ask = page.getByRole("alertdialog", { name: "Discard your changes to the account settings?" });
  await expect(ask).toBeVisible();
  await ask.getByRole("button", { name: "Keep editing" }).click();
  await expect(ask).toHaveCount(0);
  await expect(settings).toBeVisible();
  await expect(name).toHaveValue(edited);

  // another page asks too, and Discard goes on without saving
  await nav.getByRole("button", { name: "Reading", exact: true }).click();
  await ask.getByRole("button", { name: "Discard" }).click();
  await expect(settings.getByRole("heading", { level: 2, name: "Reading" })).toBeVisible();
  await page.keyboard.press("Escape"); // nothing unsaved now: closes at once
  await expect(settings).toHaveCount(0);
  await page.getByRole("button", { name: "Account & settings" }).click(); // back on the account, as it was
  await expect(name).toHaveValue(original);

  // the close button asks the same way
  await name.fill(edited);
  await settings.getByRole("button", { name: "Close settings" }).click();
  await expect(ask).toBeVisible();
  await ask.getByRole("button", { name: "Discard" }).click();
  await expect(settings).toHaveCount(0);
});

test("the theme picker is one radio group: Tab reaches the chosen theme, arrow keys move and choose", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Account & settings" }).click();
  const settings = page.getByRole("dialog", { name: "Settings" });
  await settings.getByRole("navigation", { name: "Settings" }).getByRole("button", { name: "Appearance", exact: true }).click();
  const group = settings.getByRole("radiogroup", { name: "Theme" });
  await expect(group.getByRole("radio")).toHaveCount(8);
  await expect(group.locator('[role="radio"][tabindex="0"]')).toHaveCount(1);
  const auto = group.getByRole("radio", { name: "Automatic" });
  const light = group.getByRole("radio", { name: "Light", exact: true });
  await expect(auto).toHaveAttribute("aria-checked", "true");
  await auto.focus();
  await page.keyboard.press("ArrowRight");
  await expect(light).toBeFocused();
  await expect(light).toHaveAttribute("aria-checked", "true");
  await expect(page.locator("html")).toHaveAttribute("data-ncmail-theme", "light");
  await page.keyboard.press("ArrowLeft");
  await expect(auto).toBeFocused();
  await expect(auto).toHaveAttribute("aria-checked", "true");
  await expect(page.locator("html")).not.toHaveAttribute("data-ncmail-theme");
  // the themes that follow the system show their light and their dark look
  await expect(auto.locator(".tp-dark")).toHaveCount(1);
  await expect(light.locator(".tp-dark")).toHaveCount(0);
});

const openSettings = async (page: Page) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Account & settings" }).click();
  const settings = page.getByRole("dialog", { name: "Settings" });
  return { settings, nav: settings.getByRole("navigation", { name: "Settings" }), search: settings.getByRole("searchbox", { name: "Search settings" }) };
};

test("searching the settings: Enter opens the first, which is pointed at; Esc clears", async ({ page }) => {
  const { settings, nav, search } = await openSettings(page);
  await search.fill("dark");
  const found = nav.getByRole("list", { name: "Settings found" });
  await expect(found.getByRole("button").first()).toContainText("Theme");
  await expect(nav.getByRole("button", { name: "Reading", exact: true })).toHaveCount(0); // the results stand in for the menu
  await search.press("Enter");
  await expect(settings.getByRole("heading", { level: 2, name: "Appearance" })).toBeVisible();
  await expect(settings.locator(".card.search-found")).toContainText("Theme");
  await expect(settings.locator(".search-found")).toHaveCount(0); // only for a moment

  // by a click, further down a page
  await search.fill("dates");
  await found.getByRole("button", { name: /^Dates and times/ }).click();
  await expect(settings.locator(".search-found")).toContainText("Dates and times");
  await expect(settings.getByRole("heading", { name: "Dates and times" })).toBeInViewport();

  await search.fill("qqqq");
  await expect(nav.getByText("No settings match “qqqq”.")).toBeVisible();
  await search.press("Escape");
  await expect(search).toHaveValue("");
  await expect(nav.getByRole("button", { name: "Reading", exact: true })).toBeVisible();
  await expect(settings).toBeVisible(); // (a second Esc closes Settings)
  await search.press("Escape");
  await expect(settings).toHaveCount(0);
});

test("a search result asks about unsaved changes first", async ({ page }) => {
  const { settings, search } = await openSettings(page);
  const name = settings.getByRole("textbox", { name: "Account name" });
  const original = await name.inputValue();
  await name.fill(`${original} (edited)`);
  await search.fill("theme");
  await search.press("Enter");
  const ask = page.getByRole("alertdialog", { name: "Discard your changes to the account settings?" });
  await ask.getByRole("button", { name: "Keep editing" }).click();
  await expect(name).toHaveValue(`${original} (edited)`);
  await search.press("Enter");
  await ask.getByRole("button", { name: "Discard" }).click();
  await expect(settings.getByRole("heading", { level: 2, name: "Appearance" })).toBeVisible();
});

test("the account's name and servers are one form with one save bar; the port and security fold", async ({ page }) => {
  const { settings } = await openSettings(page);
  const name = settings.getByRole("textbox", { name: "Account name" });
  const server = settings.getByRole("textbox", { name: "Incoming mail (IMAP) server" });
  const port = settings.getByRole("spinbutton", { name: "Incoming mail (IMAP) port" });
  const bar = settings.getByRole("group", { name: "Unsaved changes" });
  await expect(port).toBeVisible(); // the test mail server isn't encrypted: open by itself
  const imap = settings.locator(".card", { has: page.getByRole("heading", { name: "Incoming mail (IMAP)" }) });
  await imap.getByText("Port and security").click();
  await expect(port).toBeHidden();
  const was = { name: await name.inputValue(), server: await server.inputValue() };

  await name.fill(`${was.name} 2`);
  await expect(bar).toContainText("You have unsaved changes");
  await server.fill("mail.example.test");
  await expect(bar).toHaveCount(1);
  await expect(bar).toContainText("Test the new connection settings, then save");
  await expect(bar.getByRole("button", { name: "Save" })).toBeDisabled();
  await bar.getByRole("button", { name: "Discard" }).click();
  await expect(name).toHaveValue(was.name);
  await expect(server).toHaveValue(was.server);
  await expect(bar).toHaveCount(0);

  // saved together, and put back
  await name.fill(`${was.name} 2`);
  await bar.getByRole("button", { name: "Save" }).click();
  await expect(bar).toHaveCount(0);
  await expect(settings.getByRole("heading", { level: 2, name: `${was.name} 2 · Account and servers` })).toBeVisible();
  await name.fill(was.name);
  await bar.getByRole("button", { name: "Save" }).click();
  await expect(settings.getByRole("heading", { level: 2, name: `${was.name} · Account and servers` })).toBeVisible();
});

test("a card that can't load says so and tries again; the others stay", async ({ page }) => {
  const { settings, nav } = await openSettings(page);
  let down = true;
  await page.route("**/api/templates", (route) => (down ? route.fulfill({ status: 500, json: { error: "The database is away" } }) : route.fallback()));
  await nav.getByRole("button", { name: "Writing", exact: true }).click();
  const card = settings.locator(".card", { has: page.getByRole("heading", { name: "Templates" }) });
  await expect(card.getByRole("alert")).toContainText("Couldn't load this: The database is away");
  await expect(settings.getByText("Undo send").first()).toBeVisible();
  down = false;
  await card.getByRole("button", { name: "Try again" }).click();
  await expect(card.getByRole("alert")).toHaveCount(0);
  await expect(card.getByText("No templates yet")).toBeVisible();
});

test("the settings menu can be resized, and its width is remembered", async ({ page }) => {
  const { settings, nav } = await openSettings(page);
  const edge = settings.getByRole("separator", { name: "Resize settings menu" });
  const before = (await nav.boundingBox())!.width;
  await edge.focus();
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowRight");
  const width = async () => Math.round((await nav.boundingBox())!.width);
  await expect.poll(width).toBeGreaterThan(before);
  const wide = await width();
  await page.reload();
  await page.getByRole("button", { name: "Account & settings" }).click();
  await expect.poll(width).toBe(wide);
});

test("on a phone the menu is a strip under the search, and every page fits", async ({ page }) => {
  const { settings, nav } = await openSettings(page);
  await page.setViewportSize({ width: 340, height: 740 }); // (a narrow one: some fonts are wider than others)
  await expect(nav.getByRole("searchbox", { name: "Search settings" })).toBeInViewport();
  const pages = nav.locator(".snav-menu .snav-item");
  if (SHOTS) {
    await page.setViewportSize({ width: 1440, height: 900 });
    for (let i = 0; i < (await pages.count()); i++) { await pages.nth(i).click(); await expect(settings.locator(".settings-panel .skeleton")).toHaveCount(0); await settings.screenshot({ path: `${SHOTS}/wide-${i}.png` }); }
    await page.setViewportSize({ width: 390, height: 844 });
  }
  for (let i = 0; i < (await pages.count()); i++) {
    await pages.nth(i).click();
    await expect(settings.locator(".settings-panel .skeleton")).toHaveCount(0);
    await expect.poll(() => settings.locator(".settings-panel").evaluate((el) => el.scrollWidth - el.clientWidth), `page ${i} is wider than the screen`).toBeLessThanOrEqual(1);
    expect((await nav.boundingBox())!.height, "the menu is one line").toBeLessThan(120);
    if (SHOTS) await settings.screenshot({ path: `${SHOTS}/phone-${i}.png` });
  }
});
