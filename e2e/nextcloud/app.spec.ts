import { execFileSync } from "node:child_process";
import { expect, test, type Page } from "@playwright/test";
import { ADMIN, APP_VERSION, CONTAINER, NC_VERSION, SERVICE_URL } from "./env.ts";

/** The Nextcloud app in a real Nextcloud of the version under test: install, menu entry and sign-in, admin page, sign-out. */
/** The add-account form's button: what a new user sees once the frame is signed in. */
const addAccount = (page: Page) => page.frameLocator(`iframe[src^="${SERVICE_URL}"]`).locator("button.btn.primary", { hasText: /^Add account$/ }).first(); // (on the empty page, and in the form that opens over it)
const occ = (...args: string[]) => execFileSync("docker", ["exec", "-u", "www-data", CONTAINER, "php", "occ", ...args], { encoding: "utf8" });

async function signIn(page: Page, who: { user: string; password: string } = ADMIN) {
  await page.goto("/login");
  await page.getByLabel(/Account name or email|Login or email|Username or email/i).fill(who.user);
  await page.getByLabel("Password", { exact: true }).fill(who.password);
  await page.getByLabel("Password", { exact: true }).press("Enter");
  await page.waitForURL((u) => !u.pathname.startsWith("/login"));
}

test(`the app installs and is enabled in Nextcloud ${NC_VERSION}`, async () => {
  const apps = JSON.parse(occ("app:list", "--output=json")) as { enabled: Record<string, string> };
  expect(apps.enabled.ncmail).toBe(APP_VERSION);
});

test("Mail in the menu opens the app, signed in as the Nextcloud user", async ({ page }) => {
  await signIn(page);
  await page.goto("/apps/ncmail/");
  // the service's page in Nextcloud's frame, signed in through the token Nextcloud hands it: a new user is asked to add an account
  await expect(addAccount(page)).toBeVisible({ timeout: 30_000 });
  const me = await (await page.request.get(`${SERVICE_URL}/api/auth/me`)).json();
  expect(me).toMatchObject({ authRequired: true, user: ADMIN.user });
});

test("signs in even when Nextcloud's script runs after the frame is ready", async ({ page }) => {
  // the frame is in the page itself and can say hello before Nextcloud's (deferred) script listens: it must ask again
  await page.route("**/custom_apps/ncmail/js/embed.js*", async (route) => { await new Promise((r) => setTimeout(r, 2500)); await route.continue(); });
  await signIn(page);
  await page.goto("/apps/ncmail/");
  await expect(addAccount(page)).toBeVisible({ timeout: 30_000 });
});

test("the admin Mail page talks to the service through signed calls", async ({ page }) => {
  await signIn(page);
  await page.goto("/settings/admin/ncmail");
  await expect(page.getByRole("heading", { name: "Mail servers" })).toBeVisible();
  // the version note and the server list both come from signed calls to the service
  await expect(page.getByText(`Nextcloud app and mail service are both version ${APP_VERSION}.`)).toBeVisible();
  await expect(page.getByText("No mail servers yet")).toBeVisible();
});

test("signing out of Nextcloud ends the Mail session", async ({ page }) => {
  await signIn(page);
  await page.goto("/apps/ncmail/");
  await expect(addAccount(page)).toBeVisible({ timeout: 30_000 });
  expect((await (await page.request.get(`${SERVICE_URL}/api/auth/me`)).json()).user).toBe(ADMIN.user);
  const token = await page.evaluate(() => (window as any).OC.requestToken as string);
  await page.goto(`/logout?requesttoken=${encodeURIComponent(token)}`);
  await page.waitForURL((u) => u.pathname.startsWith("/login"));
  // Nextcloud tells the service (a signed call), which ends the session at once
  await expect.poll(async () => (await (await page.request.get(`${SERVICE_URL}/api/auth/me`)).json()).user, { timeout: 15_000 }).toBeNull();
});

test("disabling a user in Nextcloud ends their Mail session", async ({ page }) => {
  const dora = { user: "dora", password: "ncmail-e2e-dora-pw" };
  execFileSync("docker", ["exec", "-u", "www-data", "-e", `OC_PASS=${dora.password}`, CONTAINER, "php", "occ", "user:add", "--password-from-env", dora.user], { encoding: "utf8" });
  try {
    await signIn(page, dora);
    await page.goto("/apps/ncmail/");
    await expect(addAccount(page)).toBeVisible({ timeout: 30_000 });
    expect((await (await page.request.get(`${SERVICE_URL}/api/auth/me`)).json()).user).toBe(dora.user);
    occ("user:disable", dora.user);
    await expect.poll(async () => (await (await page.request.get(`${SERVICE_URL}/api/auth/me`)).json()).user, { timeout: 15_000 }).toBeNull();
  } finally { occ("user:delete", dora.user); }
});

test("Open in new window: Nextcloud's page opens the message alone, and its frame signs in there too", async ({ page, context }) => {
  await signIn(page);
  await page.goto("/apps/ncmail/");
  await expect(addAccount(page)).toBeVisible({ timeout: 30_000 });
  // what the frame asks when a message is opened in a new window (its id: none of this new user's, so the window says so)
  const frame = page.frames().find((f) => f.url().startsWith(SERVICE_URL))!;
  const opened = context.waitForEvent("page");
  await frame.evaluate(() => window.parent.postMessage({ type: "ncmail:open-window", message: "424242" }, "*"));
  const win = await opened;
  await win.waitForLoadState();
  const url = new URL(win.url());
  expect(url.origin).toBe("http://127.0.0.1:8099");
  expect(url.pathname).toMatch(/\/apps\/ncmail\/?$/);
  expect(Object.fromEntries(url.searchParams)).toEqual({ message: "424242", window: "1" });
  // without Nextcloud's header, the frame on the message alone, signed in: the service answers for this user (no message there)
  await expect(win.locator("#header")).toHaveCount(0);
  await expect(win.locator(`iframe[src="${SERVICE_URL}/?message=424242"]`)).toHaveCount(1);
  const solo = win.frameLocator(`iframe[src^="${SERVICE_URL}"]`);
  await expect(solo.getByRole("button", { name: "Close" })).toBeVisible({ timeout: 30_000 });
  await expect(solo.getByText(/Open Mail from Nextcloud|Your session has ended/)).toHaveCount(0);
  // Close in the frame closes the window (Nextcloud's page does it: a frame cannot)
  const closed = win.waitForEvent("close");
  await solo.getByRole("button", { name: "Close" }).click();
  await closed;
  // a window the browser blocks is said to the frame
  const reply = frame.evaluate(() => new Promise<string>((resolve) => {
    window.addEventListener("message", (e) => { if (typeof e.data?.type === "string" && e.data.type.startsWith("ncmail:window-")) resolve(e.data.type); });
  }));
  await page.evaluate(() => { window.open = () => null; });
  await frame.evaluate(() => window.parent.postMessage({ type: "ncmail:open-window", message: "424242" }, "*"));
  expect(await reply).toBe("ncmail:window-blocked");
});
