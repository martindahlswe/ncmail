import { expect, test, type Page } from "@playwright/test";
import { E2E_PORT, E2E_USER } from "../fixtures.ts";

/**
 * The message list, the folder tree and the reader working together: what opens next, who sent mail went to, unread
 * counts, moving folders, the split inbox's invitation, the conversation header. Each test removes what it added.
 */
const API = `http://127.0.0.1:${E2E_PORT}/api`;
const api = async <T = any>(path: string, init: RequestInit & { json?: unknown } = {}): Promise<T> => {
  const { json, ...rest } = init;
  const r = await fetch(`${API}${path}`, json !== undefined ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(json), ...rest } : rest);
  const text = await r.text();
  return (text ? JSON.parse(text) : undefined) as T;
};
const accountId = async () => (await api<{ id: string }[]>("/accounts"))[0]!.id;
const folders = async () => api<any[]>(`/accounts/${await accountId()}/folders`);
const folderOf = async (special: string) => (await folders()).find((f) => f.specialUse === special);
const listOf = async (id: string) => (await api<{ items: any[] }>(`/folders/${id}/messages?threads=0&limit=200`)).items;
const list = (page: Page) => page.getByRole("region", { name: "Messages" });
const row = (page: Page, subject: string) => list(page).getByText(subject, { exact: true });
const nav = (page: Page) => page.getByRole("navigation", { name: "Folders" });
const folderButton = (page: Page, name: string) => nav(page).getByRole("button", { name: new RegExp(`^${name}( \\d+)*$`) });
const MARK = /\[lr\]/;

/** Mail put in a folder on the server, and mirrored. */
async function put(folder: { id: string; path: string }, msgs: any[]) {
  const { deliver } = await import(new URL("../../apps/api/test/helpers.ts", import.meta.url).href);
  await deliver(E2E_USER, folder.path, msgs);
  const has = async () => { await fetch(`${API}/folders/${folder.id}/sync`, { method: "POST" }); return (await listOf(folder.id)).filter((m) => MARK.test(m.subject)).length; };
  await expect.poll(has, { timeout: 20_000, intervals: [500] }).toBeGreaterThanOrEqual(msgs.length);
}
/** Everything these tests added, into Trash and out of it for good. */
async function cleanUp() {
  const trash = await folderOf("\\Trash");
  for (const f of await folders()) {
    if (!f.selectable || f.id === trash.id) continue;
    const ids = (await listOf(f.id)).filter((m) => MARK.test(m.subject)).map((m) => m.id);
    if (ids.length) await api("/messages/bulk", { json: { action: "delete", messageIds: ids } });
  }
  await expect.poll(async () => {
    await fetch(`${API}/folders/${trash.id}/sync`, { method: "POST" });
    const ids = (await listOf(trash.id)).filter((m) => MARK.test(m.subject)).map((m) => m.id);
    if (ids.length) await api("/messages/bulk", { json: { action: "delete", messageIds: ids } });
    return ids.length;
  }, { timeout: 20_000, intervals: [1000] }).toBe(0);
}
const at = (h: number) => new Date(Date.UTC(2026, 10, 22, h));

test("opens the next message when the open one is deleted, and the one above when it was the last", async ({ page }) => {
  await put(await folderOf("\\Inbox"), ["One", "Two", "Three"].map((s, i) => ({ subject: `${s} [lr]`, from: `Kim <kim${i}@example.org>`, text: `Body of ${s}`, date: at(12 - i) })));
  try {
    await page.goto("/");
    await row(page, "One [lr]").click();
    const title = (s: string) => page.locator(".reader").getByRole("heading", { name: s });
    await expect(title("One [lr]")).toBeVisible();
    await page.keyboard.press("#");
    await expect(row(page, "One [lr]")).toHaveCount(0);
    await expect(title("Two [lr]")).toBeVisible();
    // several at once, the open one among them: past the others that went
    await list(page).locator(".msg-row", { hasText: "Two [lr]" }).getByRole("checkbox").check({ force: true });
    await list(page).locator(".msg-row", { hasText: "Three [lr]" }).getByRole("checkbox").check({ force: true });
    await list(page).getByRole("button", { name: /^Archive/ }).click();
    await expect(row(page, "Three [lr]")).toHaveCount(0);
    await expect(page.locator(".reader h2").first()).not.toContainText("[lr]");
    await expect(page.locator(".reader h2").first()).toBeVisible();
  } finally { await cleanUp(); }
});

test("Sent shows who a message went to, in every layout and in a search", async ({ page }) => {
  // dated now: the list only draws the rows in view, and other tests have sent mail before this one
  const sent = await folderOf("\\Sent");
  await put(sent, [{ subject: "Minutes [lr]", from: `Me <${E2E_USER}>`, to: "Ada Lovelace <ada@example.org>, grace@example.org", text: "Here they are.", date: new Date(), seen: true }]);
  try {
    await page.goto("/");
    await folderButton(page, "Sent").click();
    const line = list(page).locator(".msg-row", { hasText: "Minutes [lr]" });
    await expect(line.locator(".msg-from")).toContainText("To: Ada Lovelace, grace@example.org");
    const view = async (entry: string) => {
      await page.getByRole("button", { name: "View: layout and reading pane" }).click();
      await page.getByRole("menu").getByRole("menuitemcheckbox", { name: entry, exact: true }).or(page.getByRole("menu").getByRole("menuitem", { name: entry, exact: true })).click();
    };
    await view("Table");
    await expect(list(page).locator(".table-head")).toContainText("To");
    await expect(line).toContainText("Ada Lovelace, grace@example.org");
    await view("Comfortable");
    await page.getByRole("searchbox", { name: "Search mail" }).fill("Minutes");
    await expect(line.locator(".msg-from")).toContainText("To: Ada Lovelace");
  } finally { await cleanUp(); }
});

test("moves a folder by dragging it and from its menu, with Undo, and shows unread mail inside a closed one", async ({ page }) => {
  const acct = await accountId();
  const make = (body: object) => api<{ id: string; path: string }>(`/accounts/${acct}/folders`, { json: body });
  const projects = await make({ name: "Projects" }), alpha = await make({ name: "Alpha", parentId: projects.id }), clients = await make({ name: "Clients" });
  const pathOf = async (id: string) => (await folders()).find((f) => f.id === id)?.path;
  try {
    const full = (await folders()).find((f) => f.id === alpha.id);
    await put(full, [{ subject: "Inside [lr]", from: "Kim <kim@example.org>", text: "x", date: at(8) }]);
    await page.goto("/");
    // closed, with unread mail further in: an outlined number that opens the way to it
    const inside = nav(page).locator(".nav-row", { hasText: "Projects" }).locator(".nav-count.inside");
    await expect(inside).toHaveText("1");
    await expect(inside).toHaveAttribute("title", /Projects\/Alpha: 1/);
    await inside.click();
    const alphaRow = nav(page).locator(".nav-item", { hasText: "Alpha" });
    await expect(alphaRow).toHaveClass(/unread/);
    await expect(alphaRow.locator(".nav-count")).toHaveText("1");

    await alphaRow.dragTo(nav(page).locator(".nav-item", { hasText: "Clients" }));
    await expect(page.getByText("Moved Alpha into Clients.")).toBeVisible();
    await expect.poll(() => pathOf(alpha.id)).toBe("Clients/Alpha");
    await page.getByRole("button", { name: "Undo" }).click();
    await expect(page.getByText("Moved Alpha back.")).toBeVisible();
    await expect.poll(() => pathOf(alpha.id)).toBe("Projects/Alpha");

    await expect(alphaRow).toBeVisible();
    await alphaRow.click({ button: "right" });
    await page.getByRole("menuitem", { name: "Move folder to" }).click();
    await page.getByRole("menuitem", { name: "Top level" }).click();
    await expect(page.getByText("Moved Alpha to the top level.")).toBeVisible();
    await expect.poll(() => pathOf(alpha.id)).toBe("Alpha");
    // Inbox and the other special folders stay where they are
    await folderButton(page, "Inbox").click({ button: "right" });
    await expect(page.getByRole("menuitem", { name: "Move folder to" })).toHaveCount(0);
  } finally {
    await cleanUp();
    for (const f of [alpha, projects, clients]) await api(`/folders/${f.id}?permanent=1`, { method: "DELETE" }).catch(() => {});
  }
});

test("mail dragged onto a folder moves there, and the next message opens", async ({ page }) => {
  await put(await folderOf("\\Inbox"), ["Drag me", "Stay"].map((s, i) => ({ subject: `${s} [lr]`, from: `Kim <kim${i}@example.org>`, text: s, date: at(12 - i) })));
  try {
    await page.goto("/");
    await row(page, "Drag me [lr]").click();
    await expect(page.locator(".reader").getByRole("heading", { name: "Drag me [lr]" })).toBeVisible();
    await list(page).locator(".msg-row", { hasText: "Drag me [lr]" }).dragTo(folderButton(page, "Archive"));
    await expect(row(page, "Drag me [lr]")).toHaveCount(0);
    await expect(page.locator(".reader").getByRole("heading", { name: "Stay [lr]" })).toBeVisible();
    const archive = await folderOf("\\Archive");
    await expect.poll(async () => (await listOf(archive.id)).some((m) => m.subject === "Drag me [lr]"), { timeout: 20_000 }).toBe(true);
  } finally { await cleanUp(); }
});

test("the Inbox offers the split inbox once: Not now puts it away for good", async ({ page }) => {
  await page.goto("/");
  const strip = page.getByRole("note").filter({ hasText: "Try the split inbox." });
  await expect(strip.getByRole("button", { name: "Turn on" })).toBeVisible();
  await strip.getByRole("button", { name: "Not now" }).click();
  await expect(strip).toHaveCount(0);
  await folderButton(page, "Sent").click();
  await folderButton(page, "Inbox").click();
  await expect(row(page, "Lunch on Friday?")).toBeVisible();
  await expect(strip).toHaveCount(0);
});

test("a conversation says what it is about and who is in it, and shows its newest message first when asked", async ({ page }) => {
  const id = (n: number) => `<lr-${n}@t>`;
  await put(await folderOf("\\Inbox"), [
    { subject: "[External] Offer [lr]", messageId: id(1), from: "Anna Lind <anna@example.org>", text: "First words", date: at(9), seen: true },
    { subject: "Re: [External] Offer [lr]", messageId: id(2), inReplyTo: id(1), references: [id(1)], from: `Me <${E2E_USER}>`, text: "Second words", date: at(10), seen: true },
    { subject: "Re: [External] Offer [lr]", messageId: id(3), inReplyTo: id(2), references: [id(1), id(2)], from: "Anna Lind <anna@example.org>", text: "Third words", date: at(11), seen: true },
  ]);
  try {
    await page.goto("/");
    await list(page).getByText(/Offer \[lr\]/).first().click();
    const head = page.locator(".thread-head");
    await expect(head.getByRole("heading", { name: "Offer [lr]", exact: true })).toBeVisible();
    await expect(head.getByText("External", { exact: true })).toBeVisible();
    await expect(head).toContainText("Anna Lind and you");
    await expect(head).toContainText("3 messages");
    const cards = page.locator(".thread-list .thread-card");
    await expect(cards.last()).not.toHaveClass(/collapsed/);
    await head.getByRole("button", { name: "Oldest first" }).click();
    await page.getByRole("menu").getByText("Newest first", { exact: true }).click();
    await expect(cards.first()).not.toHaveClass(/collapsed/);
    await expect(cards.last()).toHaveClass(/collapsed/);
    await head.getByRole("button", { name: "Expand all" }).click();
    await expect(page.locator(".thread-list .thread-card.collapsed")).toHaveCount(0);
    await expect(head.getByRole("button", { name: "Collapse all" })).toBeVisible();
    // the same choice in Settings
    await page.getByRole("button", { name: "Account & settings" }).click();
    await page.getByRole("button", { name: "Reading", exact: true }).click();
    const choice = page.getByLabel("In an opened conversation");
    await expect(choice).toHaveValue("newest");
    await choice.selectOption("oldest");
  } finally { await cleanUp(); }
});

test("says where forwarded mail came from, and which address a reply goes out from", async ({ page }) => {
  await put(await folderOf("\\Inbox"), [{ subject: "Passed on [lr]", from: "Kim <kim@example.org>", to: "Info <info@old.test>", text: "x", date: at(9), headers: { "X-Forwarded-For": `info@old.test ${E2E_USER}`, "X-Forwarded-To": E2E_USER, "Delivered-To": E2E_USER } }]);
  try {
    await page.goto("/");
    await row(page, "Passed on [lr]").click();
    await expect(page.locator(".forwarded-line")).toHaveText(`Forwarded to you from info@old.test · replies go from ${E2E_USER}`, { useInnerText: true });
  } finally { await cleanUp(); }
});

test("wide mail is shrunk to fit the reading pane, down to 60%", async ({ page }) => {
  const wide = (w: number) => `<div style="width:${w}px;background:#eee">A fixed layout of ${w} pixels</div>`;
  await put(await folderOf("\\Inbox"), [
    { subject: "Wide [lr]", from: "Kim <kim1@example.org>", html: wide(900), date: at(11) },
    { subject: "Very wide [lr]", from: "Kim <kim2@example.org>", html: wide(3000), date: at(10) },
  ]);
  try {
    await page.goto("/");
    const zoom = () => page.locator(".reader iframe").first().evaluate((f) => parseFloat((f as HTMLIFrameElement).contentDocument?.body?.style.zoom || "1"));
    await row(page, "Wide [lr]").click();
    await expect.poll(zoom).toBeLessThan(1);
    expect(await zoom()).toBeGreaterThan(0.6);
    expect(await page.locator(".reader iframe").first().evaluate((f) => { const d = (f as HTMLIFrameElement).contentDocument!.documentElement; return d.scrollWidth - d.clientWidth; })).toBeLessThanOrEqual(1);
    await row(page, "Very wide [lr]").click();
    await expect.poll(zoom).toBe(0.6);
  } finally { await cleanUp(); }
});

test("an invitation lists who is invited with their answers, and an unconfirmed change can be applied", async ({ page }) => {
  let linked = true;
  const added: string[] = [];
  await page.route(/\/api\/messages\/[^/]+\/invite$/, (route) => route.fulfill({ json: {
    method: "REQUEST", summary: "Planning", start: "2026-12-08T09:00:00 Asia/Tokyo", end: "2026-12-08T10:00:00 Asia/Tokyo", startAt: Date.UTC(2026, 11, 8), endAt: Date.UTC(2026, 11, 8, 1), allDay: false, location: "", status: "CONFIRMED",
    organizer: { email: "ada@example.org", name: "Ada" }, attendees: 2, description: "", linked, calendarName: linked ? "Work" : "", imported: linked ? "imported" : null, answer: linked ? "accepted" : "", newer: linked, calendarAppUrl: null,
    invited: [{ email: "ada@example.org", name: "Ada", answer: "", organizer: true }, { email: "kim@example.org", name: "Kim", answer: "declined", organizer: false }],
  } }));
  await page.route(/\/invite\/add$/, (route) => { added.push(route.request().method()); return route.fulfill({ json: {} }); });
  await page.route(/\/api\/messages\/[^/?]+(\?|$)/, async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const r = await route.fetch();
    const body = await r.json();
    await route.fulfill({ response: r, json: body && typeof body === "object" && "id" in body ? { ...body, hasInvite: true } : body });
  });
  await page.goto("/");
  await row(page, "Holiday plans").click();
  const banner = page.locator(".sec", { hasText: "Invitation: Planning" });
  await expect(banner).toContainText("This update isn't in your calendar yet");
  await expect(banner).not.toContainText("Asia/Tokyo"); // the time here, not the sender's
  await banner.getByRole("button", { name: "2 people" }).click();
  await expect(banner.getByRole("listitem")).toHaveText(["Ada (organizer)", "Kim (not going)"]);
  await banner.getByRole("button", { name: "Apply update" }).click();
  await expect(page.getByText("Your calendar now has this version.")).toBeVisible();
  expect(added).toEqual(["POST"]);
  linked = false;
  await page.evaluate(() => window.dispatchEvent(new Event("ncmail:refresh")));
  await banner.getByRole("button", { name: "Calendars and contacts…" }).click();
  await expect(page.getByRole("dialog", { name: "Settings" })).toBeVisible();
});

test("without a mail account it says so, and offers to add one", async ({ page }) => {
  await page.route(/\/api\/accounts$/, (route) => route.fulfill({ json: [] }));
  await page.goto("/");
  await page.getByRole("button", { name: "Close settings" }).click();
  await expect(page.getByText("No mail account yet")).toBeVisible();
  await page.getByRole("button", { name: "Add account", exact: true }).last().click();
  await expect(page.getByRole("dialog", { name: "Settings" })).toBeVisible();
});

test("the shortcut list opens at its top, and a question on a phone keeps its own size", async ({ page }) => {
  await page.goto("/");
  await expect(row(page, "Lunch on Friday?")).toBeVisible();
  await page.keyboard.press("?");
  const help = page.getByRole("dialog", { name: "Keyboard shortcuts" });
  await expect(help.locator(".help-intro")).toBeFocused();
  expect(await help.evaluate((d) => d.scrollTop)).toBe(0);
  await expect(help.locator(".keys-or").first()).toHaveText("or");
  await page.keyboard.press("Escape");
  await page.setViewportSize({ width: 390, height: 780 });
  await page.getByRole("button", { name: "Menu", exact: true }).click();
  await folderButton(page, "Inbox").click({ button: "right" });
  await page.getByRole("menuitem", { name: "New folder inside…" }).click();
  const box = (await page.getByRole("dialog").last().boundingBox())!;
  expect(box.height).toBeLessThan(400);
  expect(box.y).toBeGreaterThan(100);
  await page.keyboard.press("Escape");
});
