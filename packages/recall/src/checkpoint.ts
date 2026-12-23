// Compares this device's log with the public record on Solana, so the feed cannot show one
// person a different history from everyone else.
//
// A checkpoint is a published head, with its signatures, written as a Solana memo. The
// signatures are what count, not who posted it: anyone who catches the feed signing two
// different histories can post the second one to the same address as proof.

import { HeadSchema, countCosignatures, signatureIsValid, type Head, type Trust } from "./log.js";
import { MAX_AGE_SECONDS, type RecallDevice } from "./device.js";
import { syncDevice, type FeedReader, type SyncResult } from "./sync.js";

const TAG = "truthcast-recall/v1";
/** Solana allows 566 bytes, but its memo program ran out of its default budget at 540 in a local test. */
export const MAX_MEMO_BYTES = 500;

const toBase64 = (hex: string) => btoa(String.fromCharCode(...hex.match(/../g)!.map((byte) => parseInt(byte, 16))));
const toHex = (base64: string) => [...atob(base64)].map((c) => c.charCodeAt(0).toString(16).padStart(2, "0")).join("");

/** Writes a published head as one line, with only as many co-signatures as are needed. */
export function encodeCheckpoint(head: Head, trust: Trust): string {
  const valid = Object.entries(trust.witnesses)
    .filter(([name, key]) => head.cosignatures[name] && signatureIsValid(head, head.cosignatures[name], key))
    .slice(0, trust.quorum);
  if (!signatureIsValid(head, head.signature, trust.feed) || valid.length < trust.quorum) {
    throw new Error("Only a published head, with enough valid co-signatures, can become a checkpoint.");
  }
  const cosignatures = valid.map(([name]) => `${name}=${toBase64(head.cosignatures[name]!)}`);
  const memo = [TAG, head.size, head.root, head.time, toBase64(head.signature), ...cosignatures].join(" ");
  if (new TextEncoder().encode(memo).length > MAX_MEMO_BYTES) throw new Error("The checkpoint does not fit in one Solana memo.");
  return memo;
}

/** Returns null for anything that the feed and enough witnesses did not sign. */
export function readCheckpoint(memo: string, trust: Trust): Head | null {
  const start = memo.indexOf(`${TAG} `);
  if (start < 0) return null;
  const [, size, root, time, signature = "", ...rest] = memo.slice(start).split(" ");
  try {
    const cosignatures: Record<string, string> = {};
    for (const part of rest) {
      const at = part.indexOf("=");
      if (at > 0) cosignatures[part.slice(0, at)] = toHex(part.slice(at + 1));
    }
    const head = HeadSchema.parse({ size: Number(size), root, time: Number(time), signature: toHex(signature), cosignatures });
    const signed = signatureIsValid(head, head.signature, trust.feed) && countCosignatures(head, trust) >= trust.quorum;
    return signed ? head : null;
  } catch {
    return null;
  }
}

/** Newest first. Throws when the public record could not be read. */
export type LedgerReader = () => Promise<string[]>;

const PAGE_SIZE = 1000;
const MAX_PAGES = 5;

/**
 * Asks for the address's recent history, the same question for every user. Anyone can post
 * junk to the address, so this reads further back until it finds a signed checkpoint.
 */
export const solanaReader =
  (rpcUrl: string, trust: Trust, fetcher: typeof fetch = fetch): LedgerReader =>
  async () => {
    let before: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const response = await fetcher(rpcUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "getSignaturesForAddress",
          params: [trust.solana, { limit: PAGE_SIZE, commitment: "finalized", ...(before ? { before } : {}) }],
        }),
        signal: AbortSignal.timeout(20_000),
      });
      if (!response.ok) throw new Error(`Solana answered ${response.status}`);
      const body = (await response.json()) as { result?: { signature: string; memo: string | null; err: unknown }[] };
      if (!Array.isArray(body.result)) throw new Error("Solana gave no result");
      const memos = new Set(body.result.flatMap((entry) => (entry.memo && !entry.err ? [entry.memo] : [])));
      const signed = [...memos].filter((memo) => readCheckpoint(memo, trust));
      if (signed.length > 0 || body.result.length < PAGE_SIZE) return signed;
      before = body.result.at(-1)!.signature;
    }
    return [];
  };

export type PublicRecord =
  | { state: "not-set-up" | "unreachable" }
  /** The address is known, but no signed checkpoint was found. That is unusual, so people are warned. */
  | { state: "none" }
  /** "overdue" means it matches, but the feed has not posted a checkpoint for too long. */
  | { state: "matches" | "overdue"; time: number }
  | { state: "conflict" };

export function comparePublicRecord(device: RecallDevice, memos: readonly string[], trust: Trust): PublicRecord {
  const checkpoints = [...new Set(memos)].map((memo) => readCheckpoint(memo, trust)).filter((c): c is Head => c !== null);

  const comparable = checkpoints.filter((c) => c.size <= device.size);
  const roots = device.rootsAt(comparable.map((c) => c.size));
  if (comparable.some((c) => roots.get(c.size) !== c.root)) return { state: "conflict" };
  // The log only grows, so a bigger one from before this copy means notices were held back here.
  if (checkpoints.some((c) => c.size > device.size && c.time <= device.updatedAt)) return { state: "conflict" };
  if (comparable.length === 0) return { state: "none" };

  const time = Math.max(...comparable.map((c) => c.time));
  return { state: device.updatedAt - time > MAX_AGE_SECONDS ? "overdue" : "matches", time };
}

export type Refreshed = { device: RecallDevice; result: SyncResult; record: PublicRecord };

/** Downloads what is new, then compares it with the public record. */
export async function refreshDevice(input: {
  device: RecallDevice;
  /** A device with nothing saved, used to start over after a conflict. */
  empty: () => RecallDevice;
  trust: Trust;
  readFeed: FeedReader;
  readLedger: LedgerReader | null;
  now: number;
}): Promise<Refreshed> {
  const { trust, readFeed, readLedger, now } = input;
  let device = input.device;
  let result: SyncResult;
  if (device.conflict) {
    // The saved copy can never match again, so try a new download, but keep the old holds until it works.
    const fresh = input.empty();
    result = await syncDevice(fresh, readFeed, now);
    if (result.ok) {
      fresh.conflict = true; // Until the comparison below says otherwise.
      device = fresh;
    }
  } else {
    result = await syncDevice(device, readFeed, now);
  }

  if (!readLedger) return { device, result, record: { state: "not-set-up" } };
  let record: PublicRecord;
  try {
    record = comparePublicRecord(device, await readLedger(), trust);
  } catch {
    // Blocking Solana must not make a known conflict disappear.
    return { device, result, record: { state: device.conflict ? "conflict" : "unreachable" } };
  }
  if (record.state === "conflict") device.conflict = true;
  else if (record.state !== "none") device.conflict = false;
  return { device, result, record: device.conflict ? { state: "conflict" } : record };
}
