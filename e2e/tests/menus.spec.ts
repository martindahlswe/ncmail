import { expect, test, type Page } from "@playwright/test";
import { E2E_PORT } from "../fixtures.ts";

/**
 * A message's right-click menu (a row of icons, then the rest, with keyboard submenus), "Make a filter from this message"
 * into the filter editor, and the composer's formatting toolbar on one line. Each test leaves the mailbox as it found it.
 */
const API = `http://127.0.0.1:${E2E_PORT}/api`;
const api = async <T = any>(path: string, init: RequestInit & { json?: unknown } = {}): Promise<T> => {
  const { json, ...rest } = init;
  const r = await fetch(`${API}${path}`, json !== undefined ? { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(json), ...rest } : rest);
  const text = await r.text();
  return (text ? JSON.parse(text) : undefined) as T;
};
const list = (page: Page) => page.getByRole("region", { name: "Messages" });
const row = (page: Page, subject: string) => list(page).getByText(subject, { exact: true });
const msg = async (subject: string) => {
  const [acct] = await api<{ id: string }[]>("/accounts");
  const inbox = (await api<any[]>(`/accounts/${acct!.id}/folders`)).find((f) => f.specialUse === "\\Inbox");
  return (await api<{ items: any[] }>(`/folders/${inbox.id}/messages?threads=0&limit=200`)).items.find((m) => m.subject === subject);
};
const active = (page: Page) => page.evaluate(() => (document.activeElement?.getAttribute("aria-label") || document.activeElement?.textContent || "").trim());

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => { try { localStorage.setItem("ncmail.pref.undoSend", "0"); } catch { /* fine */ } });
  await page.goto("/");
  await expect(row(page, "Holiday plans")).toBeVisible();
});

test("a message's menu: the everyday actions as icons, then the rest in order, by mouse and by keyboard", async ({ page }) => {
  await row(page, "Holiday plans").click({ button: "right" });
  const menu = page.locator(".ctx");
  const icons = menu.getByRole("group", { name: "Quick actions" });
  await expect(icons).toBeVisible();
  expect(await icons.getByRole("menuitem").evaluateAll((els) => els.map((e) => e.getAttribute("aria-label")))).toEqual(
    ["Reply", "Reply all", "Forward", "Archive", "Delete", "Mark as read", "Star"].map((x) => (x === "Mark as read" ? expect.stringMatching(/^Mark as (read|unread)$/) : x)));
  const items = await menu.locator(".ctx-panel:not(.ctx-sub) > .ctx-row > .menu-item .menu-label").allTextContents();
  const want = ["Snooze", "Move to", "Labels", "Report spam", "Sam Example", "Mute", "Forward as attachment", "Copy to", "Open in new window", "View source and headers", "Download as .eml"];
  expect(items.filter((x) => want.includes(x))).toEqual(want.filter((x) => items.includes(x)));
  for (const x of ["Snooze", "Move to", "Sam Example", "Mute", "Forward as attachment", "Copy to", "View source and headers"]) expect(items).toContain(x);

  // the sender's own submenu
  await menu.getByRole("menuitem", { name: /^Sam Example/ }).hover();
  const sub = menu.locator(".ctx-sub");
  for (const x of ["Find their messages", "Add to VIPs", "Make a filter from this message…"]) await expect(sub.getByRole("menuitem", { name: x })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);

  // by keyboard: the icons are one stop, Left and Right move along them, Enter runs one
  await page.mouse.move(1, 1); // (the pointer stays out of the way)
  await page.locator("button.msg", { hasText: "Holiday plans" }).focus();
  await page.keyboard.press("Shift+F10");
  await expect(icons).toBeVisible();
  await page.keyboard.press("ArrowDown");
  await expect.poll(() => active(page)).toBe("Reply");
  await page.keyboard.press("ArrowLeft");
  await expect.poll(() => active(page)).toBe("Star");
  await page.keyboard.press("Enter");
  await expect(menu).toHaveCount(0);
  await expect.poll(async () => (await msg("Holiday plans"))?.flagged, { timeout: 20_000 }).toBe(true);
  // and back, from the same place
  await page.locator("button.msg", { hasText: "Holiday plans" }).focus();
  await page.keyboard.press("Shift+F10");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowLeft");
  await expect.poll(() => active(page)).toBe("Remove star");
  await page.keyboard.press("Enter");
  await expect.poll(async () => (await msg("Holiday plans"))?.flagged, { timeout: 20_000 }).toBe(false);

  // a submenu from the keyboard: Right goes in, Left comes back
  await page.locator("button.msg", { hasText: "Holiday plans" }).focus();
  await page.keyboard.press("Shift+F10");
  for (let i = 0; i < 30 && !/^Sam Example/.test(await active(page)); i++) await page.keyboard.press("ArrowDown");
  expect(await active(page)).toMatch(/^Sam Example/);
  await page.keyboard.press("ArrowRight");
  await expect.poll(() => active(page)).toBe("Find their messages");
  await page.keyboard.press("ArrowLeft");
  await expect(menu.locator(".ctx-sub")).toHaveCount(0);
  await page.keyboard.press("Escape");
});

test("Make a filter from this message opens the filter editor with the ticked conditions", async ({ page }) => {
  const [acct] = await api<{ id: string }[]>("/accounts");
  // the test stack's Sieve service
  await api(`/accounts/${acct!.id}/sieve/connection`, { json: { host: "", port: 14190, security: "none" } });

  await row(page, "Lunch on Friday?").click({ button: "right" });
  await page.locator(".ctx").getByRole("menuitem", { name: /^Alex Example/ }).hover();
  await page.locator(".ctx-sub").getByRole("menuitem", { name: "Make a filter from this message…" }).click();
  const dialog = page.getByRole("dialog", { name: "Make a filter from this message" });
  await expect(dialog.getByText("Tick what new mail must match. You choose what happens to it, and can change the rule, in the filter editor next.")).toBeVisible();
  const from = dialog.getByRole("checkbox", { name: /^From is alex@example\.org/ });
  await expect(from).toBeChecked();
  await expect(dialog.getByRole("checkbox", { name: /^To or Cc is / })).not.toBeChecked();
  await expect(dialog.getByRole("checkbox", { name: "Any of these is enough" })).toHaveCount(0);
  await dialog.getByRole("checkbox", { name: /^Subject contains Lunch on Friday\?/ }).check();
  await dialog.getByRole("checkbox", { name: /^Any of these is enough/ }).check();
  await dialog.getByRole("button", { name: "Continue in the filter editor" }).click();
  await expect(dialog).toHaveCount(0);

  const settings = page.getByRole("dialog", { name: "Settings" });
  await expect(settings.getByRole("heading", { name: /Filters and vacation/ })).toBeVisible();
  const rule = settings.locator(".filter-rules .subcard").last();
  await expect(rule.getByRole("textbox", { name: "Rule name" })).toHaveValue("Alex Example");
  await expect(rule.getByRole("combobox", { name: "Match" })).toHaveValue("any");
  await expect(rule.getByRole("combobox", { name: "Field" })).toHaveCount(2);
  await expect(rule.getByRole("combobox", { name: "Field" }).nth(0)).toHaveValue("from");
  await expect(rule.getByRole("combobox", { name: "Test" }).nth(0)).toHaveValue("address-is");
  await expect(rule.getByRole("textbox", { name: "Value" }).nth(0)).toHaveValue("alex@example.org");
  await expect(rule.getByRole("combobox", { name: "Field" }).nth(1)).toHaveValue("subject");
  await expect(rule.getByRole("textbox", { name: "Value" }).nth(1)).toHaveValue("Lunch on Friday?");
  // the new conditions are offered there too
  for (const x of ["Other header…", "Message text", "To or Cc"]) await expect(rule.getByRole("combobox", { name: "Field" }).nth(1).locator("option", { hasText: x })).toHaveCount(1);
  await rule.getByRole("combobox", { name: "Field" }).nth(1).selectOption("header");
  await expect(rule.getByRole("textbox", { name: "Header name" })).toBeVisible();
  await rule.getByRole("combobox", { name: "Test" }).nth(1).selectOption("exists");
  await expect(rule.getByRole("textbox", { name: "Value" })).toHaveCount(1);
  // not saved: the rule is left out again
  await settings.getByRole("group", { name: "Unsaved changes" }).getByRole("button", { name: "Discard" }).click();
  await expect(settings.locator(".filter-rules .subcard")).toHaveCount(0);
  await page.getByRole("button", { name: "Close settings" }).click();

  // the reader's More menu and the command palette have it too
  await row(page, "Invoice 1042").click();
  await page.locator(".reader").getByRole("button", { name: "More" }).click();
  await page.getByRole("menuitem", { name: "Make a filter from this message…" }).click();
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);
  await page.keyboard.press("ControlOrMeta+k");
  await page.getByRole("dialog", { name: "Command palette" }).getByRole("combobox").fill("make a filter");
  await page.keyboard.press("Enter");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("checkbox", { name: /^From is billing@example\.org/ })).toBeChecked();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
});

test("the composer's formatting toolbar fits on one line at its usual width", async ({ page }) => {
  await page.getByRole("button", { name: "New message" }).click();
  const composer = page.getByRole("dialog", { name: "New message" });
  const bar = composer.getByRole("toolbar", { name: "Formatting" });
  await expect(bar).toBeVisible();
  const bold = (await bar.getByRole("button", { name: /^Bold/ }).boundingBox())!;
  const redo = (await bar.getByRole("button", { name: "Redo" }).boundingBox())!;
  expect(Math.abs(redo.y - bold.y)).toBeLessThan(4);
  expect((await bar.boundingBox())!.height).toBeLessThan(44);
  // the alignments are one menu now
  await bar.getByRole("button", { name: /^Alignment/ }).click();
  await expect(page.getByRole("menuitemcheckbox", { name: "Align left" })).toHaveAttribute("aria-checked", "true");
  await page.keyboard.press("Escape");
  // nothing written: closing asks nothing
  await composer.getByRole("button", { name: /^Close/ }).first().click();
  await expect(composer).toHaveCount(0);
});
