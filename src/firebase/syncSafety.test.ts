import { describe, expect, it } from 'vitest';
import {
  DEFAULT_AUTO_SYNC,
  canAutoPushDrawings,
  canAutoPushJournal,
  mergeById,
  readAutoSyncPreference,
  selectNewestOrders,
} from './syncSafety';
import type { Order } from '../types/trading';

function makeOrder(id: string, createdAtTime: number): Order {
  return {
    id,
    side: 'buy',
    type: 'limit',
    status: 'pending',
    quantity: 1,
    limitPrice: 100,
    stopLoss: null,
    takeProfit: null,
    createdAtTime,
  };
}

describe('Phase 1.1 — cloud auto-sync safety', () => {
  it('defaults auto-sync to opt-in (false) when no preference is saved', () => {
    expect(DEFAULT_AUTO_SYNC).toBe(false);
    expect(readAutoSyncPreference(null)).toBe(false);
    expect(readAutoSyncPreference('false')).toBe(false);
    expect(readAutoSyncPreference('true')).toBe(true);
  });

  it('blocks automatic upload before initial cloud pull completes', () => {
    expect(
      canAutoPushDrawings({
        hasPulledFromCloud: false,
        localCount: 3,
        cloudCount: 0,
      })
    ).toBe(false);
  });

  it('never automatically overwrites non-empty cloud drawings with empty local drawings', () => {
    expect(
      canAutoPushDrawings({
        hasPulledFromCloud: true,
        localCount: 0,
        cloudCount: 5,
      })
    ).toBe(false);
    expect(
      canAutoPushDrawings({
        hasPulledFromCloud: true,
        localCount: 1,
        cloudCount: 5,
      })
    ).toBe(true);
  });

  it('never automatically overwrites non-empty cloud journal with empty local journal', () => {
    expect(
      canAutoPushJournal({
        hasPulledFromCloud: false,
        localHasData: true,
        cloudHasData: false,
      })
    ).toBe(false);
    expect(
      canAutoPushJournal({
        hasPulledFromCloud: true,
        localHasData: false,
        cloudHasData: true,
      })
    ).toBe(false);
    expect(
      canAutoPushJournal({
        hasPulledFromCloud: true,
        localHasData: true,
        cloudHasData: true,
      })
    ).toBe(true);
  });

  it('merges local and cloud arrays by id without dropping either side', () => {
    const local = [
      { id: 'a', v: 'local-a' },
      { id: 'b', v: 'local-b' },
    ];
    const cloud = [
      { id: 'b', v: 'cloud-b' },
      { id: 'c', v: 'cloud-c' },
    ];
    // Local edits take precedence on matching IDs while preserving unique cloud records
    const merged = mergeById(local, cloud);
    expect(merged.map((x) => x.id).sort()).toEqual(['a', 'b', 'c']);
    expect(merged.find((x) => x.id === 'a')?.v).toBe('local-a');
    expect(merged.find((x) => x.id === 'b')?.v).toBe('local-b');
    expect(merged.find((x) => x.id === 'c')?.v).toBe('cloud-c');
  });
});

describe('Phase 1.4 — newest orders selection', () => {
  it('keeps the newest 500 orders when orders are prepended (newest first)', () => {
    // Store prepends new orders so index 0 is newest (600) and index 599 is oldest (1)
    const prepended: Order[] = [];
    for (let t = 600; t >= 1; t--) {
      prepended.push(makeOrder(`ord_${t}`, t));
    }
    const kept = selectNewestOrders(prepended, 500);
    expect(kept).toHaveLength(500);
    expect(kept[0].id).toBe('ord_600');
    expect(kept[499].id).toBe('ord_101');
  });

  it('keeps the newest orders even if input is unsorted', () => {
    const mixed = [makeOrder('o1', 10), makeOrder('o3', 30), makeOrder('o2', 20)];
    const kept = selectNewestOrders(mixed, 2);
    expect(kept.map((o) => o.id)).toEqual(['o3', 'o2']);
  });
});
