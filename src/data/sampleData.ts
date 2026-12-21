import { Candle, DatasetMeta } from '../types/trading';

/**
 * Deterministic PRNG (Mulberry32) so the demo dataset is reproducible
 * across reloads while generating authentic multi-month market structure.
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
 * Returns the last `count` weekday trading dates (UTC midnight timestamps)
 * ending on the most recent completed weekday on or before today.
 */
function getRecentTradingDays(count: number): number[] {
  const now = new Date();
  // Anchor to yesterday if early morning before NSE open (09:15 IST = 03:45 UTC)
  const cursor = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  if (now.getUTCHours() < 10) {
    cursor.setUTCDate(cursor.getUTCDate() - 1);
  }

  const days: number[] = [];
  while (days.length < count) {
    const dow = cursor.getUTCDay();
    if (dow !== 0 && dow !== 6) {
      days.push(cursor.getTime());
    }
    cursor.setUTCDate(cursor.getUTCDate() - 1);
  }
  return days.reverse();
}

/**
 * Generates ~6.8 months (145 trading sessions) of realistic NIFTY 50 5-minute
 * OHLCV data (09:15 IST to 15:25 IST = 75 bars/day -> 10,875 total bars).
 *
 * Includes multi-month swing regimes (rally, distribution, pullback, range, breakout),
 * opening liquidity sweeps, clean displacement legs, order blocks, and U-shaped volume.
 */
export function generateSampleNiftyDataset(): { meta: DatasetMeta; candles: Candle[] } {
  const rng = createRng(20261221);
  const candles: Candle[] = [];

  const tradingDays = getRecentTradingDays(145);
  const barsPerDay = 75; // 5m bars from 09:15 to 15:25 IST

  // Multi-month macro swing bias (in points per 5m bar) shifting across ~20-day regimes
  const macroRegimes = [
    { trend: 0.42, vol: 1.0 },   // Month 1: Accumulation -> Rally
    { trend: 0.58, vol: 1.15 },  // Month 2: Strong Markup
    { trend: -0.45, vol: 1.3 },  // Month 3: Distribution & Sharp Pullback
    { trend: -0.15, vol: 0.92 }, // Month 4: Consolidation Range
    { trend: 0.65, vol: 1.25 },  // Month 5: Breakout Trend Leg
    { trend: -0.32, vol: 1.18 }, // Month 6: Corrective Swing
    { trend: 0.48, vol: 1.12 },  // Recent: Recovery Push
  ];

  let price = 22950.0;

  for (let d = 0; d < tradingDays.length; d++) {
    // 09:15 IST = 03:45 UTC
    const dayStartMs = tradingDays[d] + (3 * 60 + 45) * 60 * 1000;
    const regimeIdx = Math.min(
      macroRegimes.length - 1,
      Math.floor((d / tradingDays.length) * macroRegimes.length)
    );
    const regime = macroRegimes[regimeIdx];

    // Occasional overnight gap reflecting global cues
    const gapBias = regime.trend * 25;
    const gapPoints = roundToTick(gapBias + gaussian(rng) * 58 * regime.vol);
    price = roundToTick(Math.max(18500, price + gapPoints));

    // Daily intraday structure
    const sweepHighFirst = rng() < 0.5;
    const dailyBias = regime.trend * 1.15 + gaussian(rng) * 0.65;
    let impulseRemaining = 0;
    let impulseDrift = 0;
    let sessionAnchor = price;

    for (let b = 0; b < barsPerDay; b++) {
      const timeSec = Math.floor(dayStartMs / 1000) + b * 300;
      const norm = b / (barsPerDay - 1);

      // U-shaped intraday volatility (active open/close, calmer midday)
      const uShape =
        b < 9
          ? 1.5 - (b / 9) * 0.5
          : b > 58
            ? 0.95 + ((b - 58) / 16) * 0.58
            : 0.65 + 0.22 * Math.sin(norm * Math.PI * 2);

      const sigma = 10.5 * regime.vol * uShape;

      // Occasional 3–6 bar institutional displacement legs (clean OBs / FVGs)
      if (impulseRemaining === 0 && rng() < 0.045) {
        impulseRemaining = 3 + Math.floor(rng() * 4);
        const dirProb = 0.5 + Math.max(-0.32, Math.min(0.32, dailyBias * 0.35));
        const dir = rng() < dirProb ? 1 : -1;
        impulseDrift = dir * (13 + rng() * 14) * regime.vol;
      }

      // Opening range liquidity sweep
      let sweepDrift = 0;
      if (b >= 1 && b <= 3) {
        sweepDrift = (sweepHighFirst ? 1 : -1) * 9.0 * regime.vol;
      } else if (b >= 4 && b <= 7) {
        sweepDrift = (sweepHighFirst ? -1 : 1) * 10.2 * regime.vol;
      }

      // Slight midday mean reversion
      const pullToMean = b >= 22 && b <= 48 ? (sessionAnchor - price) * 0.025 : 0;

      const open = price;
      let move = dailyBias + pullToMean + sweepDrift + gaussian(rng) * sigma;
      if (impulseRemaining > 0) {
        move = impulseDrift + gaussian(rng) * (sigma * 0.5);
        impulseRemaining -= 1;
      }

      const close = roundToTick(Math.max(17500, open + move));

      const wickA = Math.abs(gaussian(rng)) * sigma * (impulseRemaining > 0 ? 0.32 : 0.72);
      const wickB = Math.abs(gaussian(rng)) * sigma * (impulseRemaining > 0 ? 0.32 : 0.72);
      const high = roundToTick(Math.max(open, close) + wickA);
      const low = roundToTick(Math.min(open, close) - wickB);

      const range = Math.max(2, high - low);
      const volMult = (impulseRemaining > 0 ? 1.85 : 1.0) * uShape;
      const volume = Math.round((4200 + range * 420) * volMult * (0.72 + rng() * 0.65));

      candles.push({ time: timeSec, open, high, low, close, volume });
      price = close;

      if (b < 22 || b > 48) {
        sessionAnchor = sessionAnchor * 0.94 + close * 0.06;
      }
    }
  }

  const meta: DatasetMeta = {
    id: 'demo_nifty50_5m_6m',
    name: 'NIFTY 50 (Last 6.5M • 5m)',
    symbol: 'NIFTY50',
    source: 'demo',
    baseTimeframe: '5m',
    barCount: candles.length,
    startTime: candles[0].time,
    endTime: candles[candles.length - 1].time,
    tickSize: 0.05,
    pricePrecision: 2,
    currency: 'INR',
  };

  return { meta, candles };
}
