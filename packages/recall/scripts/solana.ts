// Posts checkpoints to Solana's free test network (devnet). Never to the real one.

import { createMemoInstruction } from "@solana/spl-memo";
import { Connection, Keypair, Transaction } from "@solana/web3.js";
import bs58 from "bs58";

export const DEVNET_URL = "https://api.devnet.solana.com";
/** Every Solana network has its own first block, so this identifies devnet whatever the URL says. */
export const DEVNET_GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";

export const keypairFrom = (base58: string): Keypair => Keypair.fromSecretKey(bs58.decode(base58));

export const newTestWallet = (): string => bs58.encode(Keypair.generate().secretKey);

export async function postMemo(connection: Connection, payer: Keypair, memo: string): Promise<string> {
  if ((await connection.getGenesisHash()) !== DEVNET_GENESIS) {
    throw new Error("This is not Solana's test network (devnet), so nothing was posted.");
  }
  if ((await connection.getBalance(payer.publicKey)) === 0) {
    throw new Error(`${payer.publicKey.toBase58()} has no test SOL. Get some free at https://faucet.solana.com, then run this again.`);
  }
  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash();
  const transaction = new Transaction({ feePayer: payer.publicKey, blockhash, lastValidBlockHeight });
  transaction.add(createMemoInstruction(memo, [payer.publicKey]));
  transaction.sign(payer);
  const signature = await connection.sendRawTransaction(transaction.serialize());

  // Asks for the result instead of waiting on a WebSocket, which some networks block.
  for (;;) {
    const status = (await connection.getSignatureStatuses([signature])).value[0];
    if (status?.err) throw new Error(`Solana rejected the checkpoint: ${JSON.stringify(status.err)}`);
    if (status?.confirmationStatus === "confirmed" || status?.confirmationStatus === "finalized") return signature;
    if ((await connection.getBlockHeight()) > lastValidBlockHeight) throw new Error("Solana did not accept the checkpoint in time. Run this again.");
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}
