// The person's own controls. Clearing a hold lives here and on the website, not in the
// assistant connection, so an assistant cannot clear a hold for you.

import { createFact, clearHold, undoClear } from "../src/facts.js";
import { checkAll, freshnessLine, loadFacts, saveFacts } from "./store.js";

const [command, ...rest] = process.argv.slice(2);
const BUDGET_MS = 120_000;
const now = () => Math.floor(Date.now() / 1000);

const LABEL = {
  confirmed: "RETRACTED (two sources)",
  "on-hold": "ON HOLD",
  questioned: "CONCERN RAISED by the journal (not retracted)",
  "cleared-by-person": "kept by you",
  clear: "no notice",
  unknown: "NOT CHECKED (recall data is out of date)",
  "not-watched": "not watched (no DOI)",
} as const;

function findFact(prefix: string | undefined) {
  const matches = prefix ? loadFacts().filter((f) => f.id.startsWith(prefix)) : [];
  if (matches.length !== 1) throw new Error("Give the start of exactly one fact's ID. Run `check` to see IDs.");
  return matches[0]!;
}
const replace = (fact: ReturnType<typeof findFact>) => saveFacts(loadFacts().map((f) => (f.id === fact.id ? fact : f)));

const commands: Record<string, () => Promise<void> | void> = {
  save() {
    const fact = createFact(rest.join(" "), now());
    saveFacts([...loadFacts(), fact]);
    console.log(fact.dois.length ? `Saved. Watching ${fact.dois.join(", ")}` : "Saved, but not watched: add the paper's DOI to watch it.");
  },
  async check() {
    const report = await checkAll(BUDGET_MS);
    console.log(freshnessLine(report));
    for (const s of report.statuses) {
      console.log(`\n${s.fact.id.slice(0, 8)}  ${LABEL[s.state]}\n  ${s.fact.text}`);
      for (const p of s.papers) {
        if (p.assessment.status !== "clear") console.log(`  https://doi.org/${p.doi}: ${p.assessment.reason}`);
      }
    }
  },
  async clear() {
    const { id } = findFact(rest[0]);
    const status = (await checkAll(BUDGET_MS)).statuses.find((s) => s.fact.id === id)!;
    if (!["questioned", "on-hold", "confirmed"].includes(status.state)) throw new Error("This fact has nothing to clear.");
    replace(clearHold(status, now(), rest.slice(1).join(" ")));
    console.log("Cleared. It comes back if a source says something new. Use `undo` to put it back now.");
  },
  undo() {
    replace(undoClear(findFact(rest[0])));
    console.log("Your decision was removed. Any notice applies again.");
  },
};

try {
  const run = commands[command ?? ""];
  if (!run) throw new Error("Usage: cli <save TEXT | check | clear ID [NOTE] | undo ID>");
  await run();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
