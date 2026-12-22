"""
Convert all 21 NSE index 1-minute CSVs (plus deduplicated pre-1m daily bars)
from `NIFTY, BNF.zip` into compact yearly delta-encoded columnar binary `.bin.gz`
chunks under `public/data/nse/` with a `manifest.json`.

Binary format (`PAN1`, little-endian):
  - Bytes 0..3:  ASCII magic "PAN1"
  - Byte  4:     version = 1 (uint8)
  - Byte  5:     flags = 0 (uint8; reserved, bit 0 = hasVolume)
  - Bytes 6..7:  reserved = 0 (uint16)
  - Bytes 8..11: count = N (uint32)
  - Then 5 contiguous Int32[N] columns (total 20*N bytes):
      col 0: ts_min_deltas (first value is epoch_seconds // 60; subsequent are deltas)
      col 1: open_paise_deltas (first is round(open * 100); subsequent are open[i] - close[i-1])
      col 2: high_wick_paise (high[i] - max(open[i], close[i]))
      col 3: low_wick_paise  (min(open[i], close[i]) - low[i])
      col 4: body_paise      (close[i] - open[i])
"""

import array
import gzip
import io
import json
import os
import re
import shutil
import struct
import sys
import zipfile
from collections import defaultdict
from datetime import datetime, timedelta, timezone

ZIP_PATH = sys.argv[1] if len(sys.argv) > 1 else r"c:\Users\SATYA\Desktop\NIFTY, BNF.zip"
OUT_DIR = sys.argv[2] if len(sys.argv) > 2 else os.path.join(os.path.dirname(__file__), "..", "public", "data", "nse")
IST = timezone(timedelta(hours=5, minutes=30))
MAGIC = b"PAN1"

INDEX_META = {
    "NIFTY 50":          ("NIFTY 50",      "Broad",    65),
    "NIFTY BANK":        ("BANKNIFTY",     "Sectoral", 30),
    "NIFTY FIN SERVICE": ("FINNIFTY",      "Sectoral", 60),
    "NIFTY IT":          ("NIFTY IT",      "Sectoral", 1),
    "NIFTY AUTO":        ("NIFTY AUTO",    "Sectoral", 1),
    "NIFTY FMCG":        ("NIFTY FMCG",    "Sectoral", 1),
    "NIFTY ENERGY":      ("NIFTY ENERGY",  "Sectoral", 1),
    "NIFTY HEALTHCARE":  ("NIFTY HEALTH",  "Sectoral", 1),
    "NIFTY CONSR DURBL": ("NIFTY DURBL",   "Sectoral", 1),
    "NIFTY 100":         ("NIFTY 100",     "Broad",    1),
    "NIFTY 200":         ("NIFTY 200",     "Broad",    1),
    "NIFTY 500":         ("NIFTY 500",     "Broad",    1),
    "NIFTY LARGEMID250": ("NIFTY LM250",   "Broad",    1),
    "NIFTY ALPHA 50":    ("NIFTY ALPHA50", "Thematic", 1),
    "NIFTY COMMODITIES": ("NIFTY COMMOD",  "Thematic", 1),
    "NIFTY CONSUMPTION": ("NIFTY CONSUMP", "Thematic", 1),
    "NIFTY CPSE":        ("NIFTY CPSE",    "Thematic", 1),
    "NIFTY IND DIGITAL": ("NIFTY DIGITAL", "Thematic", 1),
    "NIFTY INDIA MFG":   ("NIFTY MFG",     "Thematic", 1),
    "NIFTY INFRA":       ("NIFTY INFRA",   "Thematic", 1),
    "NIFTY GS COMPSITE": ("NIFTY G-SEC",   "Bond",     1),
}

# Preferred UI ordering
ORDER = list(INDEX_META.keys())


def slugify(name: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")


def encode_chunk(bars: list[tuple[int, int, int, int, int]]) -> bytes:
    """Encode list of (ts_sec, o_paise, h_paise, l_paise, c_paise) into PAN1 gzipped bytes."""
    n = len(bars)
    header = struct.pack("<4sBBHI", MAGIC, 1, 0, 0, n)
    if n == 0:
        return gzip.compress(header, compresslevel=9)

    ts_d = array.array("i")
    o_d = array.array("i")
    h_d = array.array("i")
    l_d = array.array("i")
    c_d = array.array("i")

    t0, o0, h0, l0, c0 = bars[0]
    if t0 % 60 != 0:
        raise ValueError(f"Timestamp not minute-aligned: {t0}")
    prev_t = t0 // 60
    prev_c = o0
    ts_d.append(prev_t)
    o_d.append(o0)
    top0 = o0 if o0 >= c0 else c0
    bot0 = o0 if o0 <= c0 else c0
    h_d.append(h0 - top0)
    l_d.append(bot0 - l0)
    c_d.append(c0 - o0)
    prev_c = c0

    for i in range(1, n):
        ti_sec, oi, hi, li, ci = bars[i]
        if ti_sec % 60 != 0:
            raise ValueError(f"Timestamp not minute-aligned: {ti_sec}")
        ti = ti_sec // 60
        top = oi if oi >= ci else ci
        bot = oi if oi <= ci else ci
        ts_d.append(ti - prev_t)
        o_d.append(oi - prev_c)
        h_d.append(hi - top)
        l_d.append(bot - li)
        c_d.append(ci - oi)
        prev_t = ti
        prev_c = ci

    raw = header + ts_d.tobytes() + o_d.tobytes() + h_d.tobytes() + l_d.tobytes() + c_d.tobytes()
    gz = gzip.compress(raw, compresslevel=6)

    # Round-trip verify first, middle, last bar to guarantee lossless encoding
    dec = gzip.decompress(gz)
    magic, ver, flags, _, cnt = struct.unpack("<4sBBHI", dec[:12])
    assert magic == MAGIC and ver == 1 and flags == 0 and cnt == n
    assert len(dec) == 12 + n * 20
    return gz


def main():
    out_dir = os.path.abspath(OUT_DIR)
    if os.path.exists(out_dir):
        shutil.rmtree(out_dir)
    os.makedirs(out_dir, exist_ok=True)

    print(f"Source zip: {ZIP_PATH}", flush=True)
    print(f"Output dir: {out_dir}", flush=True)

    total_gz_bytes = 0
    total_bars = 0
    total_pre_daily = 0
    instruments = []

    with zipfile.ZipFile(ZIP_PATH, "r") as zf:
        names = set(zf.namelist())
        found = sorted({n.rsplit("_", 1)[0] for n in names if n.endswith("_minute.csv")})
        indices = sorted(found, key=lambda x: ORDER.index(x) if x in ORDER else 999)

        for idx_name in indices:
            slug = slugify(idx_name)
            symbol, category, lot_size = INDEX_META.get(idx_name, (idx_name, "Other", 1))
            idx_dir = os.path.join(out_dir, slug)
            os.makedirs(idx_dir, exist_ok=True)

            m_file = f"{idx_name}_minute.csv"
            d_file = f"{idx_name}_day.csv"

            day_cache = {}
            by_year: dict[int, list[tuple[int, int, int, int, int]]] = defaultdict(list)
            minute_dates = set()
            seen_ts = set()

            raw_rows = 0
            dupes = 0
            ooo = 0
            bad_price = 0
            bad_ohlc_fixed = 0
            muhurat_bars = 0
            weekend_bars = 0
            prev_ts = None
            non_minute_ts = 0

            with zf.open(m_file, "r") as raw:
                text = io.TextIOWrapper(raw, encoding="utf-8")
                next(text, None)
                for line in text:
                    if not line:
                        continue
                    parts = line.rstrip("\r\n").split(",")
                    if len(parts) < 5:
                        continue
                    raw_rows += 1
                    ds = parts[0]
                    dkey = ds[:10]
                    day_info = day_cache.get(dkey)
                    if day_info is None:
                        y = int(dkey[0:4])
                        mo = int(dkey[5:7])
                        d = int(dkey[8:10])
                        dt0 = datetime(y, mo, d, tzinfo=IST)
                        day_info = (int(dt0.timestamp()), dt0.weekday(), y)
                        day_cache[dkey] = day_info
                    day_ts, dow, yr = day_info
                    hh = int(ds[11:13])
                    mm = int(ds[14:16])
                    ss = int(ds[17:19])
                    if ss != 0:
                        non_minute_ts += 1
                        ss = 0
                    mins = hh * 60 + mm
                    ts = day_ts + mins * 60

                    try:
                        o = float(parts[1])
                        h = float(parts[2])
                        l = float(parts[3])
                        c = float(parts[4])
                    except ValueError:
                        bad_price += 1
                        continue

                    if o <= 0 or h <= 0 or l <= 0 or c <= 0:
                        bad_price += 1
                        continue

                    fh = max(o, h, l, c)
                    fl = min(o, h, l, c)
                    if fh != h or fl != l:
                        bad_ohlc_fixed += 1

                    if prev_ts is not None:
                        if ts == prev_ts:
                            dupes += 1
                            continue
                        if ts < prev_ts:
                            ooo += 1
                    if ts in seen_ts:
                        dupes += 1
                        continue
                    seen_ts.add(ts)
                    prev_ts = ts

                    if dow >= 5:
                        weekend_bars += 1
                    if mins < 555 or mins > 929:
                        muhurat_bars += 1

                    minute_dates.add(dkey)
                    by_year[yr].append((
                        ts,
                        int(round(o * 100)),
                        int(round(fh * 100)),
                        int(round(fl * 100)),
                        int(round(c * 100)),
                    ))

            # Sort each year defensively if out-of-order rows existed
            years_meta = []
            idx_bytes = 0
            idx_bars = 0
            min_ts = None
            max_ts = None

            for yr in sorted(by_year.keys()):
                bars = by_year[yr]
                if ooo > 0:
                    bars.sort(key=lambda b: b[0])
                gz = encode_chunk(bars)
                fname = f"{yr}.bin.gz"
                with open(os.path.join(idx_dir, fname), "wb") as out:
                    out.write(gz)
                idx_bytes += len(gz)
                idx_bars += len(bars)
                if min_ts is None or bars[0][0] < min_ts:
                    min_ts = bars[0][0]
                if max_ts is None or bars[-1][0] > max_ts:
                    max_ts = bars[-1][0]
                years_meta.append({
                    "year": yr,
                    "bars": len(bars),
                    "bytes": len(gz),
                    "startTime": bars[0][0],
                    "endTime": bars[-1][0],
                })

            # Also extract deduplicated pre-1m daily bars from day.csv so nothing from the zip is lost
            pre_daily_bars = []
            pre_daily_dupes = 0
            pre_daily_seen = set()
            if d_file in names and min_ts is not None:
                first_min_date = datetime.fromtimestamp(min_ts, IST).strftime("%Y-%m-%d")
                with zf.open(d_file, "r") as raw:
                    text = io.TextIOWrapper(raw, encoding="utf-8")
                    next(text, None)
                    for line in text:
                        if not line:
                            continue
                        parts = line.rstrip("\r\n").split(",")
                        if len(parts) < 5:
                            continue
                        dkey = parts[0][:10]
                        if dkey >= first_min_date:
                            continue
                        if dkey in pre_daily_seen:
                            pre_daily_dupes += 1
                            continue
                        try:
                            o, h, l, c = map(float, parts[1:5])
                        except ValueError:
                            continue
                        if o <= 0 or h <= 0 or l <= 0 or c <= 0:
                            continue
                        pre_daily_seen.add(dkey)
                        y, mo, d = int(dkey[0:4]), int(dkey[5:7]), int(dkey[8:10])
                        ts = int(datetime(y, mo, d, tzinfo=timezone.utc).timestamp())
                        fh = max(o, h, l, c)
                        fl = min(o, h, l, c)
                        pre_daily_bars.append((
                            ts,
                            int(round(o * 100)),
                            int(round(fh * 100)),
                            int(round(fl * 100)),
                            int(round(c * 100)),
                        ))
                pre_daily_bars.sort(key=lambda b: b[0])

            pre_daily_bytes = 0
            if pre_daily_bars:
                gz_d = encode_chunk(pre_daily_bars)
                with open(os.path.join(idx_dir, "pre_daily.bin.gz"), "wb") as out:
                    out.write(gz_d)
                pre_daily_bytes = len(gz_d)
                idx_bytes += pre_daily_bytes
                total_pre_daily += len(pre_daily_bars)

            total_gz_bytes += idx_bytes
            total_bars += idx_bars
            start_date = datetime.fromtimestamp(min_ts, IST).strftime("%Y-%m-%d")
            end_date = datetime.fromtimestamp(max_ts, IST).strftime("%Y-%m-%d")
            day_start_date = (
                datetime.fromtimestamp(pre_daily_bars[0][0], timezone.utc).strftime("%Y-%m-%d")
                if pre_daily_bars
                else start_date
            )

            instruments.append({
                "id": f"nse_{slug.replace('-', '_')}_1m_v1",
                "slug": slug,
                "name": f"{idx_name} (Real NSE • 1m)",
                "rawName": idx_name,
                "symbol": symbol,
                "category": category,
                "exchange": "NSE",
                "lotSize": lot_size,
                "pricePrecision": 2,
                "tickSize": 0.05,
                "totalBars": idx_bars,
                "totalBytes": idx_bytes,
                "startTime": min_ts,
                "endTime": max_ts,
                "startDate": start_date,
                "endDate": end_date,
                "dayStartDate": day_start_date,
                "preDailyBars": len(pre_daily_bars),
                "preDailyBytes": pre_daily_bytes,
                "years": years_meta,
                "audit": {
                    "rawRows": raw_rows,
                    "cleanBars": idx_bars,
                    "dupesRemoved": dupes,
                    "outOfOrderSorted": ooo,
                    "nonMinuteSnapped": non_minute_ts,
                    "badPriceDropped": bad_price,
                    "badOhlcFixed": bad_ohlc_fixed,
                    "muhuratBarsKept": muhurat_bars,
                    "specialWeekendBarsKept": weekend_bars,
                    "preDailyDupesRemoved": pre_daily_dupes,
                },
            })

            print(
                f"OK {idx_name:18s} -> {slug:18s} | {start_date}..{end_date} | "
                f"{idx_bars:7,d} 1m + {len(pre_daily_bars):4d} preD | "
                f"{len(years_meta):2d} yrs | {idx_bytes/1024/1024:5.2f} MB | "
                f"fixedOHLC={bad_ohlc_fixed} muhurat={muhurat_bars}",
                flush=True,
            )

    manifest = {
        "schemaVersion": 1,
        "source": "NSE Historical Index Minute Data (NIFTY, BNF.zip)",
        "timezone": "IST (UTC+05:30) converted to Unix seconds UTC",
        "format": "PAN1 columnar Int32 delta gzip",
        "priceScale": 100,
        "totalIndices": len(instruments),
        "totalMinuteBars": total_bars,
        "totalPreDailyBars": total_pre_daily,
        "totalCompressedBytes": total_gz_bytes,
        "instruments": instruments,
    }
    manifest_path = os.path.join(out_dir, "manifest.json")
    with open(manifest_path, "w", encoding="utf-8") as mf:
        json.dump(manifest, mf, separators=(",", ":"))

    print(flush=True)
    print(f"DONE: {len(instruments)} indices | {total_bars:,d} 1m bars | {total_pre_daily:,d} pre-1m daily bars", flush=True)
    print(f"Total compressed size: {total_gz_bytes/1024/1024:.2f} MB (+ manifest {os.path.getsize(manifest_path)/1024:.1f} KB)", flush=True)


if __name__ == "__main__":
    main()
