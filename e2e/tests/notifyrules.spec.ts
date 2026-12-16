import { expect, test, type Page } from "@playwright/test";

/**
 * Settings › Notifications and privacy: which accounts and folders notify in Nextcloud, and quiet hours. The cards show only
 * for someone signed in through Nextcloud, so the test's sign-in state says so; the rules themselves are the service's.
 */
const DEFAULT_QUIET = { on: false, from: "18:00", to: "08:00", days: [0, 1, 2, 3, 4, 5, 6], allDay: [0, 6], vipsThrough: true, timeZone: "UTC" };
const rules = async (page: Page) => (await page.request.get("/api/notify-rules")).json();

test.afterEach(async ({ page }) => {
  // leave the rules as they were found
  const r = await rules(page);
  await page.request.patch("/api/notify-rules", { data: {
    accounts: Object.fromEntries(Object.keys(r.accounts).map((id) => [id, "all"])),
    folders: Object.fromEntries(Object.keys(r.folders).map((id) => [id, null])),
    quiet: DEFAULT_QUIET,
  } });
});

test("choose which accounts and folders notify, and quiet hours", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Account & settings" }).click();
  const settings = page.getByRole("dialog", { name: "Settings" });
  await expect(settings).toBeVisible();
  // from here on, the page asks as someone signed in through Nextcloud would (the app itself has started without a sign-in)
  await page.route("**/api/auth/me", async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, json: { ...(await res.json()), authRequired: true } });
  });
  await settings.getByRole("navigation", { name: "Settings" }).getByRole("button", { name: "Notifications and privacy", exact: true }).click();
  await expect(settings.getByText("New mail from these accounts")).toBeVisible();
  await expect(settings.getByText("With the split inbox on, only Important mail in the Inbox notifies")).toBeVisible();
  await expect(settings.getByRole("heading", { name: "VIPs" })).toBeVisible();

  // an account: only its VIPs' mail
  const which = settings.getByRole("combobox", { name: /^Which new mail of .* notifies$/ }).first();
  await expect(which).toHaveValue("all");
  await which.selectOption({ label: "Only from VIPs" });
  await expect.poll(async () => Object.values((await rules(page)).accounts)).toContain("vips");

  // folders: the Inbox notifies; another one when switched on
  await settings.getByRole("button", { name: "Choose folders" }).first().click();
  const folders = settings.getByRole("group", { name: /^Folders of .* that notify$/ }).first();
  await expect(folders.getByRole("checkbox", { name: "Inbox" })).toBeChecked();
  const other = folders.getByRole("checkbox").nth(1);
  await expect(other).not.toBeChecked();
  await other.check();
  await expect.poll(async () => Object.values((await rules(page)).folders)).toEqual([true]);
  await other.uncheck();
  await expect.poll(async () => (await rules(page)).folders).toEqual({});

  // quiet hours wait in a save bar
  const bar = settings.getByRole("group", { name: "Unsaved changes" });
  await settings.getByRole("checkbox", { name: /No banners or sounds for new mail at these times/ }).check();
  await expect(settings.getByText("New mail isn't shown as a notification then; the unread count still shows it.")).toBeVisible();
  await expect(bar).toBeVisible();
  await settings.getByRole("combobox", { name: "From" }).selectOption("22:30");
  await settings.getByRole("combobox", { name: "To" }).selectOption("06:45");
  await expect(settings.getByText("When the hours end the next morning, that morning is quiet too.")).toBeVisible();
  const allDay = settings.getByRole("group", { name: "Days that are quiet all day" });
  await expect(allDay.getByRole("button", { pressed: true })).toHaveCount(2); // Saturday and Sunday
  await allDay.getByRole("button", { name: "Mon" }).click();
  await expect(allDay.getByRole("button", { name: "Mon" })).toHaveAttribute("aria-pressed", "true");
  await settings.getByRole("group", { name: "Evenings with quiet hours" }).getByRole("button", { name: "Fri" }).click();
  await settings.getByRole("checkbox", { name: /VIPs still get through/ }).uncheck();
  await bar.getByRole("button", { name: "Save" }).click();
  await expect(bar).toHaveCount(0);
  const zone = await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
  expect((await rules(page)).quiet).toEqual({ on: true, from: "22:30", to: "06:45", days: [0, 1, 2, 3, 4, 6], allDay: [0, 1, 6], vipsThrough: false, timeZone: zone });

  // the saved hours come back as saved, times as the Dates and times setting shows them
  await settings.getByRole("navigation", { name: "Settings" }).getByRole("button", { name: "Reading", exact: true }).click();
  await settings.getByRole("navigation", { name: "Settings" }).getByRole("button", { name: "Notifications and privacy", exact: true }).click();
  await expect(settings.getByRole("combobox", { name: "From" })).toHaveValue("22:30");
  await expect(settings.getByRole("combobox", { name: "From" }).locator("option:checked")).toHaveText(/^(22:30|10:30\sPM)$/);
  await expect(settings.getByRole("combobox", { name: /^Which new mail of .* notifies$/ }).first()).toHaveValue("vips");
});
