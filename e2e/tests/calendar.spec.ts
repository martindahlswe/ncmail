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
  for (const item of ["Open", "Edit", "Email the attendees", "Delete…"]) await expect(menu.getByRole("menuitem", { name: item })).toBeVisible();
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

test("names the view in the header, and searches the events on screen", async ({ page }) => {
  await playServer(page);
  await page.goto("/");
  await expect(page.locator(".header .brand")).toHaveText("Mail");
  await page.getByRole("button", { name: "Calendar", exact: true }).click();
  await expect(page.locator(".header .brand")).toHaveText("Calendar");
  await expect(page.getByRole("button", { name: "Planning" }).first()).toBeVisible();
  // the search sits in the header, where mail's does, with Refresh next to it
  const search = page.locator(".header").getByRole("searchbox", { name: "Search events" });
  await expect(page.locator(".header").getByRole("button", { name: "Refresh" })).toBeVisible();
  await page.locator("body").press("/");
  await expect(search).toBeFocused();
  await search.fill("plan");
  await expect(page.locator(".agenda-row", { hasText: "Planning" })).toBeVisible();
  await search.fill("budget");
  await expect(page.getByText(/^No events match “budget”/)).toBeVisible();
  await search.press("Escape");
  await expect(search).toHaveValue("");
  await expect(page.locator(".tg-event", { hasText: "Planning" })).toBeVisible();
  await page.getByRole("button", { name: "Contacts", exact: true }).click();
  await expect(page.locator(".header .brand")).toHaveText("Contacts");
  await expect(page.locator(".header").getByRole("searchbox", { name: "Search contacts" })).toBeVisible();
});

const NC = "https://cloud.example.org";
const TALK_OPTIONS = { forcePasswords: false, createWithPassword: true, lobby: true, eventRooms: true, description: 500 };
const MINE = { token: "abc123", name: "Planning", url: `${NC}/call/abc123`, public: true, hasPassword: true, lobby: true, lobbyTimer: 0, canModerate: true, canDelete: true, eventRoom: true };
/** Nextcloud with Talk, played by the test: what the editor saves (events) and asks of Talk (meetings) is recorded. */
async function playTalk(page: Page, o: { meeting?: typeof MINE; failSave?: boolean } = {}) {
  const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
  const talk: { method: string; path: string; body: any }[] = [], saved: { method: string; body: any }[] = [];
  await page.route("**/api/nextcloud", (route) => json(route, { available: true, connected: true, valid: true, user: "u05", baseUrl: NC }));
  await page.route("**/api/nextcloud/integrations", (route) => json(route, { connected: true, tasks: false, calendar: true, talk: true, talkOptions: TALK_OPTIONS }));
  await page.route(/\/api\/nextcloud\/talk\/meeting/, (route) => {
    const r = route.request(), path = new URL(r.url()).pathname.replace(/^.*\/talk\/meeting/, "");
    talk.push({ method: r.method(), path, body: r.postDataJSON() });
    if (r.method() === "POST") return json(route, { token: "meet42", name: "Kickoff", url: `${NC}/call/meet42`, public: true, hasPassword: true, lobby: true });
    if (r.method() === "GET") return o.meeting && path === `/${o.meeting.token}` ? json(route, o.meeting) : json(route, { error: "Not found" }, 404);
    return json(route, o.meeting ?? {});
  });
  await page.route(/\/api\/calendar\/events?(\?|$)/, (route) => {
    const r = route.request();
    if (r.method() !== "POST" && r.method() !== "PATCH") return route.fallback();
    saved.push({ method: r.method(), body: r.postDataJSON() });
    return o.failSave && saved.length === 1 ? json(route, { error: "The calendar server refused it." }, 502) : json(route, { ok: true });
  });
  return { talk, saved };
}

test("adds a Talk meeting to a new event when it is saved", async ({ page }) => {
  await playServer(page);
  const { talk, saved } = await playTalk(page);
  await page.goto("/");
  await page.getByRole("button", { name: "Calendar", exact: true }).click();
  await expect(page.getByRole("button", { name: "Planning" }).first()).toBeVisible();
  await page.keyboard.press("c");
  const editor = page.getByRole("dialog", { name: "New event" });
  await editor.getByRole("textbox", { name: "Title" }).fill("Kickoff");
  await editor.getByRole("button", { name: "Add Talk meeting" }).click();
  // the options, and nothing made in Talk yet
  // the meeting stands where the place would, to be made on Save; no "add them in Talk" before there is a conversation
  await expect(editor.getByText("The link is made when you save")).toBeVisible();
  await expect(editor.getByText("Changes to the meeting are made in Talk when you save.")).toBeVisible();
  await expect(editor.getByText("The meeting link and password go into the invitation when you save.")).toBeVisible();
  await expect(editor.getByRole("radio", { name: "Anyone with the link, guests too" })).toBeChecked();
  await expect(editor.getByRole("radio", { name: "Only people added in Talk" })).not.toBeChecked();
  await editor.getByRole("button", { name: "Add password" }).click();
  const pw = await editor.getByRole("textbox", { name: "Talk password" }).inputValue();
  expect(pw).toMatch(/^[A-Za-z0-9]{5}-[A-Za-z0-9]{5}-[A-Za-z0-9]{5}$/);
  for (const b of ["Copy the password", "New password", "Remove the password"]) await expect(editor.getByRole("button", { name: b })).toBeVisible();
  await editor.getByRole("checkbox", { name: /Guests wait in the lobby until the meeting starts at/ }).check();
  await expect(editor.getByText("Moderators can let them in earlier.")).toBeVisible();
  // only people added in Talk: no password to set
  await editor.getByRole("radio", { name: "Only people added in Talk" }).check();
  await expect(editor.getByRole("group", { name: "Meeting password" })).toHaveCount(0);
  await expect(editor.getByText("Add them to the conversation in Talk.")).toHaveCount(0);
  await editor.getByRole("radio", { name: "Anyone with the link, guests too" }).check();
  expect(talk).toEqual([]);
  await editor.getByRole("button", { name: "Save" }).click();
  await expect(editor).toHaveCount(0);
  expect(talk).toEqual([{ method: "POST", path: "", body: expect.objectContaining({ name: "Kickoff", public: true, password: pw, lobby: true, start: expect.any(Number), end: expect.any(Number) }) }]);
  expect(saved).toEqual([{ method: "POST", body: expect.objectContaining({ title: "Kickoff", location: `${NC}/call/meet42`, description: `Talk password: ${pw}` }) }]);
});

test("leaves nothing in Talk when the event is not saved", async ({ page }) => {
  await playServer(page);
  const { talk, saved } = await playTalk(page, { failSave: true });
  await page.goto("/");
  await page.getByRole("button", { name: "Calendar", exact: true }).click();
  await expect(page.getByRole("button", { name: "Planning" }).first()).toBeVisible();
  // Cancel: no conversation was made
  await page.keyboard.press("c");
  const editor = page.getByRole("dialog", { name: "New event" });
  await editor.getByRole("button", { name: "Add Talk meeting" }).click();
  await editor.getByRole("button", { name: "Cancel" }).click();
  await expect(editor).toHaveCount(0);
  expect(talk).toEqual([]);
  // the calendar server refuses the event: the conversation made for it is deleted again
  await page.keyboard.press("c");
  await editor.getByRole("button", { name: "Add Talk meeting" }).click();
  await editor.getByRole("button", { name: "Save" }).click();
  await expect(editor.getByText("The calendar server refused it.")).toBeVisible();
  expect(saved).toHaveLength(1);
  await expect.poll(() => talk.map((t) => `${t.method} ${t.path}`)).toEqual(["POST ", "DELETE /meet42"]);
});

test("changes your own Talk meeting with the event, and asks before deleting it", async ({ page }) => {
  const pw = "Abcde-fghij-23456";
  await page.route("**/api/calendar/**", async (route) => {
    const u = new URL(route.request().url());
    if (u.pathname.endsWith("/calendars")) return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(CALS) });
    if (u.pathname.endsWith("/events") && route.request().method() === "GET") return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ events: [{ ...EVENT, location: MINE.url, description: `Agenda\n\nTalk password: ${pw}` }], errors: [] }) });
    return route.fallback();
  });
  const { talk, saved } = await playTalk(page, { meeting: MINE });
  await page.goto("/");
  await page.getByRole("button", { name: "Calendar", exact: true }).click();
  await page.getByRole("button", { name: "Planning" }).first().click();
  // the panel: a Talk section with the password from the event, the lobby and who can join from Talk; the notes without Talk lines
  const panel = page.getByRole("complementary", { name: "Event" });
  const talkSection = panel.getByRole("region", { name: "Talk meeting" });
  await expect(talkSection.getByRole("button", { name: "Join meeting" })).toBeVisible();
  await expect(talkSection.getByText(pw, { exact: true })).toBeVisible();
  await expect(talkSection.getByText(/^Guests wait in the lobby until (10[:.]00|10:00\sAM)$/)).toBeVisible();
  await expect(talkSection.getByText("Anyone with the link can join")).toBeVisible();
  await expect(panel.getByText("Agenda", { exact: true })).toBeVisible();
  await expect(panel.getByText(/Talk password:|\/call\//)).toHaveCount(0);
  // the people, counted as shown, and you as yourself
  await expect(panel.getByText("2 people")).toBeVisible();
  await expect(panel.getByText("You", { exact: true })).toBeVisible();
  await expect(panel.getByRole("button", { name: "Delete…" })).toBeVisible();
  await panel.getByRole("button", { name: "Edit", exact: true }).click();
  const editor = page.getByRole("dialog", { name: "Edit event" });
  // the meeting where the place would be; the fields hold only your own place and notes
  await expect(editor.getByText("Nextcloud Talk meeting")).toBeVisible();
  await expect(editor.getByText("cloud.example.org/call/abc123")).toBeVisible();
  await expect(editor.getByRole("button", { name: "Copy link" })).toBeVisible();
  await expect(editor.getByRole("textbox", { name: "Location" })).toHaveValue("");
  await expect(editor.getByRole("textbox", { name: "Notes" })).toHaveValue("Agenda");
  // the password row: Copy, New password, Remove; a new one shows with Undo
  await expect(editor.getByText("Password is set")).toBeVisible();
  for (const b of ["Copy the password", "New password", "Remove the password"]) await expect(editor.getByRole("button", { name: b })).toBeVisible();
  await editor.getByRole("button", { name: "New password" }).click();
  await expect(editor.getByRole("textbox", { name: "Talk password" })).not.toHaveValue(pw);
  await editor.getByRole("button", { name: "Undo" }).click();
  await expect(editor.getByText("Password is set")).toBeVisible();
  await expect(editor.getByRole("checkbox", { name: /Guests wait in the lobby until the meeting starts at/ })).toBeChecked();
  await editor.getByRole("textbox", { name: "Title" }).fill("Planning 2");
  await editor.getByRole("button", { name: "Save" }).click();
  await expect(editor).toHaveCount(0);
  expect(talk.filter((t) => t.method === "PATCH")).toEqual([{ method: "PATCH", path: "/abc123", body: expect.objectContaining({ name: "Planning 2", start: expect.any(Number) }) }]);
  // the link and the password go back into the event, so the invitation has them
  expect(saved.at(-1)!.body).toMatchObject({ title: "Planning 2", location: MINE.url, description: `Agenda\n\nTalk password: ${pw}` });

  // Remove meeting…: one question; Cancel backs out, then delete the conversation once the event is saved without it
  await page.getByRole("button", { name: "Planning" }).first().click({ button: "right" });
  await page.locator(".ctx").getByRole("menuitem", { name: "Edit" }).click();
  await editor.getByRole("button", { name: "Remove meeting…" }).click();
  const ask = page.getByRole("dialog", { name: "Remove the Talk meeting from “Planning”?" });
  await expect(ask.getByText("The link and password come off the event. The conversation in Talk can stay, or you can delete it with its chat and files for everyone in it.")).toBeVisible();
  await expect(ask.getByRole("button")).toHaveText(["Cancel", "Keep the conversation", "Delete the conversation"]);
  await ask.getByRole("button", { name: "Cancel" }).click();
  await expect(editor.getByText("cloud.example.org/call/abc123")).toBeVisible();
  await editor.getByRole("button", { name: "Remove meeting…" }).click();
  await ask.getByRole("button", { name: "Delete the conversation" }).click();
  await expect(editor.getByText("cloud.example.org/call/abc123")).toHaveCount(0);
  await expect(editor.getByRole("textbox", { name: "Location" })).toHaveValue("");
  await expect(editor.getByRole("textbox", { name: "Notes" })).toHaveValue("Agenda");
  expect(talk.some((t) => t.method === "DELETE")).toBe(false);
  await editor.getByRole("button", { name: "Save" }).click();
  await expect(editor).toHaveCount(0);
  expect(saved.at(-1)!.body).toMatchObject({ location: "", description: "Agenda" });
  await expect.poll(() => talk.filter((t) => t.method === "DELETE").map((t) => t.path)).toEqual(["/abc123"]);
});

test("asks about the Talk conversation when the event is deleted, and leaves someone else's alone", async ({ page }) => {
  const deleted = await playServer(page);
  EVENT.location = MINE.url;
  try {
    const meeting = { ...MINE };
    const { talk } = await playTalk(page, { meeting });
    await page.goto("/");
    await page.getByRole("button", { name: "Calendar", exact: true }).click();
    // someone else's conversation: managed in Talk, nothing to change here
    meeting.canModerate = false; meeting.canDelete = false;
    await page.getByRole("button", { name: "Planning" }).first().click({ button: "right" });
    await page.locator(".ctx").getByRole("menuitem", { name: "Edit" }).click();
    const editor = page.getByRole("dialog", { name: "Edit event" });
    await expect(editor.getByText("Managed in Talk")).toBeVisible();
    await expect(editor.getByRole("button", { name: "Join meeting" })).toBeVisible();
    await expect(editor.getByRole("button", { name: "Remove meeting…" })).toHaveCount(0); // only off this event: nothing to ask
    await expect(editor.getByRole("radio")).toHaveCount(0);
    await editor.getByRole("button", { name: "Cancel" }).click();
    // your own: deleting the event asks once, with the conversation in the same question; Cancel deletes nothing
    meeting.canModerate = true; meeting.canDelete = true;
    await page.getByRole("button", { name: "Planning" }).first().click();
    await page.keyboard.press("Delete");
    const ask = page.getByRole("dialog", { name: "Delete “Planning”?" });
    await expect(ask.getByRole("button")).toHaveText(["Cancel", "Keep the conversation", "Delete the conversation"]);
    await ask.getByRole("button", { name: "Cancel" }).click();
    await expect(ask).toHaveCount(0);
    expect(deleted).toEqual([]);
    await page.keyboard.press("Delete");
    await ask.getByRole("button", { name: "Delete the conversation" }).click();
    await expect.poll(() => deleted).toEqual(["ev1"]);
    await expect.poll(() => talk.filter((t) => t.method === "DELETE").map((t) => t.path)).toEqual(["/abc123"]);
  } finally { EVENT.location = ""; }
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
  await page.locator(".ctx").getByRole("menuitem", { name: "Edit" }).click();
  const editor = page.getByRole("dialog", { name: "Edit event" });
  await expect(editor.getByRole("textbox", { name: "Title" })).toHaveValue("Planning");
  await expect(editor.getByRole("button", { name: "Add Talk meeting" })).toHaveCount(0);
});
