import { expect, test, type Page } from "@playwright/test";

/**
 * Microsoft Teams meetings in an invitation (meetingLink.ts, InviteBanner.tsx): Join meeting opens the meeting in a new tab,
 * and the invitation's standard text is kept out of the place. The meeting link is never really opened.
 */

const RULE = "_".repeat(80);
const TEAMS_URL = "https://teams.microsoft.com/l/meetup-join/19%3ameeting_ZmFrZS1tZWV0aW5nLWlk%40thread.v2/0?context=%7b%22Tid%22%3a%2200000000-0000-0000-0000-000000000000%22%7d";
const TEAMS_TEXT = [
  "Agenda: Q1 goals, hiring plan, budget.", "", RULE, "Microsoft Teams meeting", "Join on your computer, mobile app or room device",
  `Click here to join the meeting<${TEAMS_URL}>`, "Meeting ID: 345 678 901 234", "Passcode: aB3cD4",
  "Download Teams<https://www.microsoft.com/microsoft-teams/download-app> | Join on the web<https://www.microsoft.com/microsoft-teams/join-a-meeting>",
  "Or call in (audio only)", "+46 8 123 456 78,,123456789#<tel:+4681234567812345678#>   Sweden, Stockholm", "Phone Conference ID: 123 456 789#",
  "Find a local number<https://dialin.teams.microsoft.com/local> | Reset PIN<https://dialin.teams.microsoft.com/usp/pstnconferencing>",
  "Learn More<https://aka.ms/JoinTeamsMeeting> | Meeting options<https://teams.microsoft.com/meetingOptions/>", RULE,
].join("\r\n");

/** A meeting opens in a new tab outside the app: answered here, never fetched. */
async function meetingTabs(page: Page) {
  const opened: string[] = [];
  await page.context().route(/^https:\/\/(teams\.microsoft\.com|meet\.google\.com)\//, (route) => { opened.push(route.request().url()); return route.fulfill({ contentType: "text/html", body: "<title>meeting</title>" }); });
  return opened;
}

test("Mail's invitation banner offers Join meeting for a Teams invitation, and not once it is cancelled", async ({ page }) => {
  const opened = await meetingTabs(page);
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
  const popup = page.waitForEvent("popup");
  await banner.getByRole("button", { name: "Join meeting" }).click();
  const p = await popup;
  expect(p.url()).toBe(TEAMS_URL);
  await p.close();
  expect(opened).toContain(TEAMS_URL);
  method = "CANCEL";
  await page.evaluate(() => window.dispatchEvent(new Event("ncmail:refresh")));
  await expect(page.locator(".sec", { hasText: "Cancelled: Quarterly planning" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Join meeting" })).toHaveCount(0);
});
