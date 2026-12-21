import React, { useCallback, useEffect, useRef, useState } from 'react';
import { IChartApi, ISeriesApi } from 'lightweight-charts';
import {
  AnchorPoint,
  DEFAULT_FIB_LEVELS,
  DrawingObject,
  DrawingTool,
  FibRetracementDrawing,
  HorizontalLineDrawing,
  HorizontalRayDrawing,
  LineStyle,
  PositionBoxDrawing,
  RectangleDrawing,
  TIMEFRAME_SECONDS,
  TrendlineDrawing,
} from '../../types/trading';
import { useTradingStore } from '../../store/useTradingStore';
import {
  ChartCoordContext,
  computePositionBoxMetrics,
  getDrawingHandles,
  hexToRgba,
  hitTestDrawing,
  hitTestHandle,
  priceToY,
  snapAnchorToOhlc,
  timeToX,
  xToTime,
  yToPrice,
} from './drawingMath';
import { createId } from '../../utils/id';
import { formatMoney, formatPrice } from '../../utils/format';

interface DrawingOverlayProps {
  chart: IChartApi | null;
  series: ISeriesApi<'Candlestick'> | null;
  width: number;
  height: number;
}

type InteractionState =
  | { mode: 'none' }
  | { mode: 'creating'; tool: DrawingTool; start: AnchorPoint; current: AnchorPoint; startedAtPx: { x: number; y: number }; dragged: boolean }
  | { mode: 'dragging-handle'; drawingId: string; handleId: string; snapshot: DrawingObject[]; original: DrawingObject }
  | { mode: 'moving-drawing'; drawingId: string; startAnchor: AnchorPoint; snapshot: DrawingObject[]; original: DrawingObject };

const PRICE_AXIS_WIDTH = 70;

function applyLineStyle(ctx2d: CanvasRenderingContext2D, style: LineStyle) {
  if (style === 'dashed') ctx2d.setLineDash([7, 5]);
  else if (style === 'dotted') ctx2d.setLineDash([2, 3]);
  else ctx2d.setLineDash([]);
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

export const DrawingOverlay: React.FC<DrawingOverlayProps> = ({ chart, series, width, height }) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const rafRef = useRef<number | null>(null);
  const interactionRef = useRef<InteractionState>({ mode: 'none' });
  const hoverRef = useRef<{ x: number; y: number; snapped?: { x: number; y: number; label: string } } | null>(null);
  const [cursorStyle, setCursorStyle] = useState<string>('default');
  const [inlineEdit, setInlineEdit] = useState<{ id: string; x: number; y: number; value: string } | null>(null);

  const activeTool = useTradingStore((s) => s.activeTool);
  const hideAllDrawings = useTradingStore((s) => s.hideAllDrawings);
  const selectingCut = useTradingStore((s) => s.replay.selectingCut);
  const drawings = useTradingStore((s) => s.drawings);
  const selectedDrawingId = useTradingStore((s) => s.selectedDrawingId);
  const displayCandles = useTradingStore((s) => s.displayCandles);
  const timeframe = useTradingStore((s) => s.timeframe);

  const getCoordCtx = useCallback((): ChartCoordContext | null => {
    if (!chart || !series || width <= 0 || height <= 0) return null;
    const state = useTradingStore.getState();
    return {
      chart,
      series,
      candles: state.displayCandles,
      timeframe: state.timeframe,
      width: Math.max(0, width - PRICE_AXIS_WIDTH),
      height,
    };
  }, [chart, series, width, height]);

  const drawPricePill = (
    c2d: CanvasRenderingContext2D,
    y: number,
    price: number,
    color: string,
    precision: number,
    totalWidth: number
  ) => {
    const label = formatPrice(price, precision);
    const pillH = 18;
    const pillW = PRICE_AXIS_WIDTH - 4;
    const x = totalWidth - PRICE_AXIS_WIDTH + 2;
    c2d.save();
    c2d.fillStyle = color;
    drawRoundedRect(c2d, x, y - pillH / 2, pillW, pillH, 3);
    c2d.fill();
    c2d.fillStyle = '#ffffff';
    c2d.font = '600 10px "JetBrains Mono", monospace';
    c2d.textAlign = 'center';
    c2d.textBaseline = 'middle';
    c2d.fillText(label, x + pillW / 2, y + 0.5);
    c2d.restore();
  };

  const renderDrawingObject = useCallback(
    (c2d: CanvasRenderingContext2D, ctx: ChartCoordContext, d: DrawingObject, isSelected: boolean) => {
      if (d.hidden) return;
      const state = useTradingStore.getState();
      const precision = state.datasetMeta.pricePrecision;
      const plotW = ctx.width;

      c2d.save();
      c2d.beginPath();
      c2d.rect(0, 0, plotW, ctx.height);
      c2d.clip();

      switch (d.type) {
        case 'hline': {
          const y = priceToY(ctx, d.price);
          if (y === null) break;
          c2d.strokeStyle = d.color;
          c2d.lineWidth = d.lineWidth;
          applyLineStyle(c2d, d.lineStyle);
          c2d.beginPath();
          c2d.moveTo(0, Math.round(y) + 0.5);
          c2d.lineTo(plotW, Math.round(y) + 0.5);
          c2d.stroke();
          c2d.setLineDash([]);
          if (d.label) {
            c2d.font = '500 11px Inter, sans-serif';
            c2d.fillStyle = d.color;
            c2d.textAlign = 'left';
            c2d.textBaseline = 'bottom';
            c2d.fillText(d.label, 8, y - 4);
          }
          c2d.restore();
          drawPricePill(c2d, y, d.price, d.color, precision, width);
          c2d.save();
          break;
        }

        case 'hray': {
          const x = timeToX(ctx, d.anchor.time);
          const y = priceToY(ctx, d.anchor.price);
          if (x === null || y === null) break;
          c2d.strokeStyle = d.color;
          c2d.lineWidth = d.lineWidth;
          applyLineStyle(c2d, d.lineStyle);
          c2d.beginPath();
          c2d.moveTo(x, Math.round(y) + 0.5);
          c2d.lineTo(plotW, Math.round(y) + 0.5);
          c2d.stroke();
          c2d.setLineDash([]);
          // Origin dot
          c2d.fillStyle = d.color;
          c2d.beginPath();
          c2d.arc(x, y, 3, 0, Math.PI * 2);
          c2d.fill();
          if (d.label) {
            c2d.font = '500 11px Inter, sans-serif';
            c2d.fillStyle = d.color;
            c2d.textAlign = 'left';
            c2d.textBaseline = 'bottom';
            c2d.fillText(d.label, x + 8, y - 4);
          }
          c2d.restore();
          drawPricePill(c2d, y, d.anchor.price, d.color, precision, width);
          c2d.save();
          break;
        }

        case 'trendline': {
          let x1 = timeToX(ctx, d.start.time);
          let y1 = priceToY(ctx, d.start.price);
          let x2 = timeToX(ctx, d.end.time);
          let y2 = priceToY(ctx, d.end.price);
          if (x1 === null || y1 === null || x2 === null || y2 === null) break;

          if (d.extendRight || d.extendLeft) {
            const dx = x2 - x1;
            const dy = y2 - y1;
            if (Math.abs(dx) > 0.001) {
              const slope = dy / dx;
              if (d.extendRight) {
                if (x2 >= x1) {
                  y2 = y1 + slope * (plotW - x1);
                  x2 = plotW;
                } else {
                  y1 = y2 + slope * (plotW - x2);
                  x1 = plotW;
                }
              }
              if (d.extendLeft) {
                if (x1 <= x2) {
                  y1 = y2 + slope * (0 - x2);
                  x1 = 0;
                } else {
                  y2 = y1 + slope * (0 - x1);
                  x2 = 0;
                }
              }
            }
          }

          c2d.strokeStyle = d.color;
          c2d.lineWidth = d.lineWidth;
          applyLineStyle(c2d, d.lineStyle);
          c2d.beginPath();
          c2d.moveTo(x1, y1);
          c2d.lineTo(x2, y2);
          c2d.stroke();
          c2d.setLineDash([]);

          if (d.label) {
            const mx = (x1 + x2) / 2;
            const my = (y1 + y2) / 2;
            c2d.font = '500 11px Inter, sans-serif';
            c2d.fillStyle = d.color;
            c2d.textAlign = 'center';
            c2d.textBaseline = 'bottom';
            c2d.fillText(d.label, mx, my - 6);
          }
          break;
        }

        case 'rectangle': {
          const x1 = timeToX(ctx, d.start.time);
          const y1 = priceToY(ctx, d.start.price);
          const x2 = timeToX(ctx, d.end.time);
          const y2 = priceToY(ctx, d.end.price);
          if (x1 === null || y1 === null || x2 === null || y2 === null) break;

          const left = Math.min(x1, x2);
          const right = d.extendRight ? plotW : Math.max(x1, x2);
          const top = Math.min(y1, y2);
          const bottom = Math.max(y1, y2);
          const rw = Math.max(1, right - left);
          const rh = Math.max(1, bottom - top);

          c2d.fillStyle = hexToRgba(d.fillColor, d.fillOpacity);
          c2d.fillRect(left, top, rw, rh);

          c2d.strokeStyle = hexToRgba(d.borderColor, 0.85);
          c2d.lineWidth = d.borderWidth;
          c2d.strokeRect(left + 0.5, top + 0.5, rw - 1, rh - 1);

          // Equilibrium midline (50% of zone — pure price action gold!)
          c2d.strokeStyle = hexToRgba(d.borderColor, 0.4);
          c2d.lineWidth = 1;
          c2d.setLineDash([4, 4]);
          c2d.beginPath();
          c2d.moveTo(left, (top + bottom) / 2);
          c2d.lineTo(right, (top + bottom) / 2);
          c2d.stroke();
          c2d.setLineDash([]);

          if (d.label) {
            c2d.font = '600 11px Inter, sans-serif';
            c2d.fillStyle = d.textColor || '#e2e8f0';
            c2d.textAlign = d.labelPosition === 'center' ? 'center' : d.labelPosition === 'top-right' ? 'right' : 'left';
            c2d.textBaseline = d.labelPosition === 'center' ? 'middle' : d.labelPosition === 'bottom-left' ? 'bottom' : 'top';
            const lx =
              d.labelPosition === 'center'
                ? left + Math.min(rw, 260) / 2
                : d.labelPosition === 'top-right'
                  ? right - 8
                  : left + 8;
            const ly =
              d.labelPosition === 'center'
                ? (top + bottom) / 2
                : d.labelPosition === 'bottom-left'
                  ? bottom - 6
                  : top + 6;
            c2d.fillText(d.label, lx, ly);
          }
          break;
        }

        case 'fib': {
          const x1 = timeToX(ctx, d.start.time);
          const x2 = timeToX(ctx, d.end.time);
          const yStart = priceToY(ctx, d.start.price);
          const yEnd = priceToY(ctx, d.end.price);
          if (x1 === null || x2 === null || yStart === null || yEnd === null) break;

          const left = Math.min(x1, x2);
          const right = d.extendRight ? plotW : Math.max(x1, x2);
          const diff = d.start.price - d.end.price;
          const visibleLevels = d.levels.filter((l) => l.visible).sort((a, b) => a.ratio - b.ratio);

          // Subtle shaded bands between consecutive visible levels
          if (d.showFill && visibleLevels.length > 1) {
            for (let i = 0; i < visibleLevels.length - 1; i++) {
              const pA = d.end.price + diff * visibleLevels[i].ratio;
              const pB = d.end.price + diff * visibleLevels[i + 1].ratio;
              const yA = priceToY(ctx, pA);
              const yB = priceToY(ctx, pB);
              if (yA === null || yB === null) continue;
              c2d.fillStyle = hexToRgba(visibleLevels[i + 1].color, 0.08);
              c2d.fillRect(left, Math.min(yA, yB), right - left, Math.abs(yB - yA));
            }
          }

          // Diagonal anchor trend guide
          c2d.strokeStyle = 'rgba(120, 123, 134, 0.5)';
          c2d.lineWidth = 1;
          c2d.setLineDash([4, 4]);
          c2d.beginPath();
          c2d.moveTo(x1, yStart);
          c2d.lineTo(x2, yEnd);
          c2d.stroke();
          c2d.setLineDash([]);

          // Horizontal ratio lines + labels
          c2d.font = '500 10.5px "JetBrains Mono", monospace';
          c2d.textBaseline = 'bottom';
          for (const lvl of visibleLevels) {
            const p = d.end.price + diff * lvl.ratio;
            const ly = priceToY(ctx, p);
            if (ly === null) continue;
            c2d.strokeStyle = lvl.color;
            c2d.lineWidth = lvl.ratio === 0.5 || lvl.ratio === 0.618 ? d.lineWidth + 0.5 : d.lineWidth;
            c2d.beginPath();
            c2d.moveTo(left, Math.round(ly) + 0.5);
            c2d.lineTo(right, Math.round(ly) + 0.5);
            c2d.stroke();

            const text = d.showPrices
              ? `${lvl.ratio} (${formatPrice(p, precision)})`
              : `${lvl.ratio}`;
            c2d.fillStyle = lvl.color;
            c2d.textAlign = 'left';
            c2d.fillText(text, left + 4, ly - 2);
          }
          break;
        }

        case 'longPosition':
        case 'shortPosition': {
          const x1 = timeToX(ctx, d.entry.time);
          const x2 = timeToX(ctx, d.endTime);
          const yE = priceToY(ctx, d.entry.price);
          const ySL = priceToY(ctx, d.stopLoss);
          const yTP = priceToY(ctx, d.takeProfit);
          if (x1 === null || x2 === null || yE === null || ySL === null || yTP === null) break;

          const left = Math.min(x1, x2);
          const rw = Math.max(40, Math.abs(x2 - x1));
          const metrics = computePositionBoxMetrics(
            d,
            state.account.balance,
            state.account.defaultRiskPercent
          );

          // Reward box (green)
          c2d.fillStyle = 'rgba(38, 166, 154, 0.22)';
          c2d.fillRect(left, Math.min(yE, yTP), rw, Math.abs(yTP - yE));
          c2d.strokeStyle = 'rgba(38, 166, 154, 0.85)';
          c2d.lineWidth = 1;
          c2d.strokeRect(left + 0.5, Math.min(yE, yTP) + 0.5, rw - 1, Math.abs(yTP - yE));

          // Risk box (red)
          c2d.fillStyle = 'rgba(239, 83, 80, 0.22)';
          c2d.fillRect(left, Math.min(yE, ySL), rw, Math.abs(ySL - yE));
          c2d.strokeStyle = 'rgba(239, 83, 80, 0.85)';
          c2d.lineWidth = 1;
          c2d.strokeRect(left + 0.5, Math.min(yE, ySL) + 0.5, rw - 1, Math.abs(ySL - yE));

          // Entry line
          c2d.strokeStyle = '#d1d4dc';
          c2d.lineWidth = 1.5;
          c2d.beginPath();
          c2d.moveTo(left, Math.round(yE) + 0.5);
          c2d.lineTo(left + rw, Math.round(yE) + 0.5);
          c2d.stroke();

          // Info badges
          c2d.font = '600 10.5px "JetBrains Mono", monospace';
          const tpLabel = `TP +${metrics.rewardPoints.toFixed(precision)} | ${formatMoney(metrics.rewardAmount, state.account.currency, { signed: true, decimals: 0 })}`;
          const slLabel = `SL -${metrics.riskPoints.toFixed(precision)} | ${formatMoney(-metrics.riskAmount, state.account.currency, { signed: true, decimals: 0 })}`;
          const rrLabel = `R:R 1:${metrics.rr.toFixed(2)}  •  Qty ${metrics.quantity}`;

          // Target label chip
          const tpW = c2d.measureText(tpLabel).width + 12;
          c2d.fillStyle = 'rgba(20, 75, 70, 0.92)';
          drawRoundedRect(c2d, left + 6, yTP < yE ? yTP + 4 : yTP - 22, tpW, 18, 3);
          c2d.fill();
          c2d.fillStyle = '#5eead4';
          c2d.textAlign = 'left';
          c2d.textBaseline = 'middle';
          c2d.fillText(tpLabel, left + 12, (yTP < yE ? yTP + 4 : yTP - 22) + 9.5);

          // Stop label chip
          const slW = c2d.measureText(slLabel).width + 12;
          c2d.fillStyle = 'rgba(95, 29, 28, 0.92)';
          drawRoundedRect(c2d, left + 6, ySL > yE ? ySL - 22 : ySL + 4, slW, 18, 3);
          c2d.fill();
          c2d.fillStyle = '#fca5a5';
          c2d.fillText(slLabel, left + 12, (ySL > yE ? ySL - 22 : ySL + 4) + 9.5);

          // Center R:R pill right on entry
          const rrW = c2d.measureText(rrLabel).width + 14;
          const rrX = left + Math.max(4, (rw - rrW) / 2);
          c2d.fillStyle = '#1e222d';
          drawRoundedRect(c2d, rrX, yE - 9.5, rrW, 19, 3);
          c2d.fill();
          c2d.strokeStyle = isSelected ? '#2962ff' : '#363c4e';
          c2d.lineWidth = 1;
          c2d.stroke();
          c2d.fillStyle = '#f8fafc';
          c2d.textAlign = 'center';
          c2d.fillText(rrLabel, rrX + rrW / 2, yE + 0.5);
          break;
        }
      }

      c2d.restore();

      // Render crisp TradingView anchor handles when selected
      if (isSelected && !d.locked) {
        const handles = getDrawingHandles(ctx, d);
        for (const h of handles) {
          c2d.save();
          c2d.fillStyle = '#131722';
          c2d.strokeStyle = '#2962ff';
          c2d.lineWidth = 2;
          c2d.beginPath();
          c2d.arc(h.x, h.y, 4.5, 0, Math.PI * 2);
          c2d.fill();
          c2d.stroke();
          c2d.restore();
        }
      }
    },
    [width]
  );

  const buildTempDrawing = useCallback(
    (tool: DrawingTool, start: AnchorPoint, end: AnchorPoint): DrawingObject | null => {
      const base = {
        id: '__preview__',
        locked: false,
        hidden: false,
        createdAt: Date.now(),
        zIndex: 9999,
      };
      const tfSec = TIMEFRAME_SECONDS[useTradingStore.getState().timeframe];

      switch (tool) {
        case 'rectangle':
          return {
            ...base,
            type: 'rectangle',
            start,
            end,
            fillColor: '#2962ff',
            fillOpacity: 0.18,
            borderColor: '#2962ff',
            borderWidth: 1,
            extendRight: true,
            labelPosition: 'top-left',
            textColor: '#d1d4dc',
          } as RectangleDrawing;
        case 'trendline':
          return {
            ...base,
            type: 'trendline',
            start,
            end,
            color: '#2962ff',
            lineWidth: 2,
            lineStyle: 'solid',
            extendRight: false,
            extendLeft: false,
          } as TrendlineDrawing;
        case 'fib':
          return {
            ...base,
            type: 'fib',
            start,
            end,
            levels: DEFAULT_FIB_LEVELS.map((l) => ({ ...l })),
            extendRight: true,
            showPrices: true,
            showFill: true,
            lineWidth: 1,
          } as FibRetracementDrawing;
        case 'longPosition':
        case 'shortPosition': {
          const isLong = tool === 'longPosition';
          const priceSpan = Math.max(Math.abs(end.price - start.price), start.price * 0.0012);
          const endTime = Math.max(end.time, start.time + tfSec * 12);
          const stopLoss = isLong ? start.price - priceSpan * 0.5 : start.price + priceSpan * 0.5;
          const takeProfit = isLong ? start.price + priceSpan : start.price - priceSpan;
          return {
            ...base,
            type: tool,
            entry: start,
            endTime,
            stopLoss,
            takeProfit,
            quantity: 0,
          } as PositionBoxDrawing;
        }
        default:
          return null;
      }
    },
    []
  );

  // Main high-DPI canvas render frame
  const renderFrame = useCallback(() => {
    const canvas = canvasRef.current;
    const coordCtx = getCoordCtx();
    if (!canvas || !coordCtx) return;

    const dpr = window.devicePixelRatio || 1;
    if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
    }

    const c2d = canvas.getContext('2d');
    if (!c2d) return;

    c2d.setTransform(dpr, 0, 0, dpr, 0, 0);
    c2d.clearRect(0, 0, width, height);

    const state = useTradingStore.getState();

    // 1. Committed drawings
    if (!state.hideAllDrawings) {
      for (const d of state.drawings) {
        renderDrawingObject(c2d, coordCtx, d, d.id === state.selectedDrawingId);
      }
    }

    // 2. Active creation preview
    const inter = interactionRef.current;
    if (inter.mode === 'creating') {
      const temp = buildTempDrawing(inter.tool, inter.start, inter.current);
      if (temp) {
        renderDrawingObject(c2d, coordCtx, temp, true);
      }
    }

    // 3. Replay Cut Tool vertical scissors line + masked right shade
    if (state.replay.selectingCut && hoverRef.current) {
      const hx = Math.min(coordCtx.width, Math.max(0, hoverRef.current.x));
      c2d.save();
      c2d.fillStyle = 'rgba(19, 23, 34, 0.58)';
      c2d.fillRect(hx, 0, coordCtx.width - hx, height);
      c2d.strokeStyle = '#2962ff';
      c2d.lineWidth = 2;
      c2d.setLineDash([5, 4]);
      c2d.beginPath();
      c2d.moveTo(hx, 0);
      c2d.lineTo(hx, height);
      c2d.stroke();
      c2d.setLineDash([]);

      // Small "Cut here" pill badge
      const txt = 'Click to start replay';
      c2d.font = '600 11px Inter, sans-serif';
      const tw = c2d.measureText(txt).width + 16;
      const bx = hx + tw + 12 > coordCtx.width ? hx - tw - 8 : hx + 8;
      c2d.fillStyle = '#2962ff';
      drawRoundedRect(c2d, bx, 16, tw, 24, 4);
      c2d.fill();
      c2d.fillStyle = '#ffffff';
      c2d.textAlign = 'left';
      c2d.textBaseline = 'middle';
      c2d.fillText(txt, bx + 8, 28.5);
      c2d.restore();
    }

    // 4. Magnet snap ring indicator
    if (
      hoverRef.current?.snapped &&
      state.activeTool !== 'cursor' &&
      state.activeTool !== 'crosshair' &&
      state.activeTool !== 'cut'
    ) {
      const { x, y, label } = hoverRef.current.snapped;
      c2d.save();
      c2d.strokeStyle = '#f59e0b';
      c2d.lineWidth = 1.5;
      c2d.beginPath();
      c2d.arc(x, y, 6, 0, Math.PI * 2);
      c2d.stroke();
      c2d.fillStyle = '#f59e0b';
      c2d.font = '700 9px "JetBrains Mono", monospace';
      c2d.fillText(label, x + 9, y - 6);
      c2d.restore();
    }
  }, [getCoordCtx, width, height, renderDrawingObject, buildTempDrawing]);

  const scheduleRender = useCallback(() => {
    if (rafRef.current !== null) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null;
      renderFrame();
    });
  }, [renderFrame]);

  // Re-render whenever chart pans/zooms or store state affecting drawings changes
  useEffect(() => {
    scheduleRender();
  }, [drawings, selectedDrawingId, displayCandles, timeframe, hideAllDrawings, selectingCut, width, height, scheduleRender]);

  useEffect(() => {
    if (!chart) return;
    const ts = chart.timeScale();
    const onRange = () => scheduleRender();
    ts.subscribeVisibleLogicalRangeChange(onRange);
    ts.subscribeVisibleTimeRangeChange(onRange);
    return () => {
      ts.unsubscribeVisibleLogicalRangeChange(onRange);
      ts.unsubscribeVisibleTimeRangeChange(onRange);
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    };
  }, [chart, scheduleRender]);

  // Re-render also on vertical price axis drag inside underlying canvas
  useEffect(() => {
    const onGlobalMove = (e: MouseEvent) => {
      if (e.buttons === 1) scheduleRender();
    };
    window.addEventListener('mousemove', onGlobalMove);
    return () => window.removeEventListener('mousemove', onGlobalMove);
  }, [scheduleRender]);

  const getLocalCoords = (e: React.PointerEvent | React.MouseEvent) => {
    const rect = canvasRef.current?.getBoundingClientRect();
    if (!rect) return { x: 0, y: 0 };
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  };

  const commitCreatedDrawing = (tool: DrawingTool, start: AnchorPoint, end: AnchorPoint) => {
    const temp = buildTempDrawing(tool, start, end);
    if (!temp) return;
    const finalDrawing: DrawingObject = {
      ...temp,
      id: createId('drw'),
      createdAt: Date.now(),
      zIndex: useTradingStore.getState().drawings.length + 1,
    };
    useTradingStore.getState().addDrawing(finalDrawing);
  };

  const handlePointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    const coordCtx = getCoordCtx();
    if (!coordCtx) return;

    const { x, y } = getLocalCoords(e);
    const state = useTradingStore.getState();

    // 1. Cut Tool (Bar Replay Start)
    if (state.replay.selectingCut) {
      const t = xToTime(coordCtx, x);
      if (t !== null) {
        state.startReplayAtTime(t);
      }
      return;
    }

    // 2. If completing a two-click drawing already in progress
    if (interactionRef.current.mode === 'creating') {
      const inter = interactionRef.current;
      const snap = snapAnchorToOhlc(coordCtx, x, y, state.magnetMode);
      const endAnchor = snap?.anchor ?? inter.current;
      commitCreatedDrawing(inter.tool, inter.start, endAnchor);
      interactionRef.current = { mode: 'none' };
      scheduleRender();
      return;
    }

    // 3. Single-click tools (Horizontal Line / Ray)
    if (state.activeTool === 'hline') {
      const snap = snapAnchorToOhlc(coordCtx, x, y, state.magnetMode);
      const price = snap?.anchor.price ?? yToPrice(coordCtx, y);
      if (price !== null) {
        const d: HorizontalLineDrawing = {
          id: createId('drw'),
          type: 'hline',
          price,
          color: '#2962ff',
          lineWidth: 1,
          lineStyle: 'solid',
          locked: false,
          hidden: false,
          createdAt: Date.now(),
          zIndex: state.drawings.length + 1,
        };
        state.addDrawing(d);
      }
      return;
    }

    if (state.activeTool === 'hray') {
      const snap = snapAnchorToOhlc(coordCtx, x, y, state.magnetMode);
      if (snap) {
        const d: HorizontalRayDrawing = {
          id: createId('drw'),
          type: 'hray',
          anchor: snap.anchor,
          color: '#f59e0b',
          lineWidth: 1,
          lineStyle: 'dashed',
          locked: false,
          hidden: false,
          createdAt: Date.now(),
          zIndex: state.drawings.length + 1,
        };
        state.addDrawing(d);
      }
      return;
    }

    // 4. Two-point drawing tools (Rectangle, Trendline, Fib, Long/Short Position)
    if (
      state.activeTool === 'rectangle' ||
      state.activeTool === 'trendline' ||
      state.activeTool === 'fib' ||
      state.activeTool === 'longPosition' ||
      state.activeTool === 'shortPosition'
    ) {
      const snap = snapAnchorToOhlc(coordCtx, x, y, state.magnetMode);
      if (snap) {
        interactionRef.current = {
          mode: 'creating',
          tool: state.activeTool,
          start: snap.anchor,
          current: snap.anchor,
          startedAtPx: { x, y },
          dragged: false,
        };
        (e.target as HTMLElement).setPointerCapture?.(e.pointerId);
        scheduleRender();
      }
      return;
    }

    // 5. Cursor mode: check selected drawing handles first
    if (state.selectedDrawingId && !state.hideAllDrawings) {
      const sel = state.drawings.find((d) => d.id === state.selectedDrawingId);
      if (sel && !sel.locked && !sel.hidden) {
        const handle = hitTestHandle(getDrawingHandles(coordCtx, sel), x, y);
        if (handle) {
          interactionRef.current = {
            mode: 'dragging-handle',
            drawingId: sel.id,
            handleId: handle.id,
            snapshot: JSON.parse(JSON.stringify(state.drawings)),
            original: JSON.parse(JSON.stringify(sel)),
          };
          (e.target as HTMLElement).setPointerCapture?.(e.pointerId);
          return;
        }
      }
    }

    // 6. Hit-test drawing bodies (reverse z-order)
    if (!state.hideAllDrawings) {
      for (let i = state.drawings.length - 1; i >= 0; i--) {
        const d = state.drawings[i];
        if (hitTestDrawing(coordCtx, d, x, y)) {
          state.selectDrawing(d.id);
          if (!d.locked) {
            const t = xToTime(coordCtx, x);
            const p = yToPrice(coordCtx, y);
            if (t !== null && p !== null) {
              interactionRef.current = {
                mode: 'moving-drawing',
                drawingId: d.id,
                startAnchor: { time: t, price: p },
                snapshot: JSON.parse(JSON.stringify(state.drawings)),
                original: JSON.parse(JSON.stringify(d)),
              };
              (e.target as HTMLElement).setPointerCapture?.(e.pointerId);
            }
          }
          scheduleRender();
          return;
        }
      }
    }

    // Clicked empty chart area -> deselect
    if (state.selectedDrawingId) {
      state.selectDrawing(null);
      scheduleRender();
    }
  };

  const handlePointerMove = (e: React.PointerEvent) => {
    const coordCtx = getCoordCtx();
    if (!coordCtx) return;
    const { x, y } = getLocalCoords(e);
    const state = useTradingStore.getState();

    // Update hover + magnet snap preview
    const snap = snapAnchorToOhlc(coordCtx, x, y, state.magnetMode);
    if (snap?.snapped) {
      const sx = timeToX(coordCtx, snap.anchor.time);
      const sy = priceToY(coordCtx, snap.anchor.price);
      hoverRef.current = {
        x,
        y,
        snapped: sx !== null && sy !== null ? { x: sx, y: sy, label: snap.label ?? '' } : undefined,
      };
    } else {
      hoverRef.current = { x, y };
    }

    const inter = interactionRef.current;

    if (state.replay.selectingCut) {
      setCursorStyle('col-resize');
      scheduleRender();
      return;
    }

    if (inter.mode === 'creating') {
      const dist = Math.hypot(x - inter.startedAtPx.x, y - inter.startedAtPx.y);
      if (dist > 6) inter.dragged = true;
      if (snap) inter.current = snap.anchor;
      scheduleRender();
      return;
    }

    if (inter.mode === 'dragging-handle') {
      const targetAnchor = snap?.anchor;
      if (!targetAnchor) return;
      const orig = inter.original;
      let next: DrawingObject = orig;

      switch (orig.type) {
        case 'hline':
          next = { ...orig, price: targetAnchor.price };
          break;
        case 'hray':
          next = { ...orig, anchor: targetAnchor };
          break;
        case 'trendline':
        case 'fib':
          next =
            inter.handleId === 'start'
              ? { ...orig, start: targetAnchor }
              : { ...orig, end: targetAnchor };
          break;
        case 'rectangle': {
          const minT = Math.min(orig.start.time, orig.end.time);
          const maxT = Math.max(orig.start.time, orig.end.time);
          const maxP = Math.max(orig.start.price, orig.end.price);
          const minP = Math.min(orig.start.price, orig.end.price);
          const t1 = inter.handleId === 'nw' || inter.handleId === 'sw' ? targetAnchor.time : minT;
          const t2 = inter.handleId === 'ne' || inter.handleId === 'se' ? targetAnchor.time : maxT;
          const p1 = inter.handleId === 'nw' || inter.handleId === 'ne' ? targetAnchor.price : maxP;
          const p2 = inter.handleId === 'sw' || inter.handleId === 'se' ? targetAnchor.price : minP;
          next = { ...orig, start: { time: t1, price: p1 }, end: { time: t2, price: p2 } };
          break;
        }
        case 'longPosition':
        case 'shortPosition': {
          if (inter.handleId === 'entry') {
            const deltaP = targetAnchor.price - orig.entry.price;
            const deltaT = targetAnchor.time - orig.entry.time;
            next = {
              ...orig,
              entry: targetAnchor,
              endTime: orig.endTime + deltaT,
              stopLoss: orig.stopLoss + deltaP,
              takeProfit: orig.takeProfit + deltaP,
            };
          } else if (inter.handleId === 'width') {
            next = { ...orig, endTime: Math.max(orig.entry.time + TIMEFRAME_SECONDS[state.timeframe], targetAnchor.time) };
          } else if (inter.handleId === 'sl') {
            next = { ...orig, stopLoss: targetAnchor.price };
          } else if (inter.handleId === 'tp') {
            next = { ...orig, takeProfit: targetAnchor.price };
          }
          break;
        }
      }
      state.replaceDrawingSilent(inter.drawingId, next);
      scheduleRender();
      return;
    }

    if (inter.mode === 'moving-drawing') {
      const curTime = xToTime(coordCtx, x);
      const curPrice = yToPrice(coordCtx, y);
      if (curTime === null || curPrice === null) return;
      const dt = curTime - inter.startAnchor.time;
      const dp = curPrice - inter.startAnchor.price;
      const orig = inter.original;
      let next: DrawingObject = orig;

      switch (orig.type) {
        case 'hline':
          next = { ...orig, price: orig.price + dp };
          break;
        case 'hray':
          next = { ...orig, anchor: { time: orig.anchor.time + dt, price: orig.anchor.price + dp } };
          break;
        case 'trendline':
        case 'fib':
        case 'rectangle':
          next = {
            ...orig,
            start: { time: orig.start.time + dt, price: orig.start.price + dp },
            end: { time: orig.end.time + dt, price: orig.end.price + dp },
          };
          break;
        case 'longPosition':
        case 'shortPosition':
          next = {
            ...orig,
            entry: { time: orig.entry.time + dt, price: orig.entry.price + dp },
            endTime: orig.endTime + dt,
            stopLoss: orig.stopLoss + dp,
            takeProfit: orig.takeProfit + dp,
          };
          break;
      }
      state.replaceDrawingSilent(inter.drawingId, next);
      scheduleRender();
      return;
    }

    // Hover cursor feedback in cursor mode
    if (state.activeTool === 'cursor' && !state.hideAllDrawings) {
      if (state.selectedDrawingId) {
        const sel = state.drawings.find((d) => d.id === state.selectedDrawingId);
        if (sel && !sel.locked && !sel.hidden) {
          const handle = hitTestHandle(getDrawingHandles(coordCtx, sel), x, y);
          if (handle) {
            setCursorStyle(handle.cursor);
            return;
          }
        }
      }
      const hit = [...state.drawings].reverse().find((d) => hitTestDrawing(coordCtx, d, x, y));
      setCursorStyle(hit ? (hit.locked ? 'not-allowed' : 'move') : 'default');
    } else if (state.activeTool !== 'cursor' && state.activeTool !== 'crosshair') {
      setCursorStyle('crosshair');
      scheduleRender();
    }
  };

  const handlePointerUp = () => {
    const inter = interactionRef.current;
    if (inter.mode === 'creating') {
      // If user performed a click-and-drag, finish immediately on mouse up!
      // Otherwise leave in creating mode for TradingView click-click placement.
      if (inter.dragged) {
        commitCreatedDrawing(inter.tool, inter.start, inter.current);
        interactionRef.current = { mode: 'none' };
        scheduleRender();
      }
      return;
    }

    if (inter.mode === 'dragging-handle' || inter.mode === 'moving-drawing') {
      useTradingStore.getState().commitDrawingSnapshot(inter.snapshot);
      interactionRef.current = { mode: 'none' };
      scheduleRender();
    }
  };

  // Double-click a Rectangle zone to edit inline label (e.g. "45m Displacement", "OB", "Liquidity")
  const handleDoubleClick = (e: React.MouseEvent) => {
    const coordCtx = getCoordCtx();
    if (!coordCtx) return;
    const { x, y } = getLocalCoords(e);
    const state = useTradingStore.getState();
    const hit = [...state.drawings]
      .reverse()
      .find((d) => d.type === 'rectangle' && hitTestDrawing(coordCtx, d, x, y));
    if (hit) {
      setInlineEdit({ id: hit.id, x, y, value: hit.label ?? '' });
    }
  };

  // Hover hit-testing when in cursor mode so panning/zooming stays unobstructed
  // until the pointer hovers directly over a drawing or resize handle.
  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      if (e.buttons !== 0) return;
      const coordCtx = getCoordCtx();
      if (!coordCtx) return;
      const container = document.getElementById('pa-chart-stage');
      if (!container) return;
      const rect = container.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      if (x < 0 || y < 0 || x > coordCtx.width || y > coordCtx.height) return;

      const state = useTradingStore.getState();
      if (state.activeTool !== 'cursor' || state.hideAllDrawings) return;

      if (state.selectedDrawingId) {
        const sel = state.drawings.find((d) => d.id === state.selectedDrawingId);
        if (sel && !sel.locked && !sel.hidden) {
          const handle = hitTestHandle(getDrawingHandles(coordCtx, sel), x, y);
          if (handle) {
            setCursorStyle(handle.cursor);
            return;
          }
        }
      }

      const hit = [...state.drawings].reverse().find((d) => hitTestDrawing(coordCtx, d, x, y));
      setCursorStyle(hit ? (hit.locked ? 'not-allowed' : 'move') : 'default');
    };
    window.addEventListener('mousemove', onMove);
    return () => window.removeEventListener('mousemove', onMove);
  }, [getCoordCtx]);

  // Only intercept pointer events when a drawing/cut tool is active OR user is hovering/interacting with a drawing
  const isDrawingToolActive =
    selectingCut ||
    (activeTool !== 'cursor' && activeTool !== 'crosshair') ||
    cursorStyle !== 'default';

  return (
    <div className="absolute inset-0 pointer-events-none z-10">
      <canvas
        ref={canvasRef}
        style={{
          width: '100%',
          height: '100%',
          cursor: cursorStyle,
          pointerEvents: isDrawingToolActive ? 'auto' : 'none',
        }}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onDoubleClick={handleDoubleClick}
      />

      {/* Inline zone label editor */}
      {inlineEdit && (
        <input
          autoFocus
          value={inlineEdit.value}
          onChange={(e) => setInlineEdit({ ...inlineEdit, value: e.target.value })}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              useTradingStore.getState().updateDrawing(inlineEdit.id, { label: inlineEdit.value });
              setInlineEdit(null);
            } else if (e.key === 'Escape') {
              setInlineEdit(null);
            }
          }}
          onBlur={() => {
            useTradingStore.getState().updateDrawing(inlineEdit.id, { label: inlineEdit.value });
            setInlineEdit(null);
          }}
          placeholder="Zone label (e.g. 45m OB)"
          style={{ left: Math.min(inlineEdit.x, width - 190), top: Math.max(8, inlineEdit.y - 12) }}
          className="absolute z-40 pointer-events-auto w-44 px-2 py-1 text-[11px] bg-[#1e222d] border border-[#2962ff] rounded shadow-xl text-[#d1d4dc] outline-none"
        />
      )}
    </div>
  );
};
