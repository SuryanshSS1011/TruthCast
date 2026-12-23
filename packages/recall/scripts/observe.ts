// Fetches what the two sources say. The feed and every witness each run this themselves.

import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import { parse } from "csv-parse";
import { decodePercent } from "../src/doi.js";
import type { Observed, Word } from "../src/keeper.js";
import { cleanDate } from "../src/log.js";
import { publisherSaysRetracted } from "../src/publisher.js";

const WATCH_CSV = "https://gitlab.com/crossref/retraction-watch-data/-/raw/main/retraction_watch.csv";
const CROSSREF = "https://api.crossref.org/works";
const UPDATE_TYPES = ["retraction", "withdrawal", "removal"];

const pad = (n: number) => String(n).padStart(2, "0");
/** Some records hold an encoded DOI, or one with a share tracker such as "#.Xyz1" stuck to it. */
const cleanDoi = (text = "") => decodePercent(text).trim().toLowerCase().replace(/#\..*$/, "");
const isDoi = (text: string) => /^10\.\d{4,9}\/\S+$/.test(text);
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Retraction Watch writes dates as "12/31/2026 0:00". */
export function watchDate(text: string): string | null {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})\b/.exec(text.trim());
  return m ? `${m[3]}-${pad(Number(m[1]))}-${pad(Number(m[2]))}` : null;
}

/** `file` reads a downloaded copy instead of the network. */
export async function observeRetractionWatch(file?: string): Promise<Observed> {
  let input: Readable;
  if (file) {
    input = createReadStream(file);
  } else {
    const response = await fetch(WATCH_CSV);
    if (!response.ok || !response.body) throw new Error(`Retraction Watch data answered ${response.status}`);
    input = Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]);
  }
  const observed: Observed = {};
  const rows = input.pipe(parse({ columns: true, relax_quotes: true, relax_column_count: true, bom: true }));
  for await (const row of rows as AsyncIterable<Record<string, string>>) {
    const kind = { Retraction: "retraction", Reinstatement: "reinstatement" }[row.RetractionNature ?? ""] as Word["kind"] | undefined;
    const doi = cleanDoi(row.OriginalPaperDOI);
    const date = cleanDate(watchDate(row.RetractionDate ?? ""));
    if (!kind || !isDoi(doi)) continue;
    const before = observed[doi]?.["retraction-watch"];
    // The latest word wins. On the same day, keep the retraction: a needless hold is the safer mistake.
    if (!before || date > before.date || (date === before.date && kind === "retraction")) {
      observed[doi] = { "retraction-watch": { kind, date } };
    }
  }
  return observed;
}

type DateParts = { "date-parts"?: (number | null)[][] };
type NoticeWork = {
  created?: DateParts;
  "update-to"?: { DOI?: string; type?: string; source?: string; updated?: DateParts }[];
};

function crossrefDate(value?: DateParts): string | null {
  const [year, month, day] = value?.["date-parts"]?.[0] ?? [];
  return year ? `${String(year).padStart(4, "0")}-${pad(month ?? 1)}-${pad(day ?? 1)}` : null;
}

async function crossref(url: string): Promise<any> {
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
    if (response.ok) return ((await response.json()) as { message: unknown }).message;
    if (response.status === 404) return null;
    if (attempt === 5 || (response.status !== 429 && response.status < 500)) throw new Error(`Crossref answered ${response.status}`);
    await pause(5000 * 2 ** attempt);
  }
}

/** Publisher notices added or changed since a day, or all of them when `since` is left out. */
export async function observePublishers(since?: string): Promise<Observed> {
  const observed: Observed = {};
  for (const type of UPDATE_TYPES) {
    let cursor = "*";
    let seen = 0;
    for (;;) {
      const url = new URL(CROSSREF);
      url.searchParams.set("filter", [`update-type:${type}`, ...(since ? [`from-update-date:${since}`] : [])].join(","));
      url.searchParams.set("select", "DOI,created,update-to");
      url.searchParams.set("rows", "1000");
      url.searchParams.set("cursor", cursor);
      const page = await crossref(url.href);
      for (const work of page.items as NoticeWork[]) {
        for (const u of work["update-to"] ?? []) {
          const doi = cleanDoi(u.DOI);
          const date = cleanDate(crossrefDate(u.updated) ?? crossrefDate(work.created));
          if (u.source !== "publisher" || !UPDATE_TYPES.includes((u.type ?? "").toLowerCase()) || !isDoi(doi)) continue;
          const before = observed[doi]?.publisher;
          if (!before || date > before.date) observed[doi] = { publisher: { kind: "retraction", date } };
        }
      }
      seen += page.items.length;
      console.error(`Crossref ${type} notices: ${seen} of ${page["total-results"]}`);
      cursor = page["next-cursor"];
      // A page can come back short while more remain, so only an empty page ends the list.
      if (page.items.length === 0 || !cursor) {
        // Quietly reading half the notices would look like "no notice", so stop instead.
        if (seen < page["total-results"] * 0.95) throw new Error(`Crossref sent ${seen} of ${page["total-results"]} ${type} notices`);
        break;
      }
      await pause(1000);
    }
  }
  return observed;
}

export function merge(...parts: Observed[]): Observed {
  const all: Observed = {};
  for (const part of parts) for (const [doi, words] of Object.entries(part)) all[doi] = { ...all[doi], ...words };
  return all;
}

/**
 * Publishers rarely announce a reversal, so when Retraction Watch reports one, read the
 * publisher's record of that paper again. The date is taken from the sources, never from
 * the clock, so the feed and every witness write the same notice. `whole` is false after a
 * `--since` run, which cannot tell a retraction without a notice from one outside its window.
 */
export async function recheckReversals(observed: Observed, whole: boolean): Promise<Observed> {
  const result = { ...observed };
  for (const [doi, words] of Object.entries(observed)) {
    if (words["retraction-watch"]?.kind !== "reinstatement") continue;
    const work = await crossref(`${CROSSREF}/${encodeURIComponent(doi)}`);
    if (work) {
      const retracted = publisherSaysRetracted(work);
      const { date } = (retracted && words.publisher) || words["retraction-watch"];
      if (!retracted || words.publisher || whole) result[doi] = { ...words, publisher: { kind: retracted ? "retraction" : "reinstatement", date } };
    }
    await pause(1000); // Faster than this, Crossref starts refusing.
  }
  return result;
}
