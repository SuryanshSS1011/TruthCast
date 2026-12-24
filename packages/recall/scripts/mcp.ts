// Lets an AI assistant save facts and check them against the recall feed (MCP over stdio).
// There is deliberately no tool that clears a hold: only a person can do that.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { NOT_WATCHED, assistantReport, createFact } from "../src/facts.js";
import { checkAll, freshnessLine, isSetUp, loadFacts, saveFacts } from "./store.js";

const server = new McpServer(
  { name: "truthcast-recall", version: "0.1.0" },
  // Models did not check their notes unasked in our tests. Not every app passes this on.
  { instructions: "Before you use a saved note, call check_facts." },
);
/** Well under the 60 seconds that assistants usually wait for a tool. */
const BUDGET_MS = 20_000;
const reply = (text: string) => ({ content: [{ type: "text" as const, text }] });

server.tool(
  "save_fact",
  "Save a fact so it can be recalled if the research behind it is retracted or questioned by its journal. Include the DOI or doi.org link of each paper in the text; facts without one cannot be watched.",
  { text: z.string().min(1).max(5000) },
  async ({ text }) => {
    const fact = createFact(text, Math.floor(Date.now() / 1000));
    saveFacts([...loadFacts(), fact]);
    const watching = `Watching ${fact.dois.join(", ")}. If a DOI looks wrong, save the fact again with a plain doi.org link.`;
    const note = !fact.dois.length ? NOT_WATCHED : isSetUp() ? watching : "The recall feed is not set up yet, so nothing is being checked.";
    return reply(`Saved as ${fact.id}. ${note}`);
  },
);

server.tool(
  "check_facts",
  "Check every saved fact against the recall feed. Call this before relying on a saved fact. Only the user can clear a hold, with the TruthCast command line.",
  {},
  async () => {
    const report = await checkAll(BUDGET_MS);
    return reply(`${freshnessLine(report)}\n\n${assistantReport(report.statuses)}`);
  },
);

await server.connect(new StdioServerTransport());
