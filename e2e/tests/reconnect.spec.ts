import { expect, test, type Page } from "@playwright/test";

/**
 * Coming back to a tab that was left alone: connections to the mail server may have dropped meanwhile. The app checks again
 * quietly instead of showing an error from then, and shows a warning (with Try again) only when the fresh attempt fails too.
 * The folder's error is put into the folder list here, as the service reports one.
 */
const row = (page: Page, subject: string) => page.getByRole("region", { name: "Messages" }).getByText(subject, { exact: true });
const ERROR = "The connection to the mail server was lost. It is tried again automatically.";

async function withFolderError(page: Page) {
  const state = { broken: true, syncs: 0 };
  await page.route("**/api/accounts/*/folders", async (route) => {
    try {
      // uncompressed: Firefox asks for zstd, which route.fetch() hands over still compressed
      const res = await route.fetch({ headers: { ...route.request().headers(), "accept-encoding": "identity" } });
      const folders = await res.json() as any[];
      if (state.broken) for (const f of folders) if (f.specialUse === "\\Inbox") f.syncError = ERROR;
      await route.fulfill({ response: res, json: folders });
    } catch {
      // the app gave up on this request meanwhile (a newer folder list replaced it), or reading it failed: pass it on as is
      await route.continue().catch(() => {});
    }
  });
  await page.route("**/api/folders/*/sync", async (route) => { state.syncs++; await route.continue(); });
  return state;
}
/** The tab is hidden, or shown again, as when someone switches to another tab and back. */
const setHidden = (page: Page, hidden: boolean) => page.evaluate((h) => {
  Object.defineProperty(document, "hidden", { configurable: true, get: () => h });
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (h ? "hidden" : "visible") });
  document.dispatchEvent(new Event("visibilitychange"));
}, hidden);

test("a folder that could not be updated shows a warning with Try again, which checks again", async ({ page }) => {
  const state = await withFolderError(page);
  await page.goto("/");
  await expect(row(page, "Lunch on Friday?")).toBeVisible();
  const warning = page.getByRole("status").filter({ hasText: "This folder could not be updated" });
  await expect(warning).toContainText(ERROR);
  await expect(page.getByText("Sync error:")).toHaveCount(0); // no raw "Sync error" any more
  await warning.getByRole("button", { name: "Try again" }).click();
  // fixed only once Try again is pressed: a folder list refreshed in the background must not take the button away first
  state.broken = false;
  await expect(warning).toHaveCount(0);
  // (counts only syncs asked for explicitly: opening the folder asks with ?ifStale=1, which the server may skip)
  await expect.poll(() => state.syncs).toBeGreaterThan(0);
});

test("coming back to the tab after a while checks again before showing anything", async ({ page }) => {
  await page.clock.install();
  const state = await withFolderError(page);
  await page.goto("/");
  await expect(row(page, "Lunch on Friday?")).toBeVisible();
  const warning = page.getByRole("status").filter({ hasText: "This folder could not be updated" });
  await expect(warning).toBeVisible();

  // away for a minute; the connection is fine again by the time they come back
  await setHidden(page, true);
  await page.clock.fastForward(60_000);
  state.broken = false;
  const before = state.syncs;
  await setHidden(page, false);
  await expect(warning).toHaveCount(0); // checked again quietly, nothing to show
  await expect.poll(() => state.syncs).toBeGreaterThan(before);

  // away again, and this time the problem is still there afterwards: then the warning is shown
  state.broken = true;
  await setHidden(page, true);
  await page.clock.fastForward(60_000);
  await setHidden(page, false);
  await expect(warning).toBeVisible();
});

test("a quick look at another tab does not trigger a check", async ({ page }) => {
  await page.clock.install();
  const state = await withFolderError(page);
  state.broken = false;
  await page.goto("/");
  await expect(row(page, "Lunch on Friday?")).toBeVisible();
  const before = state.syncs;
  await setHidden(page, true);
  await page.clock.fastForward(5_000);
  await setHidden(page, false);
  await page.clock.fastForward(2_000);
  expect(state.syncs).toBe(before);
});
