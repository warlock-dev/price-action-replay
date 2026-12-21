import { IChartApi, ISeriesApi, Logical, Time } from 'lightweight-charts';
import {
  AnchorPoint,
  Candle,
  DrawingObject,
  PositionBoxDrawing,
  TIMEFRAME_SECONDS,
  Timeframe,
} from '../../types/trading';
import { findLastIndexAtOrBefore, findNearestCandleIndex } from '../../data/resampler';
import { calculateRiskQuantity } from '../../engine/matchingEngine';

export interface ChartCoordContext {
  chart: IChartApi;
  series: ISeriesApi<'Candlestick'>;
  candles: Candle[];
  timeframe: Timeframe;
  width: number;
  height: number;
}

export interface HandleDescriptor {
  id: string;
  x: number;
  y: number;
  cursor: string;
}

/**
 * Pixel-accurate mapping from Unix timestamp (seconds UTC) to canvas X coordinate.
 * Works seamlessly when:
 * - timestamp matches an exact candle
 * - timestamp sits between two candles after switching timeframes
 * - timestamp lies before the first candle or projects into future candles
 */
export function timeToX(ctx: ChartCoordContext, time: number): number | null {
  const { chart, candles, timeframe } = ctx;
  const ts = chart.timeScale();

  if (candles.length === 0) return null;

  // Exact match fast path
  const direct = ts.timeToCoordinate(time as Time);
  if (direct !== null && Number.isFinite(direct)) return direct;

  const first = candles[0];
  const last = candles[candles.length - 1];
  const tfSec = TIMEFRAME_SECONDS[timeframe];

  // Before first visible candle: extrapolate left from logical 0
  if (time < first.time) {
    const x0 = ts.logicalToCoordinate(0 as Logical);
    if (x0 === null) return null;
    const barSpacing = ts.options().barSpacing || 8;
    const barsBefore = (first.time - time) / tfSec;
    return x0 - barsBefore * barSpacing;
  }

  // After last visible candle: extrapolate right from logical N-1
  if (time > last.time) {
    const xLast = ts.logicalToCoordinate((candles.length - 1) as Logical);
    if (xLast === null) return null;
    const barSpacing = ts.options().barSpacing || 8;
    const barsAfter = (time - last.time) / tfSec;
    return xLast + barsAfter * barSpacing;
  }

  // Inside range but between bars (e.g., timeframe resampled up or weekend gap)
  const idx = findLastIndexAtOrBefore(candles, time);
  if (idx < 0) return null;
  if (idx >= candles.length - 1) {
    const xLast = ts.logicalToCoordinate((candles.length - 1) as Logical);
    return xLast ?? null;
  }

  const c0 = candles[idx];
  const c1 = candles[idx + 1];
  const span = Math.max(1, c1.time - c0.time);
  const frac = (time - c0.time) / span;
  const logical = (idx + frac) as Logical;
  const coord = ts.logicalToCoordinate(logical);
  return coord !== null && Number.isFinite(coord) ? coord : null;
}

/**
 * Pixel-accurate mapping from canvas X coordinate to Unix timestamp (seconds UTC).
 * Supports projecting timestamps into future empty space on the right.
 */
export function xToTime(ctx: ChartCoordContext, x: number): number | null {
  const { chart, candles, timeframe } = ctx;
  const ts = chart.timeScale();
  if (candles.length === 0) return null;

  const direct = ts.coordinateToTime(x);
  if (typeof direct === 'number' && Number.isFinite(direct)) return direct;

  const logical = ts.coordinateToLogical(x);
  const tfSec = TIMEFRAME_SECONDS[timeframe];

  if (logical === null || !Number.isFinite(logical)) {
    const lastIdx = candles.length - 1;
    const xLast = ts.logicalToCoordinate(lastIdx as Logical);
    const barSpacing = ts.options().barSpacing || 8;
    if (xLast === null) return candles[lastIdx].time;
    const deltaBars = Math.round((x - xLast) / barSpacing);
    return candles[lastIdx].time + deltaBars * tfSec;
  }

  const rounded = Math.round(logical);
  if (rounded >= 0 && rounded < candles.length) {
    return candles[rounded].time;
  }
  if (rounded < 0) {
    return candles[0].time + rounded * tfSec;
  }
  const extra = rounded - (candles.length - 1);
  return candles[candles.length - 1].time + extra * tfSec;
}

export function priceToY(ctx: ChartCoordContext, price: number): number | null {
  const y = ctx.series.priceToCoordinate(price);
  return y !== null && Number.isFinite(y) ? y : null;
}

export function yToPrice(ctx: ChartCoordContext, y: number): number | null {
  const p = ctx.series.coordinateToPrice(y);
  return p !== null && Number.isFinite(p) ? p : null;
}

export interface SnapResult {
  anchor: AnchorPoint;
  snapped: boolean;
  label?: string;
}

/**
 * Magnet Mode: snap anchor point to nearest OHLC wick or body of the nearest candle.
 */
export function snapAnchorToOhlc(
  ctx: ChartCoordContext,
  x: number,
  y: number,
  enabled: boolean,
  thresholdPx = 28
): SnapResult | null {
  const rawTime = xToTime(ctx, x);
  const rawPrice = yToPrice(ctx, y);
  if (rawTime === null || rawPrice === null) return null;

  if (!enabled || ctx.candles.length === 0) {
    return { anchor: { time: rawTime, price: rawPrice }, snapped: false };
  }

  const idx = findNearestCandleIndex(ctx.candles, rawTime);
  if (idx < 0) return { anchor: { time: rawTime, price: rawPrice }, snapped: false };

  const candle = ctx.candles[idx];
  const candleX = timeToX(ctx, candle.time);
  if (candleX === null || Math.abs(candleX - x) > 48) {
    return { anchor: { time: rawTime, price: rawPrice }, snapped: false };
  }

  const candidates: Array<{ price: number; label: string }> = [
    { price: candle.high, label: 'H' },
    { price: candle.low, label: 'L' },
    { price: candle.open, label: 'O' },
    { price: candle.close, label: 'C' },
  ];

  let best: { price: number; label: string; dist: number } | null = null;
  for (const c of candidates) {
    const cy = priceToY(ctx, c.price);
    if (cy === null) continue;
    const dist = Math.abs(cy - y);
    if (dist <= thresholdPx && (!best || dist < best.dist)) {
      best = { price: c.price, label: c.label, dist };
    }
  }

  if (best) {
    return {
      anchor: { time: candle.time, price: best.price },
      snapped: true,
      label: best.label,
    };
  }

  return { anchor: { time: rawTime, price: rawPrice }, snapped: false };
}

/**
 * Returns draggable anchor handles in pixel coordinates for a drawing.
 */
export function getDrawingHandles(ctx: ChartCoordContext, d: DrawingObject): HandleDescriptor[] {
  switch (d.type) {
    case 'hline': {
      const y = priceToY(ctx, d.price);
      if (y === null) return [];
      return [{ id: 'price', x: ctx.width * 0.5, y, cursor: 'ns-resize' }];
    }
    case 'hray': {
      const x = timeToX(ctx, d.anchor.time);
      const y = priceToY(ctx, d.anchor.price);
      if (x === null || y === null) return [];
      return [{ id: 'anchor', x, y, cursor: 'move' }];
    }
    case 'trendline':
    case 'fib': {
      const x1 = timeToX(ctx, d.start.time);
      const y1 = priceToY(ctx, d.start.price);
      const x2 = timeToX(ctx, d.end.time);
      const y2 = priceToY(ctx, d.end.price);
      const out: HandleDescriptor[] = [];
      if (x1 !== null && y1 !== null) out.push({ id: 'start', x: x1, y: y1, cursor: 'move' });
      if (x2 !== null && y2 !== null) out.push({ id: 'end', x: x2, y: y2, cursor: 'move' });
      return out;
    }
    case 'rectangle': {
      const x1 = timeToX(ctx, d.start.time);
      const y1 = priceToY(ctx, d.start.price);
      const x2 = timeToX(ctx, d.end.time);
      const y2 = priceToY(ctx, d.end.price);
      if (x1 === null || y1 === null || x2 === null || y2 === null) return [];
      return [
        { id: 'nw', x: Math.min(x1, x2), y: Math.min(y1, y2), cursor: 'nwse-resize' },
        { id: 'ne', x: Math.max(x1, x2), y: Math.min(y1, y2), cursor: 'nesw-resize' },
        { id: 'sw', x: Math.min(x1, x2), y: Math.max(y1, y2), cursor: 'nesw-resize' },
        { id: 'se', x: Math.max(x1, x2), y: Math.max(y1, y2), cursor: 'nwse-resize' },
      ];
    }
    case 'longPosition':
    case 'shortPosition': {
      const x1 = timeToX(ctx, d.entry.time);
      const x2 = timeToX(ctx, d.endTime);
      const yE = priceToY(ctx, d.entry.price);
      const ySL = priceToY(ctx, d.stopLoss);
      const yTP = priceToY(ctx, d.takeProfit);
      if (x1 === null || x2 === null || yE === null || ySL === null || yTP === null) return [];
      const midX = (x1 + x2) / 2;
      return [
        { id: 'entry', x: x1, y: yE, cursor: 'move' },
        { id: 'width', x: x2, y: yE, cursor: 'ew-resize' },
        { id: 'sl', x: midX, y: ySL, cursor: 'ns-resize' },
        { id: 'tp', x: midX, y: yTP, cursor: 'ns-resize' },
      ];
    }
  }
}

export function hitTestHandle(handles: HandleDescriptor[], x: number, y: number, radius = 9): HandleDescriptor | null {
  for (const h of handles) {
    if (Math.hypot(h.x - x, h.y - y) <= radius) return h;
  }
  return null;
}

function distToSegment(
  px: number,
  py: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number
): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-6) return Math.hypot(px - x1, py - y1);
  let t = ((px - x1) * dx + (py - y1) * dy) / lenSq;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

/**
 * Hit-test drawing body (in reverse z-order so top drawings select first).
 */
export function hitTestDrawing(ctx: ChartCoordContext, d: DrawingObject, x: number, y: number): boolean {
  if (d.hidden) return false;

  switch (d.type) {
    case 'hline': {
      const py = priceToY(ctx, d.price);
      return py !== null && Math.abs(y - py) <= 6;
    }
    case 'hray': {
      const ax = timeToX(ctx, d.anchor.time);
      const ay = priceToY(ctx, d.anchor.price);
      return ax !== null && ay !== null && x >= ax - 4 && Math.abs(y - ay) <= 6;
    }
    case 'trendline': {
      let x1 = timeToX(ctx, d.start.time);
      let y1 = priceToY(ctx, d.start.price);
      let x2 = timeToX(ctx, d.end.time);
      let y2 = priceToY(ctx, d.end.price);
      if (x1 === null || y1 === null || x2 === null || y2 === null) return false;

      if (d.extendRight || d.extendLeft) {
        const dx = x2 - x1;
        const dy = y2 - y1;
        if (Math.abs(dx) > 0.001) {
          const slope = dy / dx;
          if (d.extendRight && x2 > x1) {
            y2 = y1 + slope * (ctx.width - x1);
            x2 = ctx.width;
          } else if (d.extendRight && x1 > x2) {
            y1 = y2 + slope * (ctx.width - x2);
            x1 = ctx.width;
          }
          if (d.extendLeft && x1 < x2) {
            y1 = y2 + slope * (0 - x2);
            x1 = 0;
          }
        }
      }
      return distToSegment(x, y, x1, y1, x2, y2) <= 7;
    }
    case 'rectangle': {
      const x1 = timeToX(ctx, d.start.time);
      const y1 = priceToY(ctx, d.start.price);
      const x2 = timeToX(ctx, d.end.time);
      const y2 = priceToY(ctx, d.end.price);
      if (x1 === null || y1 === null || x2 === null || y2 === null) return false;
      const left = Math.min(x1, x2);
      const right = d.extendRight ? ctx.width : Math.max(x1, x2);
      const top = Math.min(y1, y2);
      const bottom = Math.max(y1, y2);
      return x >= left - 4 && x <= right + 4 && y >= top - 4 && y <= bottom + 4;
    }
    case 'fib': {
      const x1 = timeToX(ctx, d.start.time);
      const x2 = timeToX(ctx, d.end.time);
      if (x1 === null || x2 === null) return false;
      const left = Math.min(x1, x2);
      const right = d.extendRight ? ctx.width : Math.max(x1, x2);
      if (x < left - 6 || x > right + 6) return false;
      const diff = d.start.price - d.end.price;
      for (const lvl of d.levels) {
        if (!lvl.visible) continue;
        const p = d.end.price + diff * lvl.ratio;
        const ly = priceToY(ctx, p);
        if (ly !== null && Math.abs(y - ly) <= 5) return true;
      }
      return false;
    }
    case 'longPosition':
    case 'shortPosition': {
      const x1 = timeToX(ctx, d.entry.time);
      const x2 = timeToX(ctx, d.endTime);
      const ySL = priceToY(ctx, d.stopLoss);
      const yTP = priceToY(ctx, d.takeProfit);
      if (x1 === null || x2 === null || ySL === null || yTP === null) return false;
      const left = Math.min(x1, x2);
      const right = Math.max(x1, x2);
      const top = Math.min(ySL, yTP);
      const bottom = Math.max(ySL, yTP);
      return x >= left - 4 && x <= right + 4 && y >= top - 4 && y <= bottom + 4;
    }
  }
}

export interface PositionBoxMetrics {
  side: 'buy' | 'sell';
  entry: number;
  stopLoss: number;
  takeProfit: number;
  riskPoints: number;
  rewardPoints: number;
  rr: number;
  quantity: number;
  riskAmount: number;
  rewardAmount: number;
}

export function computePositionBoxMetrics(
  d: PositionBoxDrawing,
  accountBalance: number,
  defaultRiskPercent: number
): PositionBoxMetrics {
  const isLong = d.type === 'longPosition';
  const riskPoints = Math.abs(d.entry.price - d.stopLoss);
  const rewardPoints = Math.abs(d.takeProfit - d.entry.price);
  const rr = riskPoints > 1e-6 ? rewardPoints / riskPoints : 0;
  const qty =
    d.quantity > 0
      ? d.quantity
      : calculateRiskQuantity(
          accountBalance,
          d.accountRiskPercent ?? defaultRiskPercent,
          d.entry.price,
          d.stopLoss
        );
  return {
    side: isLong ? 'buy' : 'sell',
    entry: d.entry.price,
    stopLoss: d.stopLoss,
    takeProfit: d.takeProfit,
    riskPoints,
    rewardPoints,
    rr,
    quantity: qty,
    riskAmount: riskPoints * qty,
    rewardAmount: rewardPoints * qty,
  };
}

export function hexToRgba(hex: string, alpha: number): string {
  const cleaned = hex.replace('#', '');
  const full =
    cleaned.length === 3
      ? cleaned
          .split('')
          .map((c) => c + c)
          .join('')
      : cleaned;
  const n = parseInt(full, 16);
  if (!Number.isFinite(n)) return `rgba(41, 98, 255, ${alpha})`;
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}
