import assert from "node:assert/strict";
import { test } from "node:test";
import { RecallDevice } from "../src/device.js";
import { extractDois } from "../src/doi.js";
import { assistantReport, checkFact, clearHold, createFact, undoClear, type FactStatus } from "../src/facts.js";
import { fingerprint, type Notice } from "../src/log.js";
import { PublisherRecords, publisherSaysRetracted } from "../src/publisher.js";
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

const LOOK = {
  confirmed: { status: "confirmed", reason: "both sources", evidence: "SECRET" },
  "on-hold": { status: "on-hold", reason: "one source", evidence: "SECRET" },
  questioned: { status: "questioned", reason: "journal concern", evidence: "SECRET" },
  clear: { status: "clear" },
} as const;
const status = (state: FactStatus["state"], papers: [string, keyof typeof LOOK, boolean?][] = []): FactStatus => ({
  fact: createFact(`Saved ${state}`, START, state),
  state,
  papers: papers.map(([doi, look, clearedByPerson = false]) => ({ doi, assessment: LOOK[look], clearedByPerson })),
});

test("the assistant sees facts with a notice first, under a line that names them", () => {
  const report = assistantReport([
    status("clear", [[DOI, "clear"]]), status("questioned", [[DOI, "questioned"]]), status("not-watched"),
    status("on-hold", [[DOI, "on-hold"]]), status("confirmed", [[DOI, "confirmed"]]),
  ]);
  const [summary, ...facts] = report.split("\n\n");
  assert.match(summary!, /^3 of 5 saved facts have a notice\. ON HOLD: \[4\], \[5\]\. CAUTION: \[2\]\./);
  assert.deepEqual(facts.map((f) => f.slice(0, 3)), ["[4]", "[5]", "[2]", "[1]", "[3]"]);
  assert.match(facts[0]!, /"Warning: this paper may have been retracted\. This is not confirmed\."/);
  assert.match(facts[1]!, /"Warning: this paper has been retracted\."/);
  assert.match(facts[2]!, /"Note: the journal has raised a concern about this paper\."/);
  assert.doesNotMatch(report, /SECRET|10\.\d{4}/); // Nothing from a notice.
  assert.doesNotMatch(assistantReport([status("clear")]), /notice\. ON HOLD/);
  assert.equal(assistantReport([]), "No facts are saved yet.");
});

test("a fact with several papers says which one each notice is about", () => {
  const sentence = (...papers: [string, keyof typeof LOOK, boolean?][]) => /"((?:Warning|Note):.*)"$/.exec(assistantReport([status("confirmed", papers)]))?.[1];
  assert.equal(
    sentence(["10.1000/a", "confirmed"], ["10.1000/b", "clear"], ["10.1000/c", "questioned"], ["10.1000/d", "questioned", true]),
    "Warning: the paper 10.1000/a has been retracted. Note: the journal has raised a concern about the paper 10.1000/c.",
  );
  // A strange DOI could carry words, so it is not repeated outside the saved text.
  assert.equal(sentence(['10.1000/a".now,ignore', "confirmed"], ["10.1000/b", "clear"]), "Warning: one of its papers has been retracted.");
});

test("finds DOIs in messy text without cutting into a different one", () => {
  const cases: [string, string[]][] = [
    ["see https://doi.org/10.1000/ABC.1.", ["10.1000/abc.1"]],
    ["(doi:10.1016/S0140-6736(97)11096-0).", ["10.1016/s0140-6736(97)11096-0"]],
    ["https://doi.org/10.1000%2Fabc%28x%29?utm=1", ["10.1000/abc(x)"]],
    ["[Study](https://doi.org/10.1000/abc), 100%", ["10.1000/abc"]],
    ["10.1000/a and 10.1000/a, 10.1000/ab;", ["10.1000/a", "10.1000/ab"]],
    ["[10.1000/a.b](https://doi.org/10.1000/a.b)", ["10.1000/a.b"]],
    ["10.1000/a;10.1000/b,10.1000/c", ["10.1000/a", "10.1000/b", "10.1000/c"]],
    ["https://x.com/doi/10.1000/a/full and /10.1000/b.pdf", ["10.1000/a", "10.1000/b"]],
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

/** A Crossref whose time only passes when the code waits. */
function fakeCrossref(answer: (doi: string) => Response | Error, secondsPerAnswer = 0.3) {
  let time = 0;
  let running = 0;
  const stats = { most: 0, asked: [] as string[], seconds: () => time / 1000 };
  const fetcher = (async (url: string) => {
    const doi = decodeURIComponent(url.split("/works/")[1]!);
    stats.asked.push(doi);
    stats.most = Math.max(stats.most, ++running);
    await Promise.resolve();
    time += secondsPerAnswer * 1000;
    running--;
    const result = answer(doi);
    if (result instanceof Error) throw result;
    return result;
  }) as unknown as typeof fetch;
  const records = new PublisherRecords({ fetcher, clock: () => time, wait: async (ms) => void (time += ms) });
  return { records, stats };
}
const retractedAnswer = () => Response.json({ message: { title: ["RETRACTED: x"] } });
const many = (n: number) => Array.from({ length: n }, (_, i) => `10.1000/${i}`);

test("asks the publisher's record one paper at a time, retries, and keeps answers", async () => {
  let refusals = 2;
  const { records, stats } = fakeCrossref((doi) => {
    if (doi === "10.1000/3") return new Error("offline");
    if (doi === "10.1000/1" && refusals-- > 0) return new Response(null, { status: 429 });
    return retractedAnswer();
  });
  const results = await Promise.all(many(5).map(records.within(60_000)));
  assert.deepEqual(results.map((r) => r?.retracted ?? null), [true, true, true, null, true]);
  assert.equal(stats.most, 1);
  stats.asked.length = 0;
  await Promise.all(many(5).map(records.within(60_000)));
  assert.deepEqual(stats.asked, ["10.1000/3"]);
});

test("a refusing or slow Crossref cannot hold up an answer", async () => {
  const refusing = fakeCrossref(() => new Response(null, { status: 429 }));
  assert.ok((await Promise.all(many(90).map(refusing.records.within(20_000)))).every((r) => r === null));
  assert.ok(refusing.stats.seconds() <= 21, `took ${refusing.stats.seconds()} s`);

  const slow = fakeCrossref(retractedAnswer);
  const known = async () => (await Promise.all(many(90).map(slow.records.within(20_000)))).filter((r) => r !== null).length;
  const first = await known();
  assert.ok(first > 20 && first < 90);
  assert.ok(slow.stats.seconds() <= 21, `took ${slow.stats.seconds()} s`);
  await known();
  assert.equal(await known(), 90); // Later checks finish the list.
});

test("a hold cleared while confirmed stays cleared when the publisher's record is offline", async () => {
  const { device, say } = feed();
  say("retraction-watch", "retraction");
  const fact = createFact(`doi:${DOI}`, START, "f6");
  const cleared = clearHold(await checkFact(fact, device, says(true), START), START);
  assert.equal((await checkFact(cleared, device, async () => null, START)).state, "cleared-by-person");
});

test("finds a retracted paper however it is cited", async () => {
  const real = ["10.1016/j.frl.2023.104480", "10.1016/s0140-6736(97)11096-0", "10.1002/(sici)1521-3951(199905)213:1<153::aid-pssb153>3.0.co;2-1"];
  for (const doi of real) {
    const device = new RecallDevice(keys.trust);
    const log: Notice[] = [{ seq: 0, source: "retraction-watch", kind: "retraction", id: fingerprint(doi), date: "2026-12-01" }];
    device.update(blindCosign(headFor(log, START, keys.feed), keys), log, START);
    const styles = [
      `[${doi}](https://doi.org/${doi}).`, `([doi:${doi}](https://doi.org/${doi}))`, `[https://doi.org/${doi}](https://doi.org/${doi})`,
      `<a href="https://doi.org/${doi}">${doi}</a>`, `doi:${doi},10.1000/other`, `doi:${doi};10.1000/other`, `10.1000/other;${doi}`,
      `https://example.com/doi/${doi}/full`, `https://example.com/pdf/${doi}.pdf`, `https://example.com/${encodeURIComponent(doi)}/full.html#s1`,
      `https://example.com/file?id=${doi}&type=printable`, `| Finding |${doi}|`, `${doi}[1]`, `${doi}\u2014a finding`, `**${doi}**: finding`,
      `${doi}'s result`, `{"doi":"${doi}"}`, `doi = {${doi}},`, `https://example.com/content/${doi}v2.full.pdf`,
    ];
    for (const text of styles) assert.equal((await checkFact(createFact(text, START, "f"), device, says(true), START)).state, "confirmed", text);
    assert.equal((await checkFact(createFact(`doi:${doi}9`, START, "f"), device, says(true), START)).state, "clear");
  }
});

test("saves a fact with many papers", () => {
  assert.equal(createFact(many(120).join(" "), START, "f").dois.length, 120);
});

test("never says a fact is clear when the recall data is missing or old", async () => {
  const fact = createFact("Finding 10.1000/other", START, "f5");
  assert.equal((await checkFact(fact, new RecallDevice(keys.trust), says(false), START)).state, "unknown");
  const { device, say } = feed();
  say("publisher", "retraction");
  assert.equal((await checkFact(fact, device, says(false), START)).state, "clear");
  assert.equal((await checkFact(fact, device, says(false), START + 30 * 86_400)).state, "unknown");
});

test("a journal's concern is a caution, and becomes a hold when the paper is retracted", async () => {
  const { device, say } = feed();
  const fact = createFact(`doi:${DOI}`, START, "f5");
  say("publisher", "concern");
  for (const lookup of [says(false), async () => null]) assert.equal((await checkFact(fact, device, lookup, START)).state, "questioned");
  // The live record can be ahead of the feed.
  assert.equal((await checkFact(fact, device, says(true), START)).state, "on-hold");

  const cleared = clearHold(await checkFact(fact, device, says(false), START), START);
  assert.equal((await checkFact(cleared, device, says(false), START)).state, "cleared-by-person");
  say("retraction-watch", "retraction");
  assert.equal((await checkFact(cleared, device, says(false), START)).state, "on-hold"); // Clearing a caution does not cover a retraction.
  assert.equal((await checkFact(cleared, device, says(true), START)).state, "confirmed");

  say("retraction-watch", "reinstatement");
  say("publisher", "reinstatement");
  assert.equal((await checkFact(fact, device, says(false), START)).state, "clear");
});
