// The recall log: a list of notices that can only ever be added to.
//
// A notice has no room for words. It says which source spoke, whether that source
// retracted, questioned or reinstated a paper, and when. The paper is named by a fingerprint of
// its DOI, so nothing in a notice can carry a claim or an instruction to an assistant.

import { z } from "zod";
import { ed25519 } from "@noble/curves/ed25519";
import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex, hexToBytes, utf8ToBytes } from "@noble/hashes/utils";

const hex = (length: number) => z.string().regex(new RegExp(`^[0-9a-f]{${length}}$`));

/** Used when a source gives no usable date: the retraction still matters. */
export const UNKNOWN_DATE = "1900-01-01";
const DATE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
export const cleanDate = (date: string | null | undefined): string => (date && DATE.test(date) ? date : UNKNOWN_DATE);

export const NoticeSchema = z
  .object({
    seq: z.number().int().nonnegative().safe(),
    source: z.enum(["publisher", "retraction-watch"]),
    /** A "concern" is a journal's warning that a paper may be unreliable, short of retracting it. */
    kind: z.enum(["retraction", "concern", "reinstatement"]),
    id: hex(64),
    date: z.string().regex(DATE),
  })
  .strict();
export type Notice = z.infer<typeof NoticeSchema>;
export type NoticeSource = Notice["source"];

export const HeadSchema = z
  .object({
    size: z.number().int().nonnegative().safe(),
    root: hex(64),
    /** Unix seconds. */
    time: z.number().int().nonnegative().safe(),
    signature: hex(128),
    cosignatures: z.record(z.string().max(40), hex(128)),
  })
  .strict();
export type Head = z.infer<typeof HeadSchema>;

/** The public keys a device trusts, and how many witnesses must agree. */
export const TrustSchema = z
  .object({
    feed: hex(64),
    witnesses: z.record(z.string().max(40), hex(64)),
    quorum: z.number().int().positive(),
    /** The Solana address that checkpoints are posted to. Without it, the public record is not checked. */
    solana: z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/).optional(),
  })
  .strict()
  .refine((t) => t.quorum <= new Set(Object.values(t.witnesses)).size, "quorum is larger than the number of different witness keys")
  .refine((t) => !Object.values(t.witnesses).includes(t.feed), "a witness must not share the feed's key");
export type Trust = z.infer<typeof TrustSchema>;

export const EMPTY_ROOT = "0".repeat(64);

/** The fingerprint a notice uses in place of a DOI. */
export const fingerprint = (doi: string): string =>
  bytesToHex(sha256(utf8ToBytes(`doi:${doi.trim().toLowerCase()}`)));

/** Chains notices together, so changing or removing any earlier one changes the root. */
export function extendRoot(root: string, notices: readonly Notice[]): string {
  let current = root;
  for (const n of notices) {
    current = bytesToHex(sha256(utf8ToBytes(`${current}|${n.seq}|${n.source}|${n.kind}|${n.id}|${n.date}`)));
  }
  return current;
}

const headBytes = (h: Pick<Head, "size" | "root" | "time">) =>
  utf8ToBytes(`truthcast-recall/v1|${h.size}|${h.root}|${h.time}`);

export const newPrivateKey = (): string => bytesToHex(ed25519.utils.randomPrivateKey());
export const publicKeyOf = (privateKey: string): string => bytesToHex(ed25519.getPublicKey(hexToBytes(privateKey)));

export const signHead = (h: Pick<Head, "size" | "root" | "time">, privateKey: string): string =>
  bytesToHex(ed25519.sign(headBytes(h), hexToBytes(privateKey)));

export function signatureIsValid(h: Pick<Head, "size" | "root" | "time">, signature: string, publicKey: string): boolean {
  try {
    return ed25519.verify(hexToBytes(signature), headBytes(h), hexToBytes(publicKey));
  } catch {
    return false;
  }
}

export function createHead(size: number, root: string, time: number, feedPrivateKey: string): Head {
  const body = { size, root, time };
  return { ...body, signature: signHead(body, feedPrivateKey), cosignatures: {} };
}

/** How many different trusted witnesses signed this head. */
export function countCosignatures(head: Head, trust: Trust): number {
  const seen = new Set<string>();
  for (const [name, publicKey] of Object.entries(trust.witnesses)) {
    const signature = Object.hasOwn(head.cosignatures, name) ? head.cosignatures[name] : undefined;
    if (signature && signatureIsValid(head, signature, publicKey)) seen.add(publicKey);
  }
  return seen.size;
}
