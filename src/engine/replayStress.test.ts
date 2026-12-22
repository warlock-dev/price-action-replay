import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Candle } from '../types/trading';
import {
  closePositionInternal,
  markToMarket,
  openMarketPosition,
  processBarExecution,
} from './matchingEngine';
import { computeAnalyticsMetrics } from './analytics';

function createMemoryStorage() {
  const store = new Map<string, string>();
  return {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); },
    removeItem: (k: string) => { store.delete(k); },
    clear: () => store.clear(),
    get length() { return store.size; },
    key: (i: number) => Array.from(store.keys())[i] ?? null,
  };
}

function makeRng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s += 0x6d2b79f5;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeCandles(count = 200): Candle[] {
  const start = Math.floor(Date.UTC(2025, 0, 6, 3, 45) / 1000);
  let px = 24000;
  const rng = makeRng(42);
  const out: Candle[] = [];
  for (let i = 0; i < count; i++) {
    const move = (rng() - 0.5) * 40;
    const o = px;
    const c = Number((o + move).toFixed(2));
    const h = Number((Math.max(o, c) + rng() * 15).toFixed(2));
    const l = Number((Math.min(o, c) - rng() * 15).toFixed(2));
    out.push({ time: start + i * 60, open: o, high: h, low: l, close: c, volume: 0 });
    px = c;
  }
  return out;
}

describe('replay & accounting bug regressions + stress invariants', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubGlobal('localStorage', createMemoryStorage());
    vi.stubGlobal('indexedDB', undefined);
  });

  it('includes entry commission in ClosedTrade.netPnL and balances to the exact paisa', () => {
    const startBal = 100000;
    const fee = 20;
    const acct0 = {
      startingBalance: startBal,
      balance: startBal,
      equity: startBal,
      unrealizedPnL: 0,
      realizedPnL: 0,
      defaultRiskPercent: 1,
      currency: 'INR' as const,
      commissionPerOrder: fee,
      slippagePoints: 0,
      fillAssumption: 'conservative' as const,
    };
    const opened = openMarketPosition('buy', 75, 24000, 1000, 23950, 24100, undefined, acct0, [], [], []);
    expect(opened.account.balance).toBe(startBal - fee);
    const closed = closePositionInternal(
      opened.position,
      24020,
      1060,
      75,
      'Manual Close',
      opened.account,
      [],
      opened.equityCurve
    );
    // Gross = +20 * 75 = +1500, total fees = 20 (entry) + 20 (exit) = 40, net = +1460
    expect(closed.trade.grossPnL).toBe(1500);
    expect(closed.trade.commission).toBe(40);
    expect(closed.trade.netPnL).toBe(1460);
    expect(closed.account.balance).toBe(startBal + 1460);
  });

  it('prevents same-bar limit fills from crediting TP in conservative mode unless close proves it', () => {
    const acct = {
      startingBalance: 100000,
      balance: 100000,
      equity: 100000,
      unrealizedPnL: 0,
      realizedPnL: 0,
      defaultRiskPercent: 1,
      currency: 'INR' as const,
      commissionPerOrder: 0,
      slippagePoints: 0,
      fillAssumption: 'conservative' as const,
    };
    const order = {
      id: 'o1',
      side: 'buy' as const,
      type: 'limit' as const,
      status: 'pending' as const,
      quantity: 10,
      limitPrice: 100,
      stopLoss: 90,
      takeProfit: 110,
      createdAtTime: 0,
    };
    // Candle touches 100 and 112, but closes at 105 (ambiguous path — high may have come before fill)
    const bar: Candle = { time: 60, open: 108, high: 112, low: 98, close: 105, volume: 0 };
    const res = processBarExecution(bar, acct, [], [order], [], []);
    expect(res.positions).toHaveLength(1);
    expect(res.closedTrades).toHaveLength(0);
  });

  it('groups partial closes of one position as a single trade in analytics', () => {
    const metrics = computeAnalyticsMetrics(
      [
        {
          id: 't1',
          positionId: 'p1',
          side: 'buy',
          entryTime: 100,
          exitTime: 200,
          entryPrice: 100,
          exitPrice: 110,
          quantity: 50,
          grossPnL: 500,
          commission: 20,
          netPnL: 480,
          rMultiple: 1,
          exitReason: 'Partial Close (50%)',
          equityAfter: 100480,
        },
        {
          id: 't2',
          positionId: 'p1',
          side: 'buy',
          entryTime: 100,
          exitTime: 300,
          entryPrice: 100,
          exitPrice: 120,
          quantity: 50,
          grossPnL: 1000,
          commission: 20,
          netPnL: 980,
          rMultiple: 2,
          exitReason: 'Take Profit',
          equityAfter: 101460,
        },
      ],
      100000,
      []
    );
    expect(metrics.totalTrades).toBe(1);
    expect(metrics.netPnL).toBe(1460);
    expect(metrics.averageRR).toBeCloseTo(1.5, 6);
  });

  it('NEVER leaves a trade alive when rewinding to yesterday or before entryTime (exact bug reported!)', async () => {
    const { useTradingStore } = await import('./../store/useTradingStore');
    const store = useTradingStore.getState();
    const candles = makeCandles(500);
    await store.loadDataset(
      {
        id: 'csv_rewind_test',
        name: 'Rewind Test',
        symbol: 'NIFTY 50',
        source: 'csv',
        baseTimeframe: '1m',
        barCount: candles.length,
        startTime: candles[0].time,
        endTime: candles[candles.length - 1].time,
        tickSize: 0.05,
        pricePrecision: 2,
        currency: 'INR',
        lotSize: 75,
        exchange: 'CSV',
      },
      candles
    );

    // Start replay at bar 300, open a LONG trade
    useTradingStore.getState().startReplayAtIndex(300, false);
    const entryBar = candles[300];
    useTradingStore.getState().placeOrder({
      side: 'buy',
      type: 'market',
      quantity: 75,
      stopLoss: entryBar.close - 50,
      takeProfit: entryBar.close + 100,
    });
    expect(useTradingStore.getState().positions).toHaveLength(1);
    const entryBalance = useTradingStore.getState().account.balance;

    // Step forward 50 bars, then jump WAY back to bar 50 (before the trade was ever taken!)
    useTradingStore.getState().stepForward(50);
    useTradingStore.getState().startReplayAtIndex(50, false);

    const rewound = useTradingStore.getState();
    expect(rewound.positions).toHaveLength(0);
    expect(rewound.closedTrades).toHaveLength(0);
    expect(rewound.orders).toHaveLength(0);
    expect(rewound.account.balance).toBe(rewound.account.startingBalance);
    expect(rewound.account.equity).toBe(rewound.account.startingBalance);

    // Step backward past bar 300 using stepBackward repeatedly after resetting ledger
    useTradingStore.getState().startReplayAtIndex(300, false);
    useTradingStore.getState().placeOrder({
      side: 'buy',
      type: 'market',
      quantity: 75,
      stopLoss: entryBar.close - 50,
      takeProfit: entryBar.close + 100,
    });
    useTradingStore.getState().stepForward(1);
    // Exhaust any undo stack & jump to bar 299 via scrubber
    useTradingStore.getState().startReplayAtIndex(299, false);
    expect(useTradingStore.getState().positions).toHaveLength(0);
    expect(useTradingStore.getState().account.balance).toBe(useTradingStore.getState().account.startingBalance);
    expect(entryBalance).toBeLessThan(useTradingStore.getState().account.startingBalance);
  });

  it('rejects wrong-side SL/TP on entry AND when dragging lines, and closes whole lots only', async () => {
    const { useTradingStore } = await import('./../store/useTradingStore');
    const candles = makeCandles(200);
    await useTradingStore.getState().loadDataset(
      {
        id: 'csv_validation_test',
        name: 'Validation Test',
        symbol: 'NIFTY 50',
        source: 'csv',
        baseTimeframe: '1m',
        barCount: candles.length,
        startTime: candles[0].time,
        endTime: candles[candles.length - 1].time,
        tickSize: 0.05,
        pricePrecision: 2,
        currency: 'INR',
        lotSize: 75,
        exchange: 'CSV',
      },
      candles
    );
    useTradingStore.getState().startReplayAtIndex(100, false);
    const px = candles[100].close;

    // Invalid buy: TP below entry
    useTradingStore.getState().placeOrder({
      side: 'buy',
      type: 'market',
      quantity: 75,
      stopLoss: px - 20,
      takeProfit: px - 5,
    });
    expect(useTradingStore.getState().positions).toHaveLength(0);

    // Invalid quantity: 0 / NaN
    useTradingStore.getState().placeOrder({
      side: 'buy',
      type: 'market',
      quantity: NaN,
      stopLoss: null,
      takeProfit: null,
    });
    expect(useTradingStore.getState().positions).toHaveLength(0);

    // Valid 1-lot position -> partialClosePosition must NOT leave 38
    useTradingStore.getState().placeOrder({
      side: 'buy',
      type: 'market',
      quantity: 75,
      stopLoss: px - 30,
      takeProfit: px + 60,
    });
    const pos = useTradingStore.getState().positions[0];
    useTradingStore.getState().partialClosePosition(pos.id);
    expect(useTradingStore.getState().positions[0].quantity).toBe(75);

    // Dragging SL above entry on buy must be rejected
    useTradingStore.getState().updatePositionLevels(pos.id, px + 50, px + 100);
    expect(useTradingStore.getState().positions[0].stopLoss).toBe(px - 30);
  });

  it('passes 1,000 seeded random replay, trade, rewind, and jump actions with zero invariant violations', async () => {
    const { useTradingStore } = await import('./../store/useTradingStore');
    const candles = makeCandles(400);
    await useTradingStore.getState().loadDataset(
      {
        id: 'csv_stress_1000',
        name: 'Stress Test',
        symbol: 'NIFTY 50',
        source: 'csv',
        baseTimeframe: '1m',
        barCount: candles.length,
        startTime: candles[0].time,
        endTime: candles[candles.length - 1].time,
        tickSize: 0.05,
        pricePrecision: 2,
        currency: 'INR',
        lotSize: 75,
        exchange: 'CSV',
      },
      candles
    );
    useTradingStore.getState().startReplayAtIndex(50, false);

    const rng = makeRng(20261222);
    for (let step = 0; step < 1000; step++) {
      const s = useTradingStore.getState();
      const action = rng();
      const px = s.baseCandles[s.replay.cursorIndex].close;

      if (action < 0.35) {
        s.stepForward(1 + Math.floor(rng() * 5));
      } else if (action < 0.50) {
        s.stepBackward();
      } else if (action < 0.60) {
        const target = Math.floor(rng() * s.baseCandles.length);
        s.startReplayAtIndex(target, false);
      } else if (action < 0.75) {
        const side = rng() < 0.5 ? 'buy' : 'sell';
        const isMarket = rng() < 0.6;
        const lots = 1 + Math.floor(rng() * 2);
        const dir = side === 'buy' ? 1 : -1;
        const ref = isMarket ? px : px - dir * (5 + rng() * 15);
        s.placeOrder({
          side,
          type: isMarket ? 'market' : 'limit',
          quantity: lots * 75,
          limitPrice: ref,
          stopLoss: ref - dir * (15 + rng() * 20),
          takeProfit: ref + dir * (25 + rng() * 40),
        });
      } else if (action < 0.85 && s.positions.length > 0) {
        const pos = s.positions[0];
        if (rng() < 0.5) s.partialClosePosition(pos.id);
        else s.closePosition(pos.id);
      } else if (action < 0.92 && s.orders.some((o) => o.status === 'pending')) {
        const ord = s.orders.find((o) => o.status === 'pending')!;
        s.cancelOrder(ord.id);
      } else {
        s.fastForwardMinutes(5);
      }

      // Check strict invariants after EVERY SINGLE ACTION
      const after = useTradingStore.getState();
      const cursorTime = after.replay.cursorTime ?? Infinity;

      for (const p of after.positions) {
        expect(p.entryTime).toBeLessThanOrEqual(cursorTime);
        expect(p.quantity % 75).toBe(0);
      }
      for (const o of after.orders) {
        expect(o.createdAtTime).toBeLessThanOrEqual(cursorTime);
        if (o.filledAtTime !== undefined) expect(o.filledAtTime).toBeLessThanOrEqual(cursorTime);
      }
      for (const t of after.closedTrades) {
        expect(t.entryTime).toBeLessThanOrEqual(cursorTime);
        expect(t.exitTime).toBeLessThanOrEqual(cursorTime);
      }
      for (const pt of after.equityCurve) {
        expect(pt.time).toBeLessThanOrEqual(cursorTime);
      }

      // Equity === balance + sum(unrealizedPnL)
      const marked = markToMarket(after.account, after.positions, after.baseCandles[after.replay.cursorIndex].close);
      expect(after.account.equity).toBeCloseTo(after.account.balance + marked.account.unrealizedPnL, 4);
    }
  });

  it('NEVER wipes earlier drills from balance or Trade History when a new drill lands on an earlier year', async () => {
    const { useTradingStore } = await import('./../store/useTradingStore');
    const makeDay = (y: number, m: number, d: number, px: number): Candle[] => {
      const start = Math.floor(Date.UTC(y, m - 1, d, 3, 45) / 1000);
      return Array.from({ length: 120 }, (_, i) => ({
        time: start + i * 60,
        open: px + i * 0.5,
        high: px + i * 0.5 + 10,
        low: px + i * 0.5 - 5,
        close: px + i * 0.5 + 2,
        volume: 0,
      }));
    };
    const candles = [
      ...makeDay(2017, 3, 27, 10500),
      ...makeDay(2019, 1, 30, 10700),
      ...makeDay(2022, 1, 11, 18000),
    ];
    await useTradingStore.getState().loadDataset(
      {
        id: 'csv_multi_drill_years',
        name: 'Multi Year Test',
        symbol: 'NIFTY 50',
        source: 'csv',
        baseTimeframe: '1m',
        barCount: candles.length,
        startTime: candles[0].time,
        endTime: candles[candles.length - 1].time,
        tickSize: 0.05,
        pricePrecision: 2,
        currency: 'INR',
        lotSize: 75,
        exchange: 'CSV',
      },
      candles
    );

    // Simulate Drill #1 in 2022 (index ~260) — win a trade
    useTradingStore.getState().startReplayAtIndex(260, false);
    const p1 = candles[260].close;
    useTradingStore.getState().placeOrder({
      side: 'buy',
      type: 'market',
      quantity: 75,
      stopLoss: p1 - 50,
      takeProfit: p1 + 100,
    });
    useTradingStore.getState().stepForward(20);
    const pos1 = useTradingStore.getState().positions[0];
    useTradingStore.getState().closePosition(pos1.id);
    const balAfterDrill1 = useTradingStore.getState().account.balance;
    const trd1 = useTradingStore.getState().closedTrades[0];
    expect(useTradingStore.getState().closedTrades).toHaveLength(1);

    // Now simulate starting Drill #2 on an EARLIER year (2017, index 20) — like the user screenshot!
    // Must use a separate drill baseline (NOT rewind 2022's already-completed trade!)
    useTradingStore.setState({
      activeDrill: {
        id: 'drill_2017',
        number: 2,
        active: true,
        datasetId: 'csv_multi_drill_years',
        symbol: 'NIFTY 50',
        mode: 'intraday',
        blindMode: false,
        revealed: true,
        startTime: candles[20].time,
        startIndex: 20,
        dayKey: '2017-03-27',
        startBalance: balAfterDrill1,
        setupTag: null,
        note: '',
        entrySide: null,
        entryPrice: null,
        entryQty: 0,
        mfePoints: 0,
        maePoints: 0,
        tradeIds: [],
        debriefOpen: false,
        outcome: null,
        netPnL: 0,
        rMultiple: null,
        barsPlayed: 0,
      },
    });
    // Jump inside Drill #2 to 2017 (earlier than 2022!)
    useTradingStore.getState().startReplayAtIndex(20, false);

    // Drill #1's completed trade and balance MUST STILL BE 100% INTACT!
    expect(useTradingStore.getState().closedTrades.map((t) => t.id)).toEqual([trd1.id]);
    expect(useTradingStore.getState().account.balance).toBeCloseTo(balAfterDrill1, 4);

    // Take a trade inside Drill #2 at bar 20, step forward to bar 30, then rewind to bar 15
    const p2 = candles[20].close;
    useTradingStore.getState().placeOrder({
      side: 'buy',
      type: 'market',
      quantity: 75,
      stopLoss: p2 - 50,
      takeProfit: p2 + 100,
    });
    expect(useTradingStore.getState().positions).toHaveLength(1);
    useTradingStore.getState().stepForward(10);
    useTradingStore.getState().startReplayAtIndex(15, false);

    // Drill #2's trade must vanish on rewind to bar 15, WHILE Drill #1 (2022) stays untouched!
    expect(useTradingStore.getState().positions).toHaveLength(0);
    expect(useTradingStore.getState().closedTrades.map((t) => t.id)).toEqual([trd1.id]);
    expect(useTradingStore.getState().account.balance).toBeCloseTo(balAfterDrill1, 4);
  });
});
