// Test-only keys for a fake recall feed. Never use these for a real feed.
import { publicKeyOf } from "@truthcast/recall/log";

export const FEED_KEY = "11".repeat(32);
export const WITNESS_KEYS = { a: "22".repeat(32), b: "33".repeat(32) };
export const TEST_TRUST = {
  feed: publicKeyOf(FEED_KEY),
  witnesses: { a: publicKeyOf(WITNESS_KEYS.a), b: publicKeyOf(WITNESS_KEYS.b) },
  quorum: 2,
  solana: "11111111111111111111111111111112",
};
