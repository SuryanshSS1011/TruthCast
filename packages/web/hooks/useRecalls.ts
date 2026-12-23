'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { refreshDevice, solanaReader, type PublicRecord } from '@truthcast/recall/checkpoint';
import { RecallDevice } from '@truthcast/recall/device';
import { checkFact, clearHold, createFact, undoClear, type Fact, type FactStatus } from '@truthcast/recall/facts';
import { fetchPublisherRecord } from '@truthcast/recall/publisher';
import { httpReader } from '@truthcast/recall/sync';
import { FEED_URL, SOLANA_URL, loadFacts, openDevice, readTrust, saveDevice, saveFacts } from '@/lib/recallStore';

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

  const check = useCallback(async (list: Fact[]) => {
    const current = device.current;
    if (!current) return;
    const checked = await Promise.all(list.map((fact) => checkFact(fact, current, fetchPublisherRecord, now())));
    setStatuses((before) => ({ ...before, ...Object.fromEntries(checked.map((s) => [s.fact.id, s])) }));
  }, []);

  const refresh = useCallback(async (list: Fact[]) => {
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
      readLedger: trust.solana ? solanaReader(SOLANA_URL, trust.solana) : null,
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
    await check(list);
  }, [check]);

  useEffect(() => {
    let list: Fact[] = [];
    try {
      list = loadFacts();
    } catch {
      setStorageError(true); // Damaged data stays where it is; nothing is overwritten.
    }
    setFacts(list);
    void refresh(list);
  }, [refresh]);

  const store = (list: Fact[]) => {
    saveFacts(list);
    setFacts(list);
  };
  const replace = (fact: Fact) => {
    store(facts.map((f) => (f.id === fact.id ? fact : f)));
    void check([fact]);
  };

  return {
    facts,
    statuses,
    feed,
    storageError,
    refresh: () => refresh(facts),
    add: (text: string) => {
      const fact = createFact(text, now());
      store([fact, ...facts]);
      void check([fact]);
    },
    remove: (id: string) => store(facts.filter((f) => f.id !== id)),
    clear: (status: FactStatus, note: string) => replace(clearHold(status, now(), note)),
    undo: (fact: Fact) => replace(undoClear(fact)),
  };
}
