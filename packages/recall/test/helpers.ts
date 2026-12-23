import { EMPTY_ROOT, createHead, extendRoot, newPrivateKey, publicKeyOf, signHead, type Head, type Notice, type Trust } from "../src/log.js";

export const DAY = 86_400;
export const START = 1_800_000_000;

export function makeKeys() {
  const feed = newPrivateKey();
  const witnesses: Record<string, string> = { w1: newPrivateKey(), w2: newPrivateKey(), w3: newPrivateKey() };
  const trust: Trust = {
    feed: publicKeyOf(feed),
    witnesses: Object.fromEntries(Object.entries(witnesses).map(([n, k]) => [n, publicKeyOf(k)])),
    quorum: 2,
  };
  return { feed, witnesses, trust };
}
export type Keys = ReturnType<typeof makeKeys>;

export const headFor = (log: Notice[], time: number, feedKey: string): Head =>
  createHead(log.length, extendRoot(EMPTY_ROOT, log), time, feedKey);

/** Signs without checking anything, like a stolen or dishonest witness key. */
export function blindCosign(head: Head, keys: Keys, names = Object.keys(keys.witnesses)): Head {
  return { ...head, cosignatures: { ...head.cosignatures, ...Object.fromEntries(names.map((n) => [n, signHead(head, keys.witnesses[n]!)])) } };
}
