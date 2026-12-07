import { expect, test, type Page, type Route } from "@playwright/test";

/**
 * The Calendar view's keys and right-click menus (Calendar.tsx). The calendar server is played by the test, so nothing is
 * written anywhere; what the view asks for is enough.
 */

const CALS = [{ id: "cal1", name: "Personal", color: "#2563eb", enabled: true, readOnly: false, account: "Nextcloud" }];
const today = new Date();
const at = (h: number) => new Date(today.getFullYear(), today.getMonth(), today.getDate(), h).toISOString();
const EVENT = {
  id: "ev1", calendarId: "cal1", color: "#2563eb", readOnly: false, uid: "ev1", recurrenceId: "", title: "Planning", start: at(10), end: at(11),
  allDay: false, location: "", description: "", status: "CONFIRMED", recurring: false, repeat: "", organizer: "me@example.org",
  attendees: [{ email: "ada@example.org", name: "Ada", status: "NEEDS-ACTION" }], myStatus: null,
};

async function playServer(page: Page) {
  const deleted: string[] = [];
  const json = (route: Route, body: unknown) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  await page.route("**/api/calendar/**", async (route) => {
    const r = route.request(), u = new URL(r.url());
    if (u.pathname.endsWith("/calendars")) return json(route, CALS);
    if (u.pathname.endsWith("/events")) return json(route, { events: deleted.length ? [] : [EVENT], errors: [] });
    if (u.pathname.endsWith("/event") && r.method() === "DELETE") { deleted.push(u.searchParams.get("id")!); return json(route, { ok: true }); }
    return route.continue();
  });
  return deleted;
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => { try { localStorage.setItem("ncmail.mode", "mail"); localStorage.setItem("ncmail.cal.view", "week"); } catch { /* fine */ } });
  // Calendar is a view of the desktop app only (views.spec.ts): the service says it runs as one
  await page.route("**/api/auth/me", async (route) => {
    const r = await route.fetch();
    await route.fulfill({ response: r, json: { ...(await r.json()), desktop: true } });
  });
});

test("moves around and creates from the keyboard", async ({ page }) => {
  await playServer(page);
  await page.goto("/");
  await page.getByRole("button", { name: "Calendar", exact: true }).click();
  const title = page.locator(".cal-title");
  await expect(page.getByRole("button", { name: "Planning" }).first()).toBeVisible();

  // views and periods
  await page.keyboard.press("m");
  await expect(page.getByRole("group", { name: "View" }).getByRole("button", { name: "Month" })).toHaveAttribute("aria-pressed", "true");
  const month = await title.textContent();
  await page.keyboard.press("j");
  await expect(title).not.toHaveText(month!);
  await page.keyboard.press("k");
  await expect(title).toHaveText(month!);
  await page.keyboard.press("ArrowRight");
  await expect(title).not.toHaveText(month!);
  await page.keyboard.press("t");
  await expect(title).toHaveText(month!);
  await page.keyboard.press("w");
  await expect(page.getByRole("group", { name: "View" }).getByRole("button", { name: "Week" })).toHaveAttribute("aria-pressed", "true");

  // "c" makes an event here, not a message
  await page.keyboard.press("c");
  await expect(page.getByRole("dialog", { name: "New event" })).toBeVisible();
  await expect(page.getByRole("dialog", { name: "New message" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "New event" })).toHaveCount(0);

  // "g i" goes to Mail, and "j" after "g" does not also move the calendar
  await page.keyboard.press("g");
  await page.keyboard.press("i");
  await expect(page.getByRole("region", { name: "Messages" })).toBeVisible();
});

test("an event's right-click menu, and Delete on the open event", async ({ page }) => {
  const deleted = await playServer(page);
  await page.goto("/");
  await page.getByRole("button", { name: "Calendar", exact: true }).click();
  const ev = page.getByRole("button", { name: "Planning" }).first();
  await ev.click({ button: "right" });
  const menu = page.locator(".ctx");
  for (const item of ["Open", "Edit…", "Email the attendees", "Delete…"]) await expect(menu.getByRole("menuitem", { name: item })).toBeVisible();
  await menu.getByRole("menuitem", { name: "Email the attendees" }).click();
  const compose = page.getByRole("dialog", { name: "New message" });
  await expect(compose.getByText("ada@example.org")).toBeVisible();
  await expect(compose.getByRole("textbox", { name: "Subject" })).toHaveValue("Planning");
  await page.keyboard.press("Escape");
  await expect(compose).toHaveCount(0);

  // empty time: a new event at that time
  await page.locator(".tg-col").first().click({ button: "right", position: { x: 10, y: 48 * 14 + 5 } });
  await expect(menu.getByRole("menuitem", { name: /^New event at (14[:.]00|0?2:00\sPM)/ })).toBeVisible();
  await page.keyboard.press("Escape");

  // Delete asks first, then deletes on the server
  await ev.click();
  await expect(page.getByRole("complementary", { name: "Event" })).toBeVisible();
  await page.keyboard.press("Delete");
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete" }).click();
  await expect.poll(() => deleted).toEqual(["ev1"]);
});

test("adds a Talk meeting to a new event", async ({ page }) => {
  await playServer(page);
  const NC = "https://cloud.example.org";
  const json = (body: unknown) => ({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  await page.route("**/api/nextcloud", (route) => route.fulfill(json({ available: true, connected: true, valid: true, user: "u05", baseUrl: NC })));
  await page.route("**/api/nextcloud/integrations", (route) => route.fulfill(json({ connected: true, tasks: false, calendar: true, talk: true })));
  const made: string[] = [];
  await page.route("**/api/nextcloud/talk/meeting", (route) => { made.push(route.request().postDataJSON().name); return route.fulfill(json({ token: "meet42", name: "Planning", url: `${NC}/call/meet42` })); });
  await page.goto("/");
  await page.getByRole("button", { name: "Calendar", exact: true }).click();
  await expect(page.getByRole("button", { name: "Planning" }).first()).toBeVisible();
  await page.keyboard.press("c");
  const editor = page.getByRole("dialog", { name: "New event" });
  await editor.getByRole("textbox", { name: "Title" }).fill("Kickoff");
  await editor.getByRole("button", { name: "Add Talk meeting" }).click();
  await expect(editor.getByRole("textbox", { name: "Location" })).toHaveValue(`${NC}/call/meet42`);
  await expect(editor.getByText("Nextcloud Talk meeting")).toBeVisible();
  expect(made).toEqual(["Kickoff"]);
  await editor.getByRole("button", { name: "Remove" }).click();
  await expect(editor.getByRole("textbox", { name: "Location" })).toHaveValue("");
  await expect(editor.getByRole("button", { name: "Add Talk meeting" })).toBeVisible();
});

test("offers no Talk meeting for an event you were only invited to", async ({ page }) => {
  await page.route("**/api/calendar/**", async (route) => {
    const u = new URL(route.request().url());
    if (u.pathname.endsWith("/calendars")) return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(CALS) });
    if (u.pathname.endsWith("/events")) return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ events: [{ ...EVENT, organizer: "boss@example.org", myStatus: "NEEDS-ACTION" }], errors: [] }) });
    return route.continue();
  });
  await page.route("**/api/nextcloud/integrations", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ connected: true, tasks: false, calendar: true, talk: true }) }));
  await page.goto("/");
  await page.getByRole("button", { name: "Calendar", exact: true }).click();
  await page.getByRole("button", { name: "Planning" }).first().click({ button: "right" });
  await page.locator(".ctx").getByRole("menuitem", { name: "Edit…" }).click();
  const editor = page.getByRole("dialog", { name: "Edit event" });
  await expect(editor.getByRole("textbox", { name: "Title" })).toHaveValue("Planning");
  await expect(editor.getByRole("button", { name: "Add Talk meeting" })).toHaveCount(0);
});
