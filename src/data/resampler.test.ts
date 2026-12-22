import { describe, expect, it } from 'vitest';
import { getBucketStart, resampleCandles } from './resampler';
import type { Candle } from '../types/trading';

function istToUnix(y: number, m: number, d: number, hh: number, mm: number): number {
  return Math.floor((Date.UTC(y, m - 1, d, hh, mm) - 5.5 * 3600 * 1000) / 1000);
}

describe('resampler (09:15 IST session anchoring & 30m/45m)', () => {
  it('anchors 30m, 45m, 1H, and 4H buckets to 09:15 IST', () => {
    const t0915 = istToUnix(2025, 1, 10, 9, 15);
    const t0944 = istToUnix(2025, 1, 10, 9, 44);
    const t0945 = istToUnix(2025, 1, 10, 9, 45);
    const t1000 = istToUnix(2025, 1, 10, 10, 0);
    const t1015 = istToUnix(2025, 1, 10, 10, 15);
    const t1315 = istToUnix(2025, 1, 10, 13, 15);

    // 30m: 09:15..09:44, then 09:45..
    expect(getBucketStart(t0915, 1800)).toBe(t0915);
    expect(getBucketStart(t0944, 1800)).toBe(t0915);
    expect(getBucketStart(t0945, 1800)).toBe(t0945);

    // 45m: 09:15..09:59, then 10:00..
    expect(getBucketStart(t0915, 2700)).toBe(t0915);
    expect(getBucketStart(t0945, 2700)).toBe(t0915);
    expect(getBucketStart(t1000, 2700)).toBe(t1000);

    // 1H: 09:15..10:14, then 10:15..
    expect(getBucketStart(t0915, 3600)).toBe(t0915);
    expect(getBucketStart(t1000, 3600)).toBe(t0915);
    expect(getBucketStart(t1015, 3600)).toBe(t1015);

    // 4H: 09:15..13:14, then 13:15..
    expect(getBucketStart(t0915, 14400)).toBe(t0915);
    expect(getBucketStart(t1015, 14400)).toBe(t0915);
    expect(getBucketStart(t1315, 14400)).toBe(t1315);
  });

  it('builds 45m and 30m OHLCV candles accurately from 1m bars', () => {
    const start = istToUnix(2025, 1, 10, 9, 15);
    const bars: Candle[] = Array.from({ length: 90 }, (_, i) => ({
      time: start + i * 60,
      open: 24000 + i,
      high: 24010 + i,
      low: 23990 + i,
      close: 24005 + i,
      volume: 1,
    }));

    const tf45 = resampleCandles(bars, '1m', '45m');
    expect(tf45).toHaveLength(2);
    expect(tf45[0].time).toBe(start);
    expect(tf45[0].open).toBe(24000);
    expect(tf45[0].high).toBe(24010 + 44);
    expect(tf45[0].low).toBe(23990);
    expect(tf45[0].close).toBe(24005 + 44);
    expect(tf45[1].time).toBe(start + 45 * 60);

    const tf30 = resampleCandles(bars, '1m', '30m');
    expect(tf30).toHaveLength(3);
    expect(tf30[1].time).toBe(start + 30 * 60);
    expect(tf30[2].time).toBe(start + 60 * 60);
  });
});
