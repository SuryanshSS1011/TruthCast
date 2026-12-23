// Downloads the feed. The feed is a set of plain files, so any free static host works:
//   head.json            the signed summary
//   notices/00000.txt    CHUNK_SIZE notices per file, one per line; full files never change

import { HeadSchema, NoticeSchema, type Notice } from "./log.js";
import type { RecallDevice, UpdateResult } from "./device.js";

export const CHUNK_SIZE = 4096;
export const chunkName = (index: number) => `notices/${String(index).padStart(5, "0")}.txt`;

const CODE = { publisher: "p", "retraction-watch": "w", retraction: "r", concern: "c", reinstatement: "i" } as const;
const KIND = { r: "retraction", c: "concern", i: "reinstatement" } as const;

/** One notice per line, for example "wr 2026-12-01 <fingerprint>". The line number gives its place. */
export const encodeNotice = (n: Notice) => `${CODE[n.source]}${CODE[n.kind]} ${n.date} ${n.id}`;

export function decodeChunk(text: string, firstSeq: number): Notice[] {
  return text
    .split("\n")
    .filter((line) => line !== "")
    .map((line, i) => {
      const m = /^([pw])([rci]) (\S{10}) (\S{64})$/.exec(line);
      if (!m) throw new Error("malformed notice line");
      return NoticeSchema.parse({
        seq: firstSeq + i,
        source: m[1] === "p" ? "publisher" : "retraction-watch",
        kind: KIND[m[2] as keyof typeof KIND],
        date: m[3],
        id: m[4],
      });
    });
}

/** Reads one feed file as text. */
export type FeedReader = (path: string) => Promise<string>;

export const httpReader =
  (baseUrl: string, fetcher: typeof fetch = fetch): FeedReader =>
  async (path) => {
    const response = await fetcher(`${baseUrl.replace(/\/$/, "")}/${path}`, {
      cache: "no-cache",
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`feed answered ${response.status} for ${path}`);
    return response.text();
  };

export type SyncResult = UpdateResult | { ok: false; reason: "feed unreachable" };

export async function syncDevice(device: RecallDevice, read: FeedReader, now: number): Promise<SyncResult> {
  let headText: string;
  try {
    headText = await read("head.json");
  } catch {
    return { ok: false, reason: "feed unreachable" };
  }
  try {
    const head = HeadSchema.parse(JSON.parse(headText));
    const added: Notice[] = [];
    if (head.size > device.size) {
      for (let i = Math.floor(device.size / CHUNK_SIZE); i * CHUNK_SIZE < head.size; i++) {
        let text: string;
        try {
          text = await read(chunkName(i));
        } catch {
          return { ok: false, reason: "feed unreachable" };
        }
        // The last file may already hold notices newer than this head.
        for (const n of decodeChunk(text, i * CHUNK_SIZE)) if (n.seq >= device.size && n.seq < head.size) added.push(n);
      }
    }
    return device.update(head, added, now);
  } catch {
    return { ok: false, reason: "malformed" };
  }
}
