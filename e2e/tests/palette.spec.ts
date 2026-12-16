import { expect, test, type Page } from "@playwright/test";
import { E2E_PORT } from "../fixtures.ts";

/**
 * The command palette (⌘K / Ctrl+K), shortcuts changed in Settings, and a message in a browser window of its own: one list
 * of commands (shortcuts.ts) behind the keys, the palette and the list of shortcuts.
 */
const row = (page: Page, subject: string) => page.getByRole("region", { name: "Messages" }).getByText(subject, { exact: true });
const MOD = process.platform === "darwin" ? "Meta" : "Control";
const API = `http://127.0.0.1:${E2E_PORT}/api`;
async function inbox() {
  const [acct] = await (await fetch(`${API}/accounts`)).json() as { id: string }[];
  const folder = ((await (await fetch(`${API}/accounts/${acct!.id}/folders`)).json()) as any[]).find((f) => f.specialUse === "\\Inbox");
  return ((await (await fetch(`${API}/folders/${folder.id}/messages?threads=0`)).json()) as { items: any[] }).items;
}
const msg = async (subject: string) => (await inbox()).find((m) => m.subject === subject);

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => { try { localStorage.setItem("ncmail.pref.undoSend", "0"); } catch { /* fine */ } });
  await page.goto("/");
  await expect(row(page, "Lunch on Friday?")).toBeVisible();
});

test("the command palette finds folders, commands with their keys, and people, with the keyboard alone", async ({ page }) => {
  await page.keyboard.press(`${MOD}+k`);
  const palette = page.getByRole("dialog", { name: "Command palette" });
  const box = palette.getByRole("combobox");
  await expect(box).toBeFocused();
  // a folder, by a few of its letters
  await page.keyboard.type("snt");
  await expect(palette.getByRole("option").first()).toContainText("Sent");
  await page.keyboard.press("Enter");
  await expect(palette).toHaveCount(0);
  await expect(page.getByRole("navigation", { name: "Folders" }).locator(".nav-item.active")).toContainText("Sent");

  // a command on the open message, with its shortcut shown
  await page.keyboard.press("g");
  await page.keyboard.press("i");
  await row(page, "Holiday plans").click();
  await page.keyboard.press(`${MOD}+k`);
  await page.keyboard.type("star");
  const star = palette.getByRole("option", { name: /^Star/ });
  await expect(star).toBeVisible();
  await expect(star.locator("kbd").first()).toHaveText("s");
  await expect(star).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Enter");
  await expect.poll(async () => (await msg("Holiday plans")).flagged).toBe(true);
  await page.keyboard.press("s"); // and back (the key is the same command)
  await expect.poll(async () => (await msg("Holiday plans")).flagged).toBe(false);

  // arrows move, Esc closes and gives the focus back
  await page.keyboard.press(`${MOD}+k`);
  await page.keyboard.type("go to");
  const options = palette.getByRole("option");
  await expect(options.nth(1)).toBeVisible();
  await page.keyboard.press("ArrowDown");
  await expect(options.nth(1)).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Escape");
  await expect(palette).toHaveCount(0);

  // a person: write to them
  await page.keyboard.press(`${MOD}+k`);
  await page.keyboard.type("sam@");
  const write = palette.getByRole("option", { name: /^Write to Sam Example/ });
  await expect(write).toBeVisible();
  await write.click();
  const composer = page.getByRole("dialog", { name: "New message" });
  await expect(composer).toBeVisible();
  await expect(composer.locator(".rcpt-chip", { hasText: "Sam Example" })).toHaveAttribute("title", "sam@example.org");
  await composer.getByRole("button", { name: "Close" }).click();
  await expect(composer).toHaveCount(0);

  // whatever was typed can always be searched for
  await page.keyboard.press(`${MOD}+k`);
  await page.keyboard.type("invoice");
  await palette.getByRole("option", { name: "Search all mail for “invoice”" }).click();
  await expect(page.getByRole("searchbox", { name: "Search mail" })).toHaveValue("invoice");
});

test("a shortcut changed in Settings works at once, shows in the list of shortcuts, and can be reset", async ({ page }) => {
  await page.getByRole("button", { name: "Account & settings" }).click();
  const settings = page.getByRole("dialog", { name: "Settings" });
  await settings.getByRole("navigation", { name: "Settings" }).getByRole("button", { name: "Appearance and keyboard", exact: true }).click();
  await expect(settings.getByRole("heading", { name: "Keyboard shortcuts" })).toBeVisible();
  const archive = settings.locator('[data-command="archive"]');
  await archive.getByRole("button", { name: "Change the shortcut for Archive" }).click();
  await expect(archive.getByText("Press the new shortcut… (Esc to cancel)")).toBeVisible();
  // Esc cancels (and does not close Settings)
  await page.keyboard.press("Escape");
  await expect(archive.getByText("Press the new shortcut… (Esc to cancel)")).toHaveCount(0);
  await expect(settings).toBeVisible();
  // a key another command has: the clash is said
  await archive.getByRole("button", { name: "Change the shortcut for Archive" }).click();
  await page.keyboard.press("r");
  await expect(archive.getByText("(changed)")).toBeVisible();
  await expect(archive.getByRole("note")).toHaveText("r is also “Reply”.");
  // with a modifier: one key, saved at once
  await archive.getByRole("button", { name: "Change the shortcut for Archive" }).click();
  await page.keyboard.press("Alt+y");
  await expect(archive.locator(".sc-keys")).toHaveText(process.platform === "darwin" ? "⌥ Y" : "Alt Y");
  await expect(archive.getByRole("note")).toHaveCount(0);
  // Add gives it one more
  await archive.getByRole("button", { name: "Add a shortcut for Archive" }).click();
  await page.keyboard.press("Shift+e");
  await expect(archive.locator(".sc-keys kbd")).toHaveCount(4);
  await page.keyboard.press("Escape");
  await expect(settings).toHaveCount(0);

  // the list of shortcuts shows the new keys, e no longer archives
  await page.keyboard.press("?");
  const help = page.getByRole("dialog", { name: "Keyboard shortcuts" });
  const archiveRow = help.locator("dd", { hasText: /^Archive$/ });
  await expect(archiveRow).toBeVisible();
  await expect(help.locator("dt", { has: page.locator("kbd", { hasText: "Y" }) })).toHaveCount(1);
  await page.keyboard.press("Escape");
  await row(page, "Invoice 1042").click();
  await page.keyboard.press("e");
  await page.waitForTimeout(400);
  await expect(row(page, "Invoice 1042")).toBeVisible();
  // the palette shows it too
  await page.keyboard.press(`${MOD}+k`);
  await page.keyboard.type("archive");
  await expect(page.getByRole("dialog", { name: "Command palette" }).getByRole("option", { name: /^Archive/ }).locator("kbd").last()).toHaveText("Y");
  await page.keyboard.press("Escape");

  // Reset all asks first, then puts every shortcut back
  await page.getByRole("button", { name: "Account & settings" }).click();
  await settings.getByRole("navigation", { name: "Settings" }).getByRole("button", { name: "Appearance and keyboard", exact: true }).click();
  await settings.getByRole("button", { name: "Reset all…" }).click();
  const ask = page.getByRole("dialog", { name: "Reset every shortcut?" });
  await expect(ask.getByText("All commands get their original shortcuts back.")).toBeVisible();
  await ask.getByRole("button", { name: "Reset all" }).click();
  await expect(archive.getByText("(changed)")).toHaveCount(0);
  await expect(archive.locator(".sc-keys kbd").first()).toHaveText("e");
  await expect(settings.getByRole("button", { name: "Reset all…" })).toBeDisabled();
  await expect.poll(() => page.evaluate(() => localStorage.getItem("ncmail.pref.shortcuts"))).toBe("");
});

// (Invoice 1042 is read already: opening it changes nothing other tests look at)
test("a message opens in a new browser window with its actions, from ⌘O / Ctrl+O and from More", async ({ page, context }) => {
  await row(page, "Invoice 1042").click();
  await expect(page.locator(".reader").getByRole("heading", { name: "Invoice 1042" })).toBeVisible();
  const opened = context.waitForEvent("page");
  await page.keyboard.press(`${MOD}+o`);
  const win = await opened;
  await win.waitForLoadState();
  expect(new URL(win.url()).searchParams.get("message")).toBeTruthy();
  await expect(win.getByRole("heading", { name: "Invoice 1042" })).toBeVisible();
  // the reader's actions, but no list and no "Open in new window" there
  await expect(win.getByRole("toolbar", { name: "Message actions" }).getByRole("button", { name: "Archive" })).toBeVisible();
  await expect(win.getByRole("region", { name: "Messages" })).toHaveCount(0);
  await win.getByRole("toolbar", { name: "Message actions" }).getByRole("button", { name: "More" }).click();
  await expect(win.getByRole("menuitem", { name: "Print" })).toBeVisible();
  await expect(win.getByRole("menuitem", { name: /Open in new window/ })).toHaveCount(0);
  await win.keyboard.press("Escape");
  // star it there: the message changes (and back)
  await win.getByRole("button", { name: "Star" }).click();
  await expect.poll(async () => (await msg("Invoice 1042")).flagged).toBe(true);
  await win.getByRole("button", { name: "Remove star" }).click();
  await expect.poll(async () => (await msg("Invoice 1042")).flagged).toBe(false);
  // archived there: the window closes, and Mail's own window says so, with Undo
  const closed = win.waitForEvent("close");
  await win.getByRole("toolbar", { name: "Message actions" }).getByRole("button", { name: "Archive" }).click();
  await closed;
  await expect(page.getByText("Archived", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Undo" }).click();
  await expect.poll(async () => !!(await msg("Invoice 1042")), { timeout: 20_000 }).toBe(true);

  // from the reader's More menu, and a blocked window is said
  await row(page, "Holiday plans").click();
  const second = context.waitForEvent("page");
  await page.locator(".reader").getByRole("button", { name: "More" }).click();
  await page.getByRole("menuitem", { name: /Open in new window/ }).click();
  const win2 = await second;
  await expect(win2.getByRole("heading", { name: "Holiday plans" })).toBeVisible();
  await win2.close();
  await page.evaluate(() => { window.open = () => null; });
  await page.keyboard.press(`${MOD}+o`);
  await expect(page.getByText("A new window could not be opened.")).toBeVisible();
});
