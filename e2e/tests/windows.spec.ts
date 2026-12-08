import { expect, test, type Locator, type Page } from "@playwright/test";
import { E2E_PORT, MAILPIT } from "../fixtures.ts";

/**
 * Windows inside the app (FloatWindow.tsx): the composer, the event and contact editors and the attachment viewer move by
 * their header and resize from their edges, keep their size and place per kind, and stay inside the app. The composer
 * leaves the rest of the app usable; the others are modal. Under 820px wide they are full-screen sheets, as before.
 */
const row = (page: Page, subject: string) => page.getByRole("region", { name: "Messages" }).getByText(subject, { exact: true });
const frameOf = (dialog: Locator) => dialog.locator("xpath=..");
const box = async (l: Locator) => { const b = (await l.boundingBox())!; return { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height) }; };
async function drag(page: Page, from: { x: number; y: number }, by: { x: number; y: number }) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x + by.x / 2, from.y + by.y / 2, { steps: 4 });
  await page.mouse.move(from.x + by.x, from.y + by.y, { steps: 4 });
  await page.mouse.up();
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => { try { localStorage.setItem("ncmail.pref.undoSend", "0"); } catch { /* fine */ } });
});

test("the composer opens at the bottom right, moves by its header, resizes, and opens where it was left", async ({ page }) => {
  await page.goto("/");
  await expect(row(page, "Lunch on Friday?")).toBeVisible();
  await page.getByRole("button", { name: "New message" }).click();
  const composer = page.getByRole("dialog", { name: "New message" });
  const frame = frameOf(composer);
  await expect(composer).toBeVisible();
  // no backdrop, and not modal
  await expect(page.locator(".modal-backdrop")).toHaveCount(0);
  const start = await box(frame);
  expect(start.x + start.w).toBe(1440 - 16);
  expect(start.y + start.h).toBe(900 - 16);

  // pressed on a button in the header, it does not move
  const close = composer.getByRole("button", { name: "Close" });
  const cb = (await close.boundingBox())!;
  await page.mouse.move(cb.x + cb.width / 2, cb.y + cb.height / 2);
  await page.mouse.down();
  await page.mouse.move(cb.x - 200, cb.y - 200, { steps: 4 });
  await page.mouse.move(cb.x - 300, cb.y - 300, { steps: 4 });
  await page.mouse.up();
  await expect(composer).toBeVisible();
  expect(await box(frame)).toEqual(start);

  // by the header: it moves
  await drag(page, { x: start.x + 200, y: start.y + 20 }, { x: -300, y: -200 });
  const moved = await box(frame);
  expect(moved).toEqual({ ...start, x: start.x - 300, y: start.y - 200 });

  // by the grip in the bottom-right corner: it resizes
  await expect(page.locator(".float-grip")).toBeVisible();
  await drag(page, { x: moved.x + moved.w - 8, y: moved.y + moved.h - 8 }, { x: 120, y: 80 });
  const grown = await box(frame);
  expect(grown).toEqual({ ...moved, w: moved.w + 120, h: moved.h + 80 });
  // from the left edge: wider to the left, the right edge stays
  await drag(page, { x: grown.x - 1, y: grown.y + grown.h / 2 }, { x: -50, y: 0 });
  const wider = await box(frame);
  expect(wider).toEqual({ ...grown, x: grown.x - 50, w: grown.w + 50 });
  // never smaller than the minimum
  await drag(page, { x: wider.x + wider.w - 8, y: wider.y + wider.h - 8 }, { x: -2000, y: -2000 });
  const least = await box(frame);
  expect(least.w).toBe(360);
  expect(least.h).toBe(240);
  // never out of the app
  await drag(page, { x: least.x + 100, y: least.y + 20 }, { x: -3000, y: -3000 });
  expect(await box(frame)).toMatchObject({ x: 8, y: 8 });
  await drag(page, { x: 8 + 100, y: 8 + 20 }, { x: 400, y: 200 });
  const kept = await box(frame);

  // the rest of the app stays usable beside it
  await row(page, "Holiday plans").click();
  await expect(page.getByRole("heading", { name: "Holiday plans" })).toBeVisible();
  await expect(composer).toBeVisible();

  // closed and opened again, also after a reload: where it was left
  await composer.getByRole("button", { name: "Close" }).click();
  await expect(composer).toHaveCount(0);
  await page.reload();
  await page.getByRole("button", { name: "New message" }).click();
  await expect(composer).toBeVisible();
  expect(await box(frame)).toEqual(kept);

  // the app's window gets smaller: the composer stays inside it
  await page.setViewportSize({ width: 700 + 200, height: 500 });
  await expect.poll(async () => { const b = await box(frame); return b.x + b.w <= 900 - 8 && b.y + b.h <= 500 - 8 && b.x >= 8 && b.y >= 8; }).toBe(true);
});

test("keys typed in the composer are its own, and the app's keys work beside it", async ({ page }) => {
  await page.goto("/");
  await expect(row(page, "Lunch on Friday?")).toBeVisible();
  await page.keyboard.press("c");
  const composer = page.getByRole("dialog", { name: "New message" });
  await expect(composer).toBeVisible();
  // a mail shortcut pressed on a button of the composer does nothing to the mailbox
  await composer.getByRole("button", { name: "Close" }).focus();
  await page.keyboard.press("g");
  await page.keyboard.press("a");
  await page.waitForTimeout(300);
  await expect(page.locator(".nav-item.active .nav-name").first()).toHaveText("Inbox");
  // in the app, Esc and the shortcuts are the app's: the composer stays open
  await row(page, "Holiday plans").click();
  await page.keyboard.press("g");
  await page.keyboard.press("a");
  await expect(page.locator(".nav-item.active .nav-name").first()).toHaveText("Archive");
  await expect(composer).toBeVisible();
  await page.keyboard.press("g");
  await page.keyboard.press("i");
  // and Esc in the composer still closes it
  await composer.getByRole("textbox", { name: "Subject" }).focus();
  await page.keyboard.press("Escape");
  await expect(composer).toHaveCount(0);
});

test("the contact editor is modal over a light backdrop, and moves and keeps its place", async ({ page }) => {
  await page.addInitScript(() => { try { localStorage.setItem("ncmail.mode", "mail"); } catch { /* fine */ } });
  await page.route("**/api/auth/me", async (route) => {
    const r = await route.fetch();
    await route.fulfill({ response: r, json: { ...(await r.json()), desktop: true } });
  });
  await page.route("**/api/addressbook/**", (route) => {
    const u = new URL(route.request().url());
    if (u.pathname.endsWith("/books")) return route.fulfill({ json: [{ id: "b1", name: "Contacts", account: "Nextcloud", nextcloud: true, enabled: true, readOnly: false, count: 0, syncedAt: null }] });
    if (u.pathname.endsWith("/cards")) return route.fulfill({ json: { cards: [], errors: [] } });
    return route.continue();
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Contacts", exact: true }).click();
  await page.getByRole("button", { name: "New contact" }).click();
  const editor = page.getByRole("dialog", { name: "New contact" });
  await expect(editor).toBeVisible();
  await expect(editor).toHaveAttribute("aria-modal", "true");
  const backdrop = page.locator(".modal-backdrop.float-backdrop");
  await expect(backdrop).toBeVisible();
  expect(await backdrop.evaluate((el) => getComputedStyle(el).backgroundColor)).toBe("rgba(8, 10, 14, 0.14)");

  const frame = frameOf(editor);
  const start = await box(frame);
  // centred until it is moved
  expect(Math.abs(start.x + start.w / 2 - 720)).toBeLessThanOrEqual(1);
  await drag(page, { x: start.x + 160, y: start.y + 20 }, { x: -200, y: 0 });
  const moved = await box(frame);
  expect(moved).toMatchObject({ x: start.x - 200, y: start.y });
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem("ncmail.win.contact")!))).toEqual(moved);
  // its place is its own: the composer's is not touched
  expect(await page.evaluate(() => localStorage.getItem("ncmail.win.compose"))).toBeNull();

  // a press on the backdrop closes it, as before
  await page.mouse.click(1420, 880);
  await expect(editor).toHaveCount(0);
  await page.getByRole("button", { name: "New contact" }).click();
  expect(await box(frame)).toEqual(moved);
});

test("under 820px wide the windows are full-screen sheets that do not move", async ({ page }) => {
  await page.setViewportSize({ width: 600, height: 800 });
  await page.addInitScript(() => { try { localStorage.setItem("ncmail.win.compose", JSON.stringify({ x: 40, y: 40, w: 500, h: 400 })); } catch { /* fine */ } });
  await page.goto("/");
  await page.locator(".fab").click();
  const composer = page.getByRole("dialog", { name: "New message" });
  await expect(composer).toBeVisible();
  await expect(page.locator(".float-grip, .float-edge")).toHaveCount(0);
  // the whole page (less a scroll bar, where the browser shows one)
  const page_ = await page.evaluate(() => ({ x: 0, y: 0, w: document.documentElement.clientWidth, h: document.documentElement.clientHeight }));
  expect(await box(composer)).toEqual(page_);
  await drag(page, { x: 200, y: 20 }, { x: 100, y: 100 });
  expect(await box(composer)).toEqual(page_);
});

// ---- "Open in a new window" ----
const API = `http://127.0.0.1:${E2E_PORT}/api`;
const api = async <T = any>(path: string, init?: RequestInit): Promise<T> => (await fetch(`${API}${path}`, init)).json() as Promise<T>;
async function drafts() {
  const [acct] = await api<{ id: string }[]>("/accounts");
  const folder = (await api<any[]>(`/accounts/${acct!.id}/folders`)).find((f) => f.specialUse === "\\Drafts");
  return { account: acct!.id, items: (await api<{ items: any[] }>(`/folders/${folder.id}/messages?threads=0`)).items };
}
async function dropDrafts(subject: RegExp) {
  const d = await drafts();
  for (const m of d.items.filter((m) => subject.test(m.subject))) await fetch(`${API}/accounts/${d.account}/drafts/${m.uid}`, { method: "DELETE" });
}
async function write(page: Page, subject: string) {
  await page.getByRole("button", { name: "New message" }).click();
  const composer = page.getByRole("dialog", { name: "New message" });
  const to = composer.getByRole("textbox", { name: "To" });
  await expect(async () => {
    if (!(await composer.locator(".rcpt-chip").count())) { await to.fill("pat@example.net"); await to.press("Enter"); }
    await expect(composer.locator(".rcpt-chip", { hasText: "pat@example.net" })).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout: 10_000 });
  await composer.getByRole("textbox", { name: "Subject" }).fill(subject);
  await composer.locator(".ProseMirror").click();
  await page.keyboard.type("Written in the app, finished in a window.");
  return composer;
}
async function popOut(page: Page, composer: Locator) {
  const [popup] = await Promise.all([page.waitForEvent("popup"), composer.getByRole("button", { name: "Open in a new window" }).click()]);
  const solo = popup.getByRole("main", { name: "New message" });
  await expect(solo).toBeVisible();
  return { popup, solo };
}

test("opens the message in a window of its own, sends it from there, and Undo in the app opens it again", async ({ page }) => {
  await page.addInitScript(() => { try { localStorage.setItem("ncmail.pref.undoSend", "10"); } catch { /* fine */ } });
  await page.goto("/");
  await expect(row(page, "Lunch on Friday?")).toBeVisible();
  const subject = `Pop-out ${Date.now().toString(36)}`;
  const composer = await write(page, subject);
  const { popup, solo } = await popOut(page, composer);

  // the message moved over: the composer in the app is gone, the draft is saved, and the window carries everything
  await expect(composer).toHaveCount(0);
  await expect(solo.getByRole("textbox", { name: "Subject" })).toHaveValue(subject);
  await expect(solo.locator(".rcpt-chip", { hasText: "pat@example.net" })).toBeVisible();
  await expect(solo.locator(".ProseMirror")).toContainText("Written in the app, finished in a window.");
  expect(await solo.locator(".ProseMirror [data-signature]").count()).toBeLessThanOrEqual(1); // not signed twice
  await expect(popup).toHaveTitle(subject);
  await expect(solo.getByRole("button", { name: "Open in a new window" })).toHaveCount(0);
  await expect.poll(async () => (await drafts()).items.filter((m) => m.subject === subject).length).toBe(1);
  // the window fills with the composer
  const inner = await popup.evaluate(() => ({ w: document.documentElement.clientWidth, h: document.documentElement.clientHeight }));
  expect(await box(solo)).toEqual({ x: 0, y: 0, ...inner });

  // sent from the window: it closes, and the app says so, with Undo
  await solo.locator(".ProseMirror").click();
  await popup.keyboard.type(" More.");
  const closed = popup.waitForEvent("close");
  await solo.getByRole("button", { name: "Send", exact: true }).click();
  await closed;
  const toast = page.locator(".toast", { hasText: "Sending…" });
  await expect(toast).toBeVisible();
  await toast.getByRole("button", { name: "Undo" }).click();
  const again = page.getByRole("dialog", { name: "New message" });
  await expect(again.getByRole("textbox", { name: "Subject" })).toHaveValue(subject);
  await expect(again.locator(".ProseMirror")).toContainText("finished in a window. More.");
  // nothing went out
  const r = await (await fetch(`${MAILPIT}/api/v1/search?query=${encodeURIComponent(`subject:"${subject}"`)}`)).json() as { messages: unknown[] | null };
  expect(r.messages ?? []).toHaveLength(0);

  await again.getByRole("button", { name: "Delete draft…" }).click();
  await page.getByRole("button", { name: /^Delete/ }).last().click();
  await expect(again).toHaveCount(0);
  await dropDrafts(new RegExp(`^${subject}$`));
});

test("a window of its own keeps what was written when it is closed, and its Close asks as in the app", async ({ page }) => {
  await page.goto("/");
  await expect(row(page, "Lunch on Friday?")).toBeVisible();
  const subject = `Pop-out kept ${Date.now().toString(36)}`;
  const { popup, solo } = await popOut(page, await write(page, subject));
  await expect.poll(async () => (await drafts()).items.some((m) => m.subject === subject)).toBe(true);

  // Close in the window: the same question as in the app; "Discard" deletes a message that was never saved by choice
  await solo.getByRole("textbox", { name: "Subject" }).fill(`${subject} b`);
  await solo.getByRole("button", { name: "Close" }).click();
  await expect(popup.getByText("Save this draft?")).toBeVisible();
  await popup.keyboard.press("Escape"); // goes on writing

  // the window closed by the system, with a change not saved yet: kept as the draft
  await solo.getByRole("textbox", { name: "Subject" }).fill(`${subject} c`);
  await popup.close({ runBeforeUnload: true });
  await expect.poll(async () => (await drafts()).items.map((m) => m.subject), { timeout: 15_000 }).toContain(`${subject} c`);
  await dropDrafts(new RegExp(`^${subject}`));
});

test("a reloaded composer window says where the message is", async ({ page }) => {
  await page.goto("/?compose=00000000-0000-4000-8000-000000000000");
  await expect(page.getByText("This message is no longer here. If it was saved, it is in Drafts.")).toBeVisible({ timeout: 25_000 });
});

test("in the desktop app on a Mac, the window's header leaves room for the window buttons and moves the window", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "the desktop app is Chromium");
  await page.context().addInitScript(() => {
    (window as any).ncmailDesktop = { native: { chrome: true, accent: null, platform: "darwin" }, onNavigate() {}, ready() {}, setNativeLook() {}, onAccent() {} };
  });
  await page.goto("/");
  await expect(row(page, "Lunch on Friday?")).toBeVisible();
  const subject = `Pop-out native ${Date.now().toString(36)}`;
  await page.getByRole("button", { name: "New message" }).click();
  const composer = page.getByRole("dialog", { name: "New message" });
  await composer.getByRole("textbox", { name: "Subject" }).fill(subject);
  const { popup, solo } = await popOut(page, composer);
  const head = solo.locator(".modal-head");
  expect(await head.evaluate((el) => getComputedStyle(el).paddingLeft)).toBe("80px");
  expect(await head.evaluate((el) => (getComputedStyle(el) as any).webkitAppRegion ?? getComputedStyle(el).getPropertyValue("-webkit-app-region"))).toBe("drag");
  expect(await solo.getByRole("button", { name: "Close" }).evaluate((el) => (getComputedStyle(el) as any).webkitAppRegion ?? getComputedStyle(el).getPropertyValue("-webkit-app-region"))).toBe("no-drag");
  // the window closes and nothing is left behind
  await solo.getByRole("button", { name: "Delete draft…" }).click();
  const closed = popup.waitForEvent("close");
  await popup.getByRole("button", { name: /^Delete/ }).last().click();
  await closed;
  await dropDrafts(new RegExp(`^${subject}$`));
});
