import { test, expect, type Page } from "@playwright/test";
import { createHead, extendRoot, fingerprint, signHead, EMPTY_ROOT, type Head, type Notice } from "@truthcast/recall/log";
import { encodeCheckpoint } from "@truthcast/recall/checkpoint";
import { encodeNotice } from "@truthcast/recall/sync";
import { FEED_KEY, TEST_TRUST, WITNESS_KEYS } from "../recallKeys";

const HELD = "10.1000/held";
const BOTH = "10.1000/both";
const QUESTIONED = "10.1000/questioned";

function buildFeed(ageDays = 0, kept = 4) {
  const entry = (seq: number, source: Notice["source"], doi: string): Notice => ({
    seq, source, kind: doi === QUESTIONED ? "concern" : "retraction", id: fingerprint(doi), date: "2026-12-01",
  });
  const log = [entry(0, "retraction-watch", HELD), entry(1, "publisher", BOTH), entry(2, "retraction-watch", BOTH), entry(3, "publisher", QUESTIONED)].slice(0, kept);
  const time = Math.floor(Date.now() / 1000) - ageDays * 86_400;
  const head = createHead(log.length, extendRoot(EMPTY_ROOT, log), time, FEED_KEY);
  head.cosignatures = { a: signHead(head, WITNESS_KEYS.a), b: signHead(head, WITNESS_KEYS.b) };
  return { head, notices: log.map(encodeNotice).join("\n") + "\n" };
}

async function serve(page: Page, feed = buildFeed(), onSolana: Head | null = feed.head) {
  await page.route("https://api.devnet.solana.com/**", (r) =>
    onSolana ? r.fulfill({ json: { result: [{ memo: `[400] ${encodeCheckpoint(onSolana, TEST_TRUST)}`, err: null }] } }) : r.abort()
  );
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
    await expect(page.getByText(/up to date as of.*matches the public record/i)).toBeVisible();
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

  test("cautions about a paper its journal has questioned, without a hold", async ({ page }) => {
    await serve(page);
    await page.goto("/recalls");
    await save(page, `Finding https://doi.org/${QUESTIONED}`);
    await expect(page.getByText("Concern raised", { exact: true })).toBeVisible();
    await expect(page.getByText(/not retracted, but check it/i)).toBeVisible();
    await page.getByRole("button", { name: "I checked, keep it" }).click();
    await page.getByRole("button", { name: "Clear the caution" }).click();
    await expect(page.getByText("Kept by you", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Put the caution back" }).click();
    await expect(page.getByText("Concern raised", { exact: true })).toBeVisible();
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

  test("warns when this browser is shown a different history than the public record", async ({ page }) => {
    await serve(page, buildFeed(0, 1), buildFeed(1).head);
    await page.goto("/recalls");
    await expect(page.getByText(/does not match the public record on Solana/i)).toBeVisible();
    await save(page, `Hidden finding https://doi.org/${BOTH}`);
    await expect(page.getByText("Not checked", { exact: true })).toBeVisible();
  });

  test("warns when Solana shows a newer update than this copy", async ({ page }) => {
    await serve(page, buildFeed(1, 2), buildFeed(0).head);
    await page.goto("/recalls");
    await expect(page.getByRole("alert").filter({ hasText: /newer update than this copy/i })).toHaveClass(/Warning/);
    await save(page, `Finding https://doi.org/${HELD}`);
    await expect(page.getByText("On hold", { exact: true })).toBeVisible();
  });

  test("keeps working when Solana cannot be reached, and says so", async ({ page }) => {
    await serve(page, buildFeed(), null);
    await page.goto("/recalls");
    await expect(page.getByText(/Solana could not be checked/i)).toBeVisible();
    await save(page, `Finding https://doi.org/${BOTH}`);
    await expect(page.getByText("Retracted", { exact: true })).toBeVisible();
  });

  test("checks a fact that was saved while the feed was still loading", async ({ page }) => {
    await serve(page);
    const feed = buildFeed();
    await page.route("**/feed/head.json", async (r) => {
      await new Promise((resolve) => setTimeout(resolve, 3000));
      await r.fulfill({ json: feed.head });
    });
    await page.goto("/recalls");
    await save(page, `Early finding [${HELD}](https://doi.org/${HELD})`);
    await expect(page.getByText("On hold", { exact: true })).toBeVisible({ timeout: 15_000 });
  });

  test("keeps facts saved in two tabs", async ({ page, context }) => {
    const other = await context.newPage();
    for (const tab of [page, other]) {
      await serve(tab);
      await tab.goto("/recalls");
      await expect(tab.getByText(/up to date as of/i)).toBeVisible();
    }
    await save(page, `First https://doi.org/${HELD}`);
    await expect(other.getByRole("listitem")).toHaveCount(1); // The other tab notices.
    await save(other, "Second https://doi.org/10.1000/sound");
    await page.reload();
    await expect(page.getByRole("listitem")).toHaveCount(2);
  });

  test("shows holds at once when the publisher's record refuses to answer", async ({ page }) => {
    await serve(page);
    await page.route("https://api.crossref.org/works/**", (r) => r.fulfill({ status: 429 }));
    await page.goto("/recalls");
    await expect(page.getByText(/up to date as of/i)).toBeVisible();
    await save(page, `First https://doi.org/${HELD}`);
    await save(page, `Second https://doi.org/${BOTH}`);
    await expect(page.getByText("On hold", { exact: true })).toHaveCount(2, { timeout: 4000 });
  });

  test("saves a fact with more than 50 papers", async ({ page }) => {
    await serve(page);
    await page.goto("/recalls");
    await save(page, Array.from({ length: 51 }, (_, i) => `10.1000/q${i}`).join(" "));
    await expect(page.getByRole("listitem")).toHaveCount(1);
  });

  test("warns when no signed checkpoint can be found", async ({ page }) => {
    await serve(page);
    await page.route("https://api.devnet.solana.com/**", (r) => r.fulfill({ json: { result: [{ signature: "s", memo: "junk", err: null }] } }));
    await page.goto("/recalls");
    await expect(page.getByRole("alert").filter({ hasText: /no signed checkpoint was found/i })).toHaveClass(/Warning/);
  });
});
