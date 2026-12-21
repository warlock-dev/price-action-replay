import { Candle, DatasetMeta } from '../types/trading';

/**
 * Deterministic PRNG (Mulberry32) so the default NIFTY 50 demo dataset
 * is repeatable across reloads while feeling genuinely organic.
 */
function createRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s += 0x6d2b79f5;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gaussian(rng: () => number): number {
  let u = 0;
  let v = 0;
  while (u === 0) u = rng();
  while (v === 0) v = rng();
  return Math.sqrt(-2.0 * Math.log(u)) * Math.cos(2.0 * Math.PI * v);
}

function roundToTick(price: number, tick = 0.05): number {
  return Math.round(price / tick) * tick;
}

/**
 * Generates 15 trading sessions of realistic NIFTY 50 1-minute OHLCV data
 * (09:15 IST to 15:29 IST = 375 bars/day -> 5,625 total bars).
 * Includes authentic price action regimes:
 * - Opening range liquidity sweeps
 * - Clean institutional displacement legs (creating tradable OBs & FVGs)
 * - Mid-day range consolidations
 * - Afternoon trend continuation or reversal
 */
export function generateSampleNiftyDataset(): { meta: DatasetMeta; candles: Candle[] } {
  const rng = createRng(20250519);
  const candles: Candle[] = [];

  // Start on a Monday morning: 2025-05-05 09:15:00 IST (03:45:00 UTC)
  const startUtcMs = Date.UTC(2025, 4, 5, 3, 45, 0);
  const tradingDays = 15;
  const barsPerDay = 375; // 09:15..15:29 IST

  // Market narrative regimes per day (trend bias in points/bar, volatility scale)
  const dayRegimes: Array<{
    gapPoints: number;
    morningBias: number;
    midBias: number;
    afternoonBias: number;
    volScale: number;
    sweepHighFirst: boolean;
  }> = [
    { gapPoints: 42, morningBias: 0.35, midBias: -0.05, afternoonBias: 0.42, volScale: 1.0, sweepHighFirst: false },
    { gapPoints: 28, morningBias: -0.42, midBias: 0.04, afternoonBias: -0.25, volScale: 1.15, sweepHighFirst: true },
    { gapPoints: -65, morningBias: 0.55, midBias: 0.08, afternoonBias: 0.18, volScale: 1.25, sweepHighFirst: false },
    { gapPoints: 18, morningBias: 0.12, midBias: -0.04, afternoonBias: -0.52, volScale: 1.05, sweepHighFirst: true },
    { gapPoints: -48, morningBias: -0.32, midBias: 0.02, afternoonBias: 0.48, volScale: 1.2, sweepHighFirst: false },
    { gapPoints: 55, morningBias: 0.48, midBias: 0.12, afternoonBias: 0.35, volScale: 1.1, sweepHighFirst: false },
    { gapPoints: 15, morningBias: -0.15, midBias: 0.0, afternoonBias: -0.18, volScale: 0.85, sweepHighFirst: true },
    { gapPoints: -30, morningBias: -0.55, midBias: -0.1, afternoonBias: -0.38, volScale: 1.35, sweepHighFirst: true },
    { gapPoints: -78, morningBias: 0.62, midBias: 0.15, afternoonBias: 0.44, volScale: 1.4, sweepHighFirst: false },
    { gapPoints: 34, morningBias: 0.25, midBias: -0.08, afternoonBias: -0.45, volScale: 1.1, sweepHighFirst: true },
    { gapPoints: -18, morningBias: 0.38, midBias: 0.05, afternoonBias: 0.58, volScale: 1.18, sweepHighFirst: false },
    { gapPoints: 62, morningBias: -0.48, midBias: -0.06, afternoonBias: -0.34, volScale: 1.22, sweepHighFirst: true },
    { gapPoints: -22, morningBias: 0.14, midBias: 0.02, afternoonBias: 0.32, volScale: 0.9, sweepHighFirst: false },
    { gapPoints: 40, morningBias: 0.52, midBias: -0.12, afternoonBias: -0.5, volScale: 1.28, sweepHighFirst: true },
    { gapPoints: -36, morningBias: 0.46, midBias: 0.18, afternoonBias: 0.6, volScale: 1.2, sweepHighFirst: false },
  ];

  let price = 24380.0;
  let dayOffset = 0;

  for (let d = 0; d < tradingDays; d++) {
    // Skip weekends
    let dayStartMs = startUtcMs + dayOffset * 86400 * 1000;
    let dow = new Date(dayStartMs).getUTCDay();
    while (dow === 0 || dow === 6) {
      dayOffset += 1;
      dayStartMs = startUtcMs + dayOffset * 86400 * 1000;
      dow = new Date(dayStartMs).getUTCDay();
    }

    const regime = dayRegimes[d % dayRegimes.length];
    price = roundToTick(price + regime.gapPoints);

    // Intraday impulse wave state for authentic displacement legs
    let impulseRemaining = 0;
    let impulseDrift = 0;
    let meanAnchor = price;

    for (let m = 0; m < barsPerDay; m++) {
      const timeSec = Math.floor(dayStartMs / 1000) + m * 60;

      // U-shaped intraday volatility profile (busy open & close, quieter lunch)
      const norm = m / (barsPerDay - 1);
      const uShape =
        m < 45
          ? 1.55 - (m / 45) * 0.55
          : m > 300
            ? 0.95 + ((m - 300) / 75) * 0.6
            : 0.62 + 0.25 * Math.sin(norm * Math.PI * 2);

      const sigma = 4.6 * regime.volScale * uShape;

      // Trigger occasional institutional displacement legs (4-9 consecutive strong bars)
      if (impulseRemaining === 0 && rng() < 0.028) {
        impulseRemaining = 4 + Math.floor(rng() * 6);
        const bias = m < 105 ? regime.morningBias : m < 255 ? regime.midBias : regime.afternoonBias;
        const dirProb = 0.5 + Math.max(-0.35, Math.min(0.35, bias * 0.7));
        const dir = rng() < dirProb ? 1 : -1;
        impulseDrift = dir * (5.5 + rng() * 6.5) * regime.volScale;
      }

      // Opening sweep fake-out during minutes 5..22
      let sweepDrift = 0;
      if (m >= 5 && m <= 14) {
        sweepDrift = (regime.sweepHighFirst ? 1 : -1) * 3.8 * regime.volScale;
      } else if (m >= 15 && m <= 26) {
        sweepDrift = (regime.sweepHighFirst ? -1 : 1) * 4.5 * regime.volScale;
      }

      const phaseBias = m < 105 ? regime.morningBias : m < 255 ? regime.midBias : regime.afternoonBias;
      const pullToMean = (meanAnchor - price) * (m >= 115 && m <= 240 ? 0.014 : 0.002);

      const open = price;
      let move = phaseBias + pullToMean + sweepDrift + gaussian(rng) * sigma;
      if (impulseRemaining > 0) {
        move = impulseDrift + gaussian(rng) * (sigma * 0.55);
        impulseRemaining -= 1;
      }

      const close = roundToTick(Math.max(15000, open + move));

      // Realistic wicks (bigger during open/sweep/reversals)
      const wickBase = Math.abs(gaussian(rng)) * sigma * (impulseRemaining > 0 ? 0.35 : 0.75);
      const wickOther = Math.abs(gaussian(rng)) * sigma * (impulseRemaining > 0 ? 0.35 : 0.75);

      const high = roundToTick(Math.max(open, close) + wickBase);
      const low = roundToTick(Math.min(open, close) - wickOther);

      // Volume correlates with range expansion, U-shape, and impulses
      const range = Math.max(0.5, high - low);
      const volMultiplier = (impulseRemaining > 0 ? 1.8 : 1.0) * uShape;
      const volume = Math.round((850 + range * 145) * volMultiplier * (0.7 + rng() * 0.65));

      candles.push({ time: timeSec, open, high, low, close, volume });
      price = close;

      // Slowly update equilibrium anchor outside pure lunch chop
      if (m < 115 || m > 240) {
        meanAnchor = meanAnchor * 0.96 + close * 0.04;
      }
    }

    dayOffset += 1;
  }

  const meta: DatasetMeta = {
    id: 'demo_nifty50_1m',
    name: 'NIFTY 50 (Sample 15D)',
    symbol: 'NIFTY50',
    source: 'demo',
    baseTimeframe: '1m',
    barCount: candles.length,
    startTime: candles[0].time,
    endTime: candles[candles.length - 1].time,
    tickSize: 0.05,
    pricePrecision: 2,
    currency: 'INR',
  };

  return { meta, candles };
}
