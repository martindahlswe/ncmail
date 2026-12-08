import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page, type Route } from "@playwright/test";

/**
 * Microsoft Teams and Google Meet meetings in Calendar (meetingLink.ts, Calendar.tsx): a section like a Talk meeting's in the
 * event panel, Join meeting in the right-click menu, a camera on the event in every view, and the invitation's standard text
 * kept out of the notes. The calendar server is played by the test; the meeting links are never really opened.
 */

const CALS = [{ id: "cal1", name: "Work", color: "#2563eb", enabled: true, readOnly: false, account: "Nextcloud" }];
const today = new Date();
const at = (h: number) => new Date(today.getFullYear(), today.getMonth(), today.getDate(), h).toISOString();
const RULE = "_".repeat(80), MEET_RULE = `-::~${":~".repeat(40)}::-`;
const TEAMS_URL = "https://teams.microsoft.com/l/meetup-join/19%3ameeting_ZmFrZS1tZWV0aW5nLWlk%40thread.v2/0?context=%7b%22Tid%22%3a%2200000000-0000-0000-0000-000000000000%22%7d";
const TEAMS_TEXT = [
  "Agenda: Q1 goals, hiring plan, budget.", "", RULE, "Microsoft Teams meeting", "Join on your computer, mobile app or room device",
  `Click here to join the meeting<${TEAMS_URL}>`, "Meeting ID: 345 678 901 234", "Passcode: aB3cD4",
  "Download Teams<https://www.microsoft.com/microsoft-teams/download-app> | Join on the web<https://www.microsoft.com/microsoft-teams/join-a-meeting>",
  "Or call in (audio only)", "+46 8 123 456 78,,123456789#<tel:+4681234567812345678#>   Sweden, Stockholm", "Phone Conference ID: 123 456 789#",
  "Find a local number<https://dialin.teams.microsoft.com/local> | Reset PIN<https://dialin.teams.microsoft.com/usp/pstnconferencing>",
  "Learn More<https://aka.ms/JoinTeamsMeeting> | Meeting options<https://teams.microsoft.com/meetingOptions/>", RULE,
].join("\r\n");
const MEET_TEXT = [
  "Walk through the new onboarding screens.", "", MEET_RULE, "Join with Google Meet: https://meet.google.com/abc-defg-hij",
  "Or dial: (SE) +46 8-123 456 78 PIN: 123 456 789#", "More phone numbers: https://tel.meet/abc-defg-hij?pin=123456789",
  "Learn more about Meet at: https://support.google.com/a/users/answer/9282720", "", "Please do not edit this section.", MEET_RULE,
].join("\n");
const base = {
  calendarId: "cal1", color: "#2563eb", readOnly: false, recurrenceId: "", allDay: false, status: "CONFIRMED", recurring: false, repeat: "",
  organizer: "ada@example.org", attendees: [{ email: "ada@example.org", name: "Ada Lindqvist", status: "ACCEPTED" }, { email: "me@example.org", name: "Sample User", status: "ACCEPTED" }], myStatus: "ACCEPTED",
};
const EVENTS = [
  { ...base, id: "teams", uid: "teams", title: "Quarterly planning", start: at(9), end: at(10), location: "Microsoft Teams Meeting", description: TEAMS_TEXT },
  { ...base, id: "meet", uid: "meet", title: "Design review", start: at(13), end: at(14), location: "", description: MEET_TEXT },
  { ...base, id: "gone", uid: "gone", title: "Old sync", start: at(16), end: at(17), status: "CANCELLED", location: "Microsoft Teams Meeting", description: TEAMS_TEXT },
];

async function playServer(page: Page, events: unknown[] = EVENTS) {
  const json = (route: Route, body: unknown) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  await page.route("**/api/calendar/**", async (route) => {
    const u = new URL(route.request().url());
    if (u.pathname.endsWith("/calendars")) return json(route, CALS);
    if (u.pathname.endsWith("/events")) return json(route, { events, errors: [] });
    return route.continue();
  });
  // a meeting opens in a new tab outside the app: answered here, never fetched
  const opened: string[] = [];
  await page.context().route(/^https:\/\/(teams\.microsoft\.com|meet\.google\.com)\//, (route) => { opened.push(route.request().url()); return route.fulfill({ contentType: "text/html", body: "<title>meeting</title>" }); });
  return opened;
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => { try { localStorage.setItem("ncmail.mode", "mail"); localStorage.setItem("ncmail.cal.view", "day"); } catch { /* fine */ } });
  await page.route("**/api/auth/me", async (route) => {
    const r = await route.fetch();
    await route.fulfill({ response: r, json: { ...(await r.json()), desktop: true } });
  });
});

const openCalendar = async (page: Page) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Calendar", exact: true }).click();
  await expect(page.locator("[data-ev]")).toHaveCount(3);
};
const join = async (page: Page, click: () => Promise<void>) => {
  const popup = page.waitForEvent("popup");
  await click();
  const p = await popup;
  const url = p.url();
  await p.close();
  return url;
};

test("shows a Teams meeting like a Talk meeting, with its details and without the invitation text", async ({ page }) => {
  await playServer(page);
  await openCalendar(page);
  await page.locator('[data-ev="teams"]').click();
  const panel = page.getByRole("complementary", { name: "Event" });
  const sec = panel.getByRole("region", { name: "Microsoft Teams meeting" });
  await expect(sec.getByText("Microsoft Teams meeting", { exact: true })).toBeVisible();
  await expect(sec.getByText("teams.microsoft.com", { exact: true })).toBeVisible(); // where Join goes
  await expect(sec.getByText("345 678 901 234")).toBeVisible();
  await expect(sec.getByText("aB3cD4")).toBeVisible();
  await expect(sec.getByText("+46 8 123 456 78")).toBeVisible();
  await expect(sec.getByText("Conference ID 123 456 789#")).toBeVisible();
  // the notes are the organizer's own; the place that only named the meeting is not shown
  await expect(panel.getByText("Agenda: Q1 goals, hiring plan, budget.")).toBeVisible();
  await expect(panel.getByText(/Download Teams|Click here to join|Reset PIN|____/)).toHaveCount(0);
  await expect(panel.getByText("Microsoft Teams Meeting", { exact: true })).toHaveCount(0);
  await sec.getByRole("button", { name: "Copy the passcode" }).click();
  await expect(page.locator(".toast", { hasText: /the passcode/ })).toBeVisible();
  expect(await join(page, () => sec.getByRole("button", { name: "Join meeting" }).click())).toBe(TEAMS_URL);
  expect(await new AxeBuilder({ page }).include(".cal-panel").withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze().then((r) => r.violations.map((v) => v.id))).toEqual([]);
});

test("shows a Google Meet meeting with its code and dial-in", async ({ page }) => {
  await playServer(page);
  await openCalendar(page);
  await page.locator('[data-ev="meet"]').click();
  const panel = page.getByRole("complementary", { name: "Event" });
  const sec = panel.getByRole("region", { name: "Google Meet" });
  await expect(sec.getByText("meet.google.com/abc-defg-hij", { exact: true })).toBeVisible();
  await expect(sec.getByText("+46 8-123 456 78")).toBeVisible();
  await expect(sec.getByText("PIN 123 456 789#")).toBeVisible();
  await expect(sec.getByText(/Meeting ID|Passcode/)).toHaveCount(0);
  await expect(panel.getByText("Walk through the new onboarding screens.")).toBeVisible();
  await expect(panel.getByText(/Join with Google Meet|Please do not edit|-::~/)).toHaveCount(0);
  expect(await join(page, () => sec.getByRole("button", { name: "Join meeting" }).click())).toBe("https://meet.google.com/abc-defg-hij");
});

test("offers Join meeting in the menu, marks the events in every view, and none for a cancelled one", async ({ page }) => {
  await playServer(page);
  await openCalendar(page);
  const menu = page.locator(".ctx");
  await page.locator('[data-ev="teams"]').click({ button: "right" });
  await expect(menu.getByRole("menuitem")).toHaveText([/^Open/, /^Join meeting/, /^Edit/, /^Email the attendees/, /^Delete…/]);
  expect(await join(page, () => menu.getByRole("menuitem", { name: "Join meeting" }).click())).toBe(TEAMS_URL);
  await page.locator('[data-ev="meet"]').click({ button: "right" });
  expect(await join(page, () => menu.getByRole("menuitem", { name: "Join meeting" }).click())).toBe("https://meet.google.com/abc-defg-hij");

  // cancelled: still marked, but nothing to join
  await page.locator('[data-ev="gone"]').click({ button: "right" });
  await expect(menu.getByRole("menuitem", { name: "Open" })).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: "Join meeting" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await page.locator('[data-ev="gone"]').click();
  await expect(page.getByRole("complementary", { name: "Event" }).getByText("This event was cancelled.")).toBeVisible();
  await expect(page.getByRole("complementary", { name: "Event" }).getByRole("button", { name: "Join meeting" })).toHaveCount(0);

  for (const view of ["Day", "Week", "Month", "Agenda"]) {
    await page.getByRole("group", { name: "View" }).getByRole("button", { name: view }).click();
    await expect(page.locator('[data-ev="teams"]').getByRole("img", { name: "Teams meeting" })).toBeVisible();
    await expect(page.locator('[data-ev="meet"]').getByRole("img", { name: "Google Meet" })).toBeVisible();
  }
  // the agenda shows a real place, never the meeting's name for one
  await expect(page.locator('[data-ev="teams"]')).not.toContainText("Microsoft Teams Meeting");
});

test("a Talk meeting comes first when an event has a Teams link too", async ({ page }) => {
  const NC = "https://cloud.example.org";
  await page.route("**/api/nextcloud", (route) => route.fulfill({ contentType: "application/json", body: JSON.stringify({ available: true, connected: true, valid: true, user: "u05", baseUrl: NC }) }));
  await playServer(page, [{ ...EVENTS[0], location: `${NC}/call/abc123`, description: TEAMS_TEXT }, EVENTS[1], EVENTS[2]]);
  await openCalendar(page);
  await page.locator('[data-ev="teams"]').click();
  const panel = page.getByRole("complementary", { name: "Event" });
  await expect(panel.getByRole("region", { name: "Talk meeting" })).toBeVisible();
  await expect(panel.getByRole("region", { name: "Microsoft Teams meeting" })).toHaveCount(0);
  await expect(page.locator('[data-ev="teams"]').getByRole("img", { name: "Talk meeting" })).toBeVisible();
});

test("the meeting's section fits a narrow window", async ({ page }) => {
  await page.setViewportSize({ width: 760, height: 900 });
  await playServer(page);
  await openCalendar(page);
  await page.locator('[data-ev="teams"]').click();
  const sec = page.getByRole("region", { name: "Microsoft Teams meeting" });
  await expect(sec.getByRole("button", { name: "Join meeting" })).toBeVisible();
  for (const el of [sec, sec.getByRole("button", { name: "Copy the meeting ID" }), sec.getByRole("button", { name: "Copy the passcode" })]) {
    const box = (await el.boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(760);
  }
});

test("Mail's invitation banner offers Join meeting for a Teams invitation, and not once it is cancelled", async ({ page }) => {
  await playServer(page);
  let method = "REQUEST";
  await page.route(/\/api\/messages\/[^/]+\/invite$/, (route) => route.fulfill({ contentType: "application/json", body: JSON.stringify({
    method, summary: "Quarterly planning", start: "2026-12-08T09:00:00Z", end: "2026-12-08T10:00:00Z", allDay: false, location: "Microsoft Teams Meeting", status: "CONFIRMED",
    organizer: { email: "ada@example.org", name: "Ada Lindqvist" }, attendees: 2, description: TEAMS_TEXT, linked: true, calendarName: "Work", imported: null, answer: "", calendarAppUrl: null,
  }) }));
  // the seeded message, said to carry an invitation
  await page.route(/\/api\/messages\/[^/?]+(\?|$)/, async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const r = await route.fetch();
    const body = await r.json();
    await route.fulfill({ response: r, json: body && typeof body === "object" && "id" in body ? { ...body, hasInvite: true } : body });
  });
  await page.goto("/");
  await page.getByRole("region", { name: "Messages" }).getByText("Holiday plans", { exact: true }).click();
  const banner = page.locator(".sec", { hasText: "Invitation: Quarterly planning" });
  await expect(banner).toContainText("Teams meeting");
  await expect(banner).not.toContainText("Microsoft Teams Meeting");
  expect(await join(page, () => banner.getByRole("button", { name: "Join meeting" }).click())).toBe(TEAMS_URL);
  method = "CANCEL";
  await page.evaluate(() => window.dispatchEvent(new Event("ncmail:refresh")));
  await expect(page.locator(".sec", { hasText: "Cancelled: Quarterly planning" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Join meeting" })).toHaveCount(0);
});
