# TruthCast recall network

When a study is retracted, this finds the saved facts that rest on it and puts them on hold, for people and for AI assistants. When a journal raises a formal concern about a study, it adds a caution. It uses only free services.

This version covers research retractions. Facts are matched by DOI, so a fact without one is shown as "not watched". Corrections are not covered.

## How it works

1. **Feed.** Once a day, a script reads publisher notices (Crossref) and Retraction Watch, and adds what changed to a log that can only grow.
2. **Witnesses.** Each witness reads the same sources itself. It co-signs only if the newest notice about each changed paper matches its source, nothing is repeated, nothing earlier was changed, and nothing has been missing for more than two days. Two of three must agree.
3. **Your device.** It downloads the log, checks the signatures and compares it with your saved facts locally. Only when a paper has a notice is its DOI sent to Crossref, to read the publisher's record.
4. **Public record.** The signed summary of each published log is also posted to Solana's free test network. Your device compares its copy with that record, so the feed cannot show you a different history from everyone else. If they differ, the page and the assistant say so, and "no notice" becomes "not checked". If Solana already shows a newer update than your copy, they say that a recent notice may be missing.
5. **Holds.** One source is enough for a hold. "Retracted" needs both the publisher's live record and Retraction Watch.
6. **Cautions.** An expression of concern is a journal's formal warning that a paper may be unreliable. It never puts a fact on hold. It shows as "Concern raised", and turns into a hold if the paper is retracted.

A notice holds a source, a status, a date and a fingerprint of the DOI. It has no room for text, and it can never change or delete a saved fact.

### Clearing a hold

If a retraction is reversed but a source never updates its record, the hold would stay forever. A person can clear it on the Recalls page or with `cli clear`. The hold comes back if a source says something new. The assistant connection has no way to clear one.

## Try it on your computer

```bash
npm install
npm run feed --workspace=packages/recall -- dev   # makes keys, reads both sources, builds the feed
npm run dev                                       # then open http://localhost:3000/recalls
```

`dev` writes your public keys to `trust.json` and your private keys to `.recall-keys/`, which git ignores. The first run downloads the full history, which takes about 20 minutes. Add `--since 2026-12-01` to read only recent publisher notices while developing.

One person holding every witness key adds no real protection. Before a public launch, separate organizations need to run the witnesses.

## Connect an AI assistant

The assistant gets two tools over MCP: `save_fact` and `check_facts`. If your assistant has a place for its own instructions, add this line: "Before you use a saved note, call check_facts." In our tests, small open models never checked unasked and always did with that line. The server sends the line too, but not every app passes it on.

```json
{
  "mcpServers": {
    "truthcast-recall": {
      "command": "npm",
      "args": ["run", "--silent", "--prefix", "/path/to/truthcast/packages/recall", "mcp"],
      "env": { "RECALL_FEED_URL": "/path/to/truthcast/packages/web/public/feed" }
    }
  }
}
```

The same saved facts are available on the command line:

```bash
npm run cli --workspace=packages/recall -- save "Finding, https://doi.org/10.xxxx/yyyy"
npm run cli --workspace=packages/recall -- check
npm run cli --workspace=packages/recall -- clear <ID> "why"
npm run cli --workspace=packages/recall -- undo <ID>
```

Facts are stored in `~/.truthcast`. The website keeps its own list in the browser; the two are not linked yet.

## Run the real feed

| Step | Command (`npm run feed --workspace=packages/recall -- …`) | Who |
|---|---|---|
| 1 | `observe` | feed |
| 2 | `propose` | feed, with `RECALL_FEED_KEY` |
| 3 | `observe`, then `cosign --name witness-1 --state <file>` | each witness, with its own `RECALL_WITNESS_KEY` |
| 4 | `publish` | feed; refuses with fewer than two valid co-signatures |
| 5 | `checkpoint` | feed, with `SOLANA_PRIVATE_KEY` |

Leave out `--since` here. Only a full read shows that a publisher has dropped a notice, and a new witness needs the whole history. A source that suddenly loses more than 1% of its entries is treated as a cut-off download, and nothing is proposed or signed.

Keep `proposed.json` and the `notices` folder even when a publish fails. The next `propose` continues from them, because witnesses never sign a second version of a log they have signed.

The feed is plain files, so any static host works. Set `NEXT_PUBLIC_RECALL_FEED_URL` if it is not served from `/feed`.

### Post to Solana

Run `checkpoint` after each `publish`. If `SOLANA_PRIVATE_KEY` is not set, the first run makes a test wallet and asks you to fund it for free at https://faucet.solana.com. Use a wallet that holds nothing of value. The first checkpoint adds the wallet's public address to `trust.json`; commit that change so every device starts checking. The command refuses to post to any network except the test one (devnet).

A checkpoint holds the number of notices, a hash of the log, the time and the signatures. It counts only if the feed and two witnesses signed it, whoever posted it. So anyone who catches them signing two different histories can post the second one to the same address as proof.

To see the check work, run `bash packages/recall/scripts/fork-test.sh` from the main folder after a checkpoint. It signs a false history with your own test keys, hands it to a pretend user, and shows that the public record exposes it. It posts nothing.

## Known limits

- Crossref allows only a few lookups a second. The assistant's check answers within about 20 seconds, so with many held facts some first show as "on hold, not confirmed" and are confirmed in later checks.

- If both sources are wrong, the recall is wrong too. Crossref also hosts the Retraction Watch data, so the two are separate records but not fully separate organizations.
- Two stolen witness keys plus the feed key can cause false holds. They can hide a notice only from everyone at once, because hiding it from one person no longer matches Solana. They cannot confirm a false recall.
- There is no way yet to replace a stolen key other than releasing a new `trust.json`.
- The Solana check relies on one server to read the public record. That server can leave checkpoints out, which removes the extra check, but it cannot fake one. The page says when the record could not be checked, is missing or has stopped.
- Someone could flood the address with junk. Devices read up to 5,000 posts, compare every signed checkpoint they find with each other and with their own copy, and warn when there was more to read or nothing signed.
- The test network can be reset, which erases old checkpoints. A permanent record would need Solana's main network, which costs money.
- Publisher reversals are only looked for when Retraction Watch reports one.

## Tests

```bash
npm run test-recall
```

`test/attacks.test.ts` runs the real code through every combination of compromised feed, witnesses and sources.
