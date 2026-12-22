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
    clear: () => {
      store.clear();
    },
    get length() {
      return store.size;
    },
    key: (index: number) => Array.from(store.keys())[index] ?? null,
    _dump: () => Object.fromEntries(store.entries()),
  };
}

function makeSampleDrawing(id: string, time: number, price: number): RectangleDrawing {
  return {
    id,
    type: 'rectangle',
    start: { time, price },
    end: { time: time + 300, price: price + 20 },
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

function makeCsvDataset(id: string, symbol: string): { meta: DatasetMeta; candles: Candle[] } {
  const base = Date.UTC(2026, 0, 5, 3, 45, 0) / 1000;
  const candles: Candle[] = Array.from({ length: 10 }, (_, i) => ({
    time: base + i * 60,
    open: 100 + i,
    high: 102 + i,
    low: 99 + i,
    close: 101 + i,
    volume: 1000,
  }));
  return {
    meta: {
      id,
      name: `${symbol} CSV`,
      symbol,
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
    },
    candles,
  };
}

let memoryStorage = createMemoryStorage();

async function loadFreshStore() {
  vi.resetModules();
  vi.stubGlobal('localStorage', memoryStorage);
  vi.stubGlobal('indexedDB', undefined);
  const mod = await import('./useTradingStore');
  return mod.useTradingStore;
}

describe('Phase 1.2: per-dataset workspace isolation & legacy migration', () => {
  beforeEach(() => {
    memoryStorage = createMemoryStorage();
  });

  it('preserves drawings, orders, positions, closed trades, and equity when switching demo instruments', async () => {
    const useTradingStore = await loadFreshStore();
    const s0 = useTradingStore.getState();
    const niftyId = s0.datasetMeta.id;
    const t0 = s0.baseCandles[0].time;

    const lastClose = s0.baseCandles[s0.baseCandles.length - 1].close;

    // Create drawing, open & close a trade, and place a pending limit order on NIFTY50
    s0.addDrawing(makeSampleDrawing('nifty-zone-1', t0, 23200));
    s0.placeOrder({
      side: 'buy',
      type: 'market',
      quantity: 75,
      stopLoss: lastClose - 200,
      takeProfit: lastClose + 400,
      note: 'nifty trade',
    });
    const posId = useTradingStore.getState().positions[0].id;
    useTradingStore.getState().closePosition(posId);
    useTradingStore.getState().placeOrder({
      side: 'buy',
      type: 'limit',
      quantity: 75,
      limitPrice: lastClose - 150,
      stopLoss: lastClose - 250,
      takeProfit: lastClose + 150,
    });
    useTradingStore.getState().placeOrder({
      side: 'sell',
      type: 'market',
      quantity: 75,
      stopLoss: lastClose + 500,
      takeProfit: lastClose - 500,
    });

    const niftyBeforeSwitch = useTradingStore.getState();
    expect(niftyBeforeSwitch.drawings).toHaveLength(1);
    expect(niftyBeforeSwitch.closedTrades).toHaveLength(1);
    expect(niftyBeforeSwitch.positions).toHaveLength(1);
    expect(niftyBeforeSwitch.orders.length).toBeGreaterThanOrEqual(2);
    const niftyBalance = niftyBeforeSwitch.account.balance;
    const niftyClosedTrade = niftyBeforeSwitch.closedTrades[0];
    expect(niftyClosedTrade.datasetId).toBe(niftyId);
    expect(niftyClosedTrade.symbol).toBe('NIFTY50');

    // Switch to BANKNIFTY — should start clean without destroying NIFTY50's work
    useTradingStore.getState().switchDemoInstrument('demo_banknifty_1m_6m_v1');
    const bnfState = useTradingStore.getState();
    expect(bnfState.datasetMeta.id).toBe('demo_banknifty_1m_6m_v1');
    expect(bnfState.drawings).toHaveLength(0);
    expect(bnfState.closedTrades).toHaveLength(0);
    expect(bnfState.positions).toHaveLength(0);
    expect(bnfState.orders).toHaveLength(0);

    // Add work on BANKNIFTY
    bnfState.addDrawing(makeSampleDrawing('bnf-zone-1', bnfState.baseCandles[0].time, 50000));
    expect(useTradingStore.getState().drawings).toHaveLength(1);

    // Switch back to NIFTY50 — everything must be restored
    useTradingStore.getState().switchDemoInstrument(niftyId);
    const niftyRestored = useTradingStore.getState();
    expect(niftyRestored.datasetMeta.id).toBe(niftyId);
    expect(niftyRestored.drawings.map((d) => d.id)).toEqual(['nifty-zone-1']);
    expect(niftyRestored.closedTrades).toHaveLength(1);
    expect(niftyRestored.closedTrades[0].id).toBe(niftyClosedTrade.id);
    expect(niftyRestored.positions).toHaveLength(1);
    expect(niftyRestored.orders.length).toBeGreaterThanOrEqual(2);
    expect(niftyRestored.account.balance).toBe(niftyBalance);

    // Switch back to BANKNIFTY — BANKNIFTY's drawing must still be intact
    useTradingStore.getState().switchDemoInstrument('demo_banknifty_1m_6m_v1');
    expect(useTradingStore.getState().drawings.map((d) => d.id)).toEqual(['bnf-zone-1']);
  });

  it('preserves demo and CSV workspaces independently across loadDataset', async () => {
    const useTradingStore = await loadFreshStore();
    const s0 = useTradingStore.getState();
    const niftyId = s0.datasetMeta.id;
    s0.addDrawing(makeSampleDrawing('nifty-csv-test', s0.baseCandles[0].time, 23200));

    const csv = makeCsvDataset('csv_test_1', 'RELIANCE');
    await useTradingStore.getState().loadDataset(csv.meta, csv.candles);

    const csvState = useTradingStore.getState();
    expect(csvState.datasetMeta.id).toBe('csv_test_1');
    expect(csvState.drawings).toHaveLength(0);
    csvState.addDrawing(makeSampleDrawing('rel-zone-1', csv.candles[0].time, 101));

    // Return to NIFTY50
    useTradingStore.getState().switchDemoInstrument(niftyId);
    expect(useTradingStore.getState().drawings.map((d) => d.id)).toEqual(['nifty-csv-test']);

    // Reload same CSV dataset — its drawing must be restored
    await useTradingStore.getState().loadDataset(csv.meta, csv.candles);
    expect(useTradingStore.getState().drawings.map((d) => d.id)).toEqual(['rel-zone-1']);
  });

  it('backs up legacy localStorage and flags legacy unversioned demo data without losing work', async () => {
    const legacyPayload = JSON.stringify({
      state: {
        datasetMeta: {
          id: 'demo_nifty50_1m_6m',
          name: 'NIFTY 50 Futures (6.6M • 1m)',
          symbol: 'NIFTY50',
          source: 'demo',
          baseTimeframe: '1m',
          barCount: 54375,
          startTime: 1700000000,
          endTime: 1710000000,
          tickSize: 0.05,
          pricePrecision: 2,
          currency: 'INR',
          lotSize: 75,
          exchange: 'NSE',
        },
        timeframe: '15m',
        timezone: 'LOCAL',
        magnetMode: true,
        drawings: [makeSampleDrawing('legacy-rect-1', 1705000000, 23500)],
        account: {
          startingBalance: 100000,
          balance: 102500,
          equity: 102500,
          unrealizedPnL: 0,
          realizedPnL: 2500,
          defaultRiskPercent: 1,
          currency: 'INR',
          commissionPerOrder: 20,
          slippagePoints: 0,
          fillAssumption: 'conservative',
        },
        positions: [],
        orders: [],
        closedTrades: [
          {
            id: 'legacy-trd-1',
            positionId: 'legacy-pos-1',
            side: 'buy',
            entryTime: 1705000000,
            exitTime: 1705003600,
            entryPrice: 23500,
            exitPrice: 23535,
            quantity: 75,
            grossPnL: 2625,
            commission: 20,
            netPnL: 2605,
            rMultiple: 1.5,
            exitReason: 'Take Profit',
            equityAfter: 102500,
          },
        ],
        equityCurve: [{ time: 1705000000, balance: 100000, equity: 100000, drawdownPct: 0 }],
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
      version: 0,
    });
    memoryStorage.setItem('pa-replay-state-v2', legacyPayload);

    const useTradingStore = await loadFreshStore();
    await useTradingStore.getState().hydratePersistedDataset();

    const state = useTradingStore.getState();
    // Backup key must have been created preserving the original legacy JSON verbatim
    const keys = Object.keys(memoryStorage._dump());
    const backupKey = keys.find((k) => k.startsWith('pa-replay-backup-v2'));
    expect(backupKey).toBeTruthy();
    expect(memoryStorage.getItem(backupKey!)).toBe(legacyPayload);

    // Migrated to versioned ID while keeping drawings and trades intact
    expect(state.datasetMeta.id).toBe('demo_nifty50_1m_6m_v1');
    expect(state.drawings.map((d) => d.id)).toEqual(['legacy-rect-1']);
    expect(state.closedTrades.map((t) => t.id)).toEqual(['legacy-trd-1']);
    expect(state.legacyAlignmentWarning).toBeTruthy();
  });

  it('applyCloudSnapshot with a different datasetId does not mix into the active instrument', async () => {
    const useTradingStore = await loadFreshStore();
    const s0 = useTradingStore.getState();
    const niftyId = s0.datasetMeta.id;
    s0.addDrawing(makeSampleDrawing('nifty-local-1', s0.baseCandles[0].time, 23100));

    useTradingStore.getState().applyCloudSnapshot({
      datasetId: 'demo_banknifty_1m_6m_v1',
      drawings: [makeSampleDrawing('bnf-cloud-1', s0.baseCandles[0].time, 50000)],
      closedTrades: [
        {
          id: 'bnf-trd-1',
          positionId: 'bnf-pos-1',
          datasetId: 'demo_banknifty_1m_6m_v1',
          symbol: 'BANKNIFTY',
          side: 'buy',
          entryTime: s0.baseCandles[0].time,
          exitTime: s0.baseCandles[1].time,
          entryPrice: 50000,
          exitPrice: 50100,
          quantity: 30,
          grossPnL: 3000,
          commission: 20,
          netPnL: 2980,
          rMultiple: 1.2,
          exitReason: 'Take Profit',
          equityAfter: 102980,
        },
      ],
    });

    // Active NIFTY50 must remain completely untouched
    const niftyNow = useTradingStore.getState();
    expect(niftyNow.datasetMeta.id).toBe(niftyId);
    expect(niftyNow.drawings.map((d) => d.id)).toEqual(['nifty-local-1']);
    expect(niftyNow.closedTrades).toHaveLength(0);

    // Switching to BANKNIFTY should reveal its isolated cloud snapshot
    useTradingStore.getState().switchDemoInstrument('demo_banknifty_1m_6m_v1');
    const bnfNow = useTradingStore.getState();
    expect(bnfNow.drawings.map((d) => d.id)).toEqual(['bnf-cloud-1']);
    expect(bnfNow.closedTrades.map((t) => t.id)).toEqual(['bnf-trd-1']);
  });
});
