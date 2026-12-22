import {
  Candle,
  DrillMode,
  DrillOutcome,
  DrillRecord,
  DrillSetupBreakdown,
  DrillStats,
  OrderSide,
} from '../types/trading';
import { NseYearChunkMeta } from '../data/nseArchive';

const IST_OFFSET_SEC = 19800; // +05:30

/** Returns YYYY-MM-DD in IST for a Unix UTC timestamp. */
export function getIstDayKey(unixSec: number): string {
  const d = new Date((unixSec + IST_OFFSET_SEC) * 1000);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** Returns minutes since midnight IST (0..1439). */
export function getIstMinutesOfDay(unixSec: number): number {
  const d = new Date((unixSec + IST_OFFSET_SEC) * 1000);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
}

/**
 * Formats a timestamp safely for Blind Mode (hiding date/year, keeping only time-of-day
 * relative to the session so the trader can still judge intraday timing like morning/close).
 */
export function formatBlindTimestamp(unixSec: number, startTimeSec: number): string {
  const startDay = getIstDayKey(startTimeSec);
  const curDay = getIstDayKey(unixSec);
  const d = new Date((unixSec + IST_OFFSET_SEC) * 1000);
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  if (curDay === startDay) return `Day D • ${hh}:${mm}`;
  const dayDiff = Math.round(
    (Date.parse(`${curDay}T00:00:00Z`) - Date.parse(`${startDay}T00:00:00Z`)) / 86400000
  );
  const sign = dayDiff >= 0 ? `+${dayDiff}` : String(dayDiff);
  return `D${sign} • ${hh}:${mm}`;
}

/**
 * Weighted random selection of an NSE archive year proportional to its bar count
 * so every trading session across 2015–2026 has equal probability.
 */
export function pickWeightedYear(
  years: NseYearChunkMeta[],
  rng: () => number = Math.random
): number {
  if (years.length === 0) throw new Error('No archive years available');
  const total = years.reduce((sum, y) => sum + Math.max(1, y.bars), 0);
  let target = rng() * total;
  for (const y of years) {
    target -= Math.max(1, y.bars);
    if (target <= 0) return y.year;
  }
  return years[years.length - 1].year;
}

/**
 * Pick a randomized, fair replay start index inside `candles`:
 * - Leaves prior context (`minPriorBars`) so zones/structure are visible
 * - Leaves future runway (`minFutureBars`) so a trade can play out
 * - Filters by DrillMode (`intraday` 09:45–14:15 IST, `open` 09:15–09:45 IST, `any`)
 * - Avoids `recentDayKeys` whenever alternative days exist
 * - Optionally restricts candidates to `targetYear` (UTC/IST year)
 */
export function pickRandomDrillIndex(
  candles: Candle[],
  options: {
    mode: DrillMode;
    recentDayKeys?: Set<string>;
    targetYear?: number;
    minPriorBars?: number;
    minFutureBars?: number;
    rng?: () => number;
  }
): number {
  const n = candles.length;
  if (n === 0) return -1;
  const rng = options.rng ?? Math.random;
  const minPrior = Math.min(options.minPriorBars ?? 150, Math.max(0, Math.floor(n * 0.15)));
  const minFuture = Math.min(options.minFutureBars ?? 60, Math.max(0, Math.floor(n * 0.15)));
  const lo = Math.max(0, minPrior);
  const hi = Math.max(lo, n - 1 - minFuture);

  const recent = options.recentDayKeys ?? new Set<string>();
  const matchesMode = (unixSec: number): boolean => {
    if (options.mode === 'any') return true;
    const mins = getIstMinutesOfDay(unixSec);
    if (options.mode === 'open') return mins >= 9 * 60 + 15 && mins <= 9 * 60 + 45;
    // intraday: 09:45 to 14:15 IST
    return mins >= 9 * 60 + 45 && mins <= 14 * 60 + 15;
  };
  const matchesYear = (unixSec: number): boolean => {
    if (options.targetYear === undefined) return true;
    const yr = new Date((unixSec + IST_OFFSET_SEC) * 1000).getUTCFullYear();
    return yr === options.targetYear;
  };

  // Pass 1: strict (mode + year + not recently seen)
  const strictCandidates: number[] = [];
  // Pass 2: mode + year (allow repeats if user exhausted pool)
  const modeCandidates: number[] = [];
  // Pass 3: year only
  const yearCandidates: number[] = [];

  for (let i = lo; i <= hi; i++) {
    const t = candles[i].time;
    if (!matchesYear(t)) continue;
    yearCandidates.push(i);
    if (!matchesMode(t)) continue;
    modeCandidates.push(i);
    if (!recent.has(getIstDayKey(t))) {
      strictCandidates.push(i);
    }
  }

  const pool =
    strictCandidates.length > 0
      ? strictCandidates
      : modeCandidates.length > 0
        ? modeCandidates
        : yearCandidates;

  if (pool.length === 0) {
    return lo + Math.floor(rng() * Math.max(1, hi - lo + 1));
  }
  return pool[Math.floor(rng() * pool.length)];
}

/**
 * Update Maximum Favorable Excursion (MFE) and Maximum Adverse Excursion (MAE)
 * in price points for an open drill position on a revealed candle.
 */
export function updateMfeMae(
  side: OrderSide,
  entryPrice: number,
  bar: Candle,
  prevMfe: number,
  prevMae: number
): { mfePoints: number; maePoints: number } {
  const fav = side === 'buy' ? bar.high - entryPrice : entryPrice - bar.low;
  const adv = side === 'buy' ? entryPrice - bar.low : bar.high - entryPrice;
  return {
    mfePoints: Math.max(prevMfe, Math.max(0, fav)),
    maePoints: Math.max(prevMae, Math.max(0, adv)),
  };
}

export function classifyDrillOutcome(netPnL: number, traded: boolean): DrillOutcome {
  if (!traded) return 'skipped';
  if (netPnL > 0.01) return 'win';
  if (netPnL < -0.01) return 'loss';
  return 'breakeven';
}

/**
 * Find the first bar index strictly after `fromIndex` whose [low, high] overlaps
 * the target price zone [zoneLow, zoneHigh] (pass zoneLow === zoneHigh for a level).
 * Returns -1 if price never touches the zone in the remaining candles.
 */
export function findNextZoneTouchIndex(
  candles: Candle[],
  fromIndex: number,
  zoneLow: number,
  zoneHigh: number
): number {
  const lo = Math.min(zoneLow, zoneHigh);
  const hi = Math.max(zoneLow, zoneHigh);
  for (let i = Math.max(0, fromIndex + 1); i < candles.length; i++) {
    const b = candles[i];
    if (b.high >= lo && b.low <= hi) {
      return i;
    }
  }
  return -1;
}

/**
 * Find the first bar index strictly after `fromIndex` that falls on a later IST trading day
 * (e.g., jumping straight to the next session's 09:15 IST open).
 */
export function findNextSessionOpenIndex(candles: Candle[], fromIndex: number): number {
  if (fromIndex < 0 || fromIndex >= candles.length - 1) return -1;
  const curDay = getIstDayKey(candles[fromIndex].time);
  for (let i = fromIndex + 1; i < candles.length; i++) {
    if (getIstDayKey(candles[i].time) !== curDay) {
      return i;
    }
  }
  return -1;
}

export function computeDrillStats(history: DrillRecord[]): DrillStats {
  const traded = history.filter((r) => r.outcome !== 'skipped');
  const wins = traded.filter((r) => r.outcome === 'win').length;
  const losses = traded.filter((r) => r.outcome === 'loss').length;
  const breakeven = traded.filter((r) => r.outcome === 'breakeven').length;
  const skippedCount = history.length - traded.length;
  const totalNetPnL = traded.reduce((sum, r) => sum + r.netPnL, 0);

  const rVals = traded
    .map((r) => r.rMultiple)
    .filter((v): v is number => v !== null && Number.isFinite(v));
  const avgR = rVals.length > 0 ? rVals.reduce((a, b) => a + b, 0) / rVals.length : null;
  const expectancyR = avgR;

  const avgMfePoints =
    traded.length > 0 ? traded.reduce((sum, r) => sum + r.mfePoints, 0) / traded.length : null;
  const avgMaePoints =
    traded.length > 0 ? traded.reduce((sum, r) => sum + r.maePoints, 0) / traded.length : null;

  const map = new Map<string, { count: number; wins: number; netPnL: number; rSum: number; rCount: number }>();
  for (const r of traded) {
    const tag = r.setupTag ?? 'Untagged';
    const cur = map.get(tag) ?? { count: 0, wins: 0, netPnL: 0, rSum: 0, rCount: 0 };
    cur.count += 1;
    if (r.outcome === 'win') cur.wins += 1;
    cur.netPnL += r.netPnL;
    if (r.rMultiple !== null && Number.isFinite(r.rMultiple)) {
      cur.rSum += r.rMultiple;
      cur.rCount += 1;
    }
    map.set(tag, cur);
  }

  const bySetup: DrillSetupBreakdown[] = Array.from(map.entries())
    .map(([tag, s]) => ({
      tag,
      count: s.count,
      wins: s.wins,
      winRate: s.count > 0 ? (s.wins / s.count) * 100 : 0,
      netPnL: s.netPnL,
      avgR: s.rCount > 0 ? s.rSum / s.rCount : null,
    }))
    .sort((a, b) => b.netPnL - a.netPnL);

  const bestSetup = bySetup.length > 0 ? bySetup[0] : null;

  return {
    totalDrills: history.length,
    tradedCount: traded.length,
    skippedCount,
    wins,
    losses,
    breakeven,
    winRate: traded.length > 0 ? (wins / traded.length) * 100 : 0,
    totalNetPnL,
    avgR,
    expectancyR,
    avgMfePoints,
    avgMaePoints,
    bestSetup,
    bySetup,
  };
}
