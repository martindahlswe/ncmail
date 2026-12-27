import { expect, test, type Page } from "@playwright/test";
import { E2E_PORT, MAILPIT } from "../fixtures.ts";

/** The composer's formatting toolbar (font, size, colour, alignment), writing as plain text, and the encryption hint. */

const API = `http://127.0.0.1:${E2E_PORT}/api`;
const api = async <T = any>(path: string, init?: RequestInit): Promise<T> => (await fetch(`${API}${path}`, init)).json() as Promise<T>;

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

async function received(subject: string) {
  let id = "";
  await expect.poll(async () => {
    const r = await (await fetch(`${MAILPIT}/api/v1/search?query=${encodeURIComponent(`subject:"${subject}"`)}`)).json() as { messages: { ID: string }[] };
    return (id = r.messages?.[0]?.ID ?? "");
  }, { timeout: 20_000 }).not.toBe("");
  return await (await fetch(`${MAILPIT}/api/v1/message/${id}`)).json() as { HTML: string; Text: string };
}

test("font, size, colour and alignment are sent as inline styles", async ({ page }) => {
  const subject = `Formatting ${Date.now().toString(36)}`;
  const composer = await compose(page, ["pat@example.net"]);
  await composer.getByRole("textbox", { name: "Subject" }).fill(subject);
  const editor = composer.locator(".ProseMirror");
  await editor.click();
  await page.keyboard.type("Centred big words");
  await page.keyboard.press("ControlOrMeta+a");
  await composer.getByRole("combobox", { name: "Font" }).selectOption({ label: "Georgia" });
  await composer.getByRole("combobox", { name: "Text size" }).selectOption({ label: "Larger" });
  await composer.getByRole("button", { name: "Text colour" }).click();
  await composer.getByRole("group", { name: "Text colour" }).getByRole("button", { name: "Red" }).click();
  await composer.getByRole("button", { name: /^Alignment/ }).click();
  await page.getByRole("menuitemcheckbox", { name: "Centre" }).click();
  await expect(composer.getByRole("button", { name: "Alignment: Centre" })).toBeVisible();

  const span = editor.locator("span[style]", { hasText: "Centred big words" });
  await expect(span).toHaveAttribute("style", /font-family: Georgia, serif/);
  await expect(span).toHaveAttribute("style", /font-size: 24px/);
  await expect(span).toHaveAttribute("style", /color: (#c0392b|rgb\(192, 57, 43\))/); // browsers write it back as rgb()
  await expect(editor.locator("p", { hasText: "Centred big words" })).toHaveAttribute("style", /text-align: center/);

  await composer.getByRole("button", { name: "Send", exact: true }).click();
  const msg = await received(subject);
  expect(msg.HTML).toMatch(/font-family:\s*Georgia, serif/);
  expect(msg.HTML).toMatch(/font-size:\s*24px/);
  expect(msg.HTML).toMatch(/color:\s*(#c0392b|rgb\(192,\s*57,\s*43\))/);
  expect(msg.HTML).toMatch(/text-align:\s*center/);
  expect(msg.Text).toContain("Centred big words");
});

test("plain text: asks first when formatting would be lost, is sent as text/plain only, and drafts keep it", async ({ page }) => {
  const subject = `Plain text ${Date.now().toString(36)}`;
  const composer = await compose(page, ["pat@example.net"]);
  await composer.getByRole("textbox", { name: "Subject" }).fill(subject);
  await composer.locator(".ProseMirror").click();
  await page.keyboard.press("ControlOrMeta+b");
  await page.keyboard.type("Bold words");

  // the question, answered no: still rich text
  await composer.getByRole("button", { name: "More" }).last().click();
  await page.getByRole("menuitem", { name: "Use plain text" }).click();
  const ask = page.getByRole("dialog", { name: "Write as plain text?" });
  await expect(ask).toContainText("quoted mail becomes lines starting with “>”");
  await ask.getByRole("button", { name: "Cancel" }).click();
  await expect(composer.locator(".ProseMirror")).toBeVisible();

  // and yes: the words stay, without the formatting
  await composer.getByRole("button", { name: "More" }).last().click();
  await page.getByRole("menuitem", { name: "Use plain text" }).click();
  await page.getByRole("dialog", { name: "Write as plain text?" }).getByRole("button", { name: "Use plain text" }).click();
  await expect(composer.getByText("Plain text: sent as you type it, without fonts, colours or pictures.")).toBeVisible();
  const body = composer.getByRole("textbox", { name: "Message" });
  await expect(body).toHaveValue(/Bold words/);
  await expect(composer.locator(".ProseMirror")).toHaveCount(0);

  // back to rich text and to plain text again: no second question
  await composer.getByRole("button", { name: "Use rich text" }).click();
  await expect(composer.locator(".ProseMirror")).toContainText("Bold words");
  await composer.getByRole("button", { name: "More" }).last().click();
  await page.getByRole("menuitem", { name: "Use plain text" }).click();
  await expect(body).toBeVisible();

  await body.fill("Line one\nLine two\n\n> quoted");
  // a draft is saved without an HTML part
  await composer.getByRole("button", { name: "Save draft" }).click();
  await expect(composer.getByText(/^Draft saved/)).toBeVisible({ timeout: 15_000 });
  const [acct] = await api<{ id: string }[]>("/accounts");
  const folder = (await api<any[]>(`/accounts/${acct!.id}/folders`)).find((f) => f.specialUse === "\\Drafts");
  let draftId = "";
  await expect.poll(async () => (draftId = (await api<{ items: any[] }>(`/folders/${folder.id}/messages?threads=0`)).items.find((m) => m.subject === subject)?.id ?? ""), { timeout: 15_000 }).not.toBe("");
  const draft = await api<{ text: string; html: string | null }>(`/messages/${draftId}/draft`);
  expect(draft.html).toBeNull();
  expect(draft.text).toContain("Line one\nLine two");

  await composer.getByRole("button", { name: "Send", exact: true }).click();
  const msg = await received(subject);
  expect(msg.HTML).toBe("");
  expect(msg.Text).toContain("Line one\r\nLine two");
  expect(msg.Text).toContain("> quoted");
});

test("plain text by default from Settings › Writing", async ({ page }) => {
  await page.getByRole("button", { name: "Account & settings" }).click();
  const settings = page.getByRole("dialog", { name: "Settings" });
  await settings.getByRole("navigation", { name: "Settings" }).getByRole("button", { name: "Writing", exact: true }).click();
  await settings.getByRole("combobox", { name: "Write new messages as" }).selectOption("plain");
  await page.keyboard.press("Escape");
  await expect(settings).toHaveCount(0);
  try {
    await page.getByRole("button", { name: "New message" }).click();
    const composer = page.getByRole("dialog", { name: "New message" });
    await expect(composer.getByText("Plain text: sent as you type it, without fonts, colours or pictures.")).toBeVisible();
    await expect(composer.getByRole("textbox", { name: "Message" })).toBeVisible();
    await page.keyboard.press("Escape");
  } finally {
    await page.evaluate(() => localStorage.removeItem("ncmail.pref.composeFormat"));
  }
});

test("offers to encrypt when everyone can get encrypted mail, with a lock on each recipient who can", async ({ page }) => {
  // what the server would say with a PGP key of your own and keys for these recipients
  await page.route(/\/api\/accounts\/[^/]+\/security\?/, async (route) => {
    const to = new URL(route.request().url()).searchParams.get("to") ?? "";
    const recipients = to.split(",").filter(Boolean).map((email) => ({ email, pgp: email !== "nokey@example.net", smime: false }));
    await route.fulfill({ json: { from: "me@example.test", sign: { pgp: true, smime: false }, drafts: { pgp: true, smime: false }, recipients } });
  });
  const composer = await compose(page, ["ann@example.net"]);
  const hint = composer.getByRole("status").filter({ hasText: "can get encrypted mail" });
  await expect(hint).toHaveText(/ann@example\.net can get encrypted mail/);
  await expect(composer.locator(".rcpt-chip", { hasText: "ann@example.net" }).getByRole("img", { name: "ann@example.net can get encrypted mail" })).toBeVisible();

  const to = composer.getByRole("textbox", { name: "To" });
  await to.fill("bo@example.net"); await to.press("Enter");
  await expect(hint).toHaveText(/Everyone can get encrypted mail/);

  // someone without a key: no offer, and no lock on their chip
  await to.fill("nokey@example.net"); await to.press("Enter");
  await expect(hint).toHaveCount(0);
  await expect(composer.locator(".rcpt-chip", { hasText: "nokey@example.net" }).getByRole("img", { name: "No key for nokey@example.net: they can't get encrypted mail yet" })).toBeVisible(); // an open lock
  await composer.locator(".rcpt-chip", { hasText: "nokey@example.net" }).getByRole("button", { name: /^Remove/ }).click();

  await hint.getByRole("button", { name: "Encrypt" }).click();
  await expect(hint).toHaveCount(0);
  await expect(composer.getByRole("checkbox", { name: /Encrypt/ })).toBeChecked();
  await expect(composer.getByRole("group", { name: "Type" }).getByRole("button", { name: "PGP" })).toHaveClass(/on/);
  // switched off again, the offer comes back (and this browser remembers no encryption for the address)
  await composer.getByRole("checkbox", { name: /Encrypt/ }).click();
  await expect(hint).toHaveText(/Everyone can get encrypted mail/);
});

test("no offer without a key of your own", async ({ page }) => {
  await page.route(/\/api\/accounts\/[^/]+\/security\?/, async (route) => {
    const to = new URL(route.request().url()).searchParams.get("to") ?? "";
    await route.fulfill({ json: { from: "me@example.test", sign: { pgp: false, smime: false }, recipients: to.split(",").filter(Boolean).map((email) => ({ email, pgp: true, smime: true })) } });
  });
  const composer = await compose(page, ["ann@example.net"]);
  await page.waitForTimeout(800);
  await expect(composer.getByText("can get encrypted mail")).toHaveCount(0);
  await expect(composer.locator(".chip-lock")).toHaveCount(0);
});
