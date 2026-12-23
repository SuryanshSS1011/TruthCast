'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { refreshDevice, solanaReader, type PublicRecord } from '@truthcast/recall/checkpoint';
import { RecallDevice } from '@truthcast/recall/device';
import { checkFact, clearHold, createFact, undoClear, type Fact, type FactStatus } from '@truthcast/recall/facts';
import { PublisherRecords } from '@truthcast/recall/publisher';
import { httpReader } from '@truthcast/recall/sync';
import { FEED_URL, SOLANA_URL, loadFacts, onFactsChanged, openDevice, readTrust, saveDevice, saveFacts } from '@/lib/recallStore';

const LOOKUP_BUDGET_MS = 300_000;
const records = new PublisherRecords();
const now = () => Math.floor(Date.now() / 1000);

export type FeedStatus =
  | { state: 'loading' }
  | { state: 'not-set-up' }
  | { state: 'current' | 'out-of-date'; updatedAt: number; notices: number; record: PublicRecord['state']; problem?: string };

export function useRecalls() {
  const [facts, setFacts] = useState<Fact[]>([]);
  const [statuses, setStatuses] = useState<Record<string, FactStatus>>({});
  const [feed, setFeed] = useState<FeedStatus>({ state: 'loading' });
  const [storageError, setStorageError] = useState(false);
  const device = useRef<RecallDevice | null>(null);

  /** The newest check of each fact, so a slow older answer cannot replace a newer one. */
  const latest = useRef(new Map<string, number>());
  const checks = useRef(0);

  const check = useCallback(async (list: Fact[]) => {
    const current = device.current;
    if (!current) return; // `refresh` checks everything once the feed is ready.
    const run = ++checks.current;
    list.forEach((fact) => latest.current.set(fact.id, run));
    const show = (found: FactStatus[]) => {
      const newest = found.filter((s) => latest.current.get(s.fact.id) === run);
      setStatuses((before) => ({ ...before, ...Object.fromEntries(newest.map((s) => [s.fact.id, s])) }));
    };
    // Holds come straight from the feed. The publisher's record can confirm them later.
    show(await Promise.all(list.map((fact) => checkFact(fact, current, records.cached, now()))));
    const lookup = records.within(LOOKUP_BUDGET_MS);
    await Promise.all(list.map(async (fact) => show([await checkFact(fact, current, lookup, now())])));
  }, []);

  /** Reads the saved list again, because another tab may have changed it. */
  const readFacts = useCallback((): Fact[] => {
    try {
      const list = loadFacts();
      setFacts(list);
      return list;
    } catch {
      setStorageError(true); // Damaged data stays where it is; nothing is overwritten.
      return [];
    }
  }, []);

  const refresh = useCallback(async () => {
    const trust = readTrust();
    if (!trust) {
      setFeed({ state: 'not-set-up' });
      return;
    }
    const { result, record, ...next } = await refreshDevice({
      device: device.current ?? (await openDevice(trust)),
      empty: () => new RecallDevice(trust),
      trust,
      readFeed: httpReader(FEED_URL),
      readLedger: trust.solana ? solanaReader(SOLANA_URL, trust) : null,
      now: now(),
    });
    device.current = next.device;
    if (result.ok || device.current.conflict) await saveDevice(trust, device.current.snapshot());
    setFeed({
      state: device.current.isCurrent(now()) ? 'current' : 'out-of-date',
      updatedAt: device.current.updatedAt,
      notices: device.current.size,
      record: record.state,
      ...(result.ok ? {} : { problem: result.reason }),
    });
    await check(readFacts());
  }, [check, readFacts]);

  useEffect(() => {
    readFacts();
    void refresh();
    return onFactsChanged(() => void check(readFacts()));
  }, [check, readFacts, refresh]);

  /** Returns false when nothing was saved. */
  const change = (edit: (list: Fact[]) => Fact[]): boolean => {
    try {
      const list = edit(loadFacts());
      saveFacts(list);
      setFacts(list);
      return true;
    } catch {
      return false;
    }
  };
  const replace = (fact: Fact) => {
    if (change((list) => list.map((f) => (f.id === fact.id ? fact : f)))) void check([fact]);
  };

  return {
    facts,
    statuses,
    feed,
    storageError,
    refresh,
    add: (text: string): boolean => {
      const fact = createFact(text, now());
      const saved = change((list) => [fact, ...list]);
      if (saved) void check([fact]);
      return saved;
    },
    remove: (id: string) => change((list) => list.filter((f) => f.id !== id)),
    clear: (status: FactStatus, note: string) => replace(clearHold(status, now(), note)),
    undo: (fact: Fact) => replace(undoClear(fact)),
  };
}
