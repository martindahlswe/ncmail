import { expect, test, type Page } from "@playwright/test";
import { E2E_PORT, MAILPIT } from "../fixtures.ts";

/** Sending when it does not go as planned: the outbox, a refused message kept as a draft, and what is typed in the address fields. */

const API = `http://127.0.0.1:${E2E_PORT}/api`;
const api = async <T = any>(path: string, init?: RequestInit): Promise<T> => (await fetch(`${API}${path}`, init)).json() as Promise<T>;
const json = (body: unknown, status = 200) => ({ status, contentType: "application/json", body: JSON.stringify(body) });

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => { try { localStorage.setItem("ncmail.pref.undoSend", "0"); } catch { /* fine */ } });
  await page.goto("/");
  await expect(page.getByRole("button", { name: "New message" })).toBeVisible();
});

async function compose(page: Page, address?: string) {
  await page.getByRole("button", { name: "New message" }).click();
  const composer = page.getByRole("dialog", { name: "New message" });
  const to = composer.getByRole("textbox", { name: "To" });
  // WebKit has lost the very first keystrokes into a fresh composer: retry until the chip is there
  if (address) await expect(async () => {
    if (!(await composer.locator(".rcpt-chip").count())) { await to.fill(address); await to.press("Enter"); }
    await expect(composer.locator(".rcpt-chip")).toHaveCount(1, { timeout: 1000 });
  }).toPass({ timeout: 10_000 });
  return { composer, to };
}

test("the outbox shows what was not sent, what is tried again and what is scheduled", async ({ page }) => {
  const soon = new Date(Date.now() + 5 * 60_000).toISOString(), later = new Date(Date.now() + 3 * 86_400_000).toISOString();
  let list = [
    { id: "bad-1", subject: "Refused note", status: "failed", error: "The mail server refused pat@example.net.", to: ["pat@example.net"], sendAt: soon, retry: null, scheduled: false },
    { id: "wait-1", subject: "Greylisted note", status: "pending", error: "The mail server asked to try again later.", to: ["sam@example.net"], sendAt: soon, retry: "later", scheduled: false },
    { id: "plan-1", subject: "Planned note", status: "pending", error: null, to: ["kim@example.net"], sendAt: later, retry: null, scheduled: true },
  ];
  const calls: string[] = [];
  await page.route("**/api/outbox", (route) => route.fulfill(json(list)));
  await page.route("**/api/outbox/*/*", (route) => {
    const [id, what] = new URL(route.request().url()).pathname.split("/").slice(-2);
    calls.push(`${id} ${what}`);
    list = list.filter((o) => o.id !== id);
    return route.fulfill(json({ ok: true }));
  });
  await page.route("**/api/outbox/bad-1", (route) => { calls.push(route.request().method()); list = list.filter((o) => o.id !== "bad-1"); return route.fulfill({ status: 204 }); });
  await page.reload();

  // a first try that failed is said, and leads to the outbox
  const toast = page.locator(".toast", { hasText: "“Greylisted note” is not sent yet" });
  await expect(toast).toContainText(/The mail server asked to try again later\. Will try again (tomorrow )?at /);
  await expect(page.locator(".toast", { hasText: "“Refused note” to pat@example.net could not be sent" })).toBeVisible();
  await toast.getByRole("button", { name: "Outbox" }).click();
  const box = page.getByRole("dialog", { name: "Outbox" });
  await expect(box.getByRole("heading")).toHaveText(["Not sent", "Not sent yet", "Scheduled"]);
  const row = (subject: string) => box.locator(".list-row", { hasText: subject });
  await expect(row("Refused note")).toContainText("The mail server refused pat@example.net.");
  await expect(row("Greylisted note")).toContainText(/Will try again (tomorrow )?at /);

  await row("Greylisted note").getByRole("button", { name: "Send now" }).click();
  await expect(row("Greylisted note")).toHaveCount(0);
  await row("Refused note").getByRole("button", { name: "Discard…" }).click();
  const ask = page.getByRole("alertdialog", { name: "Discard this message?" });
  await ask.getByRole("button", { name: "Discard message" }).click();
  await expect(row("Refused note")).toHaveCount(0);
  expect(calls).toEqual(["wait-1 send-now", "DELETE"]);

  // only a scheduled one is left: the same list is called what it is again
  const planned = page.getByRole("dialog", { name: "Scheduled messages" });
  await expect(planned.getByRole("heading")).toHaveCount(0);
  await planned.locator(".list-row", { hasText: "Planned note" }).getByRole("button", { name: "Cancel" }).click();
  await expect(planned.getByText("Nothing is waiting to be sent.")).toBeVisible();
  expect(calls).toEqual(["wait-1 send-now", "DELETE", "plan-1 cancel"]);
});

test("a message that could not be sent is saved as a draft at once", async ({ page }) => {
  const subject = `Refused ${Date.now().toString(36)}`;
  await page.route("**/api/accounts/*/send", (route) => route.fulfill(json({ error: "The mail server refused pat@example.net: no such user. It was sent to no one." }, 502)));
  const { composer } = await compose(page, "pat@example.net");
  await composer.getByRole("textbox", { name: "Subject" }).fill(subject);
  await composer.getByRole("button", { name: "Send", exact: true }).click();
  await expect(composer.getByText("The mail server refused pat@example.net: no such user. It was sent to no one.")).toBeVisible();
  await expect(composer.getByText(/^Draft saved/)).toBeVisible({ timeout: 15_000 });
  const [acct] = await api<{ id: string }[]>("/accounts");
  const box = (await api<any[]>(`/accounts/${acct!.id}/folders`)).find((f) => f.specialUse === "\\Drafts");
  await expect.poll(async () => (await api<{ items: any[] }>(`/folders/${box.id}/messages?threads=0`)).items.some((m) => m.subject === subject), { timeout: 15_000 }).toBe(true);
  await composer.getByRole("button", { name: "Delete draft…" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: /^Delete/ }).click();
  await expect(composer).toHaveCount(0);
});

test("no answer to Send says that it may have been sent", async ({ page }) => {
  await page.route("**/api/accounts/*/send", (route) => route.abort("connectionreset"));
  const { composer } = await compose(page, "pat@example.net");
  await composer.getByRole("textbox", { name: "Subject" }).fill("Lost answer");
  await composer.getByRole("button", { name: "Send", exact: true }).click();
  await expect(composer.getByText("the message may have been sent. Look in Sent and the Outbox before you send it again.")).toBeVisible();
  await composer.getByRole("button", { name: "Delete draft…" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: /^Delete/ }).click();
  await expect(composer).toHaveCount(0);
});

test("a complete address is added as typed; a suggestion only when it is chosen", async ({ page }) => {
  await page.route("**/api/contacts?**", (route) => route.fulfill(json([
    { email: "joanna@example.net", name: "Joanna Example", sentTo: 9 }, { email: "anna@example.network", name: "Doe, Anna", sentTo: 3 },
  ])));
  const { composer, to } = await compose(page);
  const chips = composer.locator(".rcpt-chip"), list = composer.getByRole("listbox"), options = list.getByRole("option");
  // the list has people whose address contains it, and none of them is marked
  await to.pressSequentially("anna@example.net");
  await expect(options).toHaveCount(2);
  await expect(list.getByRole("option", { selected: true })).toHaveCount(0);
  await to.press("Enter");
  await expect(chips).toHaveText(["anna@example.net"]);
  await to.pressSequentially("sam@example.net");
  await expect(options).toHaveCount(2);
  await to.press("Tab");
  await expect(chips).toHaveText(["anna@example.net", "sam@example.net"]);
  // the arrow keys choose one all the same, and its name keeps the comma
  await to.focus();
  await to.pressSequentially("anna@example.ne");
  await expect(options).toHaveCount(2);
  await to.press("ArrowDown"); await to.press("ArrowDown");
  await expect(list.getByRole("option", { selected: true })).toHaveCount(1);
  if (await list.getByRole("option", { name: "Joanna", selected: true }).count()) await to.press("ArrowDown");
  await to.press("Enter");
  await expect(chips).toHaveText(["anna@example.net", "sam@example.net", "Doe, Anna"]);
  // part of a name still takes the first suggestion
  await to.pressSequentially("joa");
  await expect(options.first()).toHaveAttribute("aria-selected", "true");
  await to.press("Enter");
  await expect(chips.last()).toHaveText("Joanna Example");
});

test("a pasted name with a comma is one recipient, and reaches the message whole", async ({ page }) => {
  const subject = `Quoted ${Date.now().toString(36)}`;
  const { composer } = await compose(page, '"Doe, Jane" <jane@example.net>');
  await expect(composer.locator(".rcpt-chip")).toHaveText("Doe, Jane");
  await composer.getByRole("textbox", { name: "Subject" }).fill(subject);
  await composer.getByRole("button", { name: "Send", exact: true }).click();
  await expect(composer).toHaveCount(0);
  let to: { Name: string; Address: string }[] = [];
  await expect.poll(async () => {
    const r = await (await fetch(`${MAILPIT}/api/v1/search?query=${encodeURIComponent(`subject:"${subject}"`)}`)).json() as { messages: { To: typeof to }[] };
    return (to = r.messages?.[0]?.To ?? []).length;
  }, { timeout: 20_000 }).toBe(1);
  expect(to[0]).toMatchObject({ Name: "Doe, Jane", Address: "jane@example.net" });
});

test("a sender address keeps its sent copies where you say, and a shared mailbox is offered once", async ({ page }) => {
  const [acct] = await api<{ id: string }[]>("/accounts");
  await page.route("**/api/accounts/*/shared-senders", (route) => route.fulfill(json([{ address: "info@example.net", root: "Shared/info", name: "info", sentFolder: "Shared/info/Sent" }])));
  let declined: unknown;
  await page.route("**/api/accounts/*/shared-senders/decline", (route) => { declined = route.request().postDataJSON(); return route.fulfill({ status: 204 }); });
  await page.getByRole("button", { name: "Account & settings" }).click();
  const settings = page.getByRole("dialog", { name: "Settings" });
  await settings.getByRole("navigation", { name: "Settings" }).getByRole("button", { name: "Sender addresses" }).click();
  const offer = settings.getByRole("group", { name: "Suggested sender address" });
  await expect(offer).toContainText("You can read info@example.net. Send from it too?");
  await expect(offer).toContainText("Mail you send from it is saved in Shared/info/Sent.");
  await offer.getByRole("button", { name: "No thanks" }).click();
  await expect(offer).toHaveCount(0);
  expect(declined).toEqual({ root: "Shared/info" });

  const picker = settings.getByLabel("Save sent copies in").first();
  await expect(picker).toHaveValue("");
  const saved = async () => (await api<any[]>("/accounts")).find((a) => a.id === acct!.id).identities[0].sentFolder;
  try {
    await expect(picker).toBeEnabled();
    const value = await picker.locator("option").nth(1).getAttribute("value");
    await picker.selectOption(value!);
    await expect.poll(saved).toBe(value);
    await expect(picker).toBeEnabled();
    await picker.selectOption("");
    await expect.poll(saved).toBe("");
  } finally {
    const id = (await api<any[]>("/accounts")).find((a) => a.id === acct!.id).identities[0].id;
    await fetch(`${API}/accounts/${acct!.id}/identities/${id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ sentFolder: "" }) });
  }
});
