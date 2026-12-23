import assert from "node:assert/strict";
import { test } from "node:test";
import { RecallDevice } from "../src/device.js";
import { extractDois } from "../src/doi.js";
import { assistantLine, checkFact, clearHold, createFact, undoClear } from "../src/facts.js";
import { fingerprint, type Notice } from "../src/log.js";
import { fetchPublisherRecord, publisherSaysRetracted } from "../src/publisher.js";
import { START, blindCosign, headFor, makeKeys } from "./helpers.js";

const keys = makeKeys();
const DOI = "10.1000/reversed";

function feed() {
  const device = new RecallDevice(keys.trust);
  const log: Notice[] = [];
  return {
    device,
    say(source: Notice["source"], kind: Notice["kind"]) {
      log.push({ seq: log.length, source, kind, id: fingerprint(DOI), date: "2026-12-01" });
      const result = device.update(blindCosign(headFor(log, START + log.length, keys.feed), keys), log.slice(-1), START + log.length);
      assert.ok(result.ok);
    },
  };
}
const says = (retracted: boolean) => async () => ({ retracted });

test("a person can clear a hold that never lifts by itself, and undo that", async () => {
  const { device, say } = feed();
  const original = createFact(`Finding X (https://doi.org/${DOI})`, START, "f1");
  say("publisher", "retraction");
  say("retraction-watch", "retraction");
  assert.equal((await checkFact(original, device, says(true), START)).state, "confirmed");

  // Reversed, but the publisher never updated its own record: the hold is stuck.
  say("retraction-watch", "reinstatement");
  const stuck = await checkFact(original, device, says(true), START);
  assert.equal(stuck.state, "on-hold");

  const cleared = clearHold(stuck, START, "read the reinstatement notice");
  assert.equal(cleared.text, original.text);
  assert.equal((await checkFact(cleared, device, says(true), START)).state, "cleared-by-person");
  // The publisher's record being offline is not a reason to ask again.
  assert.equal((await checkFact(cleared, device, async () => null, START)).state, "cleared-by-person");
  assert.deepEqual(undoClear(cleared), original);

  // New evidence brings the hold back.
  say("retraction-watch", "retraction");
  assert.equal((await checkFact(cleared, device, says(true), START)).state, "confirmed");
});

test("clearing a one-source hold does not hide a later confirmation", async () => {
  const { device, say } = feed();
  const fact = createFact(`doi:${DOI}`, START, "f2");
  say("retraction-watch", "retraction");
  const cleared = clearHold(await checkFact(fact, device, says(false), START), START);
  assert.equal((await checkFact(cleared, device, says(false), START)).state, "cleared-by-person");
  assert.equal((await checkFact(cleared, device, says(true), START)).state, "confirmed");
});

test("only papers with a notice are looked up, and facts without a DOI are not called clear", async () => {
  const { device, say } = feed();
  say("publisher", "retraction");
  const asked: string[] = [];
  const lookup = async (doi: string) => { asked.push(doi); return { retracted: true }; };
  const fact = createFact(`A 10.1000/other and B ${DOI}`, START, "f3");
  assert.equal((await checkFact(fact, device, lookup, START)).state, "on-hold");
  assert.deepEqual(asked, [DOI]);
  assert.equal((await checkFact(createFact("Water is wet.", START, "f4"), device, lookup, START)).state, "not-watched");
});

test("assistant wording never contains anything from a notice or a fact", () => {
  for (const state of ["confirmed", "on-hold", "cleared-by-person", "not-watched", "unknown", "clear"] as const) {
    assert.doesNotMatch(assistantLine(state), /10\.\d{4}|http|[0-9a-f]{16}/);
  }
});

test("finds DOIs in messy text without cutting into a different one", () => {
  const cases: [string, string[]][] = [
    ["see https://doi.org/10.1000/ABC.1.", ["10.1000/abc.1"]],
    ["(doi:10.1016/S0140-6736(97)11096-0).", ["10.1016/s0140-6736(97)11096-0"]],
    ["https://doi.org/10.1000%2Fabc%28x%29?utm=1", ["10.1000/abc(x)"]],
    ["[Study](https://doi.org/10.1000/abc), 100%", ["10.1000/abc"]],
    ["10.1000/a and 10.1000/a, 10.1000/ab;", ["10.1000/a", "10.1000/ab"]],
    ["version 10.2, costs 10.50/unit", []],
  ];
  for (const [text, dois] of cases) assert.deepEqual(extractDois(text), dois, text);
});

test("reads the publisher's own word and ignores marks from Retraction Watch", () => {
  assert.equal(publisherSaysRetracted({ "updated-by": [{ type: "retraction", source: "publisher" }] }), true);
  assert.equal(publisherSaysRetracted({ "updated-by": [{ type: "retraction", source: "retraction-watch" }] }), false);
  assert.equal(publisherSaysRetracted({ "updated-by": [{ type: "erratum", source: "publisher" }] }), false);
  assert.equal(publisherSaysRetracted({ title: ["RETRACTED: A study"] }), true);
  assert.equal(publisherSaysRetracted({ title: ["<i>Retracted Article:</i> A study"] }), true);
  assert.equal(publisherSaysRetracted({ title: ["Retracted papers keep being cited"] }), false);
  assert.equal(publisherSaysRetracted({ title: ["Withdrawn patients in trials"] }), false);
  assert.equal(publisherSaysRetracted({ title: ["RETRACTED ARTICLE Measuring growth"] }), true);
  assert.equal(publisherSaysRetracted({ title: ["Retracted articles in cancer research"] }), false);
  assert.equal(publisherSaysRetracted({ title: ["Notice of Retraction: A routing model"] }), true);
  assert.equal(publisherSaysRetracted({ title: ["Retraction: A routing model"] }), false); // The notice, not the paper.
});

test("asks the publisher's record one paper at a time, and survives refusals and failures", async () => {
  const waits: number[] = [];
  const wait = async (ms: number) => void waits.push(ms);
  let now = 0;
  let most = 0;
  let refusals = 2;
  const fetcher = (async (url: string) => {
    most = Math.max(most, ++now);
    await new Promise((resolve) => setTimeout(resolve, 1));
    now--;
    if (url.endsWith("3")) throw new Error("offline");
    if (url.endsWith("1") && refusals-- > 0) return new Response(null, { status: 429 });
    if (url.endsWith("4")) return new Response(null, { status: 429 });
    return Response.json({ message: { title: ["RETRACTED: x"] } });
  }) as unknown as typeof fetch;
  const results = await Promise.all([0, 1, 2, 3, 4].map((i) => fetchPublisherRecord(`10.1000/${i}`, fetcher, wait)));
  assert.equal(most, 1);
  assert.deepEqual(results.map((r) => r?.retracted ?? null), [true, true, true, null, null]);
  assert.ok(waits.includes(10_000));
});

test("never says a fact is clear when the recall data is missing or old", async () => {
  const fact = createFact("Finding 10.1000/other", START, "f5");
  assert.equal((await checkFact(fact, new RecallDevice(keys.trust), says(false), START)).state, "unknown");
  const { device, say } = feed();
  say("publisher", "retraction");
  assert.equal((await checkFact(fact, device, says(false), START)).state, "clear");
  assert.equal((await checkFact(fact, device, says(false), START + 30 * 86_400)).state, "unknown");
});
