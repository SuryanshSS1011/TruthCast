// Saved facts and the checked feed, as files in the user's home folder.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DeviceStateSchema, RecallDevice } from "../src/device.js";
import { FactListSchema, checkFact, type Fact, type FactStatus } from "../src/facts.js";
import { TrustSchema } from "../src/log.js";
import { PublisherRecords } from "../src/publisher.js";
import { httpReader, syncDevice, type FeedReader } from "../src/sync.js";

const HOME = process.env.TRUTHCAST_HOME ?? join(homedir(), ".truthcast");
const FEED = process.env.RECALL_FEED_URL ?? "https://truthcast.tech/feed";
const TRUST_FILE = process.env.RECALL_TRUST_FILE ?? resolve(dirname(fileURLToPath(import.meta.url)), "../trust.json");

const file = (name: string) => join(HOME, name);
const now = () => Math.floor(Date.now() / 1000);

function save(name: string, value: unknown) {
  mkdirSync(HOME, { recursive: true, mode: 0o700 });
  const temporary = file(`${name}.${process.pid}.tmp`);
  writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });
  renameSync(temporary, file(name));
}

export function loadFacts(): Fact[] {
  // A damaged file stops here with an error, so saved facts are never silently replaced.
  return existsSync(file("facts.json")) ? FactListSchema.parse(JSON.parse(readFileSync(file("facts.json"), "utf8"))) : [];
}
export const saveFacts = (facts: Fact[]) => save("facts.json", facts);

function openDevice(): RecallDevice {
  const trust = TrustSchema.safeParse(JSON.parse(readFileSync(TRUST_FILE, "utf8")));
  if (!trust.success) throw new Error("The recall feed has no public keys yet, so nothing can be checked.");
  if (!existsSync(file("feed.json"))) return new RecallDevice(trust.data);
  try {
    return new RecallDevice(trust.data, DeviceStateSchema.parse(JSON.parse(readFileSync(file("feed.json"), "utf8"))));
  } catch {
    return new RecallDevice(trust.data); // Only a cache of public data: download it again.
  }
}

const reader = (): FeedReader =>
  /^https?:/.test(FEED) ? httpReader(FEED) : async (path) => readFileSync(join(FEED, path), "utf8");

export type Report = { statuses: FactStatus[]; current: boolean; updatedAt: number; problem?: string };

const records = new PublisherRecords();

/** False until the feed has keys, so nobody is told that a fact is watched when it is not. */
export const isSetUp = () => TrustSchema.safeParse(JSON.parse(readFileSync(TRUST_FILE, "utf8"))).success;

/** Holds never wait for the publisher's record: after `budgetMs`, they are reported unconfirmed. */
export async function checkAll(budgetMs: number): Promise<Report> {
  const device = openDevice();
  const result = await syncDevice(device, reader(), now());
  if (result.ok) save("feed.json", device.snapshot());
  const lookup = records.within(budgetMs);
  const statuses = await Promise.all(loadFacts().map((fact) => checkFact(fact, device, lookup, now())));
  return {
    statuses,
    current: device.isCurrent(now()),
    updatedAt: device.updatedAt,
    ...(result.ok ? {} : { problem: result.reason }),
  };
}

export const freshnessLine = (r: Report) =>
  r.current
    ? `Recall data is up to date as of ${new Date(r.updatedAt * 1000).toISOString().slice(0, 10)}.`
    : `WARNING: recall data is out of date${r.problem ? ` (${r.problem})` : ""}. A missing notice proves nothing right now.`;
