// The two jobs that run away from the user's device: the feed proposes notices, and
// independent witnesses check them against the sources before co-signing.

import {
  EMPTY_ROOT,
  NoticeSchema,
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
  const last = new Map<string, Notice["kind"]>();
  for (const n of notices) last.set(`${n.source}:${n.id}`, n.kind);
  return last;
}

type Missing = Omit<Notice, "seq">;

/** Everything the sources say that the log does not say yet, in a fixed order. */
export function findMissing(log: readonly Notice[], observed: Observed): Missing[] {
  const last = lastWords(log);
  const missing: Missing[] = [];
  for (const [doi, words] of Object.entries(observed)) {
    const id = fingerprint(doi);
    for (const source of SOURCES) {
      const word = words[source];
      const before = last.get(`${source}:${id}`);
      if (!word || word.kind === before) continue;
      // A reversal only matters if somebody was told about the retraction.
      const told = SOURCES.some((s) => last.get(`${s}:${id}`) === "retraction" || words[s]?.kind === "retraction");
      if (word.kind === "reinstatement" && !told) continue;
      missing.push({ source, kind: word.kind, id, date: word.date });
    }
  }
  const key = (m: Missing) => `${m.date}|${m.id}|${m.source}`;
  return missing.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
}

export const proposeNotices = (log: readonly Notice[], observed: Observed): Notice[] =>
  findMissing(log, observed).map((m, i) => NoticeSchema.parse({ seq: log.length + i, ...m }));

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
const CLOCK_SLACK_SECONDS = 3600;

export type WitnessResult = { signature: string; state: WitnessState } | { refused: string; state: WitnessState };

export function reviewAndCosign(input: {
  head: Head;
  log: readonly Notice[];
  /** Must be fetched by the witness itself, never taken from the feed. */
  observed: Observed;
  feedPublicKey: string;
  witnessPrivateKey: string;
  state: WitnessState;
  now: number;
}): WitnessResult {
  const { head, log, observed, state, now } = input;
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

  const backed = new Map<string, Notice["kind"]>();
  for (const [doi, words] of Object.entries(observed)) {
    const id = fingerprint(doi);
    for (const source of SOURCES) if (words[source]) backed.set(`${source}:${id}`, words[source].kind);
  }
  const unbacked = log.slice(state.size).find((n) => backed.get(`${n.source}:${n.id}`) !== n.kind);
  if (unbacked) return refuse(`notice ${unbacked.seq} is not backed by its source`);

  const missingSince: Record<string, number> = {};
  for (const m of findMissing(log, observed)) {
    const key = `${m.source}:${m.kind}:${m.id}`;
    missingSince[key] = state.missingSince[key] ?? now;
  }
  const overdue = Object.values(missingSince).filter((since) => now - since > MISSING_GRACE_SECONDS).length;
  if (overdue) return refuse(`${overdue} notice(s) are missing from the feed`, { ...state, missingSince });

  return {
    signature: signHead(head, input.witnessPrivateKey),
    state: { size: head.size, root: head.root, time: head.time, missingSince },
  };
}
