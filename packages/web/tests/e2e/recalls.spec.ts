import { test, expect, type Page } from "@playwright/test";
import { createHead, extendRoot, fingerprint, signHead, EMPTY_ROOT, type Notice } from "@truthcast/recall/log";
import { encodeNotice } from "@truthcast/recall/sync";
import { FEED_KEY, WITNESS_KEYS } from "../recallKeys";

const HELD = "10.1000/held";
const BOTH = "10.1000/both";

function buildFeed(ageDays = 0) {
  const entry = (seq: number, source: Notice["source"], doi: string): Notice => ({
    seq, source, kind: "retraction", id: fingerprint(doi), date: "2026-12-01",
  });
  const log = [entry(0, "retraction-watch", HELD), entry(1, "publisher", BOTH), entry(2, "retraction-watch", BOTH)];
  const time = Math.floor(Date.now() / 1000) - ageDays * 86_400;
  const head = createHead(log.length, extendRoot(EMPTY_ROOT, log), time, FEED_KEY);
  head.cosignatures = { a: signHead(head, WITNESS_KEYS.a), b: signHead(head, WITNESS_KEYS.b) };
  return { head, notices: log.map(encodeNotice).join("\n") + "\n" };
}

async function serve(page: Page, feed = buildFeed()) {
  await page.route("**/feed/head.json", (r) => r.fulfill({ json: feed.head }));
  await page.route("**/feed/notices/00000.txt", (r) => r.fulfill({ body: feed.notices }));
  await page.route("https://api.crossref.org/works/**", (r) =>
    r.fulfill({
      headers: { "access-control-allow-origin": "*" },
      json: { message: r.request().url().includes("both") ? { "updated-by": [{ type: "retraction", source: "publisher" }] } : { title: ["A study"] } },
    })
  );
}

async function save(page: Page, text: string) {
  await page.getByLabel("Fact and its source").fill(text);
  await page.getByRole("button", { name: "Save fact" }).click();
}

test.describe("Recalls page", () => {
  test("holds facts whose papers were retracted, and only those", async ({ page }) => {
    await serve(page);
    await page.goto("/recalls");
    await expect(page.getByText(/up to date as of/i)).toBeVisible();
    await save(page, `First finding https://doi.org/${BOTH}`);
    await save(page, "Second finding https://doi.org/10.1000/sound");
    await save(page, "Third finding with no source");
    const card = (text: string) => page.getByRole("listitem").filter({ hasText: text });
    await expect(card("First finding").getByText("Retracted", { exact: true })).toBeVisible();
    await expect(card("Second finding").getByText("No notice", { exact: true })).toBeVisible();
    await expect(card("Third finding").getByText("Not watched", { exact: true })).toBeVisible();
  });

  test("lets a person clear a stuck hold, keeps the choice, and can undo it", async ({ page }) => {
    await serve(page);
    await page.goto("/recalls");
    await save(page, `Finding doi:${HELD}`);
    await expect(page.getByText("On hold", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "I checked, keep it" }).click();
    await page.getByLabel(/why are you keeping it/i).fill("The journal reinstated it");
    await page.getByRole("button", { name: "Clear the hold" }).click();
    await expect(page.getByText("Kept by you", { exact: true })).toBeVisible();
    await page.reload();
    await expect(page.getByText("Kept by you", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Put the hold back" }).click();
    await expect(page.getByText("On hold", { exact: true })).toBeVisible();
  });

  test("warns when the feed has stopped updating", async ({ page }) => {
    await serve(page, buildFeed(5));
    await page.goto("/recalls");
    await expect(page.getByText(/recall data is out of date/i)).toBeVisible();
    await save(page, "Finding https://doi.org/10.1000/sound");
    await expect(page.getByText("Not checked", { exact: true })).toBeVisible();
    await expect(page.getByText("No notice", { exact: true })).toBeHidden();
  });

  test("does not accept a feed that was tampered with", async ({ page }) => {
    const feed = buildFeed();
    await serve(page, { ...feed, notices: feed.notices.replace("wr ", "wi ") });
    await page.goto("/recalls");
    await expect(page.getByText(/recall data is out of date/i)).toBeVisible();
  });
});
