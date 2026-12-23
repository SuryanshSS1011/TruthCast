import assert from "node:assert/strict";
import { test } from "node:test";
import { MISSING_GRACE_SECONDS, newWitnessState, proposeNotices, reviewAndCosign, type Observed } from "../src/keeper.js";
import type { Notice } from "../src/log.js";
import { observePublishers, watchDate } from "../scripts/observe.js";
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
