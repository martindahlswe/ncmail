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
