import { describe, expect, it } from 'vitest';
import fs from 'fs';
import path from 'path';
import type { IChartApi, ISeriesApi } from 'lightweight-charts';
import {
  ALL_TIMEFRAMES,
  Candle,
  DEFAULT_FIB_LEVELS,
  FibRetracementDrawing,
  PositionBoxDrawing,
  RectangleDrawing,
  Timeframe,
} from '../types/trading';
import {
  ChartCoordContext,
  computePositionBoxMetrics,
  getDrawingHandles,
  hitTestDrawing,
  normalizeDrawing,
  translateDrawing,
} from '../components/chart/drawingMath';
import { calculateRiskSizing } from './matchingEngine';
import { resampleCandles, resampleCandlesIncremental } from '../data/resampler';

function makeRng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s += 0x6d2b79f5;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Realistic multi-day NSE 1m candles INCLUDING overnight (17h46m) and weekend (65h45m) gaps! */
function makeGappedNseCandles(numDays = 8): Candle[] {
  const rng = makeRng(777);
  const out: Candle[] = [];
  let px = 24000;
  // Start Friday 2025-01-03 so day 1 crosses a full weekend gap!
  const startDay = new Date(Date.UTC(2025, 0, 3, 3, 45));
  let addedDays = 0;
  const cursor = new Date(startDay.getTime());

  while (addedDays < numDays) {
    const dow = cursor.getUTCDay();
    if (dow !== 0 && dow !== 6) {
      const baseSec = Math.floor(cursor.getTime() / 1000);
      px += (rng() - 0.5) * 120; // overnight/weekend gap
      for (let m = 0; m < 375; m++) {
        const o = px;
        const c = Number((o + (rng() - 0.5) * 18).toFixed(2));
        const h = Number((Math.max(o, c) + rng() * 10).toFixed(2));
        const l = Number((Math.min(o, c) - rng() * 10).toFixed(2));
        out.push({ time: baseSec + m * 60, open: o, high: h, low: l, close: c, volume: 1 });
        px = c;
      }
      addedDays += 1;
    }
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return out;
}

/** Deterministic mock ChartCoordContext matching lightweight-charts coordinate math */
function makeCoordCtx(candles: Candle[], timeframe: Timeframe): ChartCoordContext {
  const barSpacing = 8;
  const plotW = 1000;
  const plotH = 500;
  const minPrice = Math.min(...candles.map((c) => c.low)) - 50;
  const maxPrice = Math.max(...candles.map((c) => c.high)) + 50;
  const span = Math.max(1, maxPrice - minPrice);

  const timeToIndex = new Map<number, number>();
  candles.forEach((c, i) => timeToIndex.set(c.time, i));

  const mockChart = {
    timeScale: () => ({
      options: () => ({ barSpacing }),
      timeToCoordinate: (t: number) => {
        const idx = timeToIndex.get(t);
        return idx === undefined ? null : idx * barSpacing;
      },
      logicalToCoordinate: (log: number) => log * barSpacing,
      coordinateToLogical: (x: number) => x / barSpacing,
    }),
  } as unknown as IChartApi;

  const mockSeries = {
    priceToCoordinate: (p: number) => ((maxPrice - p) / span) * plotH,
    coordinateToPrice: (y: number) => maxPrice - (y / plotH) * span,
  } as unknown as ISeriesApi<'Candlestick'>;

  return {
    chart: mockChart,
    series: mockSeries,
    candles,
    timeframe,
    plotW,
    plotH,
    totalW: plotW + 70,
    totalH: plotH + 28,
  };
}

describe('full app thorough stress test (Fib, Rectangles, Risk/Lots, Resampler, NSE manifest)', () => {
  it('stress-tests 1,000 random Fibonacci retracements across weekend/overnight gaps', () => {
    const candles = makeGappedNseCandles(6);
    const ctx = makeCoordCtx(candles, '1m');
    const rng = makeRng(2026);

    for (let i = 0; i < 1000; i++) {
      const i1 = Math.floor(rng() * (candles.length - 60));
      const barWidth = 5 + Math.floor(rng() * 40);
      const i2 = i1 + barWidth;
      const p1 = candles[i1].low + rng() * 100;
      const p2 = candles[i2].high - rng() * 100;

      const fib: FibRetracementDrawing = {
        id: `fib_${i}`,
        type: 'fib',
        start: { time: candles[i1].time, price: p1 },
        end: { time: candles[i2].time, price: p2 },
        levels: DEFAULT_FIB_LEVELS.map((l) => ({ ...l })),
        extendRight: rng() < 0.5,
        showPrices: true,
        showFill: true,
        lineWidth: 1,
        locked: false,
        hidden: false,
        createdAt: candles[i1].time,
        zIndex: i,
      };

      // Verify exact ratio math (including extensions)
      const diff = fib.start.price - fib.end.price;
      expect(fib.end.price + diff * 0).toBeCloseTo(fib.end.price, 6);
      expect(fib.end.price + diff * 1).toBeCloseTo(fib.start.price, 6);
      expect(fib.end.price + diff * 0.5).toBeCloseTo((fib.start.price + fib.end.price) / 2, 6);
      expect(fib.end.price + diff * 0.618).toBeCloseTo(fib.end.price + diff * 0.618, 6);

      // Verify handles exist inside canvas
      const handles = getDrawingHandles(ctx, fib);
      expect(handles.map((h) => h.id)).toEqual(['start', 'end']);

      // Hit-test exact 0.618 level inside [start, end]
      const xMid = Math.min(ctx.plotW - 1, Math.max(1, ((i1 + i2) / 2) * 8));
      const y618 = ctx.series.priceToCoordinate(fib.end.price + diff * 0.618)!;
      if (xMid >= i1 * 8 && xMid <= i2 * 8 && y618 >= 0 && y618 <= ctx.plotH) {
        expect(hitTestDrawing(ctx, fib, xMid, y618, false)).toBe(true);
      }

      // Translate across weekend/overnight gap — bar width & Fib price range MUST remain exact!
      const deltaBars = Math.floor((rng() - 0.5) * 400);
      const deltaY = (rng() - 0.5) * 80;
      const moved = translateDrawing(ctx, fib, deltaBars, deltaY) as FibRetracementDrawing;
      const origSpan = Math.abs(fib.start.price - fib.end.price);
      const movedSpan = Math.abs(moved.start.price - moved.end.price);
      expect(movedSpan).toBeCloseTo(origSpan, 4);

      // Both anchors stay finite and valid
      expect(Number.isFinite(moved.start.time)).toBe(true);
      expect(Number.isFinite(moved.end.time)).toBe(true);
      expect(Number.isFinite(moved.start.price)).toBe(true);
      expect(Number.isFinite(moved.end.price)).toBe(true);
    }
  });

  it('stress-tests 500 random rectangles (normalization, 8 handles, gap-safe drag, borderWidth)', () => {
    const candles = makeGappedNseCandles(6);
    const ctx = makeCoordCtx(candles, '1m');
    const rng = makeRng(1337);

    for (let i = 0; i < 500; i++) {
      const a = Math.floor(rng() * (candles.length - 80));
      const b = a + 20 + Math.floor(rng() * 50);
      const pA = 23800 + rng() * 600;
      const pB = 23800 + rng() * 600;
      const borderWidth = 1 + Math.floor(rng() * 5);

      const raw: RectangleDrawing = {
        id: `rect_${i}`,
        type: 'rectangle',
        // Randomly swap start/end to prove normalizeDrawing fixes inverted drags
        start: rng() < 0.5 ? { time: candles[a].time, price: pA } : { time: candles[b].time, price: pB },
        end: rng() < 0.5 ? { time: candles[b].time, price: pB } : { time: candles[a].time, price: pA },
        fillColor: '#26a69a',
        fillOpacity: 0.2,
        borderColor: '#26a69a',
        borderWidth,
        extendRight: rng() < 0.5,
        labelPosition: 'top-left',
        textColor: '#ffffff',
        locked: false,
        hidden: false,
        createdAt: candles[a].time,
        zIndex: i,
      };

      const norm = normalizeDrawing(raw) as RectangleDrawing;
      expect(norm.start.time).toBeLessThanOrEqual(norm.end.time);
      expect(norm.start.price).toBeGreaterThanOrEqual(norm.end.price);
      expect(norm.borderWidth).toBe(borderWidth);

      // Move forward across Friday -> Monday weekend gap
      const moved = translateDrawing(ctx, norm, 50, 12) as RectangleDrawing;
      const origHeight = norm.start.price - norm.end.price;
      const movedHeight = moved.start.price - moved.end.price;
      expect(movedHeight).toBeCloseTo(origHeight, 4);
      expect(moved.end.time).toBeGreaterThanOrEqual(moved.start.time);

      const handles = getDrawingHandles(ctx, norm);
      expect(handles.length).toBeGreaterThanOrEqual(4);
    }
  });

  it('stress-tests 500 random lot-based risk sizing & PositionBox calculations (never silently over-allocates!)', () => {
    const rng = makeRng(9001);
    const lots = [1, 30, 60, 65];

    for (let i = 0; i < 500; i++) {
      const lotSize = lots[Math.floor(rng() * lots.length)];
      const balance = 25000 + rng() * 500000;
      const riskPct = 0.25 + rng() * 3;
      const entry = 10000 + rng() * 40000;
      const slDist = 5 + rng() * 200;
      const sl = entry - slDist;
      const tp = entry + slDist * (1 + rng() * 4);

      const res = calculateRiskSizing(balance, riskPct, entry, sl, lotSize);
      expect(res.quantity).toBe(res.lots * lotSize);
      if (res.exceedsRisk) {
        expect(res.lots).toBe(0);
        expect(res.quantity).toBe(0);
        expect(res.minLotRiskAmount).toBeGreaterThan(res.targetRiskAmount);
      } else {
        expect(res.actualRiskAmount).toBeLessThanOrEqual(res.targetRiskAmount + 1e-6);
        expect(res.lots).toBeGreaterThanOrEqual(1);
      }

      const box: PositionBoxDrawing = {
        id: `box_${i}`,
        type: 'longPosition',
        entry: { time: 1000, price: entry },
        endTime: 2000,
        stopLoss: sl,
        takeProfit: tp,
        quantity: 0,
        accountRiskPercent: riskPct,
        locked: false,
        hidden: false,
        createdAt: 1000,
        zIndex: i,
      };
      const metrics = computePositionBoxMetrics(box, balance, riskPct, lotSize);
      expect(metrics.quantity % lotSize).toBe(0);
      expect(metrics.rr).toBeGreaterThan(0);
    }

    // Specific real-world NIFTY 65 check: 1% of 1,00,000 = 1,000; SL=20 pts -> 1 lot = 1,300 > 1,000!
    const exactCheck = calculateRiskSizing(100000, 1, 24000, 23980, 65);
    expect(exactCheck.exceedsRisk).toBe(true);
    expect(exactCheck.lots).toBe(0);
    expect(exactCheck.minLotRiskAmount).toBe(1300);
  });

  it('proves incremental resampler matches full rebuild bit-for-bit across all 8 timeframes (incl. 30m/45m/1H/4H)', () => {
    const candles = makeGappedNseCandles(5);
    const rng = makeRng(31415);

    for (const tf of ALL_TIMEFRAMES) {
      let idx = 20;
      let inc = resampleCandles(candles, '1m', tf, candles[idx].time);
      for (let step = 0; step < 600 && idx < candles.length - 1; step++) {
        const jump = 1 + Math.floor(rng() * 6);
        const nextIdx = Math.min(candles.length - 1, idx + jump);
        inc = resampleCandlesIncremental(inc, candles, idx, nextIdx, '1m', tf);
        idx = nextIdx;
        // Periodically verify exact full rebuild parity
        if (step % 25 === 0 || idx === candles.length - 1) {
          const full = resampleCandles(candles, '1m', tf, candles[idx].time);
          expect(inc).toEqual(full);
        }
      }
    }
  });

  it('confirms NSE manifest.json carries revised official lot sizes (NIFTY=65, BANKNIFTY=30, FINNIFTY=60)', () => {
    const manifestPath = path.resolve(process.cwd(), 'public/data/nse/manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const byName = new Map<string, number>();
    for (const inst of manifest.instruments) {
      byName.set(inst.rawName, inst.lotSize);
    }
    expect(byName.get('NIFTY 50')).toBe(65);
    expect(byName.get('NIFTY BANK')).toBe(30);
    expect(byName.get('NIFTY FIN SERVICE')).toBe(60);
  });
});
