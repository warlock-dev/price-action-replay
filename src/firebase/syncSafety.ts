import type { Order } from '../types/trading';

export const AUTOSYNC_KEY = 'pa-replay-autosync-v1';

/** Auto-sync must be opt-in so a fresh/empty device never overwrites cloud data on sign-in. */
export const DEFAULT_AUTO_SYNC = false;

export function readAutoSyncPreference(storedValue: string | null): boolean {
  return storedValue === 'true';
}

export function canAutoPushDrawings(params: {
  hasPulledFromCloud: boolean;
  localCount: number;
  cloudCount: number;
}): boolean {
  if (!params.hasPulledFromCloud) return false;
  if (params.cloudCount > 0 && params.localCount === 0) return false;
  return true;
}

export function canAutoPushJournal(params: {
  hasPulledFromCloud: boolean;
  localHasData: boolean;
  cloudHasData: boolean;
}): boolean {
  if (!params.hasPulledFromCloud) return false;
  if (params.cloudHasData && !params.localHasData) return false;
  return true;
}

/**
 * Merges two entity arrays by `id` without deleting unique records from either side.
 * Local entries take precedence on matching IDs; unique cloud entries are preserved.
 */
export function mergeById<T extends { id: string }>(local: T[], cloud: T[]): T[] {
  const byId = new Map<string, T>();
  for (const item of cloud) {
    if (item && typeof item.id === 'string') {
      byId.set(item.id, item);
    }
  }
  for (const item of local) {
    if (item && typeof item.id === 'string') {
      byId.set(item.id, item);
    }
  }
  return Array.from(byId.values());
}

/**
 * Selects the newest `limit` orders regardless of whether input is prepended or unsorted.
 * Orders are returned newest-first (`createdAtTime` descending).
 */
export function selectNewestOrders(orders: Order[], limit = 500): Order[] {
  if (orders.length <= limit) {
    return [...orders].sort((a, b) => b.createdAtTime - a.createdAtTime);
  }
  return [...orders]
    .sort((a, b) => b.createdAtTime - a.createdAtTime)
    .slice(0, limit);
}

/**
 * Merges equity curve points keeping chronological order and deduplicating by timestamp.
 */
export function mergeEquityPoints<T extends { time: number }>(local: T[], cloud: T[]): T[] {
  const byTime = new Map<number, T>();
  for (const pt of cloud) {
    if (pt && Number.isFinite(pt.time)) byTime.set(pt.time, pt);
  }
  for (const pt of local) {
    if (pt && Number.isFinite(pt.time)) byTime.set(pt.time, pt);
  }
  return Array.from(byTime.values()).sort((a, b) => a.time - b.time);
}
