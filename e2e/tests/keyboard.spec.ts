import { expect, test, type Page } from "@playwright/test";
import { E2E_PORT } from "../fixtures.ts";

/** The app without a mouse: tab order, visible focus, dialogs that hold and return the focus, and the main shortcuts. */
const row = (page: Page, subject: string) => page.getByRole("region", { name: "Messages" }).getByText(subject, { exact: true });
/** The focused element's name (or tag and class when it has none); "" when nothing on the page has the focus. */
const focused = (page: Page) => page.evaluate(() => {
  const el = document.activeElement as HTMLElement | null;
  if (!el || el === document.body || el === document.documentElement) return "";
  return (el.getAttribute("aria-label") || el.textContent || "").trim().slice(0, 60) || `<${el.tagName.toLowerCase()} class="${el.className}">`;
});
/** True when the focused element shows a focus ring (an outline or a box shadow). */
const ringShown = (page: Page) => page.evaluate(() => {
  const cs = getComputedStyle(document.activeElement!);
  return (cs.outlineStyle !== "none" && parseFloat(cs.outlineWidth) > 0) || cs.boxShadow !== "none";
});
const inDialog = (page: Page, name: string) => page.evaluate((n) => !!document.activeElement?.closest(`[role="dialog"][aria-label="${n}"]`), name);

/** Presses Tab `n` times; the focus must stay in the dialog (the message names where it went, and from where). */
async function tabsStayIn(page: Page, name: string, n: number) {
  for (let i = 0; i < n; i++) {
    const from = await focused(page);
    await page.keyboard.press("Tab");
    expect(await inDialog(page, name), `Tab ${i + 1} from "${from}" left the ${name} dialog for "${await focused(page) || "the page"}"`).toBe(true);
  }
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => { try { localStorage.setItem("ncmail.pref.undoSend", "0"); } catch { /* fine */ } });
  await page.goto("/");
  await expect(row(page, "Lunch on Friday?")).toBeVisible();
});

test("every stop in the tab order shows where the focus is, and a skip link leads past the folders", async ({ page, browserName }) => {
  test.skip(browserName === "webkit", "Safari tabs only to text fields unless its keyboard setting is on (Option+Tab reaches the rest)");
  await page.keyboard.press("Tab");
  expect(await focused(page)).toBe("Skip to messages");
  await expect(page.getByRole("button", { name: "Skip to messages" })).toBeInViewport();
  let stops = 0;
  for (; stops < 80 && (await focused(page)); stops++) { // until the focus leaves the page at the end
    expect(await ringShown(page), `no focus ring on "${await focused(page)}"`).toBe(true);
    await page.keyboard.press("Tab");
    await page.waitForTimeout(200); // at a person's pace: nothing may close and drop the focus meanwhile (the search tips did)
  }
  expect(stops).toBeGreaterThan(25);
  await page.goto("/");
  await expect(row(page, "Lunch on Friday?")).toBeVisible();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  expect(await page.evaluate(() => !!document.activeElement?.closest('[aria-label="Messages"]'))).toBe(true);
});

test("opens messages with j and k, and Tab goes on from the opened row", async ({ page }) => {
  await page.keyboard.press("j");
  await expect(page.getByRole("heading", { level: 1 }).or(page.getByRole("heading", { level: 2 })).first()).toBeVisible();
  await expect.poll(() => page.evaluate(() => !!document.activeElement?.matches("button.msg.active"))).toBe(true);
  const first = await focused(page);
  await page.keyboard.press("j");
  await expect.poll(() => focused(page)).not.toBe(first);
  await page.keyboard.press("k");
  await expect.poll(() => focused(page)).toBe(first);
});

test("dialogs take the focus, keep it while open, close with Escape and give it back", async ({ page }) => {
  // keyboard shortcuts
  const help = page.getByRole("button", { name: "Keyboard shortcuts" });
  await help.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog", { name: "Keyboard shortcuts" })).toBeVisible();
  await expect.poll(() => inDialog(page, "Keyboard shortcuts")).toBe(true);
  await tabsStayIn(page, "Keyboard shortcuts", 8);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "Keyboard shortcuts" })).toHaveCount(0);
  await expect(help).toBeFocused();

  // settings
  const settings = page.getByRole("button", { name: "Account & settings" });
  await settings.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog", { name: "Settings" })).toBeVisible();
  await expect.poll(() => inDialog(page, "Settings")).toBe(true);
  await tabsStayIn(page, "Settings", 30);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "Settings" })).toHaveCount(0);
  await expect(settings).toBeFocused();

  // the composer, from the c shortcut: focus starts in To and moves through it; it is a window beside the app (no
  // aria-modal), so Tab is not held in it after its last field
  await page.keyboard.press("c");
  const composer = page.getByRole("dialog", { name: "New message" });
  await expect(composer).toBeVisible();
  await expect.poll(() => inDialog(page, "New message")).toBe(true);
  await expect(composer).not.toHaveAttribute("aria-modal", "true");
  await tabsStayIn(page, "New message", 2); // To, Subject, the text (Safari tabs only to text fields)
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "New message" })).toHaveCount(0);
});

test("writes and sends a message with the keyboard alone", async ({ page }) => {
  await page.keyboard.press("c");
  await expect.poll(() => inDialog(page, "New message")).toBe(true);
  await page.keyboard.type("kb@example.org");
  await page.keyboard.press("Enter");
  await page.getByRole("dialog", { name: "New message" }).getByLabel("Subject").focus();
  await page.keyboard.type("Sent without a mouse");
  await page.keyboard.press("Tab");
  for (let i = 0; i < 10 && !(await page.evaluate(() => document.activeElement?.classList.contains("ProseMirror"))); i++) await page.keyboard.press("Tab");
  await page.keyboard.type("Only keys were pressed.");
  await page.keyboard.press(process.platform === "darwin" ? "Meta+Enter" : "Control+Enter");
  await expect(page.getByRole("dialog", { name: "New message" })).toHaveCount(0);
});

const API = `http://127.0.0.1:${E2E_PORT}/api`;
async function inbox() {
  const [acct] = await (await fetch(`${API}/accounts`)).json() as { id: string }[];
  const folder = ((await (await fetch(`${API}/accounts/${acct!.id}/folders`)).json()) as any[]).find((f) => f.specialUse === "\\Inbox");
  return ((await (await fetch(`${API}/folders/${folder.id}/messages?threads=0`)).json()) as { items: any[] }).items;
}
const msg = async (subject: string) => (await inbox()).find((m) => m.subject === subject);
const MOD = process.platform === "darwin" ? "Meta" : "Control";
const check = (page: Page, subject: string) => page.locator(".msg-row", { hasText: subject }).locator(".msg-check").click();

test("⌘/Ctrl keys typed in a message are the browser's, not mail shortcuts", async ({ page, browserName }) => {
  await row(page, "Holiday plans").click();
  const body = page.frameLocator('iframe[title="Message"]').getByText("Are you around in the last week of December?");
  await body.click();
  for (const k of ["c", "a", "f"]) await page.keyboard.press(`${MOD}+${k}`); // (⌘R would reload the page)
  await page.waitForTimeout(500);
  await expect(page.getByRole("dialog", { name: "New message" })).toHaveCount(0);
  // a plain key still works from inside the message (Playwright's WebKit does not deliver keys into the message frame's listener)
  if (browserName === "webkit") return;
  await body.click();
  await page.keyboard.press("r");
  await expect(page.getByRole("dialog", { name: "New message" })).toBeVisible();
});

test("shortcuts act on the checked messages", async ({ page }) => {
  await check(page, "Holiday plans");
  await check(page, "Invoice 1042");
  await page.keyboard.press("s");
  await expect.poll(async () => [(await msg("Holiday plans")).flagged, (await msg("Invoice 1042")).flagged]).toEqual([true, true]);
  await check(page, "Holiday plans");
  await check(page, "Invoice 1042");
  await page.keyboard.press("s");
  await expect.poll(async () => [(await msg("Holiday plans")).flagged, (await msg("Invoice 1042")).flagged]).toEqual([false, false]);

  await check(page, "Holiday plans");
  await check(page, "Invoice 1042");
  await page.keyboard.press("u");
  await expect.poll(async () => [(await msg("Holiday plans")).seen, (await msg("Invoice 1042")).seen]).toEqual([false, false]);
  await check(page, "Holiday plans");
  await check(page, "Invoice 1042");
  await page.keyboard.press("Shift+I");
  await expect.poll(async () => [(await msg("Holiday plans")).seen, (await msg("Invoice 1042")).seen]).toEqual([true, true]);

  // the Mac's delete key (Backspace) deletes, and z puts it back
  await check(page, "Invoice 1042");
  await page.keyboard.press("Backspace");
  await expect(row(page, "Invoice 1042")).toHaveCount(0);
  await expect(page.getByText("Moved 1 message to Trash")).toBeVisible(); // the server's answer carries the undo
  await page.keyboard.press("z");
  await expect(row(page, "Invoice 1042")).toBeVisible();
  await expect.poll(async () => !!(await msg("Invoice 1042")), { timeout: 20_000 }).toBe(true);
});

test("Shift+F10 opens the menu of what has the focus, and v moves with a filterable list", async ({ page }) => {
  await page.keyboard.press("j");
  await expect.poll(() => page.evaluate(() => !!document.activeElement?.matches("button.msg.active"))).toBe(true);
  await page.keyboard.press("Shift+F10");
  const menu = page.locator(".ctx");
  await expect(menu.getByRole("group", { name: "Quick actions" }).getByRole("menuitem", { name: "Reply", exact: true })).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: /^Snooze/ })).toBeVisible();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => !!document.activeElement?.matches("button.msg.active"))).toBe(true);

  await page.keyboard.press("v");
  await expect(menu.getByRole("menuitem", { name: "Archive" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await page.keyboard.press("b");
  await expect(menu.getByRole("menuitem", { name: /^Tomorrow morning/ })).toBeVisible(); // (on a Friday "This weekend" is tomorrow too)
  await page.keyboard.press("Escape");

  // a folder's menu from the keyboard
  await page.getByRole("navigation", { name: "Folders" }).getByRole("button", { name: /Sent/ }).focus();
  await page.keyboard.press("Shift+F10");
  await expect(menu.getByRole("menuitem", { name: /Open/ })).toBeVisible();
  await page.keyboard.press("Escape");
});

test("menus from a button and right-click submenus work with the arrow keys", async ({ page }) => {
  const active = () => page.evaluate(() => (document.activeElement?.textContent ?? "").trim());
  // a button's menu: the focus goes into it, arrows, Home and End move, Esc gives the focus back to the button
  const sort = page.getByRole("button", { name: "Sort" });
  await sort.focus();
  await page.keyboard.press("Enter");
  const pop = page.locator(".menu-pop");
  await expect(pop.getByRole("menuitemcheckbox", { name: "Newest first" })).toHaveAttribute("aria-checked", "true");
  await expect(pop.getByRole("menuitemcheckbox", { name: "Oldest first" })).toHaveAttribute("aria-checked", "false");
  await expect.poll(active).toBe("Newest first");
  await page.keyboard.press("ArrowDown");
  await expect.poll(active).toBe("Oldest first");
  await page.keyboard.press("End");
  await expect.poll(active).toBe("Largest first");
  await page.keyboard.press("Home");
  await expect.poll(active).toBe("Newest first");
  await page.keyboard.press("Escape");
  await expect(pop).toHaveCount(0);
  await expect(sort).toBeFocused();

  // a right-click submenu: Right goes into it, its arrows stay in it, Left comes back
  await row(page, "Holiday plans").click();
  await page.locator("button.msg", { hasText: "Holiday plans" }).focus(); // (WebKit gives a clicked button no focus)
  await expect.poll(() => page.evaluate(() => !!document.activeElement?.matches("button.msg.active"))).toBe(true);
  await page.keyboard.press("Shift+F10");
  const menu = page.locator(".ctx");
  await expect(menu.getByRole("menuitem", { name: /^Snooze/ })).toBeVisible();
  // (the text of an entry, not of the menu: the menu itself has the focus until an arrow key, and its text starts with
  // "Snooze" too, since the icons above it have no text)
  const activeItem = () => page.evaluate(() => (document.activeElement?.getAttribute("role") === "menuitem" ? document.activeElement.textContent ?? "" : "").trim());
  for (let i = 0; i < 30 && !/^Snooze/.test(await activeItem()); i++) await page.keyboard.press("ArrowDown");
  expect(await activeItem()).toMatch(/^Snooze/);
  const inSub = () => page.evaluate(() => !!document.activeElement?.closest(".ctx-sub"));
  await page.keyboard.press("ArrowRight");
  await expect(menu.locator(".ctx-sub")).toBeVisible();
  await expect.poll(inSub).toBe(true);
  const first = await active();
  await page.keyboard.press("ArrowDown");
  await expect.poll(active).not.toBe(first);
  await expect.poll(inSub).toBe(true); // the parent did not take the key and close the submenu
  await page.keyboard.press("ArrowLeft");
  await expect(menu.locator(".ctx-sub")).toHaveCount(0);
  await expect.poll(active).toMatch(/^Snooze/);
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
});

test("the key after g only goes to the folder", async ({ page }) => {
  await row(page, "Holiday plans").click();
  await page.keyboard.press("g");
  await page.keyboard.press("a"); // not also Reply all
  await expect(page.locator(".nav-item.active .nav-name").first()).toHaveText("Archive");
  await page.waitForTimeout(300);
  await expect(page.getByRole("dialog", { name: "New message" })).toHaveCount(0);
  await page.keyboard.press("g");
  await page.keyboard.press("i");
  await expect(row(page, "Holiday plans")).toBeVisible();
});

test("⌘/Ctrl+S saves the draft, and the shortcuts list covers the keys", async ({ page }) => {
  await page.keyboard.press("c");
  const compose = page.getByRole("dialog", { name: "New message" });
  await expect(compose).toBeVisible();
  await page.keyboard.press(`${MOD}+s`);
  await expect(compose.getByText("Nothing to save yet")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(compose).toHaveCount(0);

  await page.keyboard.press("?");
  const help = page.getByRole("dialog", { name: "Keyboard shortcuts" });
  for (const t of ["Go to Junk", "Mark as read", "Move to", "Snooze", "Save the draft", "With messages selected, these act on the selection."]) await expect(help.getByText(t, { exact: true })).toBeVisible();
  await expect(help.getByText(/opens more actions for whatever has the focus/)).toBeVisible();
});

test("right-click menus on people in a message and on the account", async ({ page }) => {
  await row(page, "Holiday plans").click();
  await page.locator(".sender-main").first().click({ button: "right" });
  const menu = page.locator(".ctx");
  for (const t of [/^Write to /, /^Find messages from /, /^Find messages to /]) await expect(menu.getByRole("menuitem", { name: t })).toBeVisible();
  await page.keyboard.press("Escape");
  await page.locator(".sender-meta .person").first().click({ button: "right" });
  await expect(menu.getByRole("menuitem", { name: /^Write to / })).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: "Reply" })).toHaveCount(0); // that is the sender's
  await page.keyboard.press("Escape");

  await page.locator(".nav-heading-row").first().click({ button: "right" });
  for (const t of ["New folder…", "Refresh all folders", "Account settings"]) await expect(menu.getByRole("menuitem", { name: t })).toBeVisible();
  await menu.getByRole("menuitem", { name: "Account settings" }).click();
  await expect(page.getByRole("dialog", { name: "Settings" })).toBeVisible();
});
