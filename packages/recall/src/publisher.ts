// Reads the publisher's own record of one paper, live, from Crossref. Only the DOI of a
// paper that already has a notice is ever sent.

import type { LiveRecord } from "./device.js";

const RETRACTING = /^(retraction|withdrawal|removal)$/i;
const RETRACTED_TITLES = [
  /^\W*(retracted|withdrawn)(\s+(article|paper|chapter))?\s*([:\]\-\u2013\u2014]|$)/i,
  // Some publishers leave out the colon. Capitals only, so "Retracted articles in..." does not match.
  /^\W*(RETRACTED|WITHDRAWN) (ARTICLE|PAPER|CHAPTER)\b/,
  // How IEEE marks the retracted paper itself.
  /^\W*notice of retraction\s*[:\-\u2013\u2014]/i,
];

type CrossrefWork = {
  title?: string[];
  "updated-by"?: { type?: string; source?: string }[];
};

/** Retraction Watch marks also appear in this record; they are ignored, so the two sources stay separate. */
export function publisherSaysRetracted(work: CrossrefWork): boolean {
  const marked = (work["updated-by"] ?? []).some((u) => u.source === "publisher" && RETRACTING.test(u.type ?? ""));
  return marked || (work.title ?? []).some((t) => {
    const title = t.replace(/<[^>]*>/g, "").trim();
    return RETRACTED_TITLES.some((mark) => mark.test(title));
  });
}

// Crossref refuses bursts, so papers are looked up one at a time with a short gap. Answers
// are kept for an hour, so a long list is finished over a few checks.
const GAP_MS = 250;
const RETRY_WAITS_MS = [2_000, 5_000, 10_000];
const KEEP_MS = 3_600_000;
const REST_AFTER_REFUSAL_MS = 30_000;

type Options = { fetcher?: typeof fetch; wait?: (ms: number) => Promise<void>; clock?: () => number };

/** One queue shared by every check in this page or process. */
export class PublisherRecords {
  private known = new Map<string, { record: { retracted: boolean }; at: number }>();
  private queue: Promise<unknown> = Promise.resolve();
  private restUntil = 0;
  private fetcher: typeof fetch;
  private wait: (ms: number) => Promise<void>;
  private clock: () => number;

  constructor({ fetcher, wait, clock }: Options = {}) {
    this.fetcher = fetcher ?? ((...args) => fetch(...args));
    this.wait = wait ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.clock = clock ?? Date.now;
  }

  /** What is already known, without asking anyone. */
  cached = async (doi: string): Promise<LiveRecord> => {
    const known = this.known.get(doi);
    return known && this.clock() - known.at < KEEP_MS ? known.record : null;
  };

  /** A lookup that gives up, with null, once this much time has passed for the whole list. */
  within(budgetMs: number): (doi: string) => Promise<LiveRecord> {
    const deadline = this.clock() + budgetMs;
    return (doi) => {
      const result = this.queue.then(async () => (await this.cached(doi)) ?? this.ask(doi, deadline));
      this.queue = result;
      return result;
    };
  }

  private async ask(doi: string, deadline: number): Promise<LiveRecord> {
    const left = () => deadline - this.clock();
    if (left() <= 0 || this.clock() < this.restUntil) return null;
    const url = `https://api.crossref.org/works/${encodeURIComponent(doi)}`;
    const get = () => this.fetcher(url, { signal: AbortSignal.timeout(Math.max(1, Math.min(15_000, left()))) });
    try {
      let response = await get();
      for (const ms of RETRY_WAITS_MS) {
        if (response.status !== 429 || ms >= left()) break;
        await this.wait(ms);
        response = await get();
      }
      if (response.status === 429) this.restUntil = this.clock() + REST_AFTER_REFUSAL_MS;
      if (!response.ok) return null;
      const body = (await response.json()) as { message?: CrossrefWork };
      if (!body.message) return null;
      const record = { retracted: publisherSaysRetracted(body.message) };
      this.known.set(doi, { record, at: this.clock() });
      return record;
    } catch {
      return null;
    } finally {
      await this.wait(GAP_MS);
    }
  }
}
