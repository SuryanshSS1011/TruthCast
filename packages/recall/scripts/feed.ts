// Runs the feed and the witnesses. See README.md for the daily order of steps.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { Connection } from "@solana/web3.js";
import { encodeCheckpoint } from "../src/checkpoint.js";
import {
  EMPTY_ROOT,
  HeadSchema,
  TrustSchema,
  countCosignatures,
  createHead,
  extendRoot,
  newPrivateKey,
  publicKeyOf,
  type Head,
  type Notice,
  type Trust,
} from "../src/log.js";
import { newWitnessState, proposeNotices, reviewAndCosign, type Coverage, type Observed, type WitnessState } from "../src/keeper.js";
import { CHUNK_SIZE, chunkName, decodeChunk, encodeNotice } from "../src/sync.js";
import { DEVNET_URL, keypairFrom, newTestWallet, postMemo } from "./solana.js";
import { merge, observePublishers, observeRetractionWatch, recheckReversals } from "./observe.js";

const PACKAGE = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = resolve(PACKAGE, "../..");
const TRUST_FILE = join(PACKAGE, "trust.json");
const WITNESS_NAMES = ["witness-1", "witness-2", "witness-3"];

const { positionals, values: flags } = parseArgs({
  allowPositionals: true,
  options: {
    feed: { type: "string", default: join(ROOT, "packages/web/public/feed") },
    keys: { type: "string", default: join(ROOT, ".recall-keys") },
    observed: { type: "string", default: join(ROOT, ".recall-keys/observed.json") },
    state: { type: "string" },
    name: { type: "string" },
    since: { type: "string" },
    csv: { type: "string" },
    "watch-only": { type: "boolean", default: false },
  },
});

if (existsSync(join(ROOT, ".env"))) process.loadEnvFile(join(ROOT, ".env"));

const now = () => Math.floor(Date.now() / 1000);
const readJson = (file: string) => JSON.parse(readFileSync(file, "utf8"));

function write(file: string, content: string, mode?: number) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, content, { mode });
  renameSync(`${file}.tmp`, file);
}

function readTrust(): Trust {
  const trust = TrustSchema.safeParse(readJson(TRUST_FILE));
  if (!trust.success) throw new Error("No keys yet. Run: npm run feed --workspace=packages/recall -- keys");
  return trust.data;
}

/** Private keys come from the environment in production and from an ignored folder on a laptop. */
function privateKey(name: string, variable: string): string {
  const key = process.env[variable] || (existsSync(join(flags.keys, name)) && readFileSync(join(flags.keys, name), "utf8").trim());
  if (!key) throw new Error(`Set ${variable}, or put the key in ${join(flags.keys, name)}`);
  return key;
}

function publishedHead(): Head | null {
  const file = join(flags.feed, "head.json");
  return existsSync(file) ? HeadSchema.parse(readJson(file)) : null;
}

function readLog(size: number): Notice[] {
  const log: Notice[] = [];
  for (let i = 0; i * CHUNK_SIZE < size; i++) {
    log.push(...decodeChunk(readFileSync(join(flags.feed, chunkName(i)), "utf8"), i * CHUNK_SIZE));
  }
  return log.slice(0, size);
}

const readObserved = () => readJson(flags.observed) as { coverage: Coverage; papers: Observed };

/**
 * The log to add to: the last one proposed, published or not. Witnesses never sign a second
 * version of a log they have signed, so starting over from the published one would stop them.
 */
function latestLog(): Notice[] {
  const file = join(flags.feed, "proposed.json");
  const head = existsSync(file) ? HeadSchema.parse(readJson(file)) : publishedHead();
  if (!head) return [];
  const log = readLog(head.size);
  if (extendRoot(EMPTY_ROOT, log) !== head.root) throw new Error("The notice files do not match the last signed log. Restore them before going on.");
  return log;
}

function keys() {
  if (existsSync(join(flags.keys, "feed"))) throw new Error(`Keys already exist in ${flags.keys}. Move them away first.`);
  const made = Object.fromEntries(["feed", ...WITNESS_NAMES].map((name) => [name, newPrivateKey()]));
  for (const [name, key] of Object.entries(made)) write(join(flags.keys, name), `${key}\n`, 0o600);
  const trust = TrustSchema.parse({
    feed: publicKeyOf(made.feed!),
    witnesses: Object.fromEntries(WITNESS_NAMES.map((name) => [name, publicKeyOf(made[name]!)])),
    quorum: 2,
  });
  write(TRUST_FILE, `${JSON.stringify(trust, null, 2)}\n`);
  console.log(`Private keys are in ${flags.keys} (ignored by git). Public keys are in ${TRUST_FILE}.`);
}

async function observe() {
  const watch = await observeRetractionWatch(flags.csv);
  const publishers = flags["watch-only"] ? {} : await observePublishers(flags.since);
  let all = merge(watch, publishers);
  const coverage: Coverage = { allPublisherNotices: !flags["watch-only"] && !flags.since };
  if (!flags["watch-only"]) all = await recheckReversals(all, coverage.allPublisherNotices!);
  write(flags.observed, JSON.stringify({ coverage, papers: all }));
  console.log(`Retraction Watch: ${Object.keys(watch).length} papers. Publishers: ${Object.keys(publishers).length} papers.`);
}

function propose() {
  const before = latestLog();
  const start = before.length;
  const observed = readObserved();
  const added = proposeNotices(before, observed.papers, observed.coverage);
  const log = before.concat(added);
  // Rewrites only the last partial file and later ones. Devices ignore lines past the published head.
  for (let i = Math.floor(start / CHUNK_SIZE); i * CHUNK_SIZE < log.length; i++) {
    const lines = log.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE).map(encodeNotice);
    write(join(flags.feed, chunkName(i)), `${lines.join("\n")}\n`);
  }
  const head = createHead(log.length, extendRoot(EMPTY_ROOT, log), now(), privateKey("feed", "RECALL_FEED_KEY"));
  write(join(flags.feed, "proposed.json"), JSON.stringify(head));
  console.log(`Proposed ${added.length} new notices, ${log.length} in all.`);
}

function cosign(name: string) {
  const head = HeadSchema.parse(readJson(join(flags.feed, "proposed.json")));
  const observed = readObserved();
  const stateFile = flags.state ?? join(flags.keys, `${name}.state.json`);
  const result = reviewAndCosign({
    head,
    log: readLog(head.size),
    observed: observed.papers,
    coverage: observed.coverage,
    feedPublicKey: readTrust().feed,
    witnessPrivateKey: privateKey(name, "RECALL_WITNESS_KEY"),
    state: existsSync(stateFile) ? (readJson(stateFile) as WitnessState) : newWitnessState(),
    now: now(),
  });
  write(stateFile, JSON.stringify(result.state));
  if ("refused" in result) {
    console.error(`${name} refused: ${result.refused}`);
    process.exitCode = 1;
    return;
  }
  write(join(flags.feed, "cosignatures", `${name}.json`), JSON.stringify({ time: head.time, signature: result.signature }));
  console.log(`${name} co-signed.`);
}

function publish() {
  const trust = readTrust();
  const head = HeadSchema.parse(readJson(join(flags.feed, "proposed.json")));
  for (const name of Object.keys(trust.witnesses)) {
    const file = join(flags.feed, "cosignatures", `${name}.json`);
    if (existsSync(file)) head.cosignatures[name] = readJson(file).signature;
  }
  // A signature left over from an earlier head is not valid for this one, so it is not counted.
  const count = countCosignatures(head, trust);
  if (count < trust.quorum) throw new Error(`Only ${count} valid co-signatures; ${trust.quorum} are needed. Nothing was published.`);
  write(join(flags.feed, "head.json"), JSON.stringify(head));
  console.log(`Published ${head.size} notices with ${count} co-signatures.`);
}

/** Posts the published head to Solana, where everyone sees the same history. */
async function checkpoint() {
  const trust = readTrust();
  const head = publishedHead();
  if (!head) throw new Error("Nothing is published yet.");
  if (!process.env.SOLANA_PRIVATE_KEY && !existsSync(join(flags.keys, "solana"))) {
    write(join(flags.keys, "solana"), `${newTestWallet()}\n`, 0o600);
    console.log(`Made a test wallet. Its private key is in ${join(flags.keys, "solana")} (ignored by git).`);
  }
  const payer = keypairFrom(privateKey("solana", "SOLANA_PRIVATE_KEY"));
  const address = payer.publicKey.toBase58();
  if (trust.solana && trust.solana !== address) throw new Error(`trust.json expects checkpoints from ${trust.solana}, not ${address}.`);

  const connection = new Connection(process.env.SOLANA_RPC_URL || DEVNET_URL, "confirmed");
  const signature = await postMemo(connection, payer, encodeCheckpoint(head, trust));
  if (!trust.solana) {
    write(TRUST_FILE, `${JSON.stringify({ ...trust, solana: address }, null, 2)}\n`);
    console.log(`Added ${address} to trust.json, so devices now check the public record. Commit that change.`);
  }
  console.log(`Posted ${head.size} notices: https://explorer.solana.com/tx/${signature}?cluster=devnet`);
}

/** Everything on one machine, for development. One person holding every key adds no real protection. */
async function dev() {
  if (!existsSync(join(flags.keys, "feed"))) keys();
  await observe();
  propose();
  WITNESS_NAMES.forEach(cosign);
  publish();
}

const commands: Record<string, () => void | Promise<void>> = {
  keys,
  observe,
  propose,
  cosign: () => {
    if (!flags.name) throw new Error("Add --name, for example --name witness-1");
    cosign(flags.name);
  },
  publish,
  checkpoint,
  dev,
};

const command = commands[positionals[0] ?? ""];
if (!command) {
  console.error(`Usage: feed <${Object.keys(commands).join("|")}>`);
  process.exitCode = 2;
} else {
  try {
    await command();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
