// Lets an AI assistant save facts and check them against the recall feed (MCP over stdio).
// There is deliberately no tool that clears a hold: only a person can do that.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { assistantLine, createFact } from "../src/facts.js";
import { checkAll, freshnessLine, loadFacts, saveFacts } from "./store.js";

const server = new McpServer({ name: "truthcast-recall", version: "0.1.0" });
const reply = (text: string) => ({ content: [{ type: "text" as const, text }] });

server.tool(
  "save_fact",
  "Save a fact so it can be recalled if the research behind it is retracted. Include the DOI or doi.org link of each paper in the text; facts without one cannot be watched.",
  { text: z.string().min(1).max(5000) },
  async ({ text }) => {
    const fact = createFact(text, Math.floor(Date.now() / 1000));
    saveFacts([...loadFacts(), fact]);
    return reply(`Saved as ${fact.id}. ${fact.dois.length ? `Watching ${fact.dois.length} paper(s).` : assistantLine("not-watched")}`);
  },
);

server.tool(
  "check_facts",
  "Check every saved fact against the recall feed. Call this before relying on a saved fact. Only the user can clear a hold, with the TruthCast command line.",
  {},
  async () => {
    const report = await checkAll();
    const lines = report.statuses.map((s) => `[${s.fact.id}] ${assistantLine(s.state)}\nSaved text: ${JSON.stringify(s.fact.text)}`);
    return reply([freshnessLine(report), ...(lines.length ? lines : ["No facts are saved yet."])].join("\n\n"));
  },
);

await server.connect(new StdioServerTransport());
