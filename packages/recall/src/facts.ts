// Saved facts, the holds on them, and the way a person clears a hold.
//
// A recall never edits or deletes a saved fact. A hold is worked out each time from the
// log, and a person's decision is stored next to the fact, so both can be undone.

import { z } from "zod";
import { assess, type Assessment, type LiveRecord, type RecallDevice } from "./device.js";
import { doiMentions, extractDois } from "./doi.js";

export const FactSchema = z
  .object({
    id: z.string().min(1).max(64),
    text: z.string().min(1).max(5000),
    dois: z.array(z.string().max(5000)).max(500),
    savedAt: z.number().int().nonnegative(),
    /** Per DOI: the exact evidence a person looked at when they cleared the hold. */
    cleared: z.record(
      z.string(),
      z.object({ evidence: z.string().max(80), at: z.number().int().nonnegative(), note: z.string().max(500) }),
    ),
  })
  .strict();
export type Fact = z.infer<typeof FactSchema>;
export const FactListSchema = z.array(FactSchema);

export function createFact(text: string, now: number, id: string = crypto.randomUUID()): Fact {
  return FactSchema.parse({ id, text: text.trim(), dois: extractDois(text), savedAt: now, cleared: {} });
}

export type PaperStatus = { doi: string; assessment: Assessment; clearedByPerson: boolean };
export type FactStatus = {
  fact: Fact;
  /** "unknown" means no notice was found, but the recall data is too old to rely on that. */
  state: "not-watched" | "unknown" | "clear" | "questioned" | "on-hold" | "confirmed" | "cleared-by-person";
  papers: PaperStatus[];
};

const SEVERITY = { "not-watched": 0, unknown: 1, clear: 1, "cleared-by-person": 2, questioned: 3, "on-hold": 4, confirmed: 5 } as const;

export type LiveLookup = (doi: string) => Promise<LiveRecord>;

/** The papers behind a fact. A reading of a DOI that has a notice wins over the likeliest one. */
function papersBehind(fact: Fact, device: RecallDevice): string[] {
  const mentions = doiMentions(fact.text);
  const listed = fact.dois.filter((doi) => !mentions.some((readings) => readings.includes(doi))).map((doi) => [doi]);
  return [
    ...new Set(
      [...mentions, ...listed].map((readings) => readings.find((doi) => Object.keys(device.wordsFor(doi)).length) ?? readings[0]!),
    ),
  ];
}

/** Clearing a confirmed hold also covers the same notices while the live record is unreachable. */
const covers = (cleared: string | undefined, evidence: string) => cleared === evidence || cleared === `${evidence}+confirmed`;

/** Looks up a live record only for papers that already have a notice. */
export async function checkFact(fact: Fact, device: RecallDevice, lookup: LiveLookup, now: number): Promise<FactStatus> {
  const papers = await Promise.all(
    papersBehind(fact, device).map(async (doi): Promise<PaperStatus> => {
      const words = device.wordsFor(doi);
      const assessment: Assessment = Object.keys(words).length ? assess(words, await lookup(doi)) : { status: "clear" };
      const clearedByPerson = assessment.status !== "clear" && covers(fact.cleared[doi]?.evidence, assessment.evidence);
      return { doi, assessment, clearedByPerson };
    }),
  );
  let state: FactStatus["state"] = "not-watched";
  for (const p of papers) {
    const next = p.clearedByPerson ? "cleared-by-person" : p.assessment.status;
    if (SEVERITY[next] > SEVERITY[state]) state = next;
  }
  if (state === "clear" && !device.isCurrent(now)) state = "unknown";
  return { fact, state, papers };
}

/** Records a person's decision. It lasts until the evidence changes, then the hold returns. */
export function clearHold(status: FactStatus, now: number, note = ""): Fact {
  const cleared = { ...status.fact.cleared };
  for (const p of status.papers) {
    if (p.assessment.status !== "clear") cleared[p.doi] = { evidence: p.assessment.evidence, at: now, note: note.slice(0, 500) };
  }
  return { ...status.fact, cleared };
}

export function undoClear(fact: Fact): Fact {
  return { ...fact, cleared: {} };
}

/**
 * The only recall wording an assistant ever sees. Nothing is copied from the feed or from
 * any source, so a false notice cannot plant a fact or an instruction.
 */
export function assistantLine(state: FactStatus["state"]): string {
  switch (state) {
    case "confirmed":
      return "ON HOLD. Two sources list a paper behind this fact as retracted. Tell the user, and do not rely on this fact.";
    case "on-hold":
      return "ON HOLD, not confirmed. One source questions a paper behind this fact, or the sources disagree. Keep the fact, say it is under review, and add no replacement fact.";
    case "questioned":
      return "CAUTION. A journal has raised a concern about a paper behind this fact. The paper is not retracted. Keep the fact, and mention the concern whenever you use it.";
    case "cleared-by-person":
      return "The user reviewed a notice about this fact and chose to keep it. Mention the notice if the fact matters to the answer.";
    case "not-watched":
      return "Not watched, because no DOI was saved with this fact. Its status is unknown.";
    case "unknown":
      return "Not checked. The recall data is out of date, so this fact's status is unknown.";
    case "clear":
      return "No retraction or concern notice found. Corrections are not covered.";
  }
}
