import { expect, test, type Page, type Route } from "@playwright/test";
import { E2E_PORT } from "../fixtures.ts";

/**
 * A desktop app's menu-bar (tray) icon (menuBar.ts, menuBarState.ts): the page tells it each account's Inbox unread count and
 * today's and tomorrow's events, whatever view is open and without Calendar ever being opened, and does what is picked in its
 * menu. The desktop app and the calendar server are played by the test; meeting links are never really opened.
 */
const API = `http://127.0.0.1:${E2E_PORT}/api`;
const api = async <T = any>(path: string): Promise<T> => (await fetch(`${API}${path}`)).json() as Promise<T>;
const TEAMS_URL = "https://teams.microsoft.com/l/meetup-join/19%3ameeting_ZmFrZS1tZWV0aW5nLWlk%40thread.v2/0";
const CALS = [{ id: "cal1", name: "Work", color: "#2563eb", enabled: true, readOnly: false, account: "Nextcloud" }];
const base = { calendarId: "cal1", color: "#2563eb", readOnly: false, recurrenceId: "", allDay: false, status: "CONFIRMED", recurring: false, repeat: "", organizer: "", attendees: [], myStatus: null, location: "", description: "" };
const MIN = 60_000;
const t = (min: number) => new Date(Math.floor(Date.now() / MIN) * MIN + min * MIN).toISOString(); // whole minutes, as calendars have them
const ev = (id: string, title: string, from: number, to: number, o: Record<string, unknown> = {}) => ({ ...base, id, uid: id, title, start: t(from), end: t(to), ...o });
const EVENTS = [
  ev("later", "Design review", 120, 150, { description: "Join with Google Meet: https://meet.google.com/abc-defg-hij" }),
  ev("now", "Stand-up", -10, 20, { location: "Microsoft Teams Meeting", description: `Join: <${TEAMS_URL}>` }),
  ev("room", "Budget", 60, 90, { location: "  Room 4,\n second floor " }),
  ev("allday", "Holiday", -600, 840, { allDay: true }),
  ev("gone", "Old sync", 30, 60, { status: "CANCELLED" }),
  ev("far", "Next week", 4 * 24 * 60, 4 * 24 * 60 + 30),
];

type Bar = { mail: { accountId: string; name: string; unread: number }[]; events: { id: string; title: string; where?: string; joinable: boolean }[] } | null;

async function desktopApp(page: Page, unread: { n: number }, events: unknown[]) {
  await page.addInitScript(() => {
    localStorage.setItem("ncmail.mode", "mail");
    localStorage.setItem("ncmail.cal.view", "week");
    const w = window as any;
    w.__bar = [] as unknown[]; w.__registered = 0;
    w.ncmailDesktop = {
      native: { chrome: false, accent: null, platform: "linux" }, onNavigate() {}, ready() {}, setNativeLook() {}, onAccent() {},
      setMenuBar(s: unknown) { w.__bar.push(s); },
      onMenuBarAction(fn: (a: unknown) => void) { w.__registered++; w.__act = fn; },
    };
  });
  await page.route("**/api/auth/me", async (route) => { const r = await route.fetch(); await route.fulfill({ response: r, json: { ...(await r.json()), desktop: true } }); });
  const json = (route: Route, body: unknown) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  const asked: string[] = [];
  await page.route("**/api/calendar/**", async (route) => {
    const u = new URL(route.request().url());
    if (u.pathname.endsWith("/calendars")) return json(route, CALS);
    if (u.pathname.endsWith("/events")) { asked.push(u.search); return json(route, { events, errors: [] }); }
    return route.continue();
  });
  // the Inbox's unread count is the test's (other tests read and mark messages in this mailbox at the same time)
  await page.route(/\/api\/accounts\/[^/]+\/folders$/, async (route) => {
    const r = await route.fetch();
    const list = (await r.json()) as { specialUse: string | null; unseen: number }[];
    await route.fulfill({ response: r, json: list.map((f) => (f.specialUse === "\\Inbox" ? { ...f, unseen: unread.n } : f)) });
  });
  const opened: string[] = [];
  await page.context().route(/^https:\/\/(teams\.microsoft\.com|meet\.google\.com)\//, (route) => { opened.push(route.request().url()); return route.fulfill({ contentType: "text/html", body: "<title>meeting</title>" }); });
  await page.goto("/");
  await expect(page.getByRole("region", { name: "Messages" }).getByText("Lunch on Friday?", { exact: true })).toBeVisible();
  return { asked, opened };
}
const last = (page: Page) => page.evaluate(() => { const b = (window as any).__bar as Bar[]; return b.length ? b[b.length - 1]! : undefined; });
const act = (page: Page, a: unknown) => page.evaluate((x) => (window as any).__act(x), a);

test.beforeEach(({ browserName }) => { test.skip(browserName !== "chromium", "the desktop app is Chromium"); });

test("tells the menu bar each Inbox's unread count and the coming events, without Calendar being opened", async ({ page }) => {
  const [acct] = await api<{ id: string; name: string; email: string }[]>("/accounts");
  const unread = { n: 7 };
  const events = [...EVENTS];
  const { asked } = await desktopApp(page, unread, events);
  await expect.poll(async () => (await last(page))?.mail.find((m) => m.accountId === acct!.id)).toEqual({ accountId: acct!.id, name: acct!.name || acct!.email, unread: 7 });
  const s = (await last(page))!;
  // timed, not cancelled, from now (the one going on included) to the end of tomorrow, soonest first; where, and whether to join
  expect(s.events).toEqual([
    { id: "now", title: "Stand-up", start: expect.any(String), end: expect.any(String), where: "Microsoft Teams meeting", joinable: true },
    { id: "room", title: "Budget", start: expect.any(String), end: expect.any(String), where: "Room 4, second floor", joinable: false },
    { id: "later", title: "Design review", start: expect.any(String), end: expect.any(String), where: "Google Meet", joinable: true },
  ]);
  expect(new Date((s.events[1] as any).start).getTime()).toBe(new Date(EVENTS[2]!.start).getTime());
  expect((s.events[1] as any).start).toMatch(/[+-]\d\d:\d\d$/);
  await expect(page.locator(".cal-grid, [data-ev]")).toHaveCount(0); // Calendar was never opened
  expect(asked.length).toBeGreaterThan(0);

  // the server says the account synced: the count is asked again
  unread.n = 3;
  await page.evaluate((id) => window.dispatchEvent(new CustomEvent("ncmail:live", { detail: { type: "sync", accountId: id } })), acct!.id);
  await expect.poll(async () => (await last(page))?.mail.find((m) => m.accountId === acct!.id)?.unread).toBe(3);

  // an event added in Calendar (it loads again): there too
  events.push(ev("new", "Quick call", 30, 45));
  const before = (await page.evaluate(() => (window as any).__bar.length)) as number;
  await page.getByRole("group", { name: "Mail, calendar or contacts" }).getByRole("button", { name: "Calendar" }).click();
  await expect.poll(async () => (await last(page))?.events.map((e) => e.id)).toEqual(["now", "new", "room", "later"]);
  // sent only when something changed
  const sends = (await page.evaluate(() => (window as any).__bar.length)) as number;
  expect(sends).toBeGreaterThan(before);
  await page.getByRole("group", { name: "Mail, calendar or contacts" }).getByRole("button", { name: "Mail" }).click();
  await page.waitForTimeout(1500);
  expect(await page.evaluate(() => (window as any).__bar.length)).toBe(sends);
});

test("does what is picked in the menu bar: an event, joining it, an Inbox, New message, New event", async ({ page }) => {
  const [acct] = await api<{ id: string }[]>("/accounts");
  const { opened } = await desktopApp(page, { n: 2 }, EVENTS);
  await expect.poll(() => last(page)).toBeTruthy();
  expect(await page.evaluate(() => (window as any).__registered)).toBe(1);
  const panel = page.getByRole("complementary", { name: "Event" });

  // an event: Calendar, at its day, with its panel open
  await act(page, { kind: "event", id: "later" });
  await expect(panel.getByRole("heading", { name: "Design review" })).toBeVisible();
  await expect(page.locator('[data-ev="later"]').first()).toBeVisible();

  // joining, from Mail: the meeting opens as Join meeting opens it
  await page.getByRole("group", { name: "Mail, calendar or contacts" }).getByRole("button", { name: "Mail" }).click();
  const popup = page.waitForEvent("popup");
  await act(page, { kind: "join", id: "now" });
  const p = await popup;
  expect(p.url()).toBe(TEAMS_URL);
  await p.close();
  expect(opened).toContain(TEAMS_URL);
  await expect(page.locator(".cal-grid, [data-ev]")).toHaveCount(0); // still on Mail

  // an Inbox, from another folder in Calendar
  await page.locator(".nav .nav-item", { hasText: "Sent" }).first().click();
  await expect(page.locator(".nav .nav-item.active")).toContainText("Sent");
  await page.getByRole("group", { name: "Mail, calendar or contacts" }).getByRole("button", { name: "Calendar" }).click();
  await act(page, { kind: "inbox", accountId: acct!.id });
  await expect(page.locator(".nav .nav-item.active")).toContainText("Inbox");
  await expect(page.getByRole("region", { name: "Messages" }).getByText("Lunch on Friday?", { exact: true })).toBeVisible();

  // New message
  await act(page, { kind: "compose" });
  const composer = page.getByRole("dialog", { name: "New message" });
  await expect(composer).toBeVisible();
  await composer.getByRole("button", { name: /^(Close|Discard)/ }).first().click();
  await expect(composer).toHaveCount(0);

  // New event: Calendar, with the editor
  await act(page, { kind: "new-event" });
  await expect(page.getByRole("dialog", { name: "New event" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "New event" })).toHaveCount(0);

  // an event the calendar no longer has: said, nothing else happens
  await act(page, { kind: "event", id: "nothing-like-it" });
  await expect(page.getByRole("alert")).toContainText("That event could not be found");
});

test("a composer in a window of its own does not feed the menu bar", async ({ page }) => {
  await page.addInitScript(() => {
    const w = window as any;
    w.__bar = [];
    w.ncmailDesktop = { native: { chrome: false, accent: null, platform: "linux" }, onNavigate() {}, ready() {}, setNativeLook() {}, onAccent() {},
      setMenuBar(s: unknown) { w.__bar.push(s); }, onMenuBarAction() { w.__registered = true; } };
  });
  await page.goto("/?compose=00000000-0000-4000-8000-000000000000");
  await page.waitForTimeout(2500);
  expect(await page.evaluate(() => (window as any).__bar.length)).toBe(0);
  expect(await page.evaluate(() => !!(window as any).__registered)).toBe(false);
});
