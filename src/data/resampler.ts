import { ALL_TIMEFRAMES, Candle, TIMEFRAME_SECONDS, Timeframe } from '../types/trading';

/**
 * Returns timeframes valid for a dataset with given baseTimeframe
 * (never down-samples below the source resolution).
 */
export function getAvailableTimeframes(baseTimeframe: Timeframe): Timeframe[] {
  const baseSec = TIMEFRAME_SECONDS[baseTimeframe];
  return ALL_TIMEFRAMES.filter((tf) => TIMEFRAME_SECONDS[tf] >= baseSec);
}

/** NSE regular session open: 09:15 IST = 03:45 UTC = 13,500 seconds after UTC midnight */
export const NSE_SESSION_OPEN_UTC_SEC = 13500;

/**
 * Computes the aggregated bucket start timestamp (Unix seconds UTC).
 * Intraday buckets anchor to the session open (default 09:15 IST / 03:45 UTC) so
 * 30m, 45m, 1H, and 4H candles align cleanly with NSE session candles.
 * Daily buckets align to UTC midnight (matching both UTC and IST trading dates).
 */
export function getBucketStart(
  unixSec: number,
  tfSec: number,
  sessionOpenOffsetSec: number = NSE_SESSION_OPEN_UTC_SEC
): number {
  const open = tfSec < 86400 ? sessionOpenOffsetSec : 0;
  return Math.floor((unixSec - open) / tfSec) * tfSec + open;
}

/**
 * Aggregates lower-timeframe OHLCV candles into a higher timeframe on the fly
 * using canonical rules: First Open, Max High, Min Low, Last Close, Sum Volume.
 *
 * When `cutoffTime` is supplied (during Bar Replay), only base candles with
 * `candle.time <= cutoffTime` are aggregated — automatically building the live
 * developing higher-timeframe candle without leaking future price action!
 */
export function resampleCandles(
  baseCandles: Candle[],
  baseTimeframe: Timeframe,
  targetTimeframe: Timeframe,
  cutoffTime: number | null = null
): Candle[] {
  if (baseCandles.length === 0) return [];

  const baseSec = TIMEFRAME_SECONDS[baseTimeframe];
  const targetSec = TIMEFRAME_SECONDS[targetTimeframe];

  // Fast path: slice only if no resampling needed
  if (targetSec <= baseSec) {
    if (cutoffTime === null) return baseCandles;
    const endIdx = findLastIndexAtOrBefore(baseCandles, cutoffTime);
    return endIdx < 0 ? [] : baseCandles.slice(0, endIdx + 1);
  }

  const endIdx = cutoffTime === null ? baseCandles.length - 1 : findLastIndexAtOrBefore(baseCandles, cutoffTime);
  if (endIdx < 0) return [];

  const out: Candle[] = [];
  let currentBucket = -1;
  let agg: Candle | null = null;

  for (let i = 0; i <= endIdx; i++) {
    const c = baseCandles[i];
    const bucket = getBucketStart(c.time, targetSec);

    if (bucket !== currentBucket) {
      if (agg) out.push(agg);
      currentBucket = bucket;
      agg = {
        time: bucket,
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
        volume: c.volume,
      };
    } else if (agg) {
      if (c.high > agg.high) agg.high = c.high;
      if (c.low < agg.low) agg.low = c.low;
      agg.close = c.close;
      agg.volume += c.volume;
    }
  }

  if (agg) out.push(agg);
  return out;
}

/**
 * O(1) incremental resampler for silky-smooth 60fps Bar Replay stepping
 * over huge 1-minute datasets (54,000+ bars) without re-scanning from index 0.
 */
export function resampleCandlesIncremental(
  prevDisplay: Candle[],
  baseCandles: Candle[],
  prevCursorIndex: number,
  nextCursorIndex: number,
  baseTimeframe: Timeframe,
  targetTimeframe: Timeframe
): Candle[] {
  if (
    prevDisplay.length === 0 ||
    nextCursorIndex < prevCursorIndex ||
    nextCursorIndex >= baseCandles.length
  ) {
    return resampleCandles(
      baseCandles,
      baseTimeframe,
      targetTimeframe,
      baseCandles[nextCursorIndex]?.time ?? null
    );
  }

  const baseSec = TIMEFRAME_SECONDS[baseTimeframe];
  const targetSec = TIMEFRAME_SECONDS[targetTimeframe];

  if (targetSec <= baseSec) {
    const out = prevDisplay.slice();
    for (let i = prevCursorIndex + 1; i <= nextCursorIndex; i++) {
      out.push(baseCandles[i]);
    }
    return out;
  }

  const out = prevDisplay.slice();
  let agg: Candle = { ...out[out.length - 1] };
  let currentBucket = getBucketStart(agg.time, targetSec);

  for (let i = prevCursorIndex + 1; i <= nextCursorIndex; i++) {
    const c = baseCandles[i];
    const bucket = getBucketStart(c.time, targetSec);
    if (bucket !== currentBucket) {
      out[out.length - 1] = agg;
      currentBucket = bucket;
      agg = {
        time: bucket,
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
        volume: c.volume,
      };
      out.push(agg);
    } else {
      if (c.high > agg.high) agg.high = c.high;
      if (c.low < agg.low) agg.low = c.low;
      agg.close = c.close;
      agg.volume += c.volume;
    }
  }
  out[out.length - 1] = agg;
  return out;
}

/**
 * Binary search returning the largest index i where candles[i].time <= time.
 * Returns -1 if all candles are strictly after `time`.
 */
export function findLastIndexAtOrBefore(candles: Candle[], time: number): number {
  let lo = 0;
  let hi = candles.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (candles[mid].time <= time) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}

/**
 * Binary search returning the index of the nearest candle by timestamp.
 */
export function findNearestCandleIndex(candles: Candle[], time: number): number {
  if (candles.length === 0) return -1;
  const idx = findLastIndexAtOrBefore(candles, time);
  if (idx < 0) return 0;
  if (idx >= candles.length - 1) return candles.length - 1;
  const d0 = Math.abs(candles[idx].time - time);
  const d1 = Math.abs(candles[idx + 1].time - time);
  return d0 <= d1 ? idx : idx + 1;
}
