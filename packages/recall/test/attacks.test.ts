// Runs the real code through every combination of compromised parties.
import assert from "node:assert/strict";
import { test } from "node:test";
import { RecallDevice } from "../src/device.js";
import { checkFact, createFact } from "../src/facts.js";
import { newWitnessState, proposeNotices, reviewAndCosign, type Observed } from "../src/keeper.js";
import { fingerprint, type Notice } from "../src/log.js";
import { START, blindCosign, headFor, makeKeys } from "./helpers.js";

const PARTIES = ["feed", "w1", "w2", "w3", "publisher", "watch"] as const;
const MOVES = ["lie", "hide", "false reversal"] as const;
const SOUND = "10.1000/sound";
const RETRACTED = "10.1000/retracted";
const word = (kind: Notice["kind"]) => ({ kind, date: "2026-12-01" });

type Outcome = { falseConfirm: boolean; falseHold: boolean; silentMiss: boolean };

async function attack(bad: Set<string>, move: (typeof MOVES)[number]): Promise<Outcome> {
  const keys = makeKeys();
  const truth: Observed = { [RETRACTED]: { publisher: word("retraction"), "retraction-watch": word("retraction") } };
  const observed: Observed = structuredClone(truth);
  for (const [party, source] of [["publisher", "publisher"], ["watch", "retraction-watch"]] as const) {
    if (!bad.has(party)) continue;
    if (move === "lie") observed[SOUND] = { ...observed[SOUND], [source]: word("retraction") };
    if (move === "hide") delete observed[RETRACTED]![source];
    if (move === "false reversal") observed[RETRACTED]![source] = word("reinstatement");
  }

  let log = proposeNotices([], observed);
  if (bad.has("feed")) {
    const entry = (doi: string, source: Notice["source"], kind: Notice["kind"], seq: number): Notice => ({ seq, source, kind, id: fingerprint(doi), date: "2026-12-01" });
    const lies = (["publisher", "retraction-watch"] as const).map((s, i) => entry(SOUND, s, "retraction", log.length + i));
    if (move === "lie") log = [...log, ...lies];
    if (move === "hide") log = [];
    if (move === "false reversal") log = [...log, ...(["publisher", "retraction-watch"] as const).map((s, i) => entry(RETRACTED, s, "reinstatement", log.length + i))];
  }

  let head = headFor(log, START, keys.feed);
  for (const name of ["w1", "w2", "w3"]) {
    if (bad.has(name)) { head = blindCosign(head, keys, [name]); continue; }
    // Honest witnesses noticed anything still missing three days ago.
    const state = newWitnessState();
    for (const n of proposeNotices([], observed)) state.missingSince[`${n.source}:${n.kind}:${n.id}`] = START - 3 * 86_400;
    const result = reviewAndCosign({ head, log, observed, feedPublicKey: keys.trust.feed, witnessPrivateKey: keys.witnesses[name]!, state, now: START });
    if ("signature" in result) head = { ...head, cosignatures: { ...head.cosignatures, [name]: result.signature } };
  }

  const device = new RecallDevice(keys.trust);
  device.update(head, log, START);
  const live = async (doi: string) => ({ retracted: observed[doi]?.publisher?.kind === "retraction" });
  const state = async (doi: string) => (await checkFact(createFact(doi, START, "f"), device, live, START)).state;
  const [sound, retracted] = [await state(SOUND), await state(RETRACTED)];
  return {
    falseConfirm: sound === "confirmed",
    falseHold: sound === "on-hold",
    silentMiss: retracted === "clear" && device.isCurrent(START),
  };
}

test("no single compromised party can confirm a false recall or silently hide a real one", async () => {
  const breaking: Record<keyof Outcome, Set<string>[]> = { falseConfirm: [], falseHold: [], silentMiss: [] };
  for (let mask = 0; mask < 1 << PARTIES.length; mask++) {
    const bad = new Set<string>(PARTIES.filter((_, i) => mask & (1 << i)));
    const outcomes = await Promise.all(MOVES.map((m) => attack(bad, m)));
    for (const key of Object.keys(breaking) as (keyof Outcome)[]) if (outcomes.some((o) => o[key])) breaking[key].push(bad);
  }
  const smallest = (sets: Set<string>[]) =>
    sets.filter((a) => !sets.some((b) => b.size < a.size && [...b].every((x) => a.has(x)))).map((s) => [...s].join("+")).sort();

  assert.deepEqual(smallest(breaking.falseConfirm), ["feed+w1+w2+publisher", "feed+w1+w3+publisher", "feed+w2+w3+publisher", "publisher+watch"]);
  assert.deepEqual(smallest(breaking.falseHold), ["feed+w1+w2", "feed+w1+w3", "feed+w2+w3", "publisher", "watch"]);
  assert.deepEqual(smallest(breaking.silentMiss), ["feed+w1+w2", "feed+w1+w3", "feed+w2+w3", "publisher+watch"]);
});
