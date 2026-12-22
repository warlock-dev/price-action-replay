import { describe, expect, it } from 'vitest';
import { decodePan1Buffer } from './nseArchive';

function buildPan1(bars: Array<{ time: number; open: number; high: number; low: number; close: number }>): Uint8Array {
  const n = bars.length;
  const buf = new ArrayBuffer(12 + n * 20);
  const view = new DataView(buf);
  view.setUint8(0, 'P'.charCodeAt(0));
  view.setUint8(1, 'A'.charCodeAt(0));
  view.setUint8(2, 'N'.charCodeAt(0));
  view.setUint8(3, '1'.charCodeAt(0));
  view.setUint8(4, 1);
  view.setUint8(5, 0);
  view.setUint16(6, 0, true);
  view.setUint32(8, n, true);

  let prevMin = 0;
  let prevClose = 0;
  for (let i = 0; i < n; i++) {
    const b = bars[i];
    const tMin = Math.floor(b.time / 60);
    const o = Math.round(b.open * 100);
    const h = Math.round(b.high * 100);
    const l = Math.round(b.low * 100);
    const c = Math.round(b.close * 100);
    const top = Math.max(o, c);
    const bot = Math.min(o, c);
    const off = i * 4;
    view.setInt32(12 + off, i === 0 ? tMin : tMin - prevMin, true);
    view.setInt32(12 + n * 4 + off, i === 0 ? o : o - prevClose, true);
    view.setInt32(12 + n * 8 + off, h - top, true);
    view.setInt32(12 + n * 12 + off, bot - l, true);
    view.setInt32(12 + n * 16 + off, c - o, true);
    prevMin = tMin;
    prevClose = c;
  }
  return new Uint8Array(buf);
}

describe('PAN1 binary archive decoder', () => {
  it('decodes columnar delta-encoded OHLC candles losslessly to 0.01 precision', () => {
    const base = Date.UTC(2020, 2, 23, 3, 45, 0) / 1000;
    const input = [
      { time: base, open: 7945.25, high: 7988.95, low: 7912.10, close: 7950.55 },
      { time: base + 60, open: 7950.50, high: 7955.00, low: 7610.35, close: 7625.80 },
      { time: base + 120, open: 7625.80, high: 7700.05, low: 7625.80, close: 7699.99 },
    ];
    const encoded = buildPan1(input);
    const decoded = decodePan1Buffer(encoded);
    expect(decoded).toEqual(input.map((b) => ({ ...b, volume: 0 })));
  });

  it('rejects corrupt magic header', () => {
    const bad = new Uint8Array(12);
    expect(() => decodePan1Buffer(bad)).toThrow(/Unexpected archive magic/);
  });
});
