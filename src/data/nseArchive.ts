import { Candle } from '../types/trading';

export interface NseYearChunkMeta {
  year: number;
  bars: number;
  bytes: number;
  startTime: number;
  endTime: number;
}

export interface NseAuditMeta {
  rawRows: number;
  cleanBars: number;
  dupesRemoved: number;
  outOfOrderSorted: number;
  nonMinuteSnapped: number;
  badPriceDropped: number;
  badOhlcFixed: number;
  muhuratBarsKept: number;
  specialWeekendBarsKept: number;
  preDailyDupesRemoved: number;
}

export interface NseInstrumentMeta {
  id: string;
  slug: string;
  name: string;
  rawName: string;
  symbol: string;
  category: 'Broad' | 'Sectoral' | 'Thematic' | 'Bond' | 'Other';
  exchange: 'NSE';
  lotSize: number;
  pricePrecision: number;
  tickSize: number;
  totalBars: number;
  totalBytes: number;
  startTime: number;
  endTime: number;
  startDate: string;
  endDate: string;
  dayStartDate: string;
  preDailyBars: number;
  preDailyBytes: number;
  years: NseYearChunkMeta[];
  audit: NseAuditMeta;
}

export interface NseArchiveManifest {
  schemaVersion: number;
  source: string;
  timezone: string;
  format: string;
  priceScale: number;
  totalIndices: number;
  totalMinuteBars: number;
  totalPreDailyBars: number;
  totalCompressedBytes: number;
  instruments: NseInstrumentMeta[];
}

const ARCHIVE_BASE = `${import.meta.env?.BASE_URL ?? './'}data/nse`;
const manifestCache: { value: NseArchiveManifest | null } = { value: null };
const chunkCache = new Map<string, Candle[]>();

/**
 * Decode an uncompressed `PAN1` columnar Int32 delta buffer back into `Candle[]`.
 * Lossless down to 0.01 (paise) and exact minute Unix timestamps (UTC).
 */
export function decodePan1Buffer(raw: ArrayBuffer | Uint8Array): Candle[] {
  const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
  if (bytes.byteLength < 12) {
    throw new Error('PAN1 buffer too short');
  }
  const magic =
    String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
  if (magic !== 'PAN1') {
    throw new Error(`Unexpected archive magic: ${magic}`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint8(4);
  if (version !== 1) {
    throw new Error(`Unsupported PAN1 version: ${version}`);
  }
  const count = view.getUint32(8, true);
  if (count === 0) return [];

  const expectedLen = 12 + count * 20;
  if (bytes.byteLength !== expectedLen) {
    throw new Error(`PAN1 length mismatch: expected ${expectedLen}, got ${bytes.byteLength}`);
  }

  const colBytes = count * 4;
  const tsOff = 12;
  const oOff = tsOff + colBytes;
  const hOff = oOff + colBytes;
  const lOff = hOff + colBytes;
  const cOff = lOff + colBytes;

  const candles: Candle[] = new Array(count);
  let tsMin = 0;
  let prevClose = 0;

  for (let i = 0; i < count; i++) {
    const off = i * 4;
    const tDelta = view.getInt32(tsOff + off, true);
    const oDelta = view.getInt32(oOff + off, true);
    const hWick = view.getInt32(hOff + off, true);
    const lWick = view.getInt32(lOff + off, true);
    const body = view.getInt32(cOff + off, true);

    tsMin = i === 0 ? tDelta : tsMin + tDelta;
    const oPaise = i === 0 ? oDelta : prevClose + oDelta;
    const cPaise = oPaise + body;
    const top = oPaise >= cPaise ? oPaise : cPaise;
    const bot = oPaise <= cPaise ? oPaise : cPaise;
    const hPaise = top + hWick;
    const lPaise = bot - lWick;
    prevClose = cPaise;

    candles[i] = {
      time: tsMin * 60,
      open: oPaise / 100,
      high: hPaise / 100,
      low: lPaise / 100,
      close: cPaise / 100,
      volume: 0,
    };
  }

  return candles;
}

async function gunzipToArrayBuffer(gzBytes: ArrayBuffer): Promise<ArrayBuffer> {
  // Some dev servers or CDNs may transparently decompress .gz when Content-Encoding: gzip is set
  const head = new Uint8Array(gzBytes, 0, Math.min(4, gzBytes.byteLength));
  if (
    head.length === 4 &&
    head[0] === 0x50 &&
    head[1] === 0x41 &&
    head[2] === 0x4e &&
    head[3] === 0x31
  ) {
    return gzBytes;
  }

  if (typeof DecompressionStream === 'undefined') {
    throw new Error('This browser does not support native gzip decompression (DecompressionStream).');
  }
  const ds = new DecompressionStream('gzip');
  const stream = new Blob([gzBytes]).stream().pipeThrough(ds);
  return await new Response(stream).arrayBuffer();
}

export async function fetchNseManifest(): Promise<NseArchiveManifest> {
  if (manifestCache.value) return manifestCache.value;
  const res = await fetch(`${ARCHIVE_BASE}/manifest.json`);
  if (!res.ok) {
    throw new Error(`NSE archive manifest unavailable (${res.status})`);
  }
  const data = (await res.json()) as NseArchiveManifest;
  manifestCache.value = data;
  return data;
}

export async function fetchNseYearCandles(slug: string, year: number): Promise<Candle[]> {
  const key = `${slug}:${year}`;
  const cached = chunkCache.get(key);
  if (cached) return cached;

  const res = await fetch(`${ARCHIVE_BASE}/${slug}/${year}.bin.gz`);
  if (!res.ok) {
    throw new Error(`Failed to fetch ${slug} ${year} (${res.status})`);
  }
  const raw = await gunzipToArrayBuffer(await res.arrayBuffer());
  const candles = decodePan1Buffer(raw);
  chunkCache.set(key, candles);
  return candles;
}

export async function fetchNseYearsCandles(
  slug: string,
  years: number[],
  onProgress?: (done: number, total: number, year: number) => void
): Promise<Candle[]> {
  const sorted = [...new Set(years)].sort((a, b) => a - b);
  const chunks: Candle[][] = new Array(sorted.length);
  let completed = 0;

  // Fetch up to 4 chunks in parallel for fast loading without flooding mobile connections
  const concurrency = Math.min(4, sorted.length);
  let cursor = 0;
  async function worker() {
    while (cursor < sorted.length) {
      const idx = cursor++;
      const yr = sorted[idx];
      chunks[idx] = await fetchNseYearCandles(slug, yr);
      completed += 1;
      onProgress?.(completed, sorted.length, yr);
    }
  }
  await Promise.all(Array.from({ length: concurrency }, () => worker()));

  const total = chunks.reduce((acc, c) => acc + c.length, 0);
  const merged: Candle[] = new Array(total);
  let pos = 0;
  for (const chunk of chunks) {
    for (let i = 0; i < chunk.length; i++) {
      merged[pos++] = chunk[i];
    }
  }
  return merged;
}

export async function fetchNsePreDailyCandles(slug: string): Promise<Candle[]> {
  const key = `${slug}:pre_daily`;
  const cached = chunkCache.get(key);
  if (cached) return cached;

  const res = await fetch(`${ARCHIVE_BASE}/${slug}/pre_daily.bin.gz`);
  if (!res.ok) return [];
  const raw = await gunzipToArrayBuffer(await res.arrayBuffer());
  const candles = decodePan1Buffer(raw);
  chunkCache.set(key, candles);
  return candles;
}

export function findNseInstrumentById(
  manifest: NseArchiveManifest,
  id: string
): NseInstrumentMeta | undefined {
  return manifest.instruments.find((inst) => inst.id === id);
}

export function formatBytesCompact(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
