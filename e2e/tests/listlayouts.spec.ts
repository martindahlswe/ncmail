import { expect, test, type Page } from "@playwright/test";

/**
 * How the message list looks: its four layouts, where the reading pane goes, the Table layout's columns, date headings,
 * and the head's View and Filter menus. Every choice is kept in this browser, so each test starts from the defaults.
 */

const list = (page: Page) => page.getByRole("region", { name: "Messages" });
const row = (page: Page, subject: string) => list(page).getByText(subject, { exact: true });
const pane = (page: Page) => page.locator("section.list-pane");
const viewMenu = (page: Page) => page.getByRole("button", { name: "View: layout and reading pane" });
/** Chooses an entry of the head's View menu. */
async function view(page: Page, entry: string) {
  await viewMenu(page).click();
  await page.getByRole("menu").getByRole("menuitemcheckbox", { name: entry, exact: true }).or(page.getByRole("menu").getByRole("menuitem", { name: entry, exact: true })).click();
}
const rowHeight = async (page: Page, subject: string) => (await row(page, subject).locator("xpath=ancestor::div[contains(@class,'msg-row')]").boundingBox())!.height;

/** The list's answers get a preview for every message, and Holiday plans a sender the server could not confirm. */
async function decorate(page: Page, asked: string[] = []) {
  await page.route("**/api/folders/*/messages*", async (route) => {
    const url = route.request().url();
    asked.push(url);
    // uncompressed: Firefox asks for zstd, which route.fetch() hands over still compressed
    const r = await route.fetch({ headers: { ...route.request().headers(), "accept-encoding": "identity" } });
    const body = await r.json();
    const items = body.items.map((i: any) => ({
      ...i, ...(url.includes("preview=1") ? { preview: `Preview of ${i.subject}` } : {}), ...(i.subject === "Holiday plans" ? { unverified: true } : {}),
    }));
    await route.fulfill({ response: r, json: { ...body, items } });
  });
}

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
});

test("the default list is unchanged: comfortable rows with sender pictures, the reading pane on the right", async ({ page }) => {
  await page.goto("/");
  await expect(row(page, "Lunch on Friday?")).toBeVisible();
  await expect(pane(page)).toHaveClass(/layout-comfortable/);
  await expect(pane(page)).not.toHaveClass(/no-pics/);
  expect(await rowHeight(page, "Lunch on Friday?")).toBe(68);
  await expect(page.locator(".mail")).toHaveClass(/pane-right/);
  await expect(list(page).locator(".msg-av").first()).toBeVisible();
});

test("the old Compact density is the comfortable layout without pictures", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("ncmail.pref.density", "compact"));
  await page.goto("/");
  await expect(row(page, "Lunch on Friday?")).toBeVisible();
  await expect(pane(page)).toHaveClass(/layout-comfortable/);
  await expect(pane(page)).toHaveClass(/no-pics/);
  expect(await rowHeight(page, "Lunch on Friday?")).toBe(52);
  await expect(list(page).locator(".msg-av")).toHaveCount(0);
});

test("the View menu switches layouts: Compact on one line, With preview with the start of the text", async ({ page }) => {
  const asked: string[] = [];
  await decorate(page, asked);
  await page.goto("/");
  await expect(row(page, "Lunch on Friday?")).toBeVisible();
  await expect(list(page).getByText("Not verified")).toHaveCount(1);
  await expect(list(page).getByText("Not verified")).toHaveAttribute("title", /could not confirm/);

  await view(page, "Compact");
  await expect(pane(page)).toHaveClass(/layout-compact/);
  await expect(list(page).getByText("– Preview of Invoice 1042", { exact: true })).toBeVisible(); // the subject, then the text
  expect(await rowHeight(page, "Invoice 1042")).toBe(34);
  await expect(list(page).locator(".msg-av")).toHaveCount(0);

  await view(page, "With preview");
  await expect(pane(page)).toHaveClass(/layout-preview/);
  await expect(list(page).locator(".msg-preview", { hasText: "Preview of Holiday plans" })).toBeVisible();
  expect(await rowHeight(page, "Holiday plans")).toBe(102);
  expect(asked.some((u) => u.includes("preview=1"))).toBe(true);
  await view(page, "Preview text: 1 line");
  await expect.poll(() => rowHeight(page, "Holiday plans")).toBe(84);

  // what a row shows: the attachment icon and labels can be turned off
  await view(page, "Sender pictures");
  await expect(list(page).locator(".msg-av")).toHaveCount(0);
  await viewMenu(page).click();
  await expect(page.getByRole("menuitemcheckbox", { name: "Labels" })).toHaveAttribute("aria-checked", "true");
  await page.keyboard.press("Escape");

  // and it is remembered
  await page.reload();
  await expect(pane(page)).toHaveClass(/layout-preview/);
  await expect(pane(page)).toHaveClass(/no-pics/);
});

test("the reading pane goes below the list or over it, and Esc comes back", async ({ page }) => {
  await page.goto("/");
  await expect(row(page, "Holiday plans")).toBeVisible();

  await view(page, "Reading pane below");
  await expect(page.locator(".mail")).toHaveClass(/pane-below/);
  await row(page, "Holiday plans").click();
  await expect(page.frameLocator('iframe[title="Message"]').getByText("last week of December")).toBeVisible();
  const listBox = (await pane(page).boundingBox())!, readerBox = (await page.locator("section.reader-pane").boundingBox())!;
  expect(readerBox.y).toBeGreaterThanOrEqual(listBox.y + listBox.height - 1);
  expect(listBox.width).toBeGreaterThan(800);
  // the divider between them moves with the keyboard
  const divider = page.getByRole("separator", { name: "Resize message list" });
  await expect(divider).toHaveAttribute("aria-orientation", "horizontal");
  await divider.focus();
  const before = Number(await divider.getAttribute("aria-valuenow"));
  await page.keyboard.press("ArrowDown");
  await expect(divider).toHaveAttribute("aria-valuenow", String(before + 16));

  await view(page, "No reading pane");
  await expect(page.locator(".mail")).toHaveClass(/pane-off/);
  await page.keyboard.press("Escape"); // (the message from before closes)
  await expect(page.locator("section.reader-pane")).toBeHidden();
  await row(page, "Holiday plans").click();
  await expect(page.locator("section.reader-pane")).toBeVisible();
  await expect(page.getByRole("button", { name: "Back to the list" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator("section.reader-pane")).toBeHidden();
  await expect(row(page, "Holiday plans")).toBeVisible();
  await row(page, "Invoice 1042").click();
  await page.getByRole("button", { name: "Back to the list" }).click();
  await expect(row(page, "Invoice 1042")).toBeVisible();
});

test("the Table layout: sortable, resizable and reorderable columns, chosen with a right-click", async ({ page }) => {
  await page.goto("/");
  await expect(row(page, "Holiday plans")).toBeVisible();
  await view(page, "Table");
  await expect(pane(page)).toHaveClass(/layout-table/);
  await expect(page.locator(".mail")).toHaveClass(/pane-below/); // the table wants the width
  const head = page.getByRole("group", { name: "Columns" });
  for (const c of ["From", "Subject", "Date", "Size"]) await expect(head.getByText(c, { exact: true })).toBeVisible();
  await expect(head.getByText("Folder", { exact: true })).toHaveCount(0);
  // the Sort menu gives way to the headings
  await expect(page.getByRole("button", { name: /^Sort/ })).toHaveCount(0);

  // sorting by a heading
  await head.getByRole("button", { name: "Subject" }).click();
  await expect(head.getByRole("button", { name: "Subject" })).toHaveAttribute("aria-pressed", "true");
  const subjects = async () => list(page).locator(".msg-row .msg-subject").allTextContents();
  await expect.poll(subjects).toEqual(["Holiday plans", "Invoice 1042", "Lunch on Friday?", "Weekly status: a long table"]);
  await head.getByRole("button", { name: "Date" }).click();
  await expect(head.getByRole("button", { name: "Date" })).toHaveAttribute("aria-pressed", "true");

  // resizing From with the keyboard
  const handle = head.getByRole("separator", { name: "Width of From" });
  await expect(handle).toHaveAttribute("aria-valuenow", "200");
  await handle.focus();
  await page.keyboard.press("ArrowRight");
  await expect(handle).toHaveAttribute("aria-valuenow", "216");
  const fromCell = list(page).locator(".msg-row .msg-from").first();
  await expect.poll(async () => Math.round((await fromCell.boundingBox())!.width)).toBe(216);

  // the column chooser: right-click on the headings
  await head.getByText("Subject", { exact: true }).click({ button: "right" });
  const chooser = page.getByRole("dialog", { name: "Columns" });
  await expect(chooser).toBeVisible();
  await chooser.getByRole("checkbox", { name: "Folder" }).check();
  await expect(head.getByText("Folder", { exact: true })).toBeVisible();
  await chooser.getByRole("checkbox", { name: "Size" }).uncheck();
  await expect(head.getByText("Size", { exact: true })).toHaveCount(0);
  await expect(chooser.getByRole("checkbox", { name: /Subject/ })).toBeDisabled();
  // reordering: Date to the left of From
  for (let i = 0; i < 5; i++) await chooser.getByRole("button", { name: "Move Date up" }).click();
  const order = async () => (await head.locator(".th-cell").allTextContents()).map((t) => t.trim()).filter(Boolean);
  await expect.poll(order).toEqual(["Date", "From", "Subject", "Labels", "Folder"]);
  await chooser.getByRole("button", { name: "Reset columns" }).click();
  await expect.poll(order).toEqual(["From", "Subject", "Labels", "Date", "Size"]);
  await expect(handle).toHaveAttribute("aria-valuenow", "200");
  await page.keyboard.press("Escape");
  await expect(chooser).toHaveCount(0);

  // also from the View menu
  await view(page, "Columns…");
  await expect(page.getByRole("dialog", { name: "Columns" })).toBeVisible();
});

test("group by date puts headings over the list", async ({ page }) => {
  await page.clock.setFixedTime(new Date("2026-11-21T15:00:00Z")); // the seeded mail is from the day before
  await page.goto("/");
  await expect(row(page, "Holiday plans")).toBeVisible();
  await expect(list(page).getByRole("heading", { name: "Yesterday" })).toHaveCount(0);
  await view(page, "Group by date");
  await expect(list(page).getByRole("heading", { name: "Yesterday" })).toBeVisible();
  await expect(list(page).locator(".list-group")).toHaveCount(1);
});

test("the Filter menu filters the list and is highlighted while it does", async ({ page }) => {
  await page.goto("/");
  await expect(row(page, "Holiday plans")).toBeVisible();
  const filter = page.locator(".list-filter");
  await expect(filter).not.toHaveClass(/\bon\b/);
  await expect(page.getByRole("group", { name: "Filter" })).toHaveCount(0); // (no row of buttons any more)
  await filter.getByRole("button", { name: "Filter" }).click();
  await page.getByRole("menuitemcheckbox", { name: "Unread" }).click();
  await expect(filter).toHaveClass(/\bon\b/);
  await expect(filter.getByRole("button")).toHaveText("Unread");
  await expect(row(page, "Lunch on Friday?")).toBeVisible();
  await expect(row(page, "Holiday plans")).toHaveCount(0);
  await filter.getByRole("button").click();
  await page.getByRole("menuitemcheckbox", { name: "All" }).click();
  await expect(filter).not.toHaveClass(/\bon\b/);
  await expect(row(page, "Holiday plans")).toBeVisible();
});

test("More in Settings opens Appearance and keyboard, with the same choices", async ({ page }) => {
  await page.goto("/");
  await expect(row(page, "Holiday plans")).toBeVisible();
  await view(page, "More in Settings…");
  const settings = page.getByRole("dialog", { name: "Settings" });
  await expect(settings.getByRole("heading", { level: 2, name: "Appearance and keyboard" })).toBeVisible();
  await expect(settings.getByRole("heading", { name: "Message list" })).toBeVisible();
  await settings.getByRole("button", { name: /^Compact/ }).click();
  await expect(settings.getByRole("button", { name: /^Compact/ })).toHaveAttribute("aria-pressed", "true");
  await settings.getByRole("group", { name: "Reading pane" }).getByRole("button", { name: "Below" }).click();
  expect(await page.evaluate(() => [localStorage.getItem("ncmail.pref.listLayout"), localStorage.getItem("ncmail.pref.readingPane")])).toEqual(["compact", "below"]);
});
