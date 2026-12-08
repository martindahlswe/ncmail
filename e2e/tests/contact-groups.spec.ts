import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page, type Route } from "@playwright/test";

/**
 * Contact groups in the Contacts view (Contacts.tsx): Nextcloud Contacts' groups (CATEGORIES on each member's card), group
 * cards made by Apple's Contacts, and Nextcloud Teams. The address book server is played by the test and keeps what the view
 * changes, so each step sees the result of the one before (the service's side is in apps/api/test/addressbook.test.ts).
 */

type Row = { id: string; bookId: string; name: string; emails: string[]; phones: string[]; org: string; categories: string[] };
const BOOKS = [
  { id: "b1", name: "Contacts", account: "Nextcloud", nextcloud: true, enabled: true, readOnly: false, count: 6, syncedAt: null },
  { id: "b2", name: "Accounts", account: "Nextcloud", nextcloud: true, enabled: true, readOnly: true, count: 2, syncedAt: null },
];
const rows = (): Row[] => [
  { id: "c-alex", bookId: "b1", name: "Alex Example", emails: ["alex@example.com"], phones: [], org: "", categories: ["Family", "Board, Inc"] },
  { id: "c-blair", bookId: "b1", name: "Blair Example", emails: ["blair@example.com"], phones: [], org: "", categories: ["Family"] },
  { id: "c-casey", bookId: "b1", name: "Casey Example", emails: [], phones: ["+1 555 0100"], org: "", categories: ["Family"] },
  { id: "c-drew", bookId: "b1", name: "Drew Example", emails: ["drew@example.com"], phones: [], org: "Example Ltd", categories: [] },
  { id: "c-emery", bookId: "b1", name: "Emery Example", emails: ["emery@example.com"], phones: [], org: "", categories: [] },
  { id: "c-sam", bookId: "b2", name: "Sam Admin", emails: ["sam@example.com"], phones: [], org: "", categories: ["Staff"] },
  { id: "c-kim", bookId: "b2", name: "Kim User", emails: ["kim@example.com"], phones: [], org: "", categories: ["Staff"] },
];
const card = (r: Row) => ({
  id: r.id, bookId: r.bookId, readOnly: r.bookId === "b2", etag: `"${r.id}-1"`, uid: r.id, name: r.name, given: r.name.split(" ")[0], family: r.name.split(" ")[1] ?? "",
  nickname: "", org: r.org, title: "", emails: r.emails.map((value) => ({ type: "", value })), phones: r.phones.map((value) => ({ type: "", value })),
  addresses: [], urls: [], birthday: "", note: "", photo: null, categories: r.categories,
});
const TEAMS = { available: true, teams: [{ id: "t1", name: "Book club", description: "Second Tuesday of the month", members: [
  { name: "Robin Reader", email: "robin@example.com", kind: "user" }, { name: "pat@example.com", email: "pat@example.com", kind: "email" }, { name: "Readers", email: "", kind: "group" },
] }] };

/** The address book server: lists, cards and the group changes, kept between requests. */
async function playServer(page: Page, opts: { failFor?: string[] } = {}) {
  const state = { rows: rows(), apple: [{ id: "g-mac", bookId: "b1", name: "Neighbours", members: ["c-drew"], missing: 0 }] };
  const sent: { method: string; url: string; body: any }[] = [];
  const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
  await page.route("**/api/addressbook/**", async (route) => {
    const r = route.request(), u = new URL(r.url()), id = u.searchParams.get("id") ?? "";
    const body = r.postDataJSON();
    if (r.method() !== "GET") sent.push({ method: r.method(), url: u.pathname + u.search, body });
    if (u.pathname.endsWith("/books")) return json(route, BOOKS);
    if (u.pathname.endsWith("/teams")) return json(route, TEAMS);
    if (u.pathname.endsWith("/cards") && r.method() === "GET") return json(route, { cards: state.rows, groups: state.apple, errors: [] });
    if (u.pathname.endsWith("/card/groups")) {
      const row = state.rows.find((x) => x.id === id)!;
      if (opts.failFor?.includes(id)) return json(route, { error: "The address book server could not be reached." }, 502);
      row.categories = [...row.categories.filter((c) => !(body.remove ?? []).includes(c)), ...(body.add ?? []).filter((c: string) => !row.categories.includes(c))];
      return json(route, { id, categories: row.categories });
    }
    if (u.pathname.endsWith("/group")) {
      const g = state.apple.find((x) => x.id === id)!;
      g.members = [...g.members.filter((m) => !(body.remove ?? []).includes(m)), ...(body.add ?? [])];
      if (body.name) g.name = body.name;
      return json(route, { id });
    }
    if (u.pathname.endsWith("/card")) {
      if (r.method() === "DELETE") { state.apple = state.apple.filter((g) => g.id !== id); return route.fulfill({ status: 204 }); }
      const row = state.rows.find((x) => x.id === id)!;
      if (r.method() === "PUT") { row.categories = body.categories ?? row.categories; return json(route, { id }); }
      return json(route, card(row));
    }
    return route.continue();
  });
  return { sent, state };
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => { try { localStorage.setItem("ncmail.mode", "mail"); } catch { /* fine */ } });
  // Contacts is a view of the desktop app only (views.spec.ts): the service says it runs as one
  await page.route("**/api/auth/me", async (route) => {
    const r = await route.fetch();
    await route.fulfill({ response: r, json: { ...(await r.json()), desktop: true } });
  });
});

const openContacts = async (page: Page) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Contacts", exact: true }).click();
  await expect(page.getByRole("listbox", { name: "Contacts" }).getByRole("option")).toHaveCount(7);
};
const nav = (page: Page) => page.getByRole("navigation", { name: "Address books" });
const groupIn = (page: Page, book: string, name: string) => nav(page).getByRole("group", { name: `Groups in ${book}` }).getByRole("button", { name: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\d+$`) });

test("lists each address book's groups with their members, and filters and searches in one", async ({ page }) => {
  await playServer(page);
  await openContacts(page);
  // CATEGORIES groups and the Apple group card, with counts; the read-only book's groups too
  await expect(nav(page).getByRole("group", { name: "Groups in Contacts" }).getByRole("button")).toHaveText(["Board, Inc1", "Family3", "Neighbours1"]);
  await expect(groupIn(page, "Accounts", "Staff")).toBeVisible();
  await expect(nav(page).getByRole("button", { name: /^Book club 3$/ })).toBeVisible();

  await groupIn(page, "Contacts", "Family").click();
  const list = page.getByRole("listbox", { name: "Contacts" });
  await expect(list.getByRole("option")).toHaveCount(3);
  await expect(page.getByRole("heading", { name: "Family", level: 2 })).toBeVisible();
  await expect(page.getByText("3 contacts · Contacts", { exact: true })).toBeVisible();
  const search = page.locator(".header").getByRole("searchbox", { name: "Search contacts" });
  await expect(search).toHaveAttribute("placeholder", "Search Family");
  await search.fill("blair");
  await expect(list.getByRole("option")).toHaveText([/Blair Example/]);
  await search.fill("");

  // the card shows its groups; one leads to that group
  await list.getByRole("option", { name: /Alex Example/ }).click();
  const contact = page.getByRole("region", { name: "Contact", exact: true });
  await contact.getByRole("button", { name: "Board, Inc" }).click();
  await expect(page.getByRole("heading", { name: "Board, Inc", level: 2 })).toBeVisible();
  await expect(list.getByRole("option")).toHaveCount(1);

  // an Apple group card lists its members and is not a contact of its own
  await groupIn(page, "Contacts", "Neighbours").click();
  await expect(list.getByRole("option")).toHaveText([/Drew Example/]);
  await nav(page).getByRole("button", { name: /^All contacts/ }).click();
  await expect(list.getByRole("option", { name: /Neighbours/ })).toHaveCount(0);
});

test("adds to and removes from a group from the right-click menu, with Undo", async ({ page }) => {
  const { sent } = await playServer(page);
  await openContacts(page);
  const list = page.getByRole("listbox", { name: "Contacts" });
  await list.getByRole("option", { name: /Emery Example/ }).click({ button: "right" });
  await page.locator(".ctx").getByRole("menuitem", { name: "Add to group" }).hover();
  await page.locator(".ctx").getByRole("menuitem", { name: "Family" }).click();
  await expect(page.getByText("Added Emery Example to Family")).toBeVisible();
  expect(sent.at(-1)).toEqual({ method: "PATCH", url: "/api/addressbook/card/groups?id=c-emery", body: { add: ["Family"] } });
  await expect(groupIn(page, "Contacts", "Family")).toHaveText("Family4");

  // into an Apple group: its card is changed, by contact
  await list.getByRole("option", { name: /Emery Example/ }).click({ button: "right" });
  await page.locator(".ctx").getByRole("menuitem", { name: "Add to group" }).hover();
  await page.locator(".ctx").getByRole("menuitem", { name: "Neighbours" }).click();
  expect(sent.at(-1)).toEqual({ method: "PATCH", url: "/api/addressbook/group?id=g-mac", body: { add: ["c-emery"] } });
  await expect(groupIn(page, "Contacts", "Neighbours")).toHaveText("Neighbours2");

  // in the group, the menu offers to take them out again; Undo puts them back
  await groupIn(page, "Contacts", "Family").click();
  await list.getByRole("option", { name: /Emery Example/ }).click({ button: "right" });
  await page.locator(".ctx").getByRole("menuitem", { name: "Remove from Family" }).click();
  await expect(list.getByRole("option")).toHaveCount(3);
  await page.locator(".toast", { hasText: "Removed Emery Example from Family" }).getByRole("button", { name: "Undo" }).click();
  await expect(list.getByRole("option")).toHaveCount(4);

  // a read-only contact has no group menu
  await nav(page).getByRole("button", { name: /^All contacts/ }).click();
  await list.getByRole("option", { name: /Sam Admin/ }).click({ button: "right" });
  await expect(page.locator(".ctx").getByRole("menuitem", { name: "Add to group" })).toHaveCount(0);
  await page.keyboard.press("Escape");
});

test("a new group stays here until someone is in it, then is saved on their card", async ({ page }) => {
  const { sent } = await playServer(page);
  await openContacts(page);
  await nav(page).getByRole("button", { name: "New group…" }).click();
  const ask = page.getByRole("dialog", { name: "New group" });
  await ask.getByRole("textbox", { name: "Name" }).fill("Running, Sundays");
  await ask.getByRole("button", { name: "Create group" }).click();
  await expect(page.getByRole("heading", { name: "Running, Sundays", level: 2 })).toBeVisible();
  await expect(page.getByText("No one in this group yet")).toBeVisible();
  expect(sent).toEqual([]); // nothing on the server yet

  // a contact added in the group's view joins it
  await page.getByRole("button", { name: "New contact" }).click();
  const editor = page.getByRole("dialog", { name: "New contact" });
  await expect(editor.locator(".con-chip")).toHaveText(["Running, Sundays"]);
  await page.keyboard.press("Escape");

  await nav(page).getByRole("button", { name: /^All contacts/ }).click();
  const list = page.getByRole("listbox", { name: "Contacts" });
  await list.getByRole("option", { name: /Drew Example/ }).click({ button: "right" });
  await page.locator(".ctx").getByRole("menuitem", { name: "Add to group" }).hover();
  await page.locator(".ctx").getByRole("menuitem", { name: "Running, Sundays" }).click();
  expect(sent.at(-1)!.body).toEqual({ add: ["Running, Sundays"] });
  await expect(groupIn(page, "Contacts", "Running, Sundays")).toHaveText("Running, Sundays1");
});

test("chooses a contact's groups in the editor, with the existing ones suggested", async ({ page }) => {
  const { sent } = await playServer(page);
  await openContacts(page);
  await page.getByRole("listbox", { name: "Contacts" }).getByRole("option", { name: /Alex Example/ }).click();
  await page.getByRole("region", { name: "Contact", exact: true }).getByRole("button", { name: "Edit" }).click();
  const editor = page.getByRole("dialog", { name: "Edit contact" });
  await expect(editor.locator(".con-chip")).toHaveText(["Family", "Board, Inc"]);
  await editor.getByRole("button", { name: "Remove from Family" }).click();
  const field = editor.getByRole("combobox", { name: "Groups" });
  await expect(editor.locator("datalist option")).toHaveAttribute("value", "Family"); // Neighbours is Apple's, not offered here
  await field.fill("Climbing");
  await field.press("Enter");
  await expect(editor).toBeVisible(); // Enter added the group; it did not save
  await editor.getByRole("button", { name: "Save" }).click();
  await expect(editor).toHaveCount(0);
  expect(sent.find((s) => s.method === "PUT")!.body).toMatchObject({ etag: "\"c-alex-1\"", categories: ["Board, Inc", "Climbing"] });
});

test("renames and deletes a group on every member's card, says which failed, and can undo", async ({ page }) => {
  const { sent } = await playServer(page, { failFor: ["c-casey"] });
  await openContacts(page);
  await groupIn(page, "Contacts", "Family").click();
  await page.getByRole("button", { name: "Rename group…" }).click();
  const ask = page.getByRole("dialog", { name: "Rename the group \"Family\"" });
  await expect(ask.getByText("The new name is written to 3 contacts.")).toBeVisible();
  await ask.getByRole("textbox", { name: "Name" }).fill("Relatives");
  await ask.getByRole("button", { name: "Rename" }).click();
  await expect(page.getByText(/1 contact could not be changed: Casey Example\. The address book server could not be reached\./)).toBeVisible();
  await expect(page.getByText("Renamed to Relatives on 2 contacts")).toBeVisible();
  const renames = sent.filter((s) => s.url.includes("/card/groups"));
  expect(renames.map((s) => s.body)).toEqual(Array(3).fill({ remove: ["Family"], add: ["Relatives"] }));
  await expect(page.getByRole("heading", { name: "Relatives", level: 2 })).toBeVisible();
  await expect(groupIn(page, "Contacts", "Family")).toHaveText("Family1"); // Casey, whose card could not be changed
  await page.locator(".toast", { hasText: "Renamed to Relatives" }).getByRole("button", { name: "Undo" }).click();
  await expect(groupIn(page, "Contacts", "Family")).toHaveText("Family3");

  // delete: only the name goes, never the contacts
  await groupIn(page, "Contacts", "Board, Inc").click();
  await page.getByRole("button", { name: "Delete group…" }).click();
  const confirm = page.getByRole("alertdialog", { name: "Delete the group \"Board, Inc\"?" });
  await expect(confirm.getByText("The group is taken off 1 contact. The contacts themselves stay.")).toBeVisible();
  await confirm.getByRole("button", { name: "Delete group" }).click();
  await expect(page.getByText("Group Board, Inc deleted from 1 contact")).toBeVisible();
  expect(sent.at(-1)).toEqual({ method: "PATCH", url: "/api/addressbook/card/groups?id=c-alex", body: { remove: ["Board, Inc"] } });
  await expect(groupIn(page, "Contacts", "Board, Inc")).toHaveCount(0);
  await expect(page.getByRole("listbox", { name: "Contacts" }).getByRole("option")).toHaveCount(5); // the Contacts book, everyone still there

  // an Apple group: renamed on its card, deleted as a card
  await groupIn(page, "Contacts", "Neighbours").click();
  await expect(page.getByText("1 contact · Contacts · made in Apple's Contacts")).toBeVisible();
  await page.getByRole("button", { name: "Rename group…" }).click();
  await page.getByRole("dialog").getByRole("textbox", { name: "Name" }).fill("Street");
  await page.getByRole("dialog").getByRole("button", { name: "Rename" }).click();
  expect(sent.at(-1)).toEqual({ method: "PATCH", url: "/api/addressbook/group?id=g-mac", body: { name: "Street" } });
  await expect(groupIn(page, "Contacts", "Street")).toBeVisible();
  await groupIn(page, "Contacts", "Street").click();
  await page.getByRole("button", { name: "Delete group…" }).click();
  await expect(page.getByText("The group card is deleted from the address book. The people in it stay in your contacts.")).toBeVisible();
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete group" }).click();
  expect(sent.at(-1)).toMatchObject({ method: "DELETE", url: "/api/addressbook/card?id=g-mac" });
});

test("writes to a group or a team, leaving out members without an address", async ({ page }) => {
  await playServer(page);
  await openContacts(page);
  await groupIn(page, "Contacts", "Family").click();
  await page.getByRole("button", { name: "Write to group" }).click();
  const composer = page.getByRole("dialog", { name: "New message" });
  await expect(composer.locator(".rcpt-chip")).toHaveText(["Alex Example", "Blair Example"]);
  await expect(composer.getByText("1 member has no email address and was left out.")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(composer).toHaveCount(0);

  // a read-only book's group: written to, not changed
  await groupIn(page, "Accounts", "Staff").click();
  await expect(page.getByText("2 contacts · Accounts (read-only)")).toBeVisible();
  await expect(page.getByRole("button", { name: "Rename group…" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Delete group…" })).toHaveCount(0);

  // a team: its members, read-only
  await nav(page).getByRole("button", { name: /^Book club 3$/ }).click();
  const members = page.getByRole("list", { name: "Members of Book club" });
  await expect(members.getByRole("listitem")).toHaveCount(3);
  await expect(members.getByText("A Nextcloud group")).toBeVisible();
  await expect(page.getByRole("region", { name: "Contact", exact: true }).getByText("Book club", { exact: true })).toBeVisible(); // no contact's card beside a team
  await expect(page.getByText("Second Tuesday of the month")).toBeVisible();
  await page.getByRole("button", { name: "Write to team" }).click();
  await expect(composer.locator(".rcpt-chip")).toHaveText(["Robin Reader", "pat@example.com"]);
  await expect(composer.getByText("1 member has no email address and was left out.")).toBeVisible();
});

test("a group name typed in the composer adds everyone in it", async ({ page }) => {
  await page.route("**/api/addressbook/groups?**", (route) => route.fulfill({ contentType: "application/json", body: JSON.stringify([
    { name: "Family", book: "", members: [{ name: "Alex Example", email: "alex@example.com" }, { name: "Blair Example", email: "blair@example.com" }], skipped: 1 },
  ]) }));
  await page.goto("/");
  await page.getByRole("button", { name: "New message" }).click();
  const composer = page.getByRole("dialog", { name: "New message" });
  await composer.getByRole("textbox", { name: "To" }).fill("fami");
  const option = composer.getByRole("option", { name: /Family.*Group · 2 people/ });
  await expect(option).toBeVisible();
  await option.click();
  await expect(composer.locator(".rcpt-chip")).toHaveText(["Alex Example", "Blair Example"]);
  await expect(page.getByText("1 member of Family has no email address and was left out.")).toBeVisible();
});

test("groups work from the keyboard and pass automated accessibility checks", async ({ page }) => {
  const { sent } = await playServer(page);
  await openContacts(page);
  const family = groupIn(page, "Contacts", "Family");
  await family.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { name: "Family", level: 2 })).toBeVisible();
  await expect(family).toHaveAttribute("aria-current", "true");
  // the group's actions are buttons in the list's heading
  const rename = page.getByRole("button", { name: "Rename group…" });
  await rename.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog", { name: "Rename the group \"Family\"" })).toBeVisible();
  await page.keyboard.press("Escape");
  // a row's menu from the keyboard (Shift+F10), and into a group with the arrow keys
  const row = page.getByRole("listbox", { name: "Contacts" }).getByRole("option", { name: /Alex Example/ });
  await row.focus();
  await page.keyboard.press("Shift+F10");
  await expect(page.locator(".ctx").getByRole("menuitem", { name: "Add to group" })).toBeVisible();
  await page.keyboard.press("Escape");

  const check = async () => (await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze()).violations.map((v) => `${v.id}: ${v.help} ${v.nodes.map((n) => n.target.join(" ")).slice(0, 3).join(", ")}`);
  expect(await check()).toEqual([]);
  await row.click();
  await page.getByRole("region", { name: "Contact", exact: true }).getByRole("button", { name: "Edit" }).click();
  await expect(page.getByRole("dialog", { name: "Edit contact" })).toBeVisible();
  expect(await check()).toEqual([]);
  await page.keyboard.press("Escape");
  await nav(page).getByRole("button", { name: /^Book club 3$/ }).click();
  expect(await check()).toEqual([]);
  expect(sent).toEqual([]);
});

test("in a narrow window a group's heading and actions fit", async ({ page }) => {
  await playServer(page);
  await page.setViewportSize({ width: 760, height: 800 });
  await page.goto("/");
  await page.getByRole("button", { name: "Contacts", exact: true }).click();
  await page.getByRole("button", { name: "Menu", exact: true }).click(); // the sidebar is a drawer here
  await groupIn(page, "Contacts", "Family").click();
  const head = page.locator(".con-group-head");
  await expect(head.getByRole("button", { name: "Write to group" })).toBeVisible();
  await expect(head.getByRole("button", { name: "Delete group…" })).toBeVisible();
  await expect(page.getByRole("listbox", { name: "Contacts" }).getByRole("option")).toHaveCount(3);
  const box = (await head.boundingBox())!;
  expect(box.x + box.width).toBeLessThanOrEqual(760);
  await page.getByRole("listbox", { name: "Contacts" }).getByRole("option", { name: /Alex Example/ }).click();
  await expect(page.getByRole("region", { name: "Contact", exact: true }).getByRole("button", { name: "Family" })).toBeVisible();
});
