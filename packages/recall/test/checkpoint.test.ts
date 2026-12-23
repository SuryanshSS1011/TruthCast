import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_MEMO_BYTES, comparePublicRecord, encodeCheckpoint, readCheckpoint, refreshDevice, solanaReader } from "../src/checkpoint.js";
import { RecallDevice } from "../src/device.js";
import { checkFact, createFact } from "../src/facts.js";
import { fingerprint, signHead, type Head, type Notice } from "../src/log.js";
import { encodeNotice, type FeedReader } from "../src/sync.js";
import { DAY, START, blindCosign, headFor, makeKeys } from "./helpers.js";

const keys = makeKeys();
const HIDDEN = "10.1000/hidden";
const entry = (seq: number, doi: string): Notice => ({ seq, source: "retraction-watch", kind: "retraction", id: fingerprint(doi), date: "2026-12-01" });
const published = (log: Notice[], time = START) => blindCosign(headFor(log, time, keys.feed), keys);
const memo = (head: Head) => encodeCheckpoint(head, keys.trust);
const feed = (log: Notice[], time = START): FeedReader => async (path) =>
  path === "head.json" ? JSON.stringify(published(log, time)) : log.map(encodeNotice).join("\n");

const honest = [entry(0, "10.1000/a"), entry(1, HIDDEN), entry(2, "10.1000/b")];
/** The same feed keys, signing a history without one retraction. */
const forked = [entry(0, "10.1000/a"), entry(1, "10.1000/b"), entry(2, "10.1000/c")];

const refresh = (device: RecallDevice, readFeed: FeedReader, memos: string[] | null, now = START) =>
  refreshDevice({
    device,
    empty: () => new RecallDevice(keys.trust),
    trust: keys.trust,
    readFeed,
    readLedger: async () => {
      if (!memos) throw new Error("blocked");
      return { memos, complete: true };
    },
    now,
  });
const stateOf = async (device: RecallDevice, doi: string, now = START) =>
  (await checkFact(createFact(doi, START, "f"), device, async () => ({ retracted: true }), now)).state;

test("a checkpoint fits in one memo and survives the trip", () => {
  const head = { ...published(honest), size: 999_999_999 };
  const signed = blindCosign({ ...head, signature: signHead(head, keys.feed), cosignatures: {} }, keys);
  assert.ok(memo(signed).length <= MAX_MEMO_BYTES);
  const read = readCheckpoint(`[393] ${memo(signed)}`, keys.trust);
  assert.deepEqual([read?.size, read?.root, read?.time], [signed.size, signed.root, signed.time]);
});

test("ignores checkpoints that the feed and enough witnesses did not sign", () => {
  const unsigned = headFor(honest, START, keys.feed);
  assert.throws(() => memo(unsigned));
  const good = memo(published(honest));
  const parts = good.split(" ");
  const repeated = [...parts.slice(0, 5), parts[5], parts[5]].join(" ");
  const other = makeKeys();
  const stranger = encodeCheckpoint(blindCosign(headFor(honest, START, other.feed), other), other.trust);
  for (const bad of ["", "hello", good.slice(0, -100), good.replace(" 3 ", " 4 "), repeated, stranger, `${parts[0]} x y z`]) {
    assert.equal(readCheckpoint(bad, keys.trust), null);
  }
});

test("a feed and two witnesses together can no longer hide a notice from one person", async () => {
  const before = await refresh(new RecallDevice(keys.trust), feed(forked), []);
  assert.equal(await stateOf(before.device, HIDDEN), "clear"); // Without the public record, nothing looks wrong.

  const { device, record } = await refresh(new RecallDevice(keys.trust), feed(forked), [memo(published(honest))]);
  assert.equal(record.state, "conflict");
  assert.equal(await stateOf(device, HIDDEN), "unknown");
  assert.equal(await stateOf(device, "10.1000/a"), "confirmed"); // Existing holds stay.
});

test("notices a shorter history that is dated after the public one", async () => {
  const shorter = honest.slice(0, 1);
  const { record } = await refresh(new RecallDevice(keys.trust), feed(shorter, START), [memo(published(honest, START - 60))]);
  assert.equal(record.state, "conflict");
  // A device that is only a little behind is warned, not alarmed.
  const behind = await refresh(new RecallDevice(keys.trust), feed(shorter, START - 60), [memo(published(honest)), memo(published(shorter, START - 60))]);
  assert.equal(behind.record.state, "behind");
});

test("says when Solana already shows a newer update, until this copy has it", async () => {
  const later = START + DAY;
  const newer = memo(published([...honest, entry(3, "10.1000/new")], later));
  const old = await refresh(new RecallDevice(keys.trust), feed(honest), [good, newer], later);
  assert.equal(old.record.state, "behind");
  assert.equal(await stateOf(old.device, HIDDEN, later), "confirmed"); // Holds keep working.

  // A false copy dated just before the newer update used to read "matches".
  const early = memo(published(honest.slice(0, 1), START - DAY));
  assert.equal((await refresh(new RecallDevice(keys.trust), feed(forked), [early, newer], later)).record.state, "behind");
  // It stays known when the newer checkpoint can no longer be found.
  const reopened = new RecallDevice(keys.trust, old.device.snapshot());
  assert.equal((await refresh(reopened, feed(honest), [good], later)).record.state, "behind");

  const caughtUp = await refresh(reopened, feed([...honest, entry(3, "10.1000/new")], later), [good, newer], later);
  assert.equal(caughtUp.record.state, "matches");
  // A later checkpoint of the same log holds nothing new.
  assert.equal((await refresh(new RecallDevice(keys.trust), feed(honest), [good, memo(published(honest, later))], later)).record.state, "matches");
});

test("a copy that is behind does not end a known conflict", async () => {
  const later = START + DAY;
  const newer = memo(published([...honest, entry(3, "10.1000/new")], later));
  const first = await refresh(new RecallDevice(keys.trust), feed(forked), [good]);
  assert.equal(first.record.state, "conflict");
  assert.equal((await refresh(first.device, feed(honest), [newer], later)).record.state, "conflict");
});

test("a posted second history is proof for everyone, also those shown the honest one", async () => {
  const { record } = await refresh(new RecallDevice(keys.trust), feed(honest), [memo(published(forked)), memo(published(honest))]);
  assert.equal(record.state, "conflict");
});

test("blocking Solana does not hide a known conflict, and a clean feed ends it", async () => {
  const first = await refresh(new RecallDevice(keys.trust), feed(forked), [memo(published(honest))]);
  const reopened = new RecallDevice(keys.trust, first.device.snapshot());
  const blocked = await refresh(reopened, feed(forked), null);
  assert.equal(blocked.record.state, "conflict");
  const empty = await refresh(blocked.device, feed(honest), []);
  assert.equal(empty.record.state, "conflict");
  const fixed = await refresh(empty.device, feed(honest), [memo(published(honest))]);
  assert.equal(fixed.record.state, "matches");
  assert.equal(await stateOf(fixed.device, HIDDEN), "confirmed");
});

test("a server that lies or fails can remove the extra check, but not cause a false alarm", async () => {
  const states = [];
  for (const memos of [null, [], ["junk"], [memo(published(honest)).replace(/ 3 /, " 2 ")]]) {
    const { device, record } = await refresh(new RecallDevice(keys.trust), feed(honest), memos);
    states.push(record.state);
    assert.equal(await stateOf(device, "10.1000/other"), "clear");
  }
  assert.deepEqual(states, ["unreachable", "none", "none", "none"]);
});

test("says when the public record has stopped", () => {
  const device = new RecallDevice(keys.trust);
  device.update(published(honest, START + 10 * DAY), honest, START + 10 * DAY);
  assert.equal(comparePublicRecord(device, { memos: [memo(published(honest))], complete: true }, keys.trust).state, "overdue");
});

/** An address whose history is served in pages, newest first, as Solana does. */
const solana = (memos: string[]) => {
  const history = memos.map((text, i) => ({ signature: `s${i}`, memo: `[${text.length}] ${text}`, err: null }));
  return (async (_url: string, init: RequestInit) => {
    const [, { limit, before }] = JSON.parse(init.body as string).params;
    const start = before ? history.findIndex((entry) => entry.signature === before) + 1 : 0;
    return Response.json({ result: history.slice(start, start + limit) });
  }) as unknown as typeof fetch;
};
const trust = { ...keys.trust, solana: "11111111111111111111111111111112" };

const good = memo(published(honest));
const junk = (n: number) => Array.from({ length: n }, (_, i) => (i % 20 ? `truthcast-recall/v1 ${i}` : good.replace(" 3 ", ` ${i + 4} `)));
const compare = (readFeed: FeedReader, posts: string[], now = START, device = new RecallDevice(keys.trust)) =>
  refreshDevice({ device, empty: () => new RecallDevice(keys.trust), trust, readFeed, readLedger: solanaReader("http://x", trust, solana(posts)), now });

test("junk posted to the address does not hide the real checkpoint", async () => {
  for (const n of [0, 100, 999, 1000, 4500]) {
    assert.equal((await compare(feed(forked), [...junk(n), good, "older"])).record.state, "conflict", `${n} junk posts`);
  }
  assert.equal((await compare(feed(forked), [...junk(5000), good])).record.state, "flooded"); // Shown as a warning.
});

test("a short copy posted in front of junk is caught, by those shown it and by everyone else", async () => {
  const later = START + DAY;
  const short = honest.slice(0, 1);
  for (const n of [0, 900, 1000, 4000]) {
    const posts = [memo(published(short, later)), ...junk(n), good];
    assert.equal((await compare(feed(short, later), posts, later)).record.state, "conflict", `shown the short copy, ${n} junk posts`);
    assert.equal((await compare(feed(honest, later), posts, later)).record.state, "conflict", `shown the honest copy, ${n} junk posts`);
  }
  const buried = [memo(published(short, later)), ...junk(5000), good];
  assert.equal((await compare(feed(short, later), buried, later)).record.state, "flooded");

  // A device that saw the real checkpoint before it was buried still knows.
  const { device, record } = await compare(feed(honest), [good]);
  assert.equal(record.state, "matches");
  const reopened = new RecallDevice(keys.trust, device.snapshot());
  assert.equal((await compare(feed(honest, later), buried, later, reopened)).record.state, "conflict");
});

test("two public checkpoints that contradict each other are a conflict even for a device behind both", async () => {
  const behind = feed(honest.slice(0, 1), START - DAY);
  const { record } = await compare(behind, [good, memo(published(forked))]);
  assert.equal(record.state, "conflict");
});

test("reads memos from Solana and refuses failed answers", async () => {
  const answer = (body: unknown, status = 200) => (async () => Response.json(body, { status })) as unknown as typeof fetch;
  const result = [{ memo: good, err: null }, { memo: null, err: null }, { memo: memo(published(forked)), err: { failed: true } }];
  assert.deepEqual(await solanaReader("http://x", trust, answer({ result }))(), { memos: [good], complete: true });
  await assert.rejects(solanaReader("http://x", trust, answer({ error: { code: 1 } }))());
  await assert.rejects(solanaReader("http://x", trust, answer({}, 429))());
});
