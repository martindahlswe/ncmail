import { expect, test, type Locator, type Page } from "@playwright/test";
import { E2E_PORT, MAILPIT } from "../fixtures.ts";

/** Recipients move between To, Cc and Bcc: dragged with the mouse, or from the chip's menu with the keyboard. A contact group typed in adds its members. */

const API = `http://127.0.0.1:${E2E_PORT}/api`;
const api = async <T = any>(path: string, init?: RequestInit): Promise<T> => (await fetch(`${API}${path}`, init)).json() as Promise<T>;
async function drafts() {
  const [acct] = await api<{ id: string }[]>("/accounts");
  const folder = (await api<any[]>(`/accounts/${acct!.id}/folders`)).find((f) => f.specialUse === "\\Drafts");
  return { account: acct!.id, items: (await api<{ items: any[] }>(`/folders/${folder.id}/messages?threads=0`)).items };
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => { try { localStorage.setItem("ncmail.pref.undoSend", "0"); } catch { /* fine */ } });
  await page.goto("/");
  await expect(page.getByRole("button", { name: "New message" })).toBeVisible();
});

async function compose(page: Page, addresses: string[]) {
  await page.getByRole("button", { name: "New message" }).click();
  const composer = page.getByRole("dialog", { name: "New message" });
  const to = composer.getByRole("textbox", { name: "To" });
  // WebKit has lost the very first keystrokes into a fresh composer: retry until the chips are there
  await expect(async () => {
    for (const a of addresses) if (!(await composer.locator(".rcpt-chip", { hasText: a }).count())) { await to.fill(a); await to.press("Enter"); }
    for (const a of addresses) await expect(composer.locator(".rcpt-chip", { hasText: a })).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout: 10_000 });
  return composer;
}
const field = (composer: Locator, label: string) => composer.locator(".rcpt").filter({ has: composer.page().getByRole("textbox", { name: label, exact: true }) });

test("drags a recipient from To to Bcc", async ({ page, browserName }) => {
  const subject = `Drag test ${Date.now().toString(36)}`;
  const composer = await compose(page, ["pat@example.net", "sam@example.net"]);
  await composer.getByRole("textbox", { name: "Subject" }).fill(subject);
  // Cc and Bcc are hidden behind their button until a chip is dragged
  await expect(composer.getByRole("textbox", { name: "Bcc" })).toHaveCount(0);
  const chip = field(composer, "To").locator(".rcpt-chip", { hasText: "sam@example.net" });

  if (browserName === "chromium") {
    // a real mouse drag
    const from = (await chip.boundingBox())!;
    await page.mouse.move(from.x + 20, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(from.x + 40, from.y + from.height / 2 + 10, { steps: 5 });
    const bcc = field(composer, "Bcc");
    await expect(bcc).toBeVisible();
    const box = (await bcc.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 10 });
    await expect(bcc).toHaveClass(/\bdrop\b/); // the field under the pointer is highlighted
    await page.mouse.up();
  } else {
    // Firefox and WebKit: the same drag as events with one shared DataTransfer
    const dt = await page.evaluateHandle(() => new DataTransfer());
    await chip.dispatchEvent("dragstart", { dataTransfer: dt });
    const bcc = field(composer, "Bcc");
    await expect(bcc).toBeVisible();
    await bcc.dispatchEvent("dragenter", { dataTransfer: dt });
    await bcc.dispatchEvent("dragover", { dataTransfer: dt });
    await expect(bcc).toHaveClass(/\bdrop\b/);
    await bcc.dispatchEvent("drop", { dataTransfer: dt }); // (no dragend: the chip has left the To field)
  }

  await expect(field(composer, "Bcc").locator(".rcpt-chip", { hasText: "sam@example.net" })).toBeVisible();
  await expect(field(composer, "To").locator(".rcpt-chip", { hasText: "sam@example.net" })).toHaveCount(0);
  await expect(field(composer, "To").locator(".rcpt-chip", { hasText: "pat@example.net" })).toBeVisible();
  await expect(field(composer, "Bcc")).not.toHaveClass(/\bdrop\b/);

  await page.getByRole("button", { name: "Send", exact: true }).click();
  // delivered to both, but the Bcc address is not in the headers
  let msg: { To: { Address: string }[]; Cc: { Address: string }[]; Bcc: { Address: string }[] } | undefined;
  await expect.poll(async () => {
    const r = await (await fetch(`${MAILPIT}/api/v1/search?query=${encodeURIComponent(`subject:"${subject}"`)}`)).json() as { messages: typeof msg[] };
    msg = r.messages?.[0];
    return !!msg;
  }, { timeout: 20_000 }).toBe(true);
  expect(msg!.To.map((a) => a.Address)).toEqual(["pat@example.net"]);
  expect((msg!.Cc ?? []).map((a) => a.Address)).toEqual([]);
  expect(msg!.Bcc.map((a) => a.Address)).toEqual(["sam@example.net"]);
});

test("moves a recipient to Cc from the chip's menu with the keyboard, and the draft keeps it", async ({ page }) => {
  const subject = `Move test ${Date.now().toString(36)}`;
  const composer = await compose(page, ["pat@example.net", "sam@example.net"]);
  await composer.getByRole("textbox", { name: "Subject" }).fill(subject);
  await field(composer, "To").locator(".rcpt-chip", { hasText: "sam@example.net" }).focus();
  await page.keyboard.press("Shift+F10");
  const menu = page.getByRole("menu");
  await expect(menu.getByRole("menuitem", { name: "Move to Cc" })).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: "Move to Bcc" })).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: "Move to To" })).toHaveCount(0);
  await page.keyboard.press("ArrowDown"); // Copy address
  await page.keyboard.press("ArrowDown"); // Move to Cc
  await page.keyboard.press("Enter");
  await expect(menu).toHaveCount(0);
  await expect(field(composer, "Cc").locator(".rcpt-chip", { hasText: "sam@example.net" })).toBeVisible();
  await expect(field(composer, "To").locator(".rcpt-chip", { hasText: "sam@example.net" })).toHaveCount(0);

  // autosave picks up the move like any other change
  await expect(composer.getByText(/^Draft saved/)).toBeVisible({ timeout: 15_000 });
  let saved: { to: string; cc: string } | undefined;
  await expect.poll(async () => {
    const m = (await drafts()).items.find((x) => x.subject === subject);
    saved = m && await api(`/messages/${m.id}/draft`);
    return saved?.cc ?? "";
  }, { timeout: 15_000 }).toContain("sam@example.net");
  expect(saved!.to).not.toContain("sam@example.net");

  // discard: the server copy goes too
  await composer.getByRole("button", { name: "Close", exact: true }).click();
  await page.getByRole("dialog", { name: "Save this draft?" }).getByRole("button", { name: "Discard" }).click();
  await expect(composer).toHaveCount(0);
  await expect.poll(async () => (await drafts()).items.some((m) => m.subject === subject), { timeout: 15_000 }).toBe(false);
});

test("a group name typed in the composer adds everyone in it", async ({ page }) => {
  await page.route("**/api/addressbook/groups?**", (route) => route.fulfill({ contentType: "application/json", body: JSON.stringify([
    { name: "Family", book: "", members: [{ name: "Alex Example", email: "alex@example.com" }, { name: "Blair Example", email: "blair@example.com" }], skipped: 1 },
  ]) }));
  await page.getByRole("button", { name: "New message" }).click();
  const composer = page.getByRole("dialog", { name: "New message" });
  await composer.getByRole("textbox", { name: "To" }).fill("fami");
  const option = composer.getByRole("option", { name: /Family.*Group · 2 people/ });
  await expect(option).toBeVisible();
  await option.click();
  await expect(composer.locator(".rcpt-chip")).toHaveText(["Alex Example", "Blair Example"]);
  await expect(page.getByText("1 member of Family has no email address and was left out.")).toBeVisible();
});
