import { expect, test, type Page } from "@playwright/test";
import { E2E_PORT } from "../fixtures.ts";

/** The filter editor against the test stack's Sieve service, and looking up servers in the add-account form. */
const API = `http://127.0.0.1:${E2E_PORT}/api`;
const send = async (path: string, method: string, body?: unknown) => {
  const r = await fetch(`${API}${path}`, { method, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) });
  const text = await r.text();
  return text ? JSON.parse(text) : undefined;
};
const account = async () => (await send("/accounts", "GET"))[0].id as string;
const settings = (page: Page) => page.getByRole("dialog", { name: "Settings" });

test.describe("filters", () => {
  // no rules, and switched off (other tests may have left some with this mail user)
  const clear = async () => {
    const id = await account();
    await send(`/accounts/${id}/sieve`, "PUT", { rules: [] });
    await send(`/accounts/${id}/sieve/disable`, "POST");
  };
  test.beforeEach(async () => {
    await send(`/accounts/${await account()}/sieve/connection`, "PUT", { host: "", port: 14190, security: "none" });
    await clear();
  });
  test.afterEach(clear);
  const open = async (page: Page) => {
    await page.goto("/");
    await page.getByRole("button", { name: /Account & settings/ }).click();
    await settings(page).getByRole("button", { name: /Filters and vacation/ }).first().click();
    await expect(settings(page).getByRole("heading", { name: "Filter rules" })).toBeVisible();
  };

  test("a rule that copies to a folder is saved and switched on, and warnings are shown", async ({ page }) => {
    // the server's own answer, with a warning added
    await page.route(/\/api\/accounts\/[^/]+\/sieve$/, async (route) => {
      if (route.request().method() !== "PUT") return route.fallback();
      const r = await route.fetch();
      await route.fulfill({ response: r, json: { ...(await r.json()), warnings: ["line 5: this test never matches"] } });
    });
    await open(page);
    const s = settings(page);
    await s.getByRole("button", { name: "Add a rule" }).click();
    const rule = s.locator(".filter-rules .subcard").last();
    await rule.getByRole("textbox", { name: "Rule name" }).fill("Keep a copy");
    await rule.getByRole("textbox", { name: "Value" }).fill("billing");
    await rule.getByRole("combobox", { name: "Action" }).selectOption({ label: "Copy to folder" });
    const save = s.getByRole("group", { name: "Unsaved changes" }).getByRole("button", { name: "Save and switch on" });
    await save.click();
    await expect(s.getByText(/The rule “Keep a copy” is not finished/)).toBeVisible();
    await rule.getByRole("combobox", { name: "Folder" }).selectOption({ label: "Archive" });
    await save.click();
    await expect(page.getByText("Saved and switched on at your mail server")).toBeVisible();
    await expect(s.getByRole("status").filter({ hasText: "warns that they may not work as written" })).toContainText("line 5: this test never matches");
    await s.getByRole("button", { name: "Show the Sieve script" }).click();
    await expect(s.locator("pre.source")).toContainText('fileinto :copy :create "Archive";');

    // switched off: said, with the way back
    await send(`/accounts/${await account()}/sieve/disable`, "POST");
    await open(page);
    await expect(s.getByText("Your mail server isn't using these rules or the out-of-office reply yet.")).toBeVisible();
    await expect(s.locator(".filter-rules").getByRole("combobox", { name: "Action" })).toHaveValue("copy");
    await s.getByRole("button", { name: "Switch on filters" }).click();
    await expect(s.getByRole("button", { name: "Switch off…" })).toBeVisible();
  });
});

test.describe("the servers for an address", () => {
  type Found = { source: string; from: string; host: string; security?: string };
  /** Answers lookups as the service would; `late` holds an address's answer back until it is let go. */
  const lookups = async (page: Page, found: Record<string, Found | null>, late: Record<string, Promise<void>> = {}) => {
    await page.route("**/api/mail-presets/lookup?**", async (route) => {
      const email = new URL(route.request().url()).searchParams.get("email")!, domain = email.split("@")[1]!, f = found[domain];
      await late[email];
      const server = (port: number) => ({ host: f!.host, port, security: f!.security ?? "tls" });
      await route.fulfill({ json: { domain, found: f ? { source: f.source, from: f.from, username: "email", imap: server(993), smtp: server(465) } : null } }).catch(() => {});
    });
    await page.goto("/");
    await page.getByRole("button", { name: /Account & settings/ }).click();
    await page.getByRole("button", { name: /Add account/ }).first().click();
  };
  const email = (page: Page) => page.getByRole("textbox", { name: "Email address" });
  const imap = (page: Page) => page.getByRole("textbox", { name: "Incoming mail (IMAP) server" });
  const smtp = (page: Page) => page.getByRole("textbox", { name: "Outgoing mail (SMTP) server" });
  const enter = async (page: Page, address: string) => { await email(page).fill(address); await email(page).blur(); };
  const said = (page: Page, text: string | RegExp) => expect(page.getByRole("status").filter({ hasText: text })).toBeVisible();

  test("servers nobody published, or outside the domain, are shown to be checked", async ({ page }) => {
    await lookups(page, {
      "guess.example": { source: "guess", from: "", host: "mail.guess.example" },
      "dns.example": { source: "srv-elsewhere", from: "DNS records of dns.example", host: "mail.elsewhere.example" },
      "ms.example": { source: "autodiscover-elsewhere", from: "auto.hoster.example", host: "mail.hoster.example" },
    });
    await enter(page, "pat@guess.example");
    await said(page, "No published settings for guess.example, but mail servers answered at mail.guess.example:993 and mail.guess.example:465. Check them below before adding the account.");
    await expect(imap(page)).toHaveValue("mail.guess.example"); // unfolded, without a click
    await enter(page, "pat@dns.example");
    await said(page, "The DNS records of dns.example point to servers elsewhere (mail.elsewhere.example:993 and mail.elsewhere.example:465).");
    await enter(page, "pat@ms.example");
    await said(page, "ms.example sent the settings lookup to auto.hoster.example, outside the domain");
    await expect(imap(page)).toHaveValue("mail.hoster.example");
  });

  test("unencrypted servers are never filled in", async ({ page }) => {
    await lookups(page, { "plain.example": { source: "autoconfig", from: "plain.example", host: "mail.plain.example", security: "none" } });
    await enter(page, "pat@plain.example");
    await said(page, "don't encrypt the connection, so they were not filled in");
    await expect(imap(page)).toHaveValue("");
  });

  test("another address drops what was found, keeps what was entered, and ignores a late answer", async ({ page }) => {
    let letGo = () => {};
    const held = new Promise<void>((r) => { letGo = r; });
    await lookups(page, {
      "one.example": { source: "autoconfig", from: "one.example", host: "mail.one.example" },
      "slow.example": { source: "autoconfig", from: "slow.example", host: "mail.slow.example" },
      "two.example": null,
    }, { "pat@slow.example": held });
    await enter(page, "pat@one.example");
    await said(page, "Found the servers (mail.one.example:993 and mail.one.example:465) in its own settings file (one.example).");
    await page.getByText("Set up servers manually").click();
    await expect(imap(page)).toHaveValue("mail.one.example");
    await smtp(page).fill("out.mine.example");
    await enter(page, "pat@slow.example");
    await expect(imap(page)).toHaveValue("");
    await said(page, "Looking up the mail servers for slow.example…");
    await enter(page, "pat@two.example");
    await said(page, "No published settings for two.example.");
    letGo();
    await page.waitForTimeout(500);
    await expect(imap(page)).toHaveValue("");
    await expect(smtp(page)).toHaveValue("out.mine.example");
    await expect(page.getByRole("textbox", { name: "Incoming mail (IMAP) user name" })).toHaveValue("pat@two.example");
  });
});
