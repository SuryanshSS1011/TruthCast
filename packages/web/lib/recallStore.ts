// Browser storage for the recalls page. Saved facts never leave this browser.

import { DeviceStateSchema, RecallDevice, type DeviceState } from '@truthcast/recall/device';
import { FactListSchema, type Fact } from '@truthcast/recall/facts';
import { TrustSchema, type Trust } from '@truthcast/recall/log';
import committedTrust from '@truthcast/recall/trust.json';

const FACTS_KEY = 'truthcast.recall.facts';
const DB_NAME = 'truthcast-recall';
const STORE = 'device';

export const FEED_URL = process.env.NEXT_PUBLIC_RECALL_FEED_URL || '/feed';
export const SOLANA_URL = process.env.NEXT_PUBLIC_SOLANA_RPC_URL || 'https://api.devnet.solana.com';

/** Public keys come from the site's own code, never from the feed they are used to check. */
export function readTrust(): Trust | null {
  const override = process.env.NEXT_PUBLIC_RECALL_TRUST;
  const parsed = TrustSchema.safeParse(override ? JSON.parse(override) : committedTrust);
  return parsed.success ? parsed.data : null;
}

export function loadFacts(): Fact[] {
  const saved = localStorage.getItem(FACTS_KEY);
  return saved ? FactListSchema.parse(JSON.parse(saved)) : [];
}

export function saveFacts(facts: Fact[]) {
  localStorage.setItem(FACTS_KEY, JSON.stringify(facts));
}

/** Calls back when another tab changes the saved facts. Returns a function that stops it. */
export function onFactsChanged(callback: () => void): () => void {
  const listener = (event: StorageEvent) => {
    if (event.key === FACTS_KEY || event.key === null) callback();
  };
  window.addEventListener('storage', listener);
  return () => window.removeEventListener('storage', listener);
}

// The checked feed is several megabytes, too big for localStorage.
function withStore<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(DB_NAME, 1);
    open.onupgradeneeded = () => open.result.createObjectStore(STORE);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const transaction = open.result.transaction(STORE, mode);
      const request = run(transaction.objectStore(STORE));
      transaction.oncomplete = () => {
        open.result.close();
        resolve(request.result);
      };
      transaction.onerror = transaction.onabort = () => reject(transaction.error);
    };
  });
}

export async function openDevice(trust: Trust): Promise<RecallDevice> {
  // Keyed by the feed's public key, so changing keys starts a fresh copy.
  const saved = await withStore('readonly', (store) => store.get(trust.feed)).catch(() => undefined);
  const parsed = DeviceStateSchema.safeParse(saved);
  return new RecallDevice(trust, parsed.success ? parsed.data : undefined);
}

export async function saveDevice(trust: Trust, state: DeviceState): Promise<void> {
  // Without storage (private windows), the page still works and downloads the feed again next time.
  await withStore('readwrite', (store) => store.put(state, trust.feed)).catch(() => undefined);
}
