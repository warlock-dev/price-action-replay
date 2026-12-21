# PA Replay — Price Action Charting & Bar-Replay Trading Simulator

A high-performance, browser-based TradingView-style charting and bar-replay simulator focused exclusively on **pure price action, supply/demand zones, and manual trade execution**.

## Features

- **Historical Data & Multi-Timeframe Engine**
  - Drag-and-drop CSV importer with flexible column mapping (Unix s/ms, ISO-8601, `DD-MM-YYYY`, IST/UTC, split Date/Time columns).
  - Preloaded 15-session NIFTY 50 1-minute sample dataset (5,625 OHLCV bars).
  - On-the-fly OHLCV resampling (`1m` → `5m`, `15m`, `45m`, `1H`, `4H`, `1D`) with replay cutoff isolation (zero future leakage).
  - UTC / Local (IST) display timezone toggle.
- **Pure Price Action Drawing Suite**
  - Synchronized DPR-scaled HTML5 `<canvas>` overlay locked to `(time, price)` coordinates.
  - Supply/Demand Rectangles (Extend Right, 50% equilibrium midline, opacity, inline labels).
  - Trendlines, Horizontal Lines & Rays with Y-axis price pills.
  - Customizable Fibonacci Retracements & Extensions.
  - Long/Short Risk:Reward Position Boxes with one-click **Place Order from Box**.
  - Magnet OHLC snap, Lock/Hide/Delete, and Undo/Redo (`Ctrl+Z` / `Ctrl+Y`).
- **Bar Replay & Paper Execution**
  - Scissors Cut Tool to jump to any historical candle and mask future bars.
  - Playback controls (`0.5x`–`10x`), step forward/back (`Left`/`Right` arrows, `Shift+Right` fast-forward, `Space` play/pause).
  - Market, Limit, and Stop orders with gap-aware fills and configurable intra-bar SL/TP conflict rules (Conservative SL-first default / Optimistic TP-first).
  - Draggable SL/TP lines on chart, one-click Breakeven (`BE`), Partial Close (`50%`), and `Close All`.
- **Journal & Performance Analytics**
  - Tabbed drawer: Open Positions, Pending Orders, Trade History, Analytics.
  - Auto-computed Win Rate, Profit Factor, Net PnL, Average R:R, Max Drawdown, Expectancy, Streaks, and SVG Equity Curve.
  - Export Trade Log and Equity Curve to CSV.
- **Client-Side Persistence**
  - IndexedDB for large uploaded OHLCV datasets; `localStorage` for drawings, account state, orders, and trade history.

## Keyboard Shortcuts

| Shortcut | Action |
| --- | --- |
| `Alt+H` | Horizontal Line |
| `Alt+T` | Trendline |
| `Alt+F` | Fibonacci Retracement |
| `Alt+R` | Supply/Demand Rectangle |
| `Alt+M` | Toggle Magnet Snap |
| `Space` | Play / Pause Replay |
| `Right Arrow` | Step Forward 1 Bar |
| `Shift+Right` | Fast-Forward 5 Bars |
| `Left Arrow` | Step Back 1 Bar |
| `Ctrl+Z` / `Ctrl+Y` | Undo / Redo Drawing |
| `Del` / `Backspace` | Delete Selected Drawing |
| `Esc` | Cancel Tool / Deselect |

## Local Development

```bash
npm install
npm run dev
```

Build for production:

```bash
npm run build
```
