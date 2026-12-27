import { expect, test, type Page } from "@playwright/test";

/** People on the user's Nextcloud: Message in Talk, their status, and Share to Talk. The Nextcloud is made up here; the
 *  calls to a real one are tested in e2e/nextcloud and apps/api/test/integrations.test.ts. */
const NC = "https://cloud.example.org";
const SAM = { id: "sam", name: "Sam Example", status: { status: "dnd", message: "In a meeting", icon: "📅", clearAt: null } };

async function withNextcloud(page: Page, has: { talk?: boolean; status?: boolean; valid?: boolean } = {}) {
  const asked: { emails: string[]; status: boolean }[] = [];
  await page.route("**/api/nextcloud", (r) => r.fulfill({ json: { available: true, connected: true, valid: has.valid ?? true, user: "me", baseUrl: NC } }));
  await page.route("**/api/nextcloud/integrations", (r) => r.fulfill({ json: { connected: true, tasks: false, calendar: false, talk: has.talk ?? true, status: has.status ?? true, talkOptions: null } }));
  await page.route("**/api/nextcloud/people", (r) => {
    const q = r.request().postDataJSON(); asked.push(q);
    const { status, ...who } = SAM;
    return r.fulfill({ json: { people: q.emails.includes("sam@example.org") ? { "sam@example.org": q.status ? { ...who, status } : who } : {} } });
  });
  return asked;
}
const open = async (page: Page, subject: string) => { 
  await page.getByRole("region", { name: "Messages" }).getByText(subject, { exact: true }).click();
  await expect(page.locator(".reader")).toContainText(subject);
 };
const senderMenu = async (page: Page) => { await page.locator(".reader-head .sender-main").click({ button: "right", position: { x: 20, y: 8 } }); await expect(page.getByRole("menuitem", { name: "Copy email address" })).toBeVisible(); };

test("the sender's status is a dot on their picture, and the setting takes it away with its lookups", async ({ page }) => {
  const asked = await withNextcloud(page);
  await page.goto("/");
  await open(page, "Holiday plans");
  await expect(page.getByRole("img", { name: "Do not disturb · 📅 In a meeting" })).toBeVisible();
  await open(page, "Invoice 1042"); // no account there: no dot
  await expect(page.locator(".status-dot")).toHaveCount(0);

  await page.evaluate(() => localStorage.setItem("ncmail.pref.ncStatus", "0"));
  await page.reload();
  asked.length = 0;
  await open(page, "Holiday plans");
  await expect.poll(() => asked.length).toBeGreaterThan(0); // (for Message in Talk)
  expect(asked.every((a) => !a.status)).toBe(true);
  await expect(page.locator(".status-dot")).toHaveCount(0);
});

test("Message in Talk opens the conversation with someone who has an account there", async ({ page, context }) => {
  await withNextcloud(page);
  await page.route("**/api/nextcloud/talk/direct", (r) => { expect(r.request().postDataJSON()).toEqual({ email: "sam@example.org" }); return r.fulfill({ json: { token: "dirsam1", url: `${NC}/call/dirsam1`, name: "Sam Example" } }); });
  await context.route(`${NC}/**`, (r) => r.fulfill({ contentType: "text/html", body: "<title>Talk</title>" }));
  await page.goto("/");
  await open(page, "Invoice 1042");
  await senderMenu(page);
  await expect(page.getByRole("menuitem", { name: /in Talk$/ })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await open(page, "Holiday plans");
  await expect(page.locator(".status-dot")).toBeVisible(); // Nextcloud has answered
  await senderMenu(page);
  const tab = context.waitForEvent("page");
  await page.getByRole("menuitem", { name: "Message Sam Example in Talk" }).click();
  await (await tab).waitForURL(`${NC}/call/dirsam1`);
});

test("a connection that has ended, or a Nextcloud without them, offers neither", async ({ page }) => {
  const asked = await withNextcloud(page, { valid: false });
  await page.goto("/");
  await open(page, "Holiday plans");
  await senderMenu(page);
  await expect(page.getByRole("menuitem", { name: /in Talk$/ })).toHaveCount(0);
  await expect(page.locator(".status-dot")).toHaveCount(0);
  expect(asked).toEqual([]);
});

test("Share to Talk has the sender's own conversation first", async ({ page }) => {
  await withNextcloud(page);
  await page.route("**/api/nextcloud/talk/rooms?*", (r) => { expect(r.request().url()).toContain("email=sam%40example.org"); return r.fulfill({ json: [{ token: "", name: "Sam Example", direct: true }, { token: "abc123", name: "Team" }] }); });
  let sent: any;
  await page.route("**/api/messages/*/talk", (r) => { sent = r.request().postDataJSON(); return r.fulfill({ json: { ok: true, conversation: "Sam Example", url: `${NC}/call/dirsam1` } }); });
  await page.goto("/");
  await open(page, "Holiday plans");
  await page.locator(".reader").getByRole("button", { name: /^More/ }).first().click();
  await page.getByRole("menuitem", { name: /Share to Talk/ }).click();
  const box = page.getByRole("dialog", { name: /Talk/ });
  await expect(box.getByRole("combobox", { name: "Conversation" }).locator("option")).toHaveText(["Sam Example (direct conversation)", "Team"]);
  await expect(box.getByText("Talk starts the conversation if you have none yet.")).toBeVisible();
  await box.getByRole("button", { name: /Share|Send/ }).click();
  await expect.poll(() => sent).toMatchObject({ email: "sam@example.org" });
  expect(sent.token).toBeUndefined();
});

test("the Nextcloud page has the status setting where Nextcloud has it", async ({ page }) => {
  await withNextcloud(page);
  await page.goto("/");
  await page.getByRole("button", { name: "Account & settings" }).click();
  const settings = page.getByRole("dialog", { name: "Settings" });
  const search = settings.getByRole("searchbox", { name: "Search settings" });
  await search.fill("status from nextcloud"); await search.press("Enter");
  const box = settings.getByRole("checkbox", { name: /^Show people's status from Nextcloud/ });
  await expect(box).toBeChecked();
  if (process.env.SETTINGS_SHOTS) await settings.screenshot({ path: `${process.env.SETTINGS_SHOTS}/nextcloud.png` });
  await box.uncheck();
  expect(await page.evaluate(() => localStorage.getItem("ncmail.pref.ncStatus"))).toBe("0");
});
