import { expect, test, type Page } from "@playwright/test";
import { E2E_PORT, E2E_USER } from "../fixtures.ts";

/**
 * What the reader says of a sender it could not confirm and of links that go elsewhere, and the account's mail server name
 * in Settings. The mail is deleted for good and the setting cleared afterwards.
 */
const API = `http://127.0.0.1:${E2E_PORT}/api`;
const MX = "mx.example.net";
const call = async <T = any>(path: string, json?: unknown, method = json === undefined ? "GET" : "POST"): Promise<T> => {
  const r = await fetch(`${API}${path}`, json === undefined ? { method } : { method, headers: { "content-type": "application/json" }, body: JSON.stringify(json) });
  const text = await r.text();
  return (text ? JSON.parse(text) : undefined) as T;
};
const account = async () => (await call<any[]>("/accounts")).find((a) => a.email === E2E_USER) ?? (await call<any[]>("/accounts"))[0];
const folder = async (special: string) => (await call<any[]>(`/accounts/${(await account()).id}/folders`)).find((f) => f.specialUse === special);
const inFolder = async (special: string) => (await call<{ items: any[] }>(`/folders/${(await folder(special)).id}/messages?threads=0&limit=200`)).items.filter((m) => m.subject.startsWith("Checks:"));
const setName = async (ids: string) => call(`/accounts/${(await account()).id}/authserv`, { ids }, "PUT");
const row = (page: Page, subject: string) => page.getByRole("region", { name: "Messages" }).getByText(subject, { exact: true });
const frame = (page: Page) => page.frameLocator('iframe[title="Message"]');

async function receive(msgs: any[]) {
  const { deliver } = await import(new URL("../../apps/api/test/helpers.ts", import.meta.url).href);
  await deliver(E2E_USER, "INBOX", msgs.map((m) => ({ ...m, subject: `Checks: ${m.subject}` })));
  await call(`/folders/${(await folder("\\Inbox")).id}/sync`, {});
  await expect.poll(async () => (await inFolder("\\Inbox")).length, { timeout: 20_000 }).toBe(msgs.length);
}

test.afterEach(async ({ page }) => {
  await page.goto("about:blank"); // (nothing open that would mark mail read meanwhile)
  await setName("");
  for (const special of ["\\Inbox", "\\Trash"]) {
    await call(`/folders/${(await folder(special)).id}/sync`, {});
    if (special === "\\Trash") await expect.poll(async () => (await inFolder(special)).length, { timeout: 20_000 }).toBeGreaterThan(0);
    const ids = (await inFolder(special)).map((m) => m.id);
    if (ids.length) await call("/messages/bulk", { action: "delete", messageIds: ids });
  }
});

test("a mail server's name is suggested, and once used the reader says which sender was not confirmed", async ({ page }) => {
  // most of the newest 50 messages, whatever other tests received before
  await receive(Array.from({ length: 26 }, (_, i) => ({ subject: `mail ${i}`, from: `Sender <x@d${i % 6}.test>`, text: "Hello.", headers: { "Authentication-Results": `${MX}; dmarc=pass header.from=d${i % 6}.test` } })));
  await page.goto("/");
  await page.getByRole("button", { name: "Account & settings" }).click();
  const settings = page.getByRole("dialog", { name: "Settings" });
  await settings.getByRole("button", { name: new RegExp((await account()).name) }).first().click();
  const card = settings.locator("section.card").filter({ has: page.getByRole("heading", { name: "Mail server name" }) });
  await expect(card.getByText(/Not confirmed yet/)).toBeVisible();
  await card.getByRole("button", { name: `Use ${MX}` }).click();
  await expect(card.getByLabel(/^Mail server name/)).toHaveValue(MX);
  await expect(card.getByText(/Not confirmed yet/)).toHaveCount(0);

  // typed by hand: checked before it can be saved
  await card.getByLabel(/^Mail server name/).fill("not a name");
  await expect(card.getByRole("alert")).toContainText("Enter a mail server name such as mx.example.com");
  await expect(card.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
  await card.getByRole("button", { name: "Discard" }).click();
  await expect(card.getByLabel(/^Mail server name/)).toHaveValue(MX);
  await page.getByRole("button", { name: "Close settings" }).click();

  const { deliver } = await import(new URL("../../apps/api/test/helpers.ts", import.meta.url).href);
  await deliver(E2E_USER, "INBOX", [
    { subject: "Checks: confirmed", from: "Bank <news@bank.test>", text: "Yes.", headers: { "Authentication-Results": `${MX}; dmarc=pass header.from=bank.test` } },
    { subject: "Checks: not confirmed", from: "Bank <news@bank.test>", text: "No.", headers: { "Authentication-Results": "elsewhere.test; dmarc=pass header.from=bank.test" } },
  ]);
  await call(`/folders/${(await folder("\\Inbox")).id}/sync`, {});
  await expect(row(page, "Checks: not confirmed")).toBeVisible({ timeout: 20_000 });
  await row(page, "Checks: not confirmed").click();
  await expect(page.getByText("Your mail server could not confirm that this message comes from news@bank.test.")).toBeVisible();
  await row(page, "Checks: confirmed").click();
  await expect(frame(page).getByText("Yes.")).toBeVisible();
  await expect(page.getByText(/could not confirm/)).toHaveCount(0);
});

test("links that go elsewhere open only from the warning, which can come back", async ({ page }) => {
  await page.context().route(/evil\.test|10\.0\.0\.5/, (r) => r.fulfill({ contentType: "text/html", body: "there" }));
  const wrapped = `https://eur02.safelinks.protection.outlook.com/?url=${encodeURIComponent("https://shop.test/offer")}&data=x`;
  await receive([{ subject: "links", from: "Shop <news@shop.test>", html: `<p><a href="https://login.evil.test/x">www.shop.test</a></p><p><a href="${wrapped}">Offer</a></p>`
    + `<p><a href="https://protect-eu.mimecast.com/s/AbC">More</a></p>${Array.from({ length: 7 }, (_, i) => `<p><a href="http://10.0.0.5/${i}">Number ${i}</a></p>`).join("")}` }]);
  await page.goto("/");
  await row(page, "Checks: links").click();
  const link = frame(page).getByText("www.shop.test");
  await expect(link).toHaveAttribute("data-ncmail-link", "1");
  expect(await link.getAttribute("href")).toBeNull();
  await expect(frame(page).getByText("Offer")).toHaveAttribute("title", "Goes to https://shop.test/offer (the link passes through Microsoft Defender Safe Links)");
  await expect(page.getByText(/Links in this message go through Mimecast/)).toBeVisible();
  await link.click();
  await expect(page.getByRole("alertdialog", { name: "Open this link?" })).toHaveCount(0);

  // the warning lists them by number, the first six at once
  const open = page.getByRole("button", { name: /^Open link \d+…$/ });
  await expect(open).toHaveCount(6);
  await page.getByRole("button", { name: "Show all 8 links" }).click();
  await expect(open).toHaveCount(8);
  await page.getByRole("button", { name: "Open link 1…" }).click();
  const ask = page.getByRole("alertdialog", { name: "Open this link?" });
  await expect(ask).toContainText("The link says shop.test but goes to login.evil.test.");
  const popup = page.waitForEvent("popup");
  await ask.getByRole("button", { name: "Open anyway" }).click();
  expect((await popup).url()).toMatch(/^(https:\/\/login\.evil\.test\/x|about:blank)$/);

  await page.getByRole("button", { name: "Dismiss" }).click();
  await expect(open).toHaveCount(0);
  await expect(page.getByText("The links outlined in red do not open from the message.")).toBeVisible();
  await page.getByRole("button", { name: "Show the warning" }).click();
  await expect(open).toHaveCount(8); // still all of them
});

test("a name cannot turn the address beside it around", async ({ page }) => {
  await receive([{ subject: "names", from: '"\u05d3\u05e0\u05d4 \u202eoga" <dana@shop.test>', text: "Hello." }]);
  await page.goto("/");
  await row(page, "Checks: names").click();
  await expect(page.locator(".sender-name")).toHaveText("\u05d3\u05e0\u05d4 oga");
  await expect(page.locator(".sender-meta").first()).toContainText("<dana@shop.test>");
  expect(await page.locator(".sender-name").evaluate((e) => getComputedStyle(e).unicodeBidi)).toBe("isolate");
});
