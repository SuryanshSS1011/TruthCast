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

// Crossref refuses bursts, and a refused lookup leaves a hold unconfirmed. So papers are
// looked up one at a time with a short gap, and a refusal is retried with longer waits.
const GAP_MS = 250;
const RETRY_WAITS_MS = [2_000, 5_000, 10_000];
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
let queue: Promise<unknown> = Promise.resolve();

async function lookUp(doi: string, fetcher: typeof fetch, wait: typeof pause): Promise<LiveRecord> {
  const url = `https://api.crossref.org/works/${encodeURIComponent(doi)}`;
  const get = () => fetcher(url, { signal: AbortSignal.timeout(15_000) });
  try {
    let response = await get();
    for (const ms of RETRY_WAITS_MS) {
      if (response.status !== 429) break;
      await wait(ms);
      response = await get();
    }
    if (!response.ok) return null;
    const body = (await response.json()) as { message?: CrossrefWork };
    return body.message ? { retracted: publisherSaysRetracted(body.message) } : null;
  } catch {
    return null;
  }
}

export function fetchPublisherRecord(doi: string, fetcher: typeof fetch = fetch, wait = pause): Promise<LiveRecord> {
  const result = queue.then(() => lookUp(doi, fetcher, wait));
  queue = result.then(() => wait(GAP_MS));
  return result;
}
