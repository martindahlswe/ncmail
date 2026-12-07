import { expect, test, type Page } from "@playwright/test";
import { E2E_PORT, MAILPIT } from "../fixtures.ts";

/** The core of the web app: reading, writing, and acting on messages. Each test leaves the mailbox as it found it. */

const API = `http://127.0.0.1:${E2E_PORT}/api`;
const api = async <T = any>(path: string, init?: RequestInit): Promise<T> => (await fetch(`${API}${path}`, init)).json() as Promise<T>;
async function inboxMessages() {
  const [acct] = await api<{ id: string }[]>("/accounts");
  const inbox = (await api<any[]>(`/accounts/${acct!.id}/folders`)).find((f) => f.specialUse === "\\Inbox");
  return (await api<{ items: any[] }>(`/folders/${inbox.id}/messages?threads=0`)).items;
}
const row = (page: Page, subject: string) => page.getByRole("region", { name: "Messages" }).getByText(subject, { exact: true });

test.beforeEach(async ({ page }) => {
  // send at once (no undo-send wait), so the sending test does not have to sit through the countdown
  await page.addInitScript(() => { try { localStorage.setItem("ncmail.pref.undoSend", "0"); } catch { /* fine */ } });
  await page.goto("/");
  await expect(row(page, "Lunch on Friday?")).toBeVisible();
});

test("lists the inbox and opens a message", async ({ page }) => {
  for (const s of ["Weekly status: a long table", "Lunch on Friday?", "Invoice 1042", "Holiday plans"]) await expect(row(page, s)).toBeVisible();
  await row(page, "Holiday plans").click();
  await expect(page.frameLocator('iframe[title="Message"]').getByText("Are you around in the last week of December?")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Holiday plans" })).toBeVisible();
});

test("marks a message read when opened, and unread again", async ({ page }) => {
  const seen = async () => (await inboxMessages()).find((m) => m.subject === "Lunch on Friday?")!.seen;
  expect(await seen()).toBe(false);
  await row(page, "Lunch on Friday?").click();
  await expect(page.frameLocator('iframe[title="Message"]').getByText("Shall we try the new place")).toBeVisible();
  await expect.poll(seen).toBe(true);
  await page.getByRole("button", { name: "Mark as unread" }).click();
  await expect.poll(seen).toBe(false);
});

test("keeps a long table message still while the pointer moves over it", async ({ page }) => {
  await row(page, "Weekly status: a long table").click();
  const frame = page.locator('iframe[title="Message"]');
  await expect(page.frameLocator('iframe[title="Message"]').getByText("Point 16:")).toBeAttached();
  await page.waitForTimeout(500); // let the first sizing settle
  const box = (await frame.boundingBox())!;
  const heights = new Set<number>();
  for (let i = 0; i < 12; i++) {
    await page.mouse.move(box.x + 100 + (i * 37) % Math.max(50, box.width - 200), Math.min(box.y + 80 + i * 25, 850));
    await page.waitForTimeout(60);
    heights.add(await frame.evaluate((f: HTMLIFrameElement) => f.getBoundingClientRect().height));
  }
  expect([...heights]).toHaveLength(1);
  // the frame shows the whole message: it never scrolls by itself and cuts nothing off
  const inner = await frame.evaluate((f: HTMLIFrameElement) => { const d = f.contentDocument!.documentElement; return { scroll: d.scrollHeight, client: d.clientHeight }; });
  expect(inner.scroll).toBeLessThanOrEqual(inner.client + 1);
});

test("writes and sends a message", async ({ page }) => {
  const subject = `Browser test ${Date.now().toString(36)}`;
  await page.getByRole("button", { name: "New message" }).click();
  const to = page.getByRole("textbox", { name: "To" });
  // the address must have become a recipient before going on (WebKit has lost the very first keystrokes into a fresh composer)
  await expect(async () => {
    if (!(await page.locator(".rcpt-chip").count())) { await to.fill("pat@example.net"); await to.press("Enter"); }
    await expect(page.locator(".rcpt-chip", { hasText: "pat@example.net" })).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout: 10_000 });
  await page.getByRole("textbox", { name: "Subject" }).fill(subject);
  await page.locator(".ProseMirror").click();
  await page.keyboard.type("Hello from the browser tests.");
  await page.getByRole("button", { name: "Send", exact: true }).click(); // at once: the body is read from the editor when sending
  // the test SMTP server (Mailpit) receives it, with all of the text
  let id = "";
  await expect.poll(async () => {
    const r = await (await fetch(`${MAILPIT}/api/v1/search?query=${encodeURIComponent(`subject:"${subject}"`)}`)).json() as { messages: { ID: string; To: { Address: string }[] }[] };
    id = r.messages?.[0]?.ID ?? "";
    return r.messages?.[0]?.To?.[0]?.Address ?? null;
  }, { timeout: 20_000 }).toBe("pat@example.net");
  const sent = await (await fetch(`${MAILPIT}/api/v1/message/${id}`)).json() as { Text: string; HTML: string };
  expect(sent.Text).toContain("Hello from the browser tests.");
  expect(sent.HTML).toContain("Hello from the browser tests.");
});

async function drafts() {
  const [acct] = await api<{ id: string }[]>("/accounts");
  const folder = (await api<any[]>(`/accounts/${acct!.id}/folders`)).find((f) => f.specialUse === "\\Drafts");
  return { account: acct!.id, items: (await api<{ items: any[] }>(`/folders/${folder.id}/messages?threads=0`)).items };
}
async function startDraft(page: Page, subject: string) {
  await page.getByRole("button", { name: "New message" }).click();
  const composer = page.getByRole("dialog", { name: "New message" });
  await composer.getByRole("textbox", { name: "Subject" }).fill(subject);
  await composer.locator(".ProseMirror").click();
  await page.keyboard.type("Not finished yet.");
  return composer;
}

test("closes an untouched message without asking", async ({ page }) => {
  await page.getByRole("button", { name: "New message" }).click();
  await expect(page.getByRole("dialog", { name: "New message" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "New message" })).toHaveCount(0);
  await expect(page.getByRole("dialog", { name: "Save this draft?" })).toHaveCount(0);
});

test("asks on closing a written message, and Discard leaves no draft", async ({ page }) => {
  const subject = `Discarded draft ${Date.now().toString(36)}`;
  const composer = await startDraft(page, subject);
  await expect(composer.getByText(/^Draft saved/)).toBeVisible({ timeout: 15_000 }); // autosave made a copy on the server
  await page.keyboard.press("Escape");
  const ask = page.getByRole("dialog", { name: "Save this draft?" });
  await expect(ask).toBeVisible();
  // Esc in the question only closes the question
  await page.keyboard.press("Escape");
  await expect(ask).toHaveCount(0);
  await expect(composer).toBeVisible();
  await composer.getByRole("button", { name: "Close", exact: true }).click();
  await ask.getByRole("button", { name: "Discard" }).click();
  await expect(composer).toHaveCount(0);
  await page.waitForTimeout(1500);
  await expect.poll(async () => (await drafts()).items.some((m) => m.subject === subject)).toBe(false);
});

test("Save draft on closing keeps the message in Drafts", async ({ page }) => {
  const subject = `Kept draft ${Date.now().toString(36)}`;
  const composer = await startDraft(page, subject);
  await page.keyboard.press("Escape");
  await page.getByRole("dialog", { name: "Save this draft?" }).getByRole("button", { name: "Save draft" }).click();
  await expect(composer).toHaveCount(0);
  await expect.poll(async () => (await drafts()).items.some((m) => m.subject === subject), { timeout: 15_000 }).toBe(true);
  const d = await drafts();
  // closed right after typing: the saved copy still has all of the text
  const saved = await api<{ text: string; html: string | null }>(`/messages/${d.items.find((m) => m.subject === subject).id}`);
  expect(saved.text).toContain("Not finished yet.");
  for (const m of d.items.filter((m) => m.subject === subject)) await fetch(`${API}/accounts/${d.account}/drafts/${m.uid}`, { method: "DELETE" });
});

test("deletes a message and brings it back with Undo", async ({ page }) => {
  await row(page, "Invoice 1042").click();
  await expect(page.frameLocator('iframe[title="Message"]').getByText("details of invoice 1042")).toBeVisible();
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  await expect(row(page, "Invoice 1042")).toHaveCount(0);
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(row(page, "Invoice 1042")).toBeVisible();
  await expect.poll(async () => (await inboxMessages()).some((m) => m.subject === "Invoice 1042")).toBe(true);
});

test("deletes a whole conversation from the reader, and Undo brings it back", async ({ page }) => {
  const { deliver } = await import(new URL("../../apps/api/test/helpers.ts", import.meta.url).href);
  const { E2E_USER } = await import("../fixtures.ts");
  const [acct] = await api<{ id: string }[]>("/accounts");
  const inbox = (await api<any[]>(`/accounts/${acct!.id}/folders`)).find((f) => f.specialUse === "\\Inbox");
  const now = Date.now();
  await deliver(E2E_USER, "INBOX", [
    { subject: "Team offsite", messageId: "<offsite-1@t>", from: "Robin <robin@example.org>", text: "Where shall we go?", date: new Date(now - 7_200_000) },
    { subject: "Re: Team offsite", messageId: "<offsite-2@t>", inReplyTo: "<offsite-1@t>", references: ["<offsite-1@t>"], from: "Kim <kim@example.org>", text: "The lake, please.", date: new Date(now - 3_600_000) },
  ]);
  await fetch(`${API}/folders/${inbox.id}/sync`, { method: "POST" });
  await expect.poll(async () => (await inboxMessages()).filter((m) => /Team offsite/.test(m.subject)).length, { timeout: 20_000 }).toBe(2);
  await page.reload();
  // one row for the conversation (the list shows conversations)
  const convo = page.getByRole("region", { name: "Messages" }).getByText(/Team offsite/);
  await expect(convo).toHaveCount(1, { timeout: 20_000 });
  await convo.click();
  await expect(page.getByText("Conversation", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Delete conversation" }).click();
  await expect(convo).toHaveCount(0);
  await expect.poll(async () => (await inboxMessages()).filter((m) => /Team offsite/.test(m.subject)).length).toBe(0);
  await page.getByRole("button", { name: "Undo" }).click();
  await expect.poll(async () => (await inboxMessages()).filter((m) => /Team offsite/.test(m.subject)).length).toBe(2);
  // leave the mailbox as it was: both into Trash, then out of Trash for good
  const ids = (await inboxMessages()).filter((m) => /Team offsite/.test(m.subject)).map((m) => m.id);
  const trash = (await api<any[]>(`/accounts/${acct!.id}/folders`)).find((f) => f.specialUse === "\\Trash");
  await api("/messages/bulk", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "delete", messageIds: ids }) });
  await fetch(`${API}/folders/${trash.id}/sync`, { method: "POST" });
  await expect.poll(async () => (await api<{ items: any[] }>(`/folders/${trash.id}/messages?threads=0`)).items.filter((m) => /Team offsite/.test(m.subject)).length).toBe(2);
  const trashed = (await api<{ items: any[] }>(`/folders/${trash.id}/messages?threads=0`)).items.filter((m) => /Team offsite/.test(m.subject)).map((m) => m.id);
  await api("/messages/bulk", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "delete", messageIds: trashed }) });
});

test("looks up the mail servers when someone adds their own account", async ({ page }) => {
  // the lookup goes to the internet: answer it here, as the service would for a provider that publishes its settings
  await page.route("**/api/mail-presets/lookup?**", (route) => route.fulfill({ contentType: "application/json", body: JSON.stringify({
    domain: "posteo.example", found: { source: "autoconfig", from: "autoconfig.posteo.example", name: "Posteo", username: "email",
      imap: { host: "posteo.example", port: 993, security: "tls" }, smtp: { host: "posteo.example", port: 587, security: "starttls" } },
  }) }));
  await page.getByRole("button", { name: /Account & settings/ }).click();
  await page.getByRole("button", { name: /Add account/ }).first().click();
  const email = page.getByRole("textbox", { name: "Email address" });
  await email.fill("pat@posteo.example");
  await email.blur();
  await expect(page.getByRole("status").filter({ hasText: "Found the servers for Posteo" })).toBeVisible();
  // the servers found need no typing: they are folded away, and there to check
  await expect(page.getByRole("textbox", { name: "Incoming mail (IMAP) server" })).toHaveCount(0);
  await page.getByText("Set up servers manually").click();
  await expect(page.getByRole("textbox", { name: "Incoming mail (IMAP) server" })).toHaveValue("posteo.example");
  await expect(page.getByRole("textbox", { name: "Outgoing mail (SMTP) server" })).toHaveValue("posteo.example");
  await expect(page.getByRole("spinbutton", { name: "Outgoing mail (SMTP) port" })).toHaveValue("587");
  await expect(page.getByRole("textbox", { name: "Incoming mail (IMAP) user name" })).toHaveValue("pat@posteo.example");
});

test("searches as you type and keeps the results until new ones arrive", async ({ page }) => {
  const box = page.getByRole("searchbox", { name: "Search mail" });
  await box.fill("Lunch");
  await expect(page.getByRole("heading", { name: "Results" })).toBeVisible();
  await expect(row(page, "Lunch on Friday?")).toBeVisible();
  await expect(row(page, "Invoice 1042")).toHaveCount(0);
  // the next search answers slowly: the old results stay on screen meanwhile, then the new ones replace them
  let release = () => {};
  const held = new Promise<void>((r) => { release = r; });
  await page.route("**/api/accounts/*/search?q=Holiday*", async (route) => { await held; await route.continue().catch(() => {}); });
  await box.fill("Holiday");
  await expect(page.getByText("Searching…")).toBeVisible();
  await expect(row(page, "Lunch on Friday?")).toBeVisible();
  release();
  await expect(row(page, "Holiday plans")).toBeVisible();
  await expect(row(page, "Lunch on Friday?")).toHaveCount(0);
  await page.getByRole("button", { name: "Close search" }).click();
  await expect(row(page, "Invoice 1042")).toBeVisible();
});
