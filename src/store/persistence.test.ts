import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Candle, DatasetMeta, RectangleDrawing } from '../types/trading';

function createMemoryStorage() {
  const store = new Map<string, string>();
  return {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
    clear: () => store.clear(),
    get length() {
      return store.size;
    },
    key: (i: number) => Array.from(store.keys())[i] ?? null,
  };
}

function makeCandles(): Candle[] {
  const base = Date.UTC(2026, 0, 5, 3, 45, 0) / 1000;
  return Array.from({ length: 5 }, (_, i) => ({
    time: base + i * 60,
    open: 200 + i,
    high: 202 + i,
    low: 199 + i,
    close: 201 + i,
    volume: 500,
  }));
}

function makeCsvMeta(id = 'csv_missing_1'): DatasetMeta {
  const candles = makeCandles();
  return {
    id,
    name: 'RELIANCE 1m',
    symbol: 'RELIANCE',
    source: 'csv',
    baseTimeframe: '1m',
    barCount: candles.length,
    startTime: candles[0].time,
    endTime: candles[candles.length - 1].time,
    tickSize: 0.05,
    pricePrecision: 2,
    currency: 'INR',
    lotSize: 1,
    exchange: 'CSV',
  };
}

function makeDrawing(id: string, time: number, price: number): RectangleDrawing {
  return {
    id,
    type: 'rectangle',
    start: { time, price },
    end: { time: time + 120, price: price + 10 },
    fillColor: '#26a69a',
    fillOpacity: 0.2,
    borderColor: '#26a69a',
    borderWidth: 1,
    extendRight: false,
    labelPosition: 'top-left',
    textColor: '#ffffff',
    locked: false,
    hidden: false,
    label: id,
    createdAt: time,
    zIndex: 1,
  };
}

describe('Phase 1.3: IndexedDB write errors and missing CSV preservation', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubGlobal('localStorage', createMemoryStorage());
  });

  it('saveCandlesToIdb returns { ok: false, error } instead of silently swallowing errors', async () => {
    vi.stubGlobal('indexedDB', {
      open: () => {
        const req: Record<string, unknown> = {
          error: new Error('QuotaExceededError: storage full'),
          result: null,
          onupgradeneeded: null,
          onsuccess: null,
          onerror: null,
        };
        queueMicrotask(() => {
          (req.onerror as (() => void) | null)?.();
        });
        return req;
      },
    });

    const { saveCandlesToIdb } = await import('./persistence');
    const res = await saveCandlesToIdb('csv_test', makeCandles());
    expect(res).toEqual({
      ok: false,
      error: expect.stringContaining('QuotaExceededError'),
    });
  });

  it('hydratePersistedDataset preserves CSV journal & drawings when IDB candles are missing', async () => {
    const meta = makeCsvMeta('csv_gone_1');
    const candles = makeCandles();
    const mem = createMemoryStorage();
    mem.setItem(
      'pa-replay-state-v2',
      JSON.stringify({
        state: {
          datasetMeta: meta,
          timeframe: '1m',
          timezone: 'LOCAL',
          magnetMode: true,
          drawings: [makeDrawing('csv-zone-1', candles[0].time, 200)],
          account: {
            startingBalance: 100000,
            balance: 101200,
            equity: 101200,
            unrealizedPnL: 0,
            realizedPnL: 1200,
            defaultRiskPercent: 1,
            currency: 'INR',
            commissionPerOrder: 20,
            slippagePoints: 0,
            fillAssumption: 'conservative',
          },
          positions: [],
          orders: [
            {
              id: 'ord-csv-1',
              side: 'buy',
              type: 'limit',
              status: 'pending',
              quantity: 10,
              limitPrice: 198,
              stopLoss: 195,
              takeProfit: 205,
              createdAtTime: candles[0].time,
            },
          ],
          closedTrades: [
            {
              id: 'trd-csv-1',
              positionId: 'pos-csv-1',
              datasetId: meta.id,
              symbol: meta.symbol,
              side: 'buy',
              entryTime: candles[0].time,
              exitTime: candles[1].time,
              entryPrice: 200,
              exitPrice: 205,
              quantity: 10,
              grossPnL: 50,
              commission: 20,
              netPnL: 30,
              rMultiple: 1,
              exitReason: 'Take Profit',
              equityAfter: 101200,
            },
          ],
          equityCurve: [{ time: candles[0].time, balance: 100000, equity: 100000, drawdownPct: 0 }],
          datasetWorkspaces: {},
          legacyAlignmentWarning: null,
          replay: {
            active: false,
            isPlaying: false,
            cursorTime: null,
            cursorIndex: 0,
            speed: 2,
            stepMode: 'timeframe',
            selectingCut: false,
          },
        },
        version: 2,
      })
    );
    vi.stubGlobal('localStorage', mem);

    // IndexedDB returns undefined (candles cleared externally)
    vi.stubGlobal('indexedDB', {
      open: () => {
        const db = {
          objectStoreNames: { contains: () => true },
          transaction: () => ({
            objectStore: () => ({
              get: () => {
                const getReq: Record<string, unknown> = { result: undefined, onsuccess: null, onerror: null };
                queueMicrotask(() => (getReq.onsuccess as (() => void) | null)?.());
                return getReq;
              },
            }),
          }),
          close: () => {},
        };
        const req: Record<string, unknown> = { result: db, onsuccess: null, onerror: null, onupgradeneeded: null };
        queueMicrotask(() => (req.onsuccess as (() => void) | null)?.());
        return req;
      },
    });

    const { useTradingStore } = await import('./useTradingStore');
    await useTradingStore.getState().hydratePersistedDataset();

    const s = useTradingStore.getState();
    // Must NOT fall back to demo data or wipe journal/drawings
    expect(s.datasetMeta.id).toBe(meta.id);
    expect(s.datasetMeta.source).toBe('csv');
    expect(s.drawings.map((d) => d.id)).toEqual(['csv-zone-1']);
    expect(s.closedTrades.map((t) => t.id)).toEqual(['trd-csv-1']);
    expect(s.orders.map((o) => o.id)).toEqual(['ord-csv-1']);
    expect(s.account.balance).toBe(101200);
    expect(s.missingDatasetMeta?.id).toBe(meta.id);
    expect(s.storageWarning).toBeTruthy();

    // Re-attaching the CSV restores candles & clears missingDatasetMeta while keeping journal
    await useTradingStore.getState().loadDataset(meta, candles);
    const after = useTradingStore.getState();
    expect(after.missingDatasetMeta).toBeNull();
    expect(after.baseCandles).toHaveLength(candles.length);
    expect(after.drawings.map((d) => d.id)).toEqual(['csv-zone-1']);
    expect(after.closedTrades.map((t) => t.id)).toEqual(['trd-csv-1']);
  });

  it('loadDataset awaits saveCandlesToIdb and sets storageWarning on write failure', async () => {
    vi.stubGlobal('indexedDB', {
      open: () => {
        const req: Record<string, unknown> = {
          error: new Error('IDB blocked in private browsing'),
          result: null,
          onsuccess: null,
          onerror: null,
          onupgradeneeded: null,
        };
        queueMicrotask(() => (req.onerror as (() => void) | null)?.());
        return req;
      },
    });

    const { useTradingStore } = await import('./useTradingStore');
    const result = await useTradingStore.getState().loadDataset(makeCsvMeta('csv_fail_1'), makeCandles());
    expect(result).toEqual({
      ok: false,
      error: expect.stringContaining('IDB blocked'),
    });
    expect(useTradingStore.getState().storageWarning).toContain('IDB blocked');
  });
});
