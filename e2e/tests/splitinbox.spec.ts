import { expect, test, type Page } from "@playwright/test";
import { E2E_PORT, E2E_USER } from "../fixtures.ts";

/**
 * The split inbox and the Screener. Each test switches it off again, forgets its decisions and removes the mail it added,
 * so the other tests (and the theme pictures) see the usual Inbox.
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
const row = (page: Page, subject: string) => list(page).getByText(subject, { exact: true });
const tabs = (page: Page) => page.getByRole("tablist", { name: "Inbox" });
const tabButton = (page: Page, name: string) => tabs(page).getByRole("tab", { name: new RegExp(`^${name}`) });
const screenerRow = (page: Page, who: string) => page.getByRole("list", { name: "Senders waiting in the Screener" }).getByRole("listitem").filter({ hasText: who });
const MARK = /\[split\]/;

/** Syncs a folder and waits until that is done. */
async function synced(special: string) {
  const f = await folderOf(special);
  await fetch(`${API}/folders/${f.id}/sync`, { method: "POST" });
  await expect.poll(async () => (await api<any>(`/folders/${f.id}`)).syncing, { timeout: 20_000 }).toBe(false);
}
async function removeForGood() {
  const trash = await folderOf("\\Trash");
  for (const special of ["\\Inbox", "\\Junk"]) {
    await synced(special);
    const ids = (await listOf(special)).filter((m) => MARK.test(m.subject)).map((m) => m.id);
    if (ids.length) await api("/messages/bulk", { json: { action: "delete", messageIds: ids } });
  }
  await fetch(`${API}/folders/${trash.id}/sync`, { method: "POST" });
  await expect.poll(async () => (await listOf("\\Trash")).some((m) => MARK.test(m.subject)), { timeout: 20_000 }).toBe(true);
  const trashed = (await listOf("\\Trash")).filter((m) => MARK.test(m.subject)).map((m) => m.id);
  await api("/messages/bulk", { json: { action: "delete", messageIds: trashed } });
}

test.beforeEach(async ({ page }) => {
  const { deliver } = await import(new URL("../../apps/api/test/helpers.ts", import.meta.url).href);
  const at = (h: number) => new Date(Date.UTC(2026, 10, 21, h));
  await deliver(E2E_USER, "INBOX", [
    { subject: "Weekly digest [split]", from: "Digest <news@digest.test>", date: at(9), headers: { "List-Unsubscribe": "<mailto:leave@digest.test>", "List-Id": "Digest <digest.test>" } },
    { subject: "Your order shipped [split]", from: "Shop <noreply@shop.test>", date: at(10) },
    { subject: "Nice to meet you [split]", from: "New Person <new.person@first.test>", date: at(11) },
    { subject: "A question [split]", from: "Other Stranger <other.stranger@first.test>", date: at(12) },
  ]);
  const inbox = await folderOf("\\Inbox");
  await fetch(`${API}/folders/${inbox.id}/sync`, { method: "POST" });
  await expect.poll(async () => (await listOf("\\Inbox")).filter((m) => MARK.test(m.subject)).length, { timeout: 20_000 }).toBe(4);
  await page.addInitScript(() => { try { localStorage.setItem("ncmail.pref.undoSend", "0"); } catch { /* fine */ } });
  await page.goto("/");
  await expect(row(page, "Lunch on Friday?")).toBeVisible();
});

test.afterEach(async () => {
  await api("/screener", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ splitInbox: false }) });
  for (const d of await api<any[]>("/screener/decisions")) await api(`/screener/${encodeURIComponent(d.address)}`, { method: "DELETE" });
  await removeForGood();
});

test("Settings › Reading turns on the split inbox: tabs by kind, [ and ] switch them, and newsletters offer Unsubscribe", async ({ page }) => {
  // off: the usual Inbox, no tabs
  await expect(tabs(page)).toHaveCount(0);
  await page.getByRole("button", { name: "Account & settings" }).click();
  const settings = page.getByRole("dialog", { name: "Settings" });
  await settings.getByRole("navigation", { name: "Settings" }).getByRole("button", { name: "Reading", exact: true }).click();
  await settings.getByRole("checkbox", { name: /^Split inbox: Important, Newsletters, Notifications, Screener/ }).check();
  await expect(page.getByText("Saved").first()).toBeVisible();
  await page.getByRole("button", { name: "Close settings" }).click();

  await expect(tabs(page)).toBeVisible();
  await expect(tabButton(page, "Important")).toHaveAttribute("aria-selected", "true");
  // people writing for the first time wait in the Screener, not here
  await expect(tabButton(page, "Screener")).toContainText(/\d/);
  await expect(row(page, "Nice to meet you [split]")).toHaveCount(0);
  await expect(row(page, "Weekly digest [split]")).toHaveCount(0);

  await page.locator("body").press("]");
  await expect(tabButton(page, "Newsletters")).toHaveAttribute("aria-selected", "true");
  await expect(row(page, "Weekly digest [split]")).toBeVisible();
  await expect(row(page, "Nice to meet you [split]")).toHaveCount(0);
  const digest = list(page).locator(".msg-row").filter({ hasText: "Weekly digest [split]" });
  await digest.hover();
  await digest.getByRole("button", { name: "Unsubscribe" }).click();
  const ask = page.getByRole("dialog", { name: "Unsubscribe from Digest?" });
  await expect(ask).toContainText("leave@digest.test");
  await ask.getByRole("button", { name: "Cancel" }).click();

  await page.locator("body").press("]");
  await expect(tabButton(page, "Notifications")).toHaveAttribute("aria-selected", "true");
  await expect(row(page, "Your order shipped [split]")).toBeVisible();
  await page.locator("body").press("[");
  await page.locator("body").press("[");
  await expect(tabButton(page, "Important")).toHaveAttribute("aria-selected", "true");

  // the keys are in the list of shortcuts
  await page.locator("body").press("?");
  await expect(page.getByText("Next Inbox tab (split inbox)")).toBeVisible();
  await expect(page.getByText("Previous Inbox tab (split inbox)")).toBeVisible();
});

test("the Screener: Yes lets a sender in, No sends their mail to Junk, and both can be undone", async ({ page }) => {
  await api("/screener", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ splitInbox: true }) });
  await page.reload();
  await tabButton(page, "Screener").click();
  const person = screenerRow(page, "New Person");
  await expect(person).toContainText("Nice to meet you [split]");
  await expect(person.getByRole("button", { name: "Yes", exact: true })).toHaveAttribute("title", "Their mail goes to Important from now on");
  await expect(person.getByRole("button", { name: "Newsletter", exact: true })).toHaveAttribute("title", "Their mail goes to Newsletters from now on");
  await expect(person.getByRole("button", { name: "No", exact: true })).toHaveAttribute("title", "Their mail goes to Junk, now and from now on");

  // Yes: into Important
  await person.getByRole("button", { name: "Yes", exact: true }).click();
  await expect(page.getByText("New Person can reach your inbox")).toBeVisible();
  await expect(person).toHaveCount(0);
  await tabButton(page, "Important").click();
  await expect(row(page, "Nice to meet you [split]")).toBeVisible();
  await page.getByRole("button", { name: "Undo" }).last().click();
  await expect(row(page, "Nice to meet you [split]")).toHaveCount(0);
  await tabButton(page, "Screener").click();
  await expect(screenerRow(page, "New Person")).toBeVisible();

  // No: their mail goes to Junk; Undo brings it back
  const stranger = screenerRow(page, "Other Stranger");
  await stranger.getByRole("button", { name: "No", exact: true }).click();
  await expect(page.getByText(/Mail from Other Stranger goes to Junk\. 1 message moved to Junk\./)).toBeVisible();
  await expect(stranger).toHaveCount(0);
  await expect.poll(async () => { await synced("\\Junk"); return (await listOf("\\Junk")).some((m) => m.subject === "A question [split]"); }, { timeout: 20_000 }).toBe(true);
  await page.getByRole("button", { name: "Undo" }).last().click();
  await expect(screenerRow(page, "Other Stranger")).toBeVisible({ timeout: 20_000 });
  expect(await api<any[]>("/screener/decisions")).toEqual([]);
});

test("decisions are listed in Settings, where one can be forgotten", async ({ page }) => {
  await api("/screener", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ splitInbox: true }) });
  await api("/screener", { json: { address: "news@digest.test", decision: "newsletter" } });
  await page.reload();
  await page.getByRole("button", { name: "Account & settings" }).click();
  const settings = page.getByRole("dialog", { name: "Settings" });
  await settings.getByRole("navigation", { name: "Settings" }).getByRole("button", { name: "Reading", exact: true }).click();
  await expect(settings.getByText("news@digest.test")).toBeVisible();
  await settings.getByRole("button", { name: "Forget the decision about news@digest.test" }).click();
  await expect(settings.getByText("news@digest.test")).toHaveCount(0);
  expect(await api<any[]>("/screener/decisions")).toEqual([]);
});
