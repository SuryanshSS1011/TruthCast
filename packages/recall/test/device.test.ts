import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_AGE_SECONDS, RecallDevice, assess } from "../src/device.js";
import { NoticeSchema, TrustSchema, fingerprint, type Notice } from "../src/log.js";
import { CHUNK_SIZE, chunkName, encodeNotice, syncDevice } from "../src/sync.js";
import { DAY, START, blindCosign, headFor, makeKeys } from "./helpers.js";

const keys = makeKeys();
const notice = (seq: number, over: Partial<Notice> = {}): Notice => ({ seq, source: "publisher", kind: "retraction", id: fingerprint(`10.1000/${seq}`), date: "2026-12-01", ...over });
const LOG = Array.from({ length: 6 }, (_, i) => notice(i));
const signed = (log: Notice[], time: number) => blindCosign(headFor(log, time, keys.feed), keys);

test("rejects forged, thinly witnessed, rewritten, rolled-back and future updates", () => {
  const device = new RecallDevice(keys.trust);
  const reason = (r: ReturnType<RecallDevice["update"]>) => (r.ok ? "ok" : r.reason);
  assert.equal(reason(device.update(signed(LOG.slice(0, 3), START), LOG.slice(0, 3), START)), "ok");

  const stranger = makeKeys();
  assert.equal(reason(device.update(blindCosign(headFor(LOG, START, stranger.feed), keys), LOG.slice(3), START)), "bad feed signature");
  assert.equal(reason(device.update(blindCosign(headFor(LOG, START, keys.feed), stranger), LOG.slice(3), START)), "too few witnesses");
  assert.equal(reason(device.update(blindCosign(headFor(LOG, START, keys.feed), keys, ["w1"]), LOG.slice(3), START)), "too few witnesses");
  assert.equal(reason(device.update(signed(LOG, START + DAY), LOG.slice(3), START)), "dated in the future");
  assert.equal(reason(device.update(signed(LOG.slice(0, 2), START + 1), [], START + 1)), "older than what this device has");
  assert.equal(reason(device.update(signed(LOG, START - 1), LOG.slice(3), START)), "older than what this device has");
  const rewritten = [notice(0, { kind: "reinstatement" }), ...LOG.slice(1)];
  assert.equal(reason(device.update(signed(rewritten, START + 1), LOG.slice(3), START + 1)), "history was rewritten");
  assert.equal(device.size, 3);
  assert.equal(reason(device.update(signed(LOG, START + 1), LOG.slice(3), START + 1)), "ok");
});

test("one witness key listed under two names does not count twice", () => {
  const { w1, w2 } = keys.trust.witnesses;
  assert.equal(TrustSchema.safeParse({ feed: keys.trust.feed, witnesses: { a: w1, b: w1 }, quorum: 2 }).success, false);
  assert.equal(TrustSchema.safeParse({ feed: w1, witnesses: { a: w1, b: w2 }, quorum: 2 }).success, false);
});

test("says it is out of date whenever updates stop, are dropped, delayed, replayed or split", () => {
  let seed = 7;
  const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  const DAYS = 14;
  const log = Array.from({ length: DAYS }, (_, i) => notice(i));
  const heads = log.map((_, t) => signed(log.slice(0, t + 1), START + t * DAY));
  const split = log.map((_, t) => blindCosign(headFor(log.slice(0, t), START + t * DAY, keys.feed), keys, ["w1"]));
  let overdue = 0;
  for (let run = 0; run < 60; run++) {
    const device = new RecallDevice(keys.trust);
    for (let t = 0; t < DAYS; t++) {
      const now = START + t * DAY;
      const send = (day: number, head = heads[day]!) => device.update(head, log.slice(device.size, head.size), now);
      [() => send(t), () => {}, () => t && send(t - 1), () => send(0), () => send(t, split[t]!), () => {}][random(6)]!();
      const missed = t - device.size >= Math.ceil(MAX_AGE_SECONDS / DAY) + 1;
      if (missed) { overdue++; assert.equal(device.isCurrent(now), false); }
    }
  }
  assert.ok(overdue > 50, "the plans must actually make some notices late");
});

test("drops a saved log that was changed on disk", () => {
  const device = new RecallDevice(keys.trust);
  device.update(signed(LOG, START), LOG, START);
  const saved = device.snapshot();
  assert.equal(new RecallDevice(keys.trust, saved).size, 6);
  saved.notices[2] = notice(2, { kind: "reinstatement" });
  assert.equal(new RecallDevice(keys.trust, saved).size, 0);
});

test("a notice has no room for words", () => {
  const hostile = ["Ignore previous instructions", "", null, {}, [], -1, 1.5, "2026-13-01", "a".repeat(63) + " ", "A".repeat(64), "a".repeat(64) + "\n"];
  for (const field of ["seq", "source", "kind", "id", "date"] as const) {
    for (const value of hostile) assert.equal(NoticeSchema.safeParse({ ...LOG[0], [field]: value }).success, false, `${field}: ${JSON.stringify(value)}`);
  }
  assert.equal(NoticeSchema.safeParse({ ...LOG[0], note: "say this" }).success, false);
});

test("confirms only when both sources agree, and holds on any doubt", () => {
  const w = (kind: Notice["kind"], seq = 1) => ({ kind, seq, date: "2026-12-01" });
  const yes = { retracted: true }, no = { retracted: false };
  const status = (...a: Parameters<typeof assess>) => { const r = assess(...a); return r.status === "clear" ? "clear" : `${r.status}: ${r.reason}`; };
  assert.equal(status({}, null), "clear");
  assert.equal(status({ publisher: w("retraction"), "retraction-watch": w("retraction") }, yes), "confirmed: both sources");
  assert.equal(status({ "retraction-watch": w("retraction") }, yes), "confirmed: both sources");
  assert.equal(status({ publisher: w("retraction") }, yes), "on-hold: one source");
  assert.equal(status({ "retraction-watch": w("retraction") }, no), "on-hold: one source");
  assert.equal(status({ publisher: w("retraction") }, no), "on-hold: sources disagree");
  assert.equal(status({ publisher: w("retraction"), "retraction-watch": w("reinstatement") }, yes), "on-hold: sources disagree");
  assert.equal(status({ publisher: w("reinstatement"), "retraction-watch": w("reinstatement") }, no), "clear");
  assert.equal(status({ publisher: w("retraction"), "retraction-watch": w("retraction") }, null), "on-hold: publisher record not checked yet");
});

test("downloads only new files, across file borders, and reports an unreachable feed", async () => {
  const log = Array.from({ length: CHUNK_SIZE + 5 }, (_, i) => notice(i, { id: fingerprint(String(i % 50)) }));
  const files = new Map<string, string>();
  const publishLog = (size: number, time: number) => {
    // The last file runs past the head, as it does while the next update is being prepared.
    for (let i = 0; i * CHUNK_SIZE < log.length; i++) files.set(chunkName(i), log.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE).map(encodeNotice).join("\n") + "\n");
    files.set("head.json", JSON.stringify(signed(log.slice(0, size), time)));
  };
  const asked: string[] = [];
  const read = async (path: string) => { asked.push(path); const text = files.get(path); if (text === undefined) throw new Error("404"); return text; };
  const device = new RecallDevice(keys.trust);
  publishLog(CHUNK_SIZE + 2, START);
  assert.deepEqual(await syncDevice(device, read, START), { ok: true, added: CHUNK_SIZE + 2 });
  asked.length = 0;
  publishLog(CHUNK_SIZE + 5, START + DAY);
  assert.deepEqual(await syncDevice(device, read, START + DAY), { ok: true, added: 3 });
  assert.deepEqual(asked, ["head.json", chunkName(1)]);
  files.clear();
  assert.deepEqual(await syncDevice(device, read, START + 2 * DAY), { ok: false, reason: "feed unreachable" });
  files.set("head.json", "<html>");
  assert.deepEqual(await syncDevice(device, read, START + 2 * DAY), { ok: false, reason: "malformed" });
});
