import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  FIXED_DEMO_END_DATE_UTC,
  LEGACY_DEMO_ID_MAP,
  generateDemoDataset,
  generateSampleNiftyDataset,
} from './sampleData';

describe('Phase 1.6 — fixed demo dataset end date & versioned IDs', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('produces identical timestamps and IDs regardless of system clock date', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-22T04:00:00Z'));
    const runA = generateSampleNiftyDataset();

    vi.setSystemTime(new Date('2027-06-15T12:00:00Z'));
    const runB = generateSampleNiftyDataset();

    expect(runA.meta.id).toMatch(/_v1$/);
    expect(runA.meta.id).toBe(runB.meta.id);
    expect(runA.meta.startTime).toBe(runB.meta.startTime);
    expect(runA.meta.endTime).toBe(runB.meta.endTime);
    expect(runA.candles[0]).toEqual(runB.candles[0]);
    expect(runA.candles[runA.candles.length - 1]).toEqual(runB.candles[runB.candles.length - 1]);
  });

  it('ends every demo instrument on FIXED_DEMO_END_DATE_UTC (2026-12-21)', () => {
    const { meta } = generateDemoDataset('demo_banknifty_1m_6m_v1');
    const endDay = new Date(meta.endTime * 1000);
    const expectedDay = new Date(FIXED_DEMO_END_DATE_UTC);
    expect(endDay.getUTCFullYear()).toBe(expectedDay.getUTCFullYear());
    expect(endDay.getUTCMonth()).toBe(expectedDay.getUTCMonth());
    expect(endDay.getUTCDate()).toBe(expectedDay.getUTCDate());
  });

  it('maps legacy unversioned demo IDs to versioned IDs so saved work can be flagged instead of erased', () => {
    expect(LEGACY_DEMO_ID_MAP['demo_nifty50_1m_6m']).toBe('demo_nifty50_1m_6m_v1');
    expect(LEGACY_DEMO_ID_MAP['demo_banknifty_1m_6m']).toBe('demo_banknifty_1m_6m_v1');
    expect(LEGACY_DEMO_ID_MAP['demo_sensex_1m_6m']).toBe('demo_sensex_1m_6m_v1');
  });
});
