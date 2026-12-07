import { expect, test } from "@playwright/test";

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
  await open("Notifications and privacy", "Remember my last view");
  await open("Appearance and keyboard", "List density");
  await expect(settings.getByRole("radiogroup", { name: "Theme" })).toBeVisible();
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
  const ask = page.getByRole("alertdialog", { name: "Discard your changes to the account details?" });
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
  await settings.getByRole("navigation", { name: "Settings" }).getByRole("button", { name: "Appearance and keyboard", exact: true }).click();
  const group = settings.getByRole("radiogroup", { name: "Theme" });
  await expect(group.getByRole("radio")).toHaveCount(11);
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
