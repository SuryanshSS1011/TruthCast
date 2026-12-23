// The two jobs that run away from the user's device: the feed proposes notices, and
// independent witnesses check them against the sources before co-signing.

import {
  EMPTY_ROOT,
  NoticeSchema,
  cleanDate,
  extendRoot,
  fingerprint,
  signHead,
  signatureIsValid,
  type Head,
  type Notice,
  type NoticeSource,
} from "./log.js";

export type Word = { kind: Notice["kind"]; date: string };
/** What the sources say now, by DOI. */
export type Observed = Record<string, Partial<Record<NoticeSource, Word>>>;

const SOURCES: NoticeSource[] = ["publisher", "retraction-watch"];

function lastWords(notices: readonly Notice[]) {
  const last = new Map<string, Notice>();
  for (const n of notices) last.set(`${n.source}:${n.id}`, n);
  return last;
}

/** Retraction Watch is always read whole. Publisher notices are too, unless `--since` was used. */
export type Coverage = { allPublisherNotices?: boolean };
const isWhole = (source: NoticeSource, coverage: Coverage) => source === "retraction-watch" || coverage.allPublisherNotices === true;

type Missing = Omit<Notice, "seq">;

/**
 * Everything the sources say that the log does not say yet, in a fixed order. That includes
 * entries a source has dropped: without a reversal in the log, those holds would never lift.
 */
export function findMissing(log: readonly Notice[], observed: Observed, coverage: Coverage = {}): Missing[] {
  const last = lastWords(log);
  const missing: Missing[] = [];
  const seen = new Set<string>();
  for (const [doi, words] of Object.entries(observed)) {
    const id = fingerprint(doi);
    for (const source of SOURCES) {
      const word = words[source];
      if (!word) continue;
      seen.add(`${source}:${id}`);
      const before = last.get(`${source}:${id}`);
      const date = cleanDate(word.date);
      if (word.kind === before?.kind && date === before.date) continue;
      // A shorter look at the publishers can show a concern and miss the older retraction.
      if (word.kind === "concern" && before?.kind === "retraction" && !isWhole(source, coverage)) continue;
      // A reversal only matters if somebody was told about the retraction.
      const told = SOURCES.some((s) => last.get(`${s}:${id}`)?.kind === "retraction" || words[s]?.kind === "retraction");
      if (word.kind === "reinstatement" && !before && !told) continue;
      missing.push({ source, kind: word.kind, id, date });
    }
  }

  for (const source of SOURCES) {
    if (!isWhole(source, coverage)) continue;
    const listed = [...last.values()].filter((n) => n.source === source && n.kind !== "reinstatement");
    const dropped = listed.filter((n) => !seen.has(`${source}:${n.id}`));
    // A few entries are dropped each month. Many at once means the download was cut short.
    if (dropped.length > Math.max(20, listed.length / 100)) {
      throw new Error(`${dropped.length} of ${listed.length} ${source} entries are gone, so that source looks incomplete.`);
    }
    for (const { id, date } of dropped) missing.push({ source, kind: "reinstatement", id, date });
  }
  const key = (m: Missing) => `${m.date}|${m.id}|${m.source}`;
  return missing.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
}

export const proposeNotices = (log: readonly Notice[], observed: Observed, coverage: Coverage = {}): Notice[] =>
  findMissing(log, observed, coverage).map((m, i) => NoticeSchema.parse({ seq: log.length + i, ...m }));

export type WitnessState = {
  size: number;
  root: string;
  time: number;
  /** Notices seen at a source but not in the log, with when this witness first noticed. */
  missingSince: Record<string, number>;
};
export const newWitnessState = (): WitnessState => ({ size: 0, root: EMPTY_ROOT, time: 0, missingSince: {} });

/** How long the feed may lag a source before witnesses stop vouching for it. */
export const MISSING_GRACE_SECONDS = 2 * 86_400;
/** Real sources changed their minds about 10 times in 63,336 notices, so more than this is padding. */
const MAX_UNCHECKED = 20;
const CLOCK_SLACK_SECONDS = 3600;

export type WitnessResult = { signature: string; state: WitnessState } | { refused: string; state: WitnessState };

export function reviewAndCosign(input: {
  head: Head;
  log: readonly Notice[];
  /** Must be fetched by the witness itself, never taken from the feed. */
  observed: Observed;
  coverage?: Coverage;
  feedPublicKey: string;
  witnessPrivateKey: string;
  state: WitnessState;
  now: number;
}): WitnessResult {
  const { head, log, observed, state, now, coverage = {} } = input;
  const refuse = (refused: string, next = state): WitnessResult => ({ refused, state: next });

  if (!signatureIsValid(head, head.signature, input.feedPublicKey)) return refuse("the feed did not sign this head");
  if (Math.abs(now - head.time) > CLOCK_SLACK_SECONDS || head.time < state.time) return refuse("the head has the wrong time");
  if (log.length !== head.size || log.some((n, i) => n.seq !== i || !NoticeSchema.safeParse(n).success)) {
    return refuse("the log is malformed");
  }
  if (head.size < state.size || extendRoot(EMPTY_ROOT, log.slice(0, state.size)) !== state.root) {
    return refuse("earlier notices were changed or removed");
  }
  if (extendRoot(state.root, log.slice(state.size)) !== head.root) return refuse("the log does not match its head");

  // Only the last word on each paper has to match, because a source may have changed its
  // mind while this witness was away, or before it joined.
  const backed = new Map<string, Word>();
  for (const [doi, words] of Object.entries(observed)) {
    const id = fingerprint(doi);
    for (const source of SOURCES) if (words[source]) backed.set(`${source}:${id}`, words[source]);
  }
  const before = lastWords(log.slice(0, state.size));
  const known = new Map(before);
  const touched = new Set<string>();
  for (const n of log.slice(state.size)) {
    const key = `${n.source}:${n.id}`;
    const previous = before.get(key);
    if (previous?.kind === n.kind && previous.date === n.date) return refuse(`notice ${n.seq} only repeats an earlier one`);
    before.set(key, n);
    touched.add(key);
  }
  // Notices that were replaced since, and entries that came and went, cannot be checked any more.
  let unchecked = log.length - state.size - touched.size;
  for (const key of touched) {
    const n = before.get(key)!;
    const word = backed.get(key);
    const matches = word ? word.kind === n.kind && cleanDate(word.date) === n.date : n.kind === "reinstatement" && isWhole(n.source, coverage);
    if (!matches) return refuse(`notice ${n.seq} is not backed by its source`);
    if (!word && !known.has(key)) unchecked++;
  }
  if (unchecked > Math.max(MAX_UNCHECKED, (log.length - state.size) / 100)) return refuse(`${unchecked} notices cannot be checked`);

  let missing: Missing[];
  try {
    missing = findMissing(log, observed, coverage);
  } catch (error) {
    return refuse((error as Error).message);
  }
  const missingSince: Record<string, number> = {};
  for (const m of missing) {
    const key = `${m.source}:${m.kind}:${m.id}`;
    missingSince[key] = state.missingSince[key] ?? now;
  }
  // A shorter look at the publishers says nothing about older notices, so those stay on the list.
  for (const [key, since] of Object.entries(state.missingSince)) {
    const [source, kind, id] = key.split(":") as [NoticeSource, Notice["kind"], string];
    const paper = `${source}:${id}`;
    if (!isWhole(source, coverage) && !backed.has(paper) && before.get(paper)?.kind !== kind) missingSince[key] ??= since;
  }
  const overdue = Object.values(missingSince).filter((since) => now - since > MISSING_GRACE_SECONDS).length;
  if (overdue) return refuse(`${overdue} notice(s) are missing from the feed`, { ...state, missingSince });

  return {
    signature: signHead(head, input.witnessPrivateKey),
    state: { size: head.size, root: head.root, time: head.time, missingSince },
  };
}
