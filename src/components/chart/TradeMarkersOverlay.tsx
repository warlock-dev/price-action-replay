import React, { useEffect, useRef } from 'react';
import { IChartApi, ISeriesApi, Logical } from 'lightweight-charts';
import { useTradingStore } from '../../store/useTradingStore';
import { findLastIndexAtOrBefore } from '../../data/resampler';
import { formatMoney, formatPrice } from '../../utils/format';

interface TradeMarkersOverlayProps {
  chart: IChartApi | null;
  series: ISeriesApi<'Candlestick'> | null;
  width: number;
  height: number;
}

interface DrawItem {
  side: 'buy' | 'sell';
  entryTime: number;
  entryPrice: number;
  exitTime: number;
  exitPrice: number;
  isOpen: boolean;
  label: string;
  exitLabel: string;
  pnl: number;
}

function drawPill(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  bg: string,
  fg: string,
  border: string,
  maxW: number
) {
  ctx.font = '600 10px "JetBrains Mono", monospace';
  const padX = 5;
  const h = 16;
  const tw = ctx.measureText(text).width;
  const w = tw + padX * 2;
  let px = x - w / 2;
  if (px < 4) px = 4;
  if (px + w > maxW - 4) px = maxW - w - 4;
  const py = y - h / 2;

  ctx.beginPath();
  ctx.roundRect(px, py, w, h, 3);
  ctx.fillStyle = bg;
  ctx.fill();
  ctx.lineWidth = 1;
  ctx.strokeStyle = border;
  ctx.stroke();

  ctx.fillStyle = fg;
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  ctx.fillText(text, px + padX, py + h / 2 + 0.5);
}

/**
 * Synchronized 60fps HTML5 canvas overlay showing exact entry→exit trade markers
 * and connecting lines on the chart for open positions, completed session trades,
 * and reviewed drills. Automatically respects rewind cursor and clears on Next Drill.
 */
export const TradeMarkersOverlay: React.FC<TradeMarkersOverlayProps> = ({
  chart,
  series,
  width,
  height,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const positions = useTradingStore((s) => s.positions);
  const closedTrades = useTradingStore((s) => s.closedTrades);
  const displayCandles = useTradingStore((s) => s.displayCandles);
  const replay = useTradingStore((s) => s.replay);
  const currency = useTradingStore((s) => s.account.currency);
  const precision = useTradingStore((s) => s.datasetMeta.pricePrecision);
  const reviewTradeOverlay = useTradingStore((s) => s.reviewTradeOverlay);
  const chartTradesSinceTime = useTradingStore((s) => s.chartTradesSinceTime);
  const activeDrillId = useTradingStore((s) => (s.activeDrill?.active ? s.activeDrill.id : undefined));

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !chart || !series || width <= 0 || height <= 0) return;

    let rafId: number | null = null;
    const render = () => {
      rafId = null;
      const dpr = window.devicePixelRatio || 1;
      if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
        canvas.width = Math.round(width * dpr);
        canvas.height = Math.round(height * dpr);
      }
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);

      if (displayCandles.length === 0) return;

      const pane = chart.paneSize();
      const plotW = pane.width || width - 70;
      const plotH = pane.height || height - 28;
      if (plotW <= 0 || plotH <= 0) return;

      ctx.save();
      ctx.beginPath();
      ctx.rect(0, 0, plotW, plotH);
      ctx.clip();

      const lastBar = displayCandles[displayCandles.length - 1];
      const cursorTime = replay.active && replay.cursorTime !== null ? replay.cursorTime : lastBar.time;
      const items: DrawItem[] = [];

      // 1. Review overlay from a past drill record (always visible when reviewing that drill)
      if (reviewTradeOverlay) {
        items.push({
          side: reviewTradeOverlay.side,
          entryTime: reviewTradeOverlay.entryTime,
          entryPrice: reviewTradeOverlay.entryPrice,
          exitTime: reviewTradeOverlay.exitTime,
          exitPrice: reviewTradeOverlay.exitPrice,
          isOpen: false,
          label: `${reviewTradeOverlay.side === 'buy' ? 'BUY' : 'SELL'} @ ${formatPrice(reviewTradeOverlay.entryPrice, precision)}`,
          exitLabel: `${reviewTradeOverlay.exitReason ? `${reviewTradeOverlay.exitReason === 'Take Profit' ? 'TP' : reviewTradeOverlay.exitReason === 'Stop Loss' ? 'SL' : 'EXIT'} ` : ''}${formatMoney(reviewTradeOverlay.netPnL, currency, { signed: true, decimals: 0 })}`,
          pnl: reviewTradeOverlay.netPnL,
        });
      }

      // 2. Open positions up to cursorTime
      for (const pos of positions) {
        if (pos.entryTime > cursorTime) continue;
        if (activeDrillId !== undefined && pos.drillId !== activeDrillId) continue;
        if (chartTradesSinceTime !== null && pos.entryTime < chartTradesSinceTime) continue;
        items.push({
          side: pos.side,
          entryTime: pos.entryTime,
          entryPrice: pos.entryPrice,
          exitTime: lastBar.time,
          exitPrice: lastBar.close,
          isOpen: true,
          label: `${pos.side === 'buy' ? 'BUY' : 'SELL'} @ ${formatPrice(pos.entryPrice, precision)}`,
          exitLabel: '',
          pnl: pos.unrealizedPnL,
        });
      }

      // 3. Closed trades up to cursorTime (most recent 40 for clean readability)
      let closedShown = 0;
      for (const t of closedTrades) {
        if (closedShown >= 40) break;
        if (t.entryTime > cursorTime || t.exitTime > cursorTime) continue;
        if (activeDrillId !== undefined && t.drillId !== activeDrillId) continue;
        if (chartTradesSinceTime !== null && t.entryTime < chartTradesSinceTime) continue;
        if (reviewTradeOverlay && Math.abs(t.entryTime - reviewTradeOverlay.entryTime) < 60 && Math.abs(t.entryPrice - reviewTradeOverlay.entryPrice) < 0.01) {
          continue;
        }
        closedShown += 1;
        const tag =
          t.exitReason === 'Take Profit'
            ? 'TP'
            : t.exitReason === 'Stop Loss'
              ? 'SL'
              : t.exitReason === 'Breakeven SL'
                ? 'BE'
                : 'EXIT';
        items.push({
          side: t.side,
          entryTime: t.entryTime,
          entryPrice: t.entryPrice,
          exitTime: t.exitTime,
          exitPrice: t.exitPrice,
          isOpen: false,
          label: `${t.side === 'buy' ? 'BUY' : 'SELL'} @ ${formatPrice(t.entryPrice, precision)}`,
          exitLabel: `${tag} ${formatMoney(t.netPnL, currency, { signed: true, decimals: 0 })}`,
          pnl: t.netPnL,
        });
      }

      const ts = chart.timeScale();
      const timeToX = (unixSec: number): number | null => {
        const idx = findLastIndexAtOrBefore(displayCandles, unixSec);
        if (idx < 0) return null;
        const x = ts.logicalToCoordinate(idx as Logical);
        return x !== null && Number.isFinite(x) ? x : null;
      };

      for (const item of items) {
        const x1 = timeToX(item.entryTime);
        const y1 = series.priceToCoordinate(item.entryPrice);
        const x2 = timeToX(item.exitTime);
        const y2 = series.priceToCoordinate(item.exitPrice);

        if (x1 === null || y1 === null || !Number.isFinite(y1)) continue;

        const isWin = item.pnl >= 0;
        const lineColor = isWin ? '#26a69a' : '#ef5350';
        const entryColor = item.side === 'buy' ? '#26a69a' : '#ef5350';

        // Connecting dashed line from entry candle → exit/current candle
        if (x2 !== null && y2 !== null && Number.isFinite(y2)) {
          ctx.save();
          ctx.beginPath();
          ctx.setLineDash([5, 4]);
          ctx.lineWidth = item.isOpen ? 1.5 : 2;
          ctx.strokeStyle = isWin ? 'rgba(38, 166, 154, 0.9)' : 'rgba(239, 83, 80, 0.9)';
          ctx.moveTo(x1, y1);
          ctx.lineTo(x2, y2);
          ctx.stroke();
          ctx.restore();
        }

        // Entry arrow triangle & price dot
        const dir = item.side === 'buy' ? 1 : -1; // buy arrow points UP below candle, sell points DOWN above
        ctx.beginPath();
        ctx.arc(x1, y1, 4, 0, Math.PI * 2);
        ctx.fillStyle = entryColor;
        ctx.fill();
        ctx.lineWidth = 1.5;
        ctx.strokeStyle = '#131722';
        ctx.stroke();

        const triY = y1 + dir * 13;
        ctx.beginPath();
        ctx.moveTo(x1, y1 + dir * 5);
        ctx.lineTo(x1 - 5, triY);
        ctx.lineTo(x1 + 5, triY);
        ctx.closePath();
        ctx.fillStyle = entryColor;
        ctx.fill();

        drawPill(
          ctx,
          item.label,
          x1,
          y1 + dir * 25,
          '#1e222d',
          '#f1f5f9',
          entryColor,
          plotW
        );

        // Exit marker dot & PnL pill for closed trades
        if (!item.isOpen && x2 !== null && y2 !== null && Number.isFinite(y2)) {
          ctx.beginPath();
          ctx.arc(x2, y2, 4.5, 0, Math.PI * 2);
          ctx.fillStyle = lineColor;
          ctx.fill();
          ctx.lineWidth = 1.5;
          ctx.strokeStyle = '#131722';
          ctx.stroke();

          const exitOffset = y2 <= y1 ? -16 : 16;
          drawPill(
            ctx,
            item.exitLabel,
            x2,
            y2 + exitOffset,
            isWin ? '#112e2b' : '#331719',
            isWin ? '#5eead4' : '#fca5a5',
            lineColor,
            plotW
          );
        }
      }

      ctx.restore();
    };

    const schedule = () => {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(render);
    };

    render();
    const ts = chart.timeScale();
    ts.subscribeVisibleLogicalRangeChange(schedule);
    const onPointer = (e: PointerEvent) => {
      if (e.buttons === 1) schedule();
    };
    window.addEventListener('pointermove', onPointer);

    return () => {
      ts.unsubscribeVisibleLogicalRangeChange(schedule);
      window.removeEventListener('pointermove', onPointer);
      if (rafId !== null) cancelAnimationFrame(rafId);
    };
  }, [
    chart,
    series,
    width,
    height,
    positions,
    closedTrades,
    displayCandles,
    replay.active,
    replay.cursorTime,
    currency,
    precision,
    reviewTradeOverlay,
    chartTradesSinceTime,
    activeDrillId,
  ]);

  return (
    <canvas
      ref={canvasRef}
      style={{ width, height }}
      className="absolute inset-0 pointer-events-none z-10"
    />
  );
};
