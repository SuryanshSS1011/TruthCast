// What runs on the user's side: checks each update, then decides what a notice means
// for one saved paper. Works the same in a browser and in Node.

import { z } from "zod";
import {
  EMPTY_ROOT,
  HeadSchema,
  NoticeSchema,
  countCosignatures,
  extendRoot,
  fingerprint,
  signatureIsValid,
  type Head,
  type Notice,
  type NoticeSource,
  type Trust,
} from "./log.js";

/** After this long without a good update, a device must say it is out of date. */
export const MAX_AGE_SECONDS = 3 * 86_400;
const CLOCK_SLACK_SECONDS = 600;

export type UpdateResult =
  | { ok: true; added: number }
  | {
      ok: false;
      reason:
        | "malformed"
        | "bad feed signature"
        | "too few witnesses"
        | "dated in the future"
        | "older than what this device has"
        | "history was rewritten";
    };

export type SourceWord = { kind: Notice["kind"]; seq: number; date: string };

const CheckpointSchema = z.object({ size: z.number().int().nonnegative(), root: z.string(), time: z.number().int().nonnegative() });
export type Checkpoint = z.infer<typeof CheckpointSchema>;

export const DeviceStateSchema = z.object({
  size: z.number().int().nonnegative(),
  root: z.string(),
  time: z.number().int().nonnegative(),
  notices: z.array(NoticeSchema),
  /** This copy contradicts the public record. */
  conflict: z.boolean().default(false),
  /** The largest checkpoint found so far in the public record. */
  seen: CheckpointSchema.optional(),
});
export type DeviceState = z.infer<typeof DeviceStateSchema>;

export class RecallDevice {
  private state: DeviceState;
  private latest = new Map<string, Partial<Record<NoticeSource, SourceWord>>>();

  constructor(private readonly trust: Trust, saved?: z.input<typeof DeviceStateSchema>) {
    // Never trust storage blindly: a saved log that does not match its own root is dropped.
    const usable = saved && saved.notices.length === saved.size && extendRoot(EMPTY_ROOT, saved.notices) === saved.root;
    this.state = usable 
      ? { ...saved, notices: [...saved.notices], conflict: saved.conflict ?? false }
      : { size: 0, root: EMPTY_ROOT, time: 0, notices: [], conflict: false };
    this.index(this.state.notices);
  }

  private index(notices: readonly Notice[]) {
    for (const n of notices) {
      this.latest.set(n.id, { ...this.latest.get(n.id), [n.source]: { kind: n.kind, seq: n.seq, date: n.date } });
    }
  }

  get size() {
    return this.state.size;
  }

  /** When the feed last vouched for this copy, in Unix seconds; 0 if never. */
  get updatedAt() {
    return this.state.time;
  }

  get conflict() {
    return this.state.conflict;
  }
  set conflict(value: boolean) {
    this.state.conflict = value;
  }

  get seen() {
    return this.state.seen;
  }
  set seen(value: Checkpoint | undefined) {
    this.state.seen = value;
  }

  /** The log's root as it was at each of these sizes. */
  rootsAt(sizes: readonly number[]): Map<number, string> {
    const roots = new Map([[this.state.size, this.state.root]]);
    let root = EMPTY_ROOT;
    let from = 0;
    for (const size of [...new Set(sizes)].filter((s) => s < this.state.size).sort((a, b) => a - b)) {
      root = extendRoot(root, this.state.notices.slice(from, size));
      from = size;
      roots.set(size, root);
    }
    return roots;
  }

  snapshot(): DeviceState {
    return { ...this.state, notices: [...this.state.notices] };
  }

  isCurrent(now: number): boolean {
    return !this.state.conflict && this.state.time > 0 && now - this.state.time <= MAX_AGE_SECONDS;
  }

  /** `added` holds only the notices after the ones this device already has. */
  update(headInput: unknown, addedInput: unknown, now: number): UpdateResult {
    const head = HeadSchema.safeParse(headInput);
    const added = z.array(NoticeSchema).safeParse(addedInput);
    if (!head.success || !added.success) return { ok: false, reason: "malformed" };
    const h: Head = head.data;

    if (!signatureIsValid(h, h.signature, this.trust.feed)) return { ok: false, reason: "bad feed signature" };
    if (countCosignatures(h, this.trust) < this.trust.quorum) return { ok: false, reason: "too few witnesses" };
    if (h.time > now + CLOCK_SLACK_SECONDS) return { ok: false, reason: "dated in the future" };
    if (h.time < this.state.time || h.size < this.state.size) return { ok: false, reason: "older than what this device has" };
    if (added.data.some((n, i) => n.seq !== this.state.size + i)) return { ok: false, reason: "malformed" };
    if (this.state.size + added.data.length !== h.size || extendRoot(this.state.root, added.data) !== h.root) {
      return { ok: false, reason: "history was rewritten" };
    }

    this.state = { ...this.state, size: h.size, root: h.root, time: h.time, notices: this.state.notices.concat(added.data) };
    this.index(added.data);
    return { ok: true, added: added.data.length };
  }

  /** The last thing each source said about a paper, according to the log. */
  wordsFor(doi: string): Partial<Record<NoticeSource, SourceWord>> {
    return this.latest.get(fingerprint(doi)) ?? {};
  }
}

/** What the publisher's own record says right now; null when it could not be reached. */
export type LiveRecord = { retracted: boolean } | null;

export type HoldReason =
  | "both sources"
  | "one source"
  | "sources disagree"
  | "publisher record not checked yet";

export type Assessment =
  | { status: "clear" }
  | { status: "on-hold" | "confirmed"; reason: HoldReason; evidence: string }
  | { status: "questioned"; reason: "journal concern"; evidence: string };

/**
 * Any source that says "retracted" is enough for a hold. A concern alone is only a caution. "Confirmed" needs both the
 * publisher's live record and Retraction Watch's entry in the witnessed log, which reach
 * the device by separate routes. `evidence` changes whenever the case for a hold changes.
 */
export function assess(words: Partial<Record<NoticeSource, SourceWord>>, live: LiveRecord): Assessment {
  const logged = (source: NoticeSource) => words[source]?.kind === "retraction";
  const publisher = live?.retracted ?? false;
  const watch = logged("retraction-watch");
  const held = publisher || watch || logged("publisher");
  if (!held && !Object.values(words).some((w) => w.kind === "concern")) return { status: "clear" };

  // Names what each source says and when, not where it is in the log, so a repeat is not new evidence.
  const evidence = Object.entries(words).map(([source, w]) => `${source[0]}:${w.kind}:${w.date}`).sort().join(" ");
  if (!held) return { status: "questioned", reason: "journal concern", evidence };
  if (publisher && watch) return { status: "confirmed", reason: "both sources", evidence: `${evidence}+confirmed` };
  if (live === null) return { status: "on-hold", reason: "publisher record not checked yet", evidence };
  const reversed = Object.values(words).some((w) => w.kind === "reinstatement");
  const disagree = reversed || (logged("publisher") && !publisher);
  return { status: "on-hold", reason: disagree ? "sources disagree" : "one source", evidence };
}
