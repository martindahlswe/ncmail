import { expect, test, type Page } from "@playwright/test";
import { E2E_PORT, E2E_USER } from "../fixtures.ts";

/**
 * The smart folders (Starred, Unread, VIPs), VIPs, muted conversations and "Remind me if no reply". Each test leaves the
 * mailbox, the VIPs and the reminders as it found them.
 */
const API = `http://127.0.0.1:${E2E_PORT}/api`;
const api = async <T = any>(path: string, init: RequestInit & { json?: unknown } = {}): Promise<T> => {
  const { json, ...rest } = init;
  const r = await fetch(`${API}${path}`, json !== undefined ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(json), ...rest } : rest);
  const text = await r.text();
  return (text ? JSON.parse(text) : undefined) as T;
};
const folderOf = async (special: string) => {
  const [acct] = await api<{ id: string }[]>("/accounts");
  return (await api<any[]>(`/accounts/${acct!.id}/folders`)).find((f) => f.specialUse === special);
};
const listOf = async (special: string) => (await api<{ items: any[] }>(`/folders/${(await folderOf(special)).id}/messages?threads=0&limit=200`)).items;
const list = (page: Page) => page.getByRole("region", { name: "Messages" });
const row = (page: Page, subject: string | RegExp) => list(page).getByText(subject, typeof subject === "string" ? { exact: true } : undefined);
const nav = (page: Page) => page.getByRole("navigation", { name: "Folders" });
const sidebar = (page: Page, name: string) => nav(page).getByRole("button", { name: new RegExp(`^${name}( \\d+)?$`) });
const toast = (page: Page, text: string | RegExp) => page.getByText(text).first();

/** Mail delivered for one test, mirrored, and deleted for good afterwards. */
async function deliverTo(box: string, msgs: any[]) {
  const { deliver } = await import(new URL("../../apps/api/test/helpers.ts", import.meta.url).href);
  await deliver(E2E_USER, box, msgs);
}
async function syncAndWait(special: string, has: (items: any[]) => boolean) {
  const f = await folderOf(special);
  await fetch(`${API}/folders/${f.id}/sync`, { method: "POST" });
  await expect.poll(async () => has(await listOf(special)), { timeout: 20_000 }).toBe(true);
}
async function removeForGood(match: RegExp) {
  const trash = await folderOf("\\Trash");
  for (const special of ["\\Inbox", "\\Archive", "\\Sent"]) {
    const f = await folderOf(special);
    await fetch(`${API}/folders/${f.id}/sync`, { method: "POST" });
    const ids = (await listOf(special)).filter((m) => match.test(m.subject)).map((m) => m.id);
    if (ids.length) await api("/messages/bulk", { json: { action: "delete", messageIds: ids } });
  }
  await fetch(`${API}/folders/${trash.id}/sync`, { method: "POST" });
  await expect.poll(async () => (await listOf("\\Trash")).some((m) => match.test(m.subject)), { timeout: 20_000 }).toBe(true);
  const trashed = (await listOf("\\Trash")).filter((m) => match.test(m.subject)).map((m) => m.id);
  await api("/messages/bulk", { json: { action: "delete", messageIds: trashed } });
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => { try { localStorage.setItem("ncmail.pref.undoSend", "0"); } catch { /* fine */ } });
  await page.goto("/");
  await expect(row(page, "Lunch on Friday?")).toBeVisible();
});

test("Starred and Unread list every account's mail, and Settings can hide them", async ({ page }) => {
  await sidebar(page, "Unread").click();
  await expect(list(page).getByRole("heading", { name: "Unread" })).toBeVisible();
  await expect(row(page, "Lunch on Friday?")).toBeVisible();
  await expect(row(page, "Invoice 1042")).toHaveCount(0);
  await expect(sidebar(page, "Unread")).toHaveText(/Unread\s*1/);

  await sidebar(page, "Starred").click();
  await expect(list(page).getByRole("heading", { name: "Starred" })).toBeVisible();
  await expect(page.getByText("No starred messages")).toBeVisible();

  await page.getByRole("button", { name: "Account & settings" }).click();
  const settings = page.getByRole("dialog", { name: "Settings" });
  await settings.getByRole("navigation", { name: "Settings" }).getByRole("button", { name: "Reading", exact: true }).click();
  await expect(settings.getByRole("heading", { name: "Smart folders" })).toBeVisible();
  await settings.getByRole("checkbox", { name: /^Starred/ }).uncheck();
  await page.getByRole("button", { name: "Close settings" }).click();
  await expect(sidebar(page, "Starred")).toHaveCount(0);
  await expect(sidebar(page, "Unread")).toBeVisible();
  // the open smart folder was switched off: back to the Inbox
  await expect(row(page, "Invoice 1042")).toBeVisible();
});

test("VIPs: added from a message, tagged in the list, with their own folder, and managed in Settings", async ({ page }) => {
  try {
    await row(page, "Holiday plans").click({ button: "right" });
    await page.locator(".ctx").getByRole("menuitem", { name: /^Sam Example/ }).hover(); // the sender's own submenu
    await page.locator(".ctx-sub").getByRole("menuitem", { name: "Add to VIPs" }).click();
    await expect(toast(page, "Sam Example is a VIP: their mail is in VIPs")).toBeVisible();
    const holiday = list(page).locator(".msg-row").filter({ hasText: "Holiday plans" });
    await expect(holiday.locator(".vip-tag")).toHaveText("VIP");
    await expect(list(page).locator(".msg-row").filter({ hasText: "Invoice 1042" }).locator(".vip-tag")).toHaveCount(0);

    await sidebar(page, "VIPs").click();
    await expect(list(page).getByRole("heading", { name: "VIPs" })).toBeVisible();
    await expect(row(page, "Holiday plans")).toBeVisible();
    await expect(row(page, "Invoice 1042")).toHaveCount(0);
    // the reader names the sender a VIP, and its menu takes it back
    await row(page, "Holiday plans").click();
    await expect(page.locator(".reader-head .vip-tag")).toBeVisible();

    await page.getByRole("button", { name: "Account & settings" }).click();
    const settings = page.getByRole("dialog", { name: "Settings" });
    await settings.getByRole("navigation", { name: "Settings" }).getByRole("button", { name: "Notifications and privacy", exact: true }).click();
    await expect(settings.getByRole("heading", { name: "VIPs" })).toBeVisible();
    await expect(settings.getByText("sam@example.org")).toBeVisible();
    await settings.getByRole("textbox", { name: "Email address of a VIP" }).fill("alex@example.org");
    await settings.getByRole("button", { name: "Add", exact: true }).click();
    await expect(settings.getByText("alex@example.org", { exact: true })).toBeVisible();
    await settings.getByRole("button", { name: "Remove Sam Example from VIPs" }).click();
    await expect(settings.getByText("sam@example.org")).toHaveCount(0);
    expect((await api("/vips")).vips.map((v: any) => v.address)).toEqual(["alex@example.org"]);
    await settings.getByRole("button", { name: "Remove alex@example.org from VIPs" }).click();
    await expect(settings.getByText("alex@example.org", { exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: "Close settings" }).click();
    // no VIPs left: their folder goes, and the list is back at the Inbox
    await expect(sidebar(page, "VIPs")).toHaveCount(0);
    await expect(row(page, "Invoice 1042")).toBeVisible();
  } finally {
    for (const a of ["sam@example.org", "alex@example.org"]) await fetch(`${API}/vips/${encodeURIComponent(a)}`, { method: "DELETE" });
  }
});

test("mutes a conversation: archived with Undo, a crossed-out bell, m to unmute", async ({ page }) => {
  const now = Date.now();
  await deliverTo("INBOX", [
    { subject: "Book club", messageId: "<book-1@t>", from: "Robin <robin@example.org>", text: "Next book?", date: new Date(now - 7_200_000) },
    { subject: "Re: Book club", messageId: "<book-2@t>", inReplyTo: "<book-1@t>", references: ["<book-1@t>"], from: "Kim <kim@example.org>", text: "Dune.", date: new Date(now - 3_600_000) },
  ]);
  try {
    await syncAndWait("\\Inbox", (items) => items.filter((m) => /Book club/.test(m.subject)).length === 2);
    await page.reload();
    const convo = row(page, /Book club/);
    await expect(convo).toHaveCount(1, { timeout: 20_000 });

    // from the row's menu, and back with Undo
    await convo.click({ button: "right" });
    await page.getByRole("menu").getByRole("menuitem", { name: /^Mute/ }).click();
    await expect(toast(page, "Muted the conversation and archived it")).toBeVisible();
    await expect(convo).toHaveCount(0);
    await page.getByRole("button", { name: "Undo" }).click();
    await expect.poll(async () => (await listOf("\\Inbox")).filter((m) => /Book club/.test(m.subject)).length, { timeout: 20_000 }).toBe(2);
    await expect(convo).toHaveCount(1, { timeout: 20_000 });
    await expect(list(page).locator(".msg-row").filter({ hasText: "Book club" }).locator(".muted-on")).toHaveCount(0);

    // from the reader's More menu
    await convo.click();
    await expect(page.getByRole("button", { name: "Collapse all" }).or(page.getByRole("button", { name: "Expand all" }))).toBeVisible();
    await page.getByRole("button", { name: "More" }).last().click();
    await page.getByRole("menuitem", { name: /^Mute conversation/ }).click();
    await expect(toast(page, "Muted the conversation and archived it")).toBeVisible();
    await expect(convo).toHaveCount(0);

    // in Archive it shows a crossed-out bell; m unmutes it
    await syncAndWait("\\Archive", (items) => items.filter((m) => /Book club/.test(m.subject)).length === 2);
    await sidebar(page, "Archive").click();
    const archived = list(page).locator(".msg-row").filter({ hasText: "Book club" });
    await expect(archived.locator(".muted-on")).toBeVisible({ timeout: 20_000 });
    await archived.getByText(/Book club/).click();
    await page.keyboard.press("m");
    await expect(toast(page, "Unmuted the conversation")).toBeVisible();
    await expect(archived.locator(".muted-on")).toHaveCount(0);
  } finally {
    await removeForGood(/Book club/);
  }
});

test("Remind me if no reply: on a sent message, listed under Waiting for reply, and in the composer", async ({ page }) => {
  await deliverTo("Sent", [{ subject: "Any news?", messageId: "<news-1@t>", from: `Me <${E2E_USER}>`, to: "Robin <robin@example.org>", text: "Did you hear back?", seen: true }]);
  try {
    await syncAndWait("\\Sent", (items) => items.some((m) => m.subject === "Any news?"));
    await expect(sidebar(page, "Waiting for reply")).toHaveCount(0);
    await nav(page).getByRole("button", { name: /^Sent/ }).click();
    await row(page, "Any news?").click();
    await expect(page.getByRole("heading", { name: "Any news?" })).toBeVisible();
    await page.getByRole("button", { name: "More" }).last().click();
    await page.getByRole("menuitem", { name: "Remind me if no reply…" }).click();
    await page.getByRole("menu").getByRole("menuitem", { name: /^In 3 days/ }).click();
    await expect(toast(page, /^Reminder set for .*If nobody replies by then, the message comes back to your Inbox\.$/)).toBeVisible();

    // in the sidebar while it waits; its list can open the message or cancel the reminder
    await expect(sidebar(page, "Waiting for reply")).toHaveText(/Waiting for reply\s*1/);
    await sidebar(page, "Waiting for reply").click();
    const dialog = page.getByRole("dialog", { name: "Waiting for reply" });
    await expect(dialog.getByText("Any news?")).toBeVisible();
    await expect(dialog.getByText(/To robin@example\.org · sent .* · back in your Inbox .* if nobody replies/)).toBeVisible();
    await dialog.getByRole("button", { name: "Cancel reminder" }).click();
    await expect(toast(page, "Reminder cancelled")).toBeVisible();
    await expect(dialog.getByText("No message is waiting for a reply. Choose “Remind me if no reply” when you write one, or on a message you sent.")).toBeVisible();
    await dialog.getByRole("button", { name: "Close" }).click();
    await expect(sidebar(page, "Waiting for reply")).toHaveCount(0);

    // the composer: the bell next to Send, and what Send asks for
    let sent: any = null;
    await page.route("**/api/accounts/*/send", async (route) => { sent = route.request().postDataJSON(); await route.fulfill({ json: { ok: true } }); });
    await page.getByRole("button", { name: "New message" }).click();
    const to = page.getByRole("textbox", { name: "To" });
    await expect(async () => {
      if (!(await page.locator(".rcpt-chip").count())) { await to.fill("robin@example.org"); await to.press("Enter"); }
      await expect(page.locator(".rcpt-chip", { hasText: "robin@example.org" })).toBeVisible({ timeout: 1000 });
    }).toPass({ timeout: 10_000 });
    await page.getByRole("textbox", { name: "Subject" }).fill("Checking in");
    await page.getByRole("button", { name: "Remind me if no reply" }).click();
    await page.getByRole("menuitemcheckbox", { name: "Next week" }).click();
    await expect(page.getByText("If nobody replies within a week of sending, the message comes back to your Inbox.")).toBeVisible();
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await expect.poll(() => sent?.followUpAt ?? null).not.toBeNull();
    expect(Date.parse(sent.followUpAt) - Date.now()).toBeGreaterThan(6 * 86_400_000);
  } finally {
    for (const f of await api<any[]>("/follow-ups")) await fetch(`${API}/follow-ups/${f.id}`, { method: "DELETE" });
    await removeForGood(/^Any news\?$/);
  }
});
