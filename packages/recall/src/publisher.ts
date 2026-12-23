// Reads the publisher's own record of one paper, live, from Crossref. Only the DOI of a
// paper that already has a notice is ever sent.

import type { LiveRecord } from "./device.js";

const RETRACTING = /^(retraction|withdrawal|removal)$/i;
const RETRACTED_TITLE = /^\W*(retracted|withdrawn)(\s+(article|paper|chapter))?\s*([:\]\-\u2013\u2014]|$)/i;

type CrossrefWork = {
  title?: string[];
  "updated-by"?: { type?: string; source?: string }[];
};

/** Retraction Watch marks also appear in this record; they are ignored, so the two sources stay separate. */
export function publisherSaysRetracted(work: CrossrefWork): boolean {
  const marked = (work["updated-by"] ?? []).some((u) => u.source === "publisher" && RETRACTING.test(u.type ?? ""));
  return marked || (work.title ?? []).some((t) => RETRACTED_TITLE.test(t.replace(/<[^>]*>/g, "").trim()));
}

export async function fetchPublisherRecord(doi: string, fetcher: typeof fetch = fetch): Promise<LiveRecord> {
  try {
    const response = await fetcher(`https://api.crossref.org/works/${encodeURIComponent(doi)}`, {
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { message?: CrossrefWork };
    return body.message ? { retracted: publisherSaysRetracted(body.message) } : null;
  } catch {
    return null;
  }
}
