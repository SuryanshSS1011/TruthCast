#!/bin/bash
# Tries to show one person a different history, using your own test keys, and checks that Solana exposes it.
# Run from the truthcast folder, after a checkpoint was posted. It posts nothing and changes nothing outside the "fork" folder.
set -e
FORK="$PWD/.recall-keys/fork"
rm -rf "$FORK"; mkdir -p "$FORK/feed"
feed() { npm run --silent feed --workspace=packages/recall -- "$@" --feed "$FORK/feed" --observed "$FORK/observed.json"; }

echo "1. Hiding the notice about one retracted study, then signing that false history with all the keys."
node -e '
  const fs = require("fs");
  const all = JSON.parse(fs.readFileSync(".recall-keys/observed.json", "utf8"));
  const doi = "10.1016/s0140-6736(97)11096-0";
  if (!all.papers[doi]) throw new Error("The study is not in your feed. Run the dev step first.");
  delete all.papers[doi];
  fs.writeFileSync(process.argv[1], JSON.stringify(all));
' "$FORK/observed.json"
feed propose
for w in witness-1 witness-2 witness-3; do feed cosign --name $w --state "$FORK/$w.json"; done
feed publish

echo; echo "2. A person who was only ever given the false history:"
export RECALL_FEED_URL="$FORK/feed" TRUTHCAST_HOME="$FORK/home"
cli() { npm run --silent cli --workspace=packages/recall -- "$@"; }
cli save "The 1998 MMR study, https://doi.org/10.1016/S0140-6736(97)11096-0" > /dev/null
OUT=$(cli check); echo "$OUT"; echo
case "$OUT" in
  *"does not match the public record on Solana"*) echo "PASS: Solana exposed the false history.";;
  *) echo "FAIL: the false history was not exposed."; exit 1;;
esac
