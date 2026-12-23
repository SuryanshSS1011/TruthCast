import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { MISSING_GRACE_SECONDS, newWitnessState, proposeNotices, reviewAndCosign, type Observed } from "../src/keeper.js";
import { fingerprint, type Notice } from "../src/log.js";
import { observePublishers, observeRetractionWatch, recheckReversals, watchDate } from "../scripts/observe.js";
import { DAY, START, headFor, makeKeys } from "./helpers.js";

const keys = makeKeys();
const word = (kind: Notice["kind"], date = "2026-12-01") => ({ kind, date });
const review = (log: Notice[], observed: Observed, state = newWitnessState(), now = START) =>
  reviewAndCosign({ head: headFor(log, now, keys.feed), log, observed, feedPublicKey: keys.trust.feed, witnessPrivateKey: keys.witnesses.w1!, state, now });

test("proposes each change once, and skips reversals nobody was told about", () => {
  const first = proposeNotices([], { "10.1000/a": { publisher: word("retraction") }, "10.1000/b": { "retraction-watch": word("reinstatement") } });
  assert.equal(first.length, 1);
  assert.deepEqual(proposeNotices(first, { "10.1000/a": { publisher: word("retraction") } }), []);
  const next = proposeNotices(first, { "10.1000/a": { publisher: word("reinstatement"), "retraction-watch": word("retraction") } });
  assert.deepEqual(next.map((n) => [n.seq, n.source, n.kind]), [[1, "publisher", "reinstatement"], [2, "retraction-watch", "retraction"]]);

  // One pass is enough, also when both sources are new and disagree.
  const both: Observed = { "10.1000/c": { publisher: word("reinstatement"), "retraction-watch": word("retraction") } };
  const all = proposeNotices([], both);
  assert.equal(all.length, 2);
  assert.deepEqual(proposeNotices(all, both), []);
});

test("a witness refuses unbacked, rewritten and incomplete logs", () => {
  const observed: Observed = { "10.1000/a": { publisher: word("retraction") } };
  const log = proposeNotices([], observed);
  const good = review(log, observed);
  assert.ok("signature" in good);
  assert.match((review(log, {}) as { refused: string }).refused, /not backed/);
  assert.match((review([], observed, good.state, START + DAY) as { refused: string }).refused, /changed or removed/);

  // A source gets a new entry the feed does not pass on: tolerated briefly, then refused.
  const more: Observed = { ...observed, "10.1000/b": { "retraction-watch": word("retraction") } };
  const early = review(log, more, good.state, START + DAY);
  assert.ok("signature" in early);
  const late = review(log, more, early.state, START + DAY + MISSING_GRACE_SECONDS + 1);
  assert.match((late as { refused: string }).refused, /missing from the feed/);
  assert.ok("signature" in review(proposeNotices([], more), more, newWitnessState(), START));
});

test("an unpublished proposal does not stop the witnesses", () => {
  const day0: Observed = { "10.1000/x": { publisher: word("retraction", "2026-11-01") } };
  const published = proposeNotices([], day0);
  let { state } = review(published, day0);
  // Signed on day 1, but publishing was interrupted. A new notice with an earlier date follows.
  const day1: Observed = { ...day0, "10.1000/b": { "retraction-watch": word("retraction", "2026-12-02") } };
  const proposed = published.concat(proposeNotices(published, day1));
  state = review(proposed, day1, state, START + DAY).state;
  const day2: Observed = { ...day1, "10.1000/c": { publisher: word("retraction", "2026-12-01") } };
  const next = proposed.concat(proposeNotices(proposed, day2));
  assert.ok("signature" in review(next, day2, state, START + 2 * DAY));
  // Starting over from the published log would give two versions, which a witness never signs.
  const restarted = published.concat(proposeNotices(published, day2));
  assert.match((review(restarted, day2, state, START + 2 * DAY) as { refused: string }).refused, /changed or removed/);
});

test("a new witness can join after sources changed their minds, dropped entries or fixed dates", () => {
  const days: Observed[] = [
    { "10.1000/a": { "retraction-watch": word("retraction") }, "10.1000/b": { "retraction-watch": word("retraction") }, "10.1000/c": { "retraction-watch": word("retraction") } },
    { "10.1000/a": { "retraction-watch": word("reinstatement", "2026-12-05") }, "10.1000/c": { "retraction-watch": word("retraction", "2026-12-03") } },
  ];
  let log: Notice[] = [];
  for (const day of days) log = log.concat(proposeNotices(log, day));
  assert.ok("signature" in review(log, days[1]!));
  assert.deepEqual(proposeNotices(log, days[1]!), []);
  const last = (doi: string) => log.filter((n) => n.id === fingerprint(doi)).at(-1)!;
  assert.equal(last("10.1000/b").kind, "reinstatement"); // Dropped by the source, so the hold lifts.
  assert.equal(last("10.1000/c").date, "2026-12-03");
});

test("publisher notices count as dropped only after a full read, and a cut-off download changes nothing", () => {
  const observed: Observed = { "10.1000/a": { publisher: word("retraction") } };
  const log = proposeNotices([], observed);
  assert.deepEqual(proposeNotices(log, {}), []);
  assert.equal(proposeNotices(log, {}, { allPublisherNotices: true })[0]?.kind, "reinstatement");

  const whole: Observed = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`10.1000/${i}`, { "retraction-watch": word("retraction") }]));
  const all = proposeNotices([], whole);
  assert.throws(() => proposeNotices(all, Object.fromEntries(Object.entries(whole).slice(0, 50))), /incomplete/);
});

test("a witness refuses repeated and wrongly dated notices", () => {
  const observed: Observed = { "10.1000/a": { publisher: word("retraction") } };
  const log = proposeNotices([], observed);
  const { state } = review(log, observed);
  const refused = (extra: Partial<Notice>) => (review([...log, { ...log[0]!, seq: 1, ...extra }], observed, state, START + DAY) as { refused: string }).refused;
  assert.match(refused({}), /repeats/);
  assert.match(refused({ date: "2099-12-31" }), /not backed/);
});

test("a witness refuses a log padded with entries that cancel out", () => {
  const observed: Observed = { "10.1000/a": { publisher: word("retraction") } };
  const log = proposeNotices([], observed);
  const padded = (pairs: number): Notice[] => {
    const extra = Array.from({ length: pairs * 2 }, (_, i): Notice => ({
      seq: log.length + i, source: "retraction-watch", kind: i % 2 ? "reinstatement" : "retraction", id: fingerprint(`10.1000/made-up-${i >> 1}`), date: "2099-12-31",
    }));
    return [...log, ...extra];
  };
  for (const state of [newWitnessState(), review(log, observed).state]) {
    assert.match((review(padded(5_000), observed, state, START + DAY) as { refused: string }).refused, /cannot be checked/);
  }
});

test("a witness remembers a hidden publisher notice through shorter reads", () => {
  const shown: Observed = { "10.1000/a": { publisher: word("retraction") } };
  const full: Observed = { ...shown, "10.1000/old": { publisher: word("retraction", "2015-01-01") } };
  const log = proposeNotices([], shown);
  let result = review(log, full);
  assert.ok("signature" in result);
  result = review(log, {}, result.state, START + DAY);
  assert.ok("signature" in result);
  assert.match((review(log, {}, result.state, START + 4 * DAY) as { refused: string }).refused, /missing from the feed/);
});

test("one badly dated record neither stops the others nor is dropped", () => {
  const log = proposeNotices([], { "10.1000/a": { publisher: word("retraction", "2026-13-01") }, "10.1000/b": { publisher: word("retraction") } });
  assert.deepEqual(log.map((n) => n.date), ["1900-01-01", "2026-12-01"]);
});

test("reads Retraction Watch dates", () => {
  assert.equal(watchDate("1/5/2026 0:00"), "2026-01-05");
  assert.equal(watchDate("unknown"), null);
});

test("reads every page of publisher notices, even after a short one, and refuses a partial list", async (t) => {
  const work = (doi: string, source = "publisher") => ({ "update-to": [{ DOI: doi, type: "retraction", source, updated: { "date-parts": [[2026, 12, 1]] } }] });
  let pages = [[work("10.1000/a"), work("10.1000/w", "retraction-watch")], [work("10.1000/b")], []];
  let total = 3;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    const query = new URL(url).searchParams;
    const wanted = query.get("filter")!.startsWith("update-type:retraction");
    const i = query.get("cursor") === "*" ? 0 : Number(query.get("cursor"));
    return Response.json({ message: { "total-results": wanted ? total : 0, "next-cursor": String(i + 1), items: wanted ? pages[i] : [] } });
  });
  assert.deepEqual(Object.keys(await observePublishers()), ["10.1000/a", "10.1000/b"]);
  pages = [[work("10.1000/a")], []];
  total = 50;
  await assert.rejects(observePublishers(), /sent 1 of 50/);
});

test("short and full reads give the same dates for reversals", async (t) => {
  const watch = word("reinstatement", "2026-12-05");
  let title = "RETRACTED: A study";
  t.mock.method(globalThis, "fetch", async () => Response.json({ message: { title: [title] } }));
  const withNotice: Observed = { "10.1000/a": { publisher: word("retraction", "2020-01-01"), "retraction-watch": watch } };
  const outsideWindow: Observed = { "10.1000/a": { "retraction-watch": watch } };
  const full = await recheckReversals(withNotice, true);
  const log = proposeNotices([], full);
  assert.deepEqual(proposeNotices(log, await recheckReversals(outsideWindow, false)), []);
  title = "A study";
  assert.deepEqual((await recheckReversals(outsideWindow, false))["10.1000/a"], (await recheckReversals(withNotice, true))["10.1000/a"]);
});

test("a concern never replaces a retraction, whatever the order of the entries", async () => {
  const rows = [
    ["10.1000/a", "Retraction", "1/1/2020"], ["10.1000/a", "Expression of concern", "1/1/2022"],
    ["10.1000/b", "Expression of concern", "1/1/2020"],
    ["10.1000/c", "Expression of concern", "1/1/2020"], ["10.1000/c", "Reinstatement", "1/1/2021"],
    ["10.1000/d", "Reinstatement", "1/1/2020"], ["10.1000/d", "Expression of concern", "1/1/2021"], ["10.1000/d", "Retraction", "1/1/2019"],
  ];
  const file = join(mkdtempSync(join(tmpdir(), "recall-")), "watch.csv");
  for (const order of [rows, [...rows].reverse()]) {
    writeFileSync(file, ["OriginalPaperDOI,RetractionNature,RetractionDate", ...order.map((r) => r.join(","))].join("\n"));
    const seen = await observeRetractionWatch(file);
    assert.deepEqual("abcd".split("").map((p) => seen[`10.1000/${p}`]?.["retraction-watch"]?.kind), ["retraction", "concern", "reinstatement", "concern"]);
  }
});

test("a short read that sees only the concern does not soften an older retraction", () => {
  const log = proposeNotices([], { "10.1000/a": { publisher: word("retraction", "2020-01-01") } });
  const short: Observed = { "10.1000/a": { publisher: word("concern") } };
  assert.deepEqual(proposeNotices(log, short), []);
  assert.ok("signature" in review(log, short, review(log, { "10.1000/a": { publisher: word("retraction", "2020-01-01") } }).state, START + DAY));
  // A full read that no longer shows the retraction is a real change.
  assert.equal(proposeNotices(log, short, { allPublisherNotices: true })[0]?.kind, "concern");
});

test("a feed cannot turn a retraction into a mere concern", () => {
  const observed: Observed = { "10.1000/a": { "retraction-watch": word("retraction") } };
  const log = proposeNotices([], observed);
  const softened: Notice[] = [...log, { ...log[0]!, seq: 1, kind: "concern", date: "2026-12-02" }];
  assert.match((review(softened, observed) as { refused: string }).refused, /not backed/);
  assert.match((review([{ ...log[0]!, kind: "concern" }], observed) as { refused: string }).refused, /not backed/);
});

test("a concern that its source withdraws is lifted", () => {
  const log = proposeNotices([], { "10.1000/a": { "retraction-watch": word("concern") } });
  const lifted = log.concat(proposeNotices(log, {}));
  assert.equal(lifted.at(-1)?.kind, "reinstatement");
  assert.ok("signature" in review(lifted, {}));
});
