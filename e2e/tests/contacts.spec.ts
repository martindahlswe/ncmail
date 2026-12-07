import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page, type Route } from "@playwright/test";

/**
 * The Contacts view (Contacts.tsx): the address books, the list with search, a card, writing to someone, and adding and
 * changing a contact. The address book server is played by the test (its own tests are in apps/api/test/addressbook.test.ts),
 * so what the view sends can be checked exactly.
 */

const BOOKS = [
  { id: "b1", name: "Contacts", account: "Nextcloud", nextcloud: true, enabled: true, readOnly: false, count: 3, syncedAt: null },
  { id: "b2", name: "Company directory", account: "Nextcloud", nextcloud: true, enabled: true, readOnly: true, count: 1, syncedAt: null },
];
const ROWS = [
  { id: "c-anna", bookId: "b1", name: "Anna Berg", emails: ["anna.berg@example.org"], phones: ["+46 70 111 22 33"], org: "Atlas AB" },
  { id: "c-bo", bookId: "b1", name: "Bo Ek", emails: ["bo@example.org"], phones: [], org: "" },
  { id: "c-pelle", bookId: "b1", name: "Pelle Rörmokare", emails: [], phones: ["+46 8 123 456"], org: "" },
  { id: "c-dir", bookId: "b2", name: "Doris Director", emails: ["doris@example.org"], phones: [], org: "Head office" },
];
const ANNA = {
  id: "c-anna", bookId: "b1", readOnly: false, etag: "\"e1\"", uid: "anna-1", name: "Anna Berg", given: "Anna", family: "Berg", nickname: "", org: "Atlas AB", title: "Sales lead",
  emails: [{ type: "work", value: "anna.berg@example.org" }], phones: [{ type: "mobile", value: "+46 70 111 22 33" }],
  addresses: [{ type: "home", street: "Storgatan 1", city: "Uppsala", region: "", postcode: "753 20", country: "Sweden" }],
  urls: [{ type: "", value: "atlas.example" }], birthday: "1990-04-12", note: "Likes tea.", photo: null,
};
const DORIS = { ...ANNA, id: "c-dir", bookId: "b2", readOnly: true, name: "Doris Director", given: "Doris", family: "Director", emails: [{ type: "", value: "doris@example.org" }], addresses: [], urls: [], birthday: "", note: "" };

async function playServer(page: Page) {
  const sent: { method: string; url: string; body: any }[] = [];
  const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
  await page.route("**/api/addressbook/**", async (route) => {
    const r = route.request(), u = new URL(r.url());
    if (r.method() !== "GET") sent.push({ method: r.method(), url: u.pathname + u.search, body: r.postDataJSON() });
    if (u.pathname.endsWith("/books")) return json(route, BOOKS);
    if (u.pathname.endsWith("/cards") && r.method() === "GET") return json(route, { cards: ROWS, errors: [] });
    if (u.pathname.endsWith("/cards") && r.method() === "POST") return json(route, { id: "c-new" }, 201);
    if (u.pathname.endsWith("/card")) {
      const id = u.searchParams.get("id");
      if (r.method() === "PUT") return json(route, { id });
      if (id === "c-new") return json(route, { ...ANNA, id: "c-new", name: "Cecilia Nord", given: "Cecilia", family: "Nord", emails: [{ type: "home", value: "cecilia@example.org" }], addresses: [], urls: [], birthday: "", note: "", title: "", org: "" });
      return json(route, id === "c-dir" ? DORIS : ANNA);
    }
    return route.continue();
  });
  return sent;
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => { try { localStorage.setItem("ncmail.mode", "mail"); } catch { /* fine */ } });
  // Contacts is a view of the desktop app only (views.spec.ts): the service says it runs as one
  await page.route("**/api/auth/me", async (route) => {
    const r = await route.fetch();
    await route.fulfill({ response: r, json: { ...(await r.json()), desktop: true } });
  });
});

test("lists the address books and contacts, searches, and shows a card", async ({ page }) => {
  await playServer(page);
  await page.goto("/");
  await page.getByRole("button", { name: "Contacts", exact: true }).click();
  const list = page.getByRole("listbox", { name: "Contacts" });
  await expect(list.getByRole("option")).toHaveCount(4);
  await expect(page.getByRole("navigation", { name: "Address books" }).getByRole("button", { name: /Company directory/ })).toBeVisible();

  await page.getByRole("searchbox", { name: "Search contacts" }).fill("atlas");
  await expect(list.getByRole("option")).toHaveCount(1);
  await page.getByRole("searchbox", { name: "Search contacts" }).fill("");

  await list.getByRole("option", { name: /Anna Berg/ }).click();
  const card = page.getByRole("region", { name: "Contact" });
  await expect(card.getByRole("heading", { name: "Anna Berg" })).toBeVisible();
  await expect(card.getByText("Sales lead, Atlas AB")).toBeVisible();
  await expect(card.getByRole("link", { name: "+46 70 111 22 33" })).toHaveAttribute("href", "tel:+46701112233");
  await expect(card.getByRole("link", { name: "atlas.example" })).toHaveAttribute("href", "https://atlas.example");
  await expect(card.getByText("Uppsala")).toBeVisible();

  // a read-only address book: nothing to edit or delete
  await page.getByRole("navigation", { name: "Address books" }).getByRole("button", { name: /Company directory/ }).click();
  await expect(list.getByRole("option")).toHaveCount(1);
  await list.getByRole("option", { name: /Doris Director/ }).click();
  await expect(card.getByRole("heading", { name: "Doris Director" })).toBeVisible();
  await expect(card.getByRole("button", { name: "Edit" })).toHaveCount(0);
  await expect(card.getByText("Company directory (read-only)")).toBeVisible();
});

test("writes an email to a contact", async ({ page }) => {
  await playServer(page);
  await page.goto("/");
  await page.getByRole("button", { name: "Contacts", exact: true }).click();
  await page.getByRole("listbox", { name: "Contacts" }).getByRole("option", { name: /Anna Berg/ }).click();
  await page.getByRole("region", { name: "Contact" }).getByRole("button", { name: "Write to Anna Berg" }).click();
  const composer = page.getByRole("dialog", { name: "New message" });
  await expect(composer.locator(".rcpt-chip", { hasText: "Anna Berg" })).toBeVisible();
});

test("changes a contact, sending what was opened so a change made elsewhere is not overwritten", async ({ page }) => {
  const sent = await playServer(page);
  await page.goto("/");
  await page.getByRole("button", { name: "Contacts", exact: true }).click();
  await page.getByRole("listbox", { name: "Contacts" }).getByRole("option", { name: /Anna Berg/ }).click();
  await page.getByRole("region", { name: "Contact" }).getByRole("button", { name: "Edit" }).click();
  const editor = page.getByRole("dialog", { name: "Edit contact" });
  await editor.getByRole("textbox", { name: "Last name" }).fill("Berg-Holm");
  await expect(editor.getByRole("button", { name: "Remove email 1" })).toBeVisible(); // singular, like "Add phone"
  await editor.getByRole("button", { name: "Add phone" }).click();
  await editor.getByRole("combobox", { name: "Phones 2 type" }).selectOption("work");
  await editor.getByRole("textbox", { name: "Phones 2", exact: true }).fill("+46 18 000 000");
  await editor.getByRole("button", { name: "Save" }).click();
  await expect(editor).toHaveCount(0);
  const put = sent.find((s) => s.method === "PUT")!;
  expect(put.url).toBe("/api/addressbook/card?id=c-anna");
  expect(put.body).toMatchObject({
    etag: "\"e1\"", name: "Anna Berg-Holm", given: "Anna", family: "Berg-Holm", title: "Sales lead", birthday: "1990-04-12",
    phones: [{ type: "mobile", value: "+46 70 111 22 33" }, { type: "work", value: "+46 18 000 000" }],
    addresses: [{ city: "Uppsala" }],
  });
});

test("adds a contact to the address book that can be written to", async ({ page }) => {
  const sent = await playServer(page);
  await page.goto("/");
  await page.getByRole("button", { name: "Contacts", exact: true }).click();
  await page.getByRole("button", { name: "New contact" }).click();
  const editor = page.getByRole("dialog", { name: "New contact" });
  await expect(editor.getByText("Saved to Contacts on the server.")).toBeVisible(); // the read-only book is not offered
  await editor.getByRole("textbox", { name: "First name" }).fill("Cecilia");
  await editor.getByRole("textbox", { name: "Last name" }).fill("Nord");
  await editor.getByRole("textbox", { name: "Emails 1", exact: true }).fill("cecilia@example.org");
  await editor.getByRole("combobox", { name: "Emails 1 type" }).selectOption("home");
  await editor.getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("region", { name: "Contact" }).getByRole("heading", { name: "Cecilia Nord" })).toBeVisible();
  expect(sent.find((s) => s.method === "POST")!.body).toMatchObject({ bookId: "b1", name: "Cecilia Nord", emails: [{ type: "home", value: "cecilia@example.org" }], phones: [] });
});

test("passes automated accessibility checks, with a card open and in the editor", async ({ page }) => {
  await playServer(page);
  await page.goto("/");
  await page.getByRole("button", { name: "Contacts", exact: true }).click();
  await page.getByRole("listbox", { name: "Contacts" }).getByRole("option", { name: /Anna Berg/ }).click();
  await expect(page.getByRole("region", { name: "Contact" }).getByRole("heading", { name: "Anna Berg" })).toBeVisible();
  const check = async () => (await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze()).violations.map((v) => `${v.id}: ${v.help} ${v.nodes.map((n) => n.target.join(" ")).slice(0, 3).join(", ")}`);
  expect(await check()).toEqual([]);
  await page.getByRole("region", { name: "Contact" }).getByRole("button", { name: "Edit" }).click();
  await expect(page.getByRole("dialog", { name: "Edit contact" })).toBeVisible();
  expect(await check()).toEqual([]);
});

test("works from the keyboard and the right-click menu", async ({ page }) => {
  await playServer(page);
  await page.goto("/");
  await page.getByRole("button", { name: "Contacts", exact: true }).click();
  const list = page.getByRole("listbox", { name: "Contacts" });
  await expect(list.getByRole("option")).toHaveCount(4);

  // "/" searches, "c" adds a contact, Esc closes it again
  await page.locator("body").press("/");
  await expect(page.getByRole("searchbox", { name: "Search contacts" })).toBeFocused();
  await page.getByRole("searchbox", { name: "Search contacts" }).blur();
  await page.keyboard.press("c");
  await expect(page.getByRole("dialog", { name: "New contact" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "New contact" })).toHaveCount(0);

  // a row's menu, then "e" edits the open contact and Enter writes to it
  await list.getByRole("option", { name: /Anna Berg/ }).click({ button: "right" });
  const menu = page.locator(".ctx");
  for (const item of ["Write to Anna Berg", "Find messages from Anna Berg", "Copy email address", "Edit", "Delete…"]) await expect(menu.getByRole("menuitem", { name: item })).toBeVisible();
  await menu.getByRole("menuitem", { name: "Edit" }).click();
  await expect(page.getByRole("dialog", { name: "Edit contact" })).toBeVisible();
  await page.keyboard.press("Escape");
  await list.getByRole("option", { name: /Anna Berg/ }).click();
  await expect(page.getByRole("region", { name: "Contact" }).getByRole("heading", { name: "Anna Berg" })).toBeVisible();
  await page.keyboard.press("e");
  await expect(page.getByRole("dialog", { name: "Edit contact" })).toBeVisible();
  await page.keyboard.press("Escape");
  await list.getByRole("option", { name: /Anna Berg/ }).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog", { name: "New message" }).locator(".rcpt-chip", { hasText: "Anna Berg" })).toBeVisible();
  await page.keyboard.press("Escape");

  // a read-only contact offers no editing
  await list.getByRole("option", { name: /Doris Director/ }).click({ button: "right" });
  await expect(menu.getByRole("menuitem", { name: "Write to Doris Director" })).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: "Edit" })).toHaveCount(0);
  await page.keyboard.press("Escape");

  // "g i" goes back to Mail, in the Inbox
  await page.keyboard.press("g");
  await page.keyboard.press("i");
  await expect(page.getByRole("region", { name: "Messages" })).toBeVisible();
});

test("asks before throwing away changes in the editor, and searches from the header", async ({ page }) => {
  const sent = await playServer(page);
  await page.goto("/");
  await page.getByRole("button", { name: "Contacts", exact: true }).click();
  await expect(page.locator(".header .brand")).toHaveText("Contacts");
  const search = page.locator(".header").getByRole("searchbox", { name: "Search contacts" });
  await search.fill("nobody at all");
  await expect(page.getByText("Nobody matches", { exact: true })).toBeVisible();
  await search.press("Escape");
  await expect(search).toHaveValue("");
  await page.getByRole("listbox", { name: "Contacts" }).getByRole("option", { name: /Anna Berg/ }).click();
  const contact = page.getByRole("region", { name: "Contact" });
  await expect(contact.getByRole("button", { name: "Delete…" })).toBeVisible();
  await contact.getByRole("button", { name: "Edit", exact: true }).click();
  const editor = page.getByRole("dialog", { name: "Edit contact" });
  await editor.getByRole("textbox", { name: "Last name" }).fill("Berg-Holm");
  await page.keyboard.press("Escape");
  const ask = page.getByRole("dialog", { name: "Save your changes to this contact?" });
  await expect(ask).toBeVisible();
  await ask.getByRole("button", { name: "Cancel" }).click();
  await expect(editor.getByRole("textbox", { name: "Last name" })).toHaveValue("Berg-Holm");
  await editor.getByRole("button", { name: "Close" }).click();
  await ask.getByRole("button", { name: "Discard changes" }).click();
  await expect(editor).toHaveCount(0);
  expect(sent.filter((x) => x.method === "PUT")).toEqual([]);
});

test("in a narrow window the list and the card take turns", async ({ page }) => {
  await playServer(page);
  await page.setViewportSize({ width: 760, height: 800 });
  await page.goto("/");
  await page.getByRole("button", { name: "Contacts", exact: true }).click();
  const list = page.getByRole("listbox", { name: "Contacts" });
  await expect(list.getByRole("option")).toHaveCount(4);
  // nothing chosen: the list has the room, with no "Choose a contact" below it
  await expect(page.getByRole("region", { name: "Contact", exact: true })).toBeHidden();

  await list.getByRole("option", { name: /Anna Berg/ }).click();
  await expect(page.getByRole("heading", { name: "Anna Berg" })).toBeVisible();
  await expect(list).toBeHidden();
  await page.getByRole("button", { name: "Back to the list" }).click();
  await expect(list).toBeVisible();
  await expect(page.getByRole("region", { name: "Contact", exact: true })).toBeHidden();
});
