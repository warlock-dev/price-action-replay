import { describe, expect, it } from 'vitest';
import {
  classifyDrillOutcome,
  computeDrillStats,
  findNextSessionOpenIndex,
  findNextZoneTouchIndex,
  formatBlindTimestamp,
  getIstDayKey,
  getIstMinutesOfDay,
  pickRandomDrillIndex,
  pickWeightedYear,
  updateMfeMae,
} from './drillEngine';
import type { Candle, DrillRecord } from '../types/trading';

function makeSessionCandles(days: Array<{ y: number; m: number; d: number }>): Candle[] {
  const out: Candle[] = [];
  for (const { y, m, d } of days) {
    // 09:15 IST = 03:45 UTC
    const startSec = Math.floor(Date.UTC(y, m - 1, d, 3, 45) / 1000);
    for (let i = 0; i < 375; i++) {
      out.push({
        time: startSec + i * 60,
        open: 24000,
        high: 24010,
        low: 23990,
        close: 24005,
        volume: 0,
      });
    }
  }
  return out;
}

describe('drillEngine', () => {
  it('picks intraday bars strictly inside 09:45–14:15 IST and avoids recent days', () => {
    const candles = makeSessionCandles([
      { y: 2025, m: 1, d: 2 },
      { y: 2025, m: 1, d: 3 },
      { y: 2025, m: 1, d: 6 },
    ]);
    const recent = new Set(['2025-01-02', '2025-01-03']);
    const idx = pickRandomDrillIndex(candles, {
      mode: 'intraday',
      recentDayKeys: recent,
      minPriorBars: 100,
      minFutureBars: 60,
      rng: () => 0.5,
    });
    expect(getIstDayKey(candles[idx].time)).toBe('2025-01-06');
    const mins = getIstMinutesOfDay(candles[idx].time);
    expect(mins).toBeGreaterThanOrEqual(9 * 60 + 45);
    expect(mins).toBeLessThanOrEqual(14 * 60 + 15);
  });

  it('picks open-session bars strictly inside 09:15–09:45 IST', () => {
    const candles = makeSessionCandles([
      { y: 2025, m: 2, d: 3 },
      { y: 2025, m: 2, d: 4 },
    ]);
    const idx = pickRandomDrillIndex(candles, {
      mode: 'open',
      minPriorBars: 100,
      minFutureBars: 60,
      rng: () => 0.2,
    });
    const mins = getIstMinutesOfDay(candles[idx].time);
    expect(mins).toBeGreaterThanOrEqual(9 * 60 + 15);
    expect(mins).toBeLessThanOrEqual(9 * 60 + 45);
  });

  it('weights archive years proportionally to bar count', () => {
    const years = [
      { year: 2024, bars: 900, bytes: 1, startTime: 0, endTime: 1 },
      { year: 2026, bars: 100, bytes: 1, startTime: 2, endTime: 3 },
    ];
    expect(pickWeightedYear(years, () => 0.5)).toBe(2024);
    expect(pickWeightedYear(years, () => 0.95)).toBe(2026);
  });

  it('masks real date/year in blind timestamps while keeping IST time-of-day', () => {
    const start = Math.floor(Date.UTC(2020, 2, 23, 4, 30) / 1000); // 10:00 IST
    const later = start + 90 * 60; // 11:30 IST
    const nextDay = start + 86400; // next day 10:00 IST
    expect(formatBlindTimestamp(later, start)).toBe('Day D • 11:30');
    expect(formatBlindTimestamp(nextDay, start)).toBe('D+1 • 10:00');
  });

  it('tracks MFE and MAE accurately for both long and short positions', () => {
    const bar: Candle = { time: 0, open: 100, high: 125, low: 88, close: 110, volume: 0 };
    expect(updateMfeMae('buy', 100, bar, 0, 0)).toEqual({ mfePoints: 25, maePoints: 12 });
    expect(updateMfeMae('sell', 100, bar, 5, 3)).toEqual({ mfePoints: 12, maePoints: 25 });
  });

  it('computes drill scoreboard metrics and setup breakdown accurately', () => {
    const base: Omit<DrillRecord, 'id' | 'outcome' | 'netPnL' | 'rMultiple' | 'setupTag'> = {
      number: 1,
      datasetId: 'nse_nifty_50_1m_v1',
      symbol: 'NIFTY 50',
      mode: 'intraday',
      dayKey: '2024-05-10',
      startTime: 0,
      endTime: 3600,
      side: 'buy',
      entryPrice: 22000,
      quantity: 75,
      mfePoints: 40,
      maePoints: 10,
      barsPlayed: 20,
      blindUsed: false,
      drawings: [],
      completedAt: 1,
    };
    const history: DrillRecord[] = [
      { ...base, id: 'd1', outcome: 'win', netPnL: 3000, rMultiple: 2, setupTag: 'Liquidity Sweep' },
      { ...base, id: 'd2', outcome: 'loss', netPnL: -1500, rMultiple: -1, setupTag: 'Breakout' },
      { ...base, id: 'd3', outcome: 'skipped', netPnL: 0, rMultiple: null, setupTag: 'Range / Chop' },
    ];
    const stats = computeDrillStats(history);
    expect(stats.totalDrills).toBe(3);
    expect(stats.tradedCount).toBe(2);
    expect(stats.skippedCount).toBe(1);
    expect(stats.winRate).toBe(50);
    expect(stats.totalNetPnL).toBe(1500);
    expect(stats.avgR).toBe(0.5);
    expect(stats.bestSetup?.tag).toBe('Liquidity Sweep');
    expect(classifyDrillOutcome(0, false)).toBe('skipped');
    expect(classifyDrillOutcome(100, true)).toBe('win');
  });

  it('finds the exact future bar touching a zone or single price level', () => {
    const bars: Candle[] = [
      { time: 0, open: 100, high: 105, low: 98, close: 102, volume: 0 },
      { time: 60, open: 102, high: 108, low: 101, close: 107, volume: 0 },
      { time: 120, open: 107, high: 112, low: 106, close: 111, volume: 0 },
      { time: 180, open: 111, high: 114, low: 94, close: 95, volume: 0 },
    ];
    // Demand zone [90, 95] touched first on bar 3
    expect(findNextZoneTouchIndex(bars, 0, 90, 95)).toBe(3);
    // Single resistance level 110 touched first on bar 2
    expect(findNextZoneTouchIndex(bars, 0, 110, 110)).toBe(2);
    // Unreached zone returns -1
    expect(findNextZoneTouchIndex(bars, 0, 80, 85)).toBe(-1);
  });

  it('finds the first bar of the next IST trading session', () => {
    const candles = makeSessionCandles([
      { y: 2025, m: 3, d: 3 },
      { y: 2025, m: 3, d: 4 },
    ]);
    expect(findNextSessionOpenIndex(candles, 120)).toBe(375);
    expect(findNextSessionOpenIndex(candles, 375)).toBe(-1);
  });
});
