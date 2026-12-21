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
  | {
      mode: 'creating';
      tool: DrawingTool;
      start: AnchorPoint;
      current: AnchorPoint;
      startedAtPx: { x: number; y: number };
      dragged: boolean;
    }
  | {
      mode: 'dragging-handle';
      drawingId: string;
      handleId: string;
      snapshot: DrawingObject[];
      original: DrawingObject;
    }
  | {
      mode: 'moving-drawing';
      drawingId: string;
      startAnchor: AnchorPoint;
      snapshot: DrawingObject[];
      original: DrawingObject;
    };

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
  const hoverRef = useRef<{
    x: number;
    y: number;
    snapped?: { x: number; y: number; label: string };
  } | null>(null);
  const [cursorStyle, setCursorStyle] = useState<string>('default');
  const [inlineEdit, setInlineEdit] = useState<{
    id: string;
    x: number;
    y: number;
    value: string;
  } | null>(null);

  const activeTool = useTradingStore((s) => s.activeTool);
  const hideAllDrawings = useTradingStore((s) => s.hideAllDrawings);
  const selectingCut = useTradingStore((s) => s.replay.selectingCut);
  const drawings = useTradingStore((s) => s.drawings);
  const selectedDrawingId = useTradingStore((s) => s.selectedDrawingId);
  const displayCandles = useTradingStore((s) => s.displayCandles);
  const timeframe = useTradingStore((s) => s.timeframe);

  /**
   * Computes exact plot pane dimensions from lightweight-charts `paneSize()`.
   * Guarantees zero drawing bleed onto the right price scale or bottom time scale.
   */
  const getCoordCtx = useCallback((): ChartCoordContext | null => {
    if (!chart || !series || width <= 0 || height <= 0) return null;
    const state = useTradingStore.getState();
    const pane = chart.paneSize();
    const plotW = Math.max(0, Math.min(width, pane.width || width - 74));
    const plotH = Math.max(0, Math.min(height, pane.height || height - 28));
    return {
      chart,
      series,
      candles: state.displayCandles,
      timeframe: state.timeframe,
      plotW,
      plotH,
      totalW: width,
      totalH: height,
    };
  }, [chart, series, width, height]);

  const drawPricePill = (
    c2d: CanvasRenderingContext2D,
    ctx: ChartCoordContext,
    y: number,
    price: number,
    color: string,
    precision: number
  ) => {
    if (y < 0 || y > ctx.plotH) return;
    const axisW = Math.max(40, ctx.totalW - ctx.plotW);
    const label = formatPrice(price, precision);
    const pillH = 18;
    const pillW = axisW - 4;
    const x = ctx.plotW + 2;

    c2d.save();
    c2d.beginPath();
    c2d.rect(ctx.plotW, 0, axisW, ctx.plotH);
    c2d.clip();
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
    (
      c2d: CanvasRenderingContext2D,
      ctx: ChartCoordContext,
      d: DrawingObject,
      isSelected: boolean
    ) => {
      if (d.hidden) return;
      const state = useTradingStore.getState();
      const precision = state.datasetMeta.pricePrecision;
      const { plotW, plotH } = ctx;

      // Clip ALL drawing geometry strictly inside the candlestick plot pane
      c2d.save();
      c2d.beginPath();
      c2d.rect(0, 0, plotW, plotH);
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
          drawPricePill(c2d, ctx, y, d.price, d.color, precision);
          return;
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
          drawPricePill(c2d, ctx, y, d.anchor.price, d.color, precision);
          if (isSelected && !d.locked) {
            drawHandles(c2d, ctx, d);
          }
          return;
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
            c2d.font = '500 11px Inter, sans-serif';
            c2d.fillStyle = d.color;
            c2d.textAlign = 'center';
            c2d.textBaseline = 'bottom';
            c2d.fillText(d.label, (x1 + x2) / 2, (y1 + y2) / 2 - 6);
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
          const rw = Math.max(2, right - left);
          const rh = Math.max(2, bottom - top);

          c2d.fillStyle = hexToRgba(d.fillColor, d.fillOpacity);
          c2d.fillRect(left, top, rw, rh);

          c2d.strokeStyle = hexToRgba(d.borderColor, isSelected ? 1 : 0.85);
          c2d.lineWidth = isSelected ? d.borderWidth + 0.5 : d.borderWidth;
          c2d.strokeRect(left + 0.5, top + 0.5, Math.max(1, rw - 1), Math.max(1, rh - 1));

          // 50% Equilibrium midline (pure price action zone midpoint)
          if (rh >= 16) {
            c2d.strokeStyle = hexToRgba(d.borderColor, 0.4);
            c2d.lineWidth = 1;
            c2d.setLineDash([4, 4]);
            c2d.beginPath();
            c2d.moveTo(left, Math.round((top + bottom) / 2) + 0.5);
            c2d.lineTo(right, Math.round((top + bottom) / 2) + 0.5);
            c2d.stroke();
            c2d.setLineDash([]);
          }

          if (d.label) {
            c2d.font = '600 11px Inter, sans-serif';
            c2d.fillStyle = d.textColor || '#e2e8f0';
            c2d.textAlign =
              d.labelPosition === 'center'
                ? 'center'
                : d.labelPosition === 'top-right'
                  ? 'right'
                  : 'left';
            c2d.textBaseline =
              d.labelPosition === 'center'
                ? 'middle'
                : d.labelPosition === 'bottom-left'
                  ? 'bottom'
                  : 'top';
            const visibleRight = Math.min(right, plotW);
            const visibleLeft = Math.max(left, 0);
            const lx =
              d.labelPosition === 'center'
                ? (visibleLeft + visibleRight) / 2
                : d.labelPosition === 'top-right'
                  ? visibleRight - 8
                  : visibleLeft + 8;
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

          c2d.strokeStyle = 'rgba(120, 123, 134, 0.5)';
          c2d.lineWidth = 1;
          c2d.setLineDash([4, 4]);
          c2d.beginPath();
          c2d.moveTo(x1, yStart);
          c2d.lineTo(x2, yEnd);
          c2d.stroke();
          c2d.setLineDash([]);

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

            const text = d.showPrices ? `${lvl.ratio} (${formatPrice(p, precision)})` : `${lvl.ratio}`;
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
          const rw = Math.max(44, Math.abs(x2 - x1));
          const metrics = computePositionBoxMetrics(
            d,
            state.account.balance,
            state.account.defaultRiskPercent
          );

          // Reward box
          c2d.fillStyle = 'rgba(38, 166, 154, 0.22)';
          c2d.fillRect(left, Math.min(yE, yTP), rw, Math.abs(yTP - yE));
          c2d.strokeStyle = 'rgba(38, 166, 154, 0.85)';
          c2d.lineWidth = 1;
          c2d.strokeRect(left + 0.5, Math.min(yE, yTP) + 0.5, rw - 1, Math.abs(yTP - yE));

          // Risk box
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

          c2d.font = '600 10.5px "JetBrains Mono", monospace';
          const tpLabel = `TP +${metrics.rewardPoints.toFixed(precision)} | ${formatMoney(metrics.rewardAmount, state.account.currency, { signed: true, decimals: 0 })}`;
          const slLabel = `SL -${metrics.riskPoints.toFixed(precision)} | ${formatMoney(-metrics.riskAmount, state.account.currency, { signed: true, decimals: 0 })}`;
          const rrLabel = `R:R 1:${metrics.rr.toFixed(2)} • Qty ${metrics.quantity}`;

          const tpW = c2d.measureText(tpLabel).width + 12;
          const tpY = yTP < yE ? yTP + 4 : yTP - 22;
          c2d.fillStyle = 'rgba(20, 75, 70, 0.92)';
          drawRoundedRect(c2d, left + 6, tpY, tpW, 18, 3);
          c2d.fill();
          c2d.fillStyle = '#5eead4';
          c2d.textAlign = 'left';
          c2d.textBaseline = 'middle';
          c2d.fillText(tpLabel, left + 12, tpY + 9.5);

          const slW = c2d.measureText(slLabel).width + 12;
          const slY = ySL > yE ? ySL - 22 : ySL + 4;
          c2d.fillStyle = 'rgba(95, 29, 28, 0.92)';
          drawRoundedRect(c2d, left + 6, slY, slW, 18, 3);
          c2d.fill();
          c2d.fillStyle = '#fca5a5';
          c2d.fillText(slLabel, left + 12, slY + 9.5);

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

      if (isSelected && !d.locked) {
        drawHandles(c2d, ctx, d);
      }
    },
    []
  );

  const drawHandles = (
    c2d: CanvasRenderingContext2D,
    ctx: ChartCoordContext,
    d: DrawingObject
  ) => {
    const handles = getDrawingHandles(ctx, d);
    c2d.save();
    c2d.beginPath();
    c2d.rect(0, 0, ctx.plotW, ctx.plotH);
    c2d.clip();
    for (const h of handles) {
      c2d.fillStyle = '#131722';
      c2d.strokeStyle = '#2962ff';
      c2d.lineWidth = 2;
      c2d.beginPath();
      c2d.arc(h.x, h.y, 4.5, 0, Math.PI * 2);
      c2d.fill();
      c2d.stroke();
    }
    c2d.restore();
  };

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
            fillOpacity: 0.2,
            borderColor: '#5b8cff',
            borderWidth: 1,
            extendRight: false, // Stays strictly where drawn — toggle Extend → in toolbar!
            labelPosition: 'top-left',
            textColor: '#e2e8f0',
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
            extendRight: false,
            showPrices: true,
            showFill: true,
            lineWidth: 1,
          } as FibRetracementDrawing;
        case 'longPosition':
        case 'shortPosition': {
          const isLong = tool === 'longPosition';
          const rawDelta = Math.abs(end.price - start.price);
          const span = Math.max(rawDelta, start.price * 0.002);
          const endTime = Math.max(end.time, start.time + tfSec * 12);
          const stopLoss = isLong ? start.price - span * 0.5 : start.price + span * 0.5;
          const takeProfit = isLong ? start.price + span : start.price - span;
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

  const renderFrame = useCallback(() => {
    const canvas = canvasRef.current;
    const coordCtx = getCoordCtx();
    if (!canvas || !coordCtx) return;

    const dpr = window.devicePixelRatio || 1;
    const targetW = Math.round(width * dpr);
    const targetH = Math.round(height * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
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
      if (temp) renderDrawingObject(c2d, coordCtx, temp, true);
    }

    // 3. Replay Cut Tool vertical scissors preview strictly inside plot pane
    if (state.replay.selectingCut && hoverRef.current) {
      const hx = Math.min(coordCtx.plotW, Math.max(0, hoverRef.current.x));
      c2d.save();
      c2d.beginPath();
      c2d.rect(0, 0, coordCtx.plotW, coordCtx.plotH);
      c2d.clip();

      c2d.fillStyle = 'rgba(19, 23, 34, 0.58)';
      c2d.fillRect(hx, 0, coordCtx.plotW - hx, coordCtx.plotH);
      c2d.strokeStyle = '#2962ff';
      c2d.lineWidth = 2;
      c2d.setLineDash([5, 4]);
      c2d.beginPath();
      c2d.moveTo(hx, 0);
      c2d.lineTo(hx, coordCtx.plotH);
      c2d.stroke();
      c2d.setLineDash([]);

      const txt = 'Click to cut & start replay';
      c2d.font = '600 11px Inter, sans-serif';
      const tw = c2d.measureText(txt).width + 16;
      const bx = hx + tw + 12 > coordCtx.plotW ? hx - tw - 8 : hx + 8;
      c2d.fillStyle = '#2962ff';
      drawRoundedRect(c2d, bx, 18, tw, 24, 4);
      c2d.fill();
      c2d.fillStyle = '#ffffff';
      c2d.textAlign = 'left';
      c2d.textBaseline = 'middle';
      c2d.fillText(txt, bx + 8, 30.5);
      c2d.restore();
    }

    // 4. Magnet snap ring indicator (strictly inside plot pane)
    if (
      hoverRef.current?.snapped &&
      state.activeTool !== 'cursor' &&
      state.activeTool !== 'crosshair' &&
      state.activeTool !== 'cut' &&
      state.activeTool !== 'rectangle'
    ) {
      const { x, y, label } = hoverRef.current.snapped;
      if (x >= 0 && x <= coordCtx.plotW && y >= 0 && y <= coordCtx.plotH) {
        c2d.save();
        c2d.strokeStyle = '#f59e0b';
        c2d.lineWidth = 1.5;
        c2d.beginPath();
        c2d.arc(x, y, 5.5, 0, Math.PI * 2);
        c2d.stroke();
        c2d.fillStyle = '#f59e0b';
        c2d.font = '700 9px "JetBrains Mono", monospace';
        c2d.fillText(label, x + 8, y - 5);
        c2d.restore();
      }
    }
  }, [getCoordCtx, width, height, renderDrawingObject, buildTempDrawing]);

  const scheduleRender = useCallback(() => {
    if (rafRef.current !== null) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null;
      renderFrame();
    });
  }, [renderFrame]);

  // Clear stuck creation previews when switching back to cursor / pressing Escape
  useEffect(() => {
    if (activeTool === 'cursor' && interactionRef.current.mode === 'creating') {
      interactionRef.current = { mode: 'none' };
      scheduleRender();
    }
  }, [activeTool, scheduleRender]);

  // Re-render when drawings, candles, timeframe, or sizes change
  useEffect(() => {
    scheduleRender();
  }, [
    drawings,
    selectedDrawingId,
    displayCandles,
    timeframe,
    hideAllDrawings,
    selectingCut,
    width,
    height,
    scheduleRender,
  ]);

  // Subscribe to chart pan/zoom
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

  const getLocalCoordsFromClient = useCallback((clientX: number, clientY: number) => {
    const rect = canvasRef.current?.getBoundingClientRect();
    if (!rect) return { x: 0, y: 0 };
    return { x: clientX - rect.left, y: clientY - rect.top };
  }, []);

  const commitCreatedDrawing = useCallback(
    (tool: DrawingTool, start: AnchorPoint, end: AnchorPoint) => {
      const temp = buildTempDrawing(tool, start, end);
      if (!temp) return;
      const finalDrawing: DrawingObject = {
        ...temp,
        id: createId('drw'),
        createdAt: Date.now(),
        zIndex: useTradingStore.getState().drawings.length + 1,
      };
      useTradingStore.getState().addDrawing(finalDrawing);
    },
    [buildTempDrawing]
  );

  // Global window pointermove / pointerup for active drag, resize, or two-point creation
  useEffect(() => {
    const onWindowMove = (e: PointerEvent) => {
      const inter = interactionRef.current;
      const coordCtx = getCoordCtx();
      if (!coordCtx) return;

      const { x, y } = getLocalCoordsFromClient(e.clientX, e.clientY);
      const state = useTradingStore.getState();
      const insidePlot = x >= 0 && y >= 0 && x <= coordCtx.plotW && y <= coordCtx.plotH;

      // Magnet applies to lines/fib/hray (unless Shift is held). Rectangles stay crisp & freehand!
      const useMagnet =
        state.magnetMode &&
        !e.shiftKey &&
        inter.mode !== 'moving-drawing' &&
        !(inter.mode === 'creating' && inter.tool === 'rectangle') &&
        !(inter.mode === 'dragging-handle' && inter.original.type === 'rectangle');

      const snap = snapAnchorToOhlc(coordCtx, x, y, useMagnet);
      if (snap?.snapped && insidePlot) {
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

      // Active creation preview (drag or click-click)
      if (inter.mode === 'creating') {
        if (Math.hypot(x - inter.startedAtPx.x, y - inter.startedAtPx.y) > 5) {
          inter.dragged = true;
        }
        if (snap) inter.current = snap.anchor;
        scheduleRender();
        return;
      }

      // Active handle resize
      if (inter.mode === 'dragging-handle') {
        if (!snap) return;
        const targetAnchor = snap.anchor;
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
            let leftT = Math.min(orig.start.time, orig.end.time);
            let rightT = Math.max(orig.start.time, orig.end.time);
            let topP = Math.max(orig.start.price, orig.end.price);
            let botP = Math.min(orig.start.price, orig.end.price);

            if (inter.handleId.includes('w')) leftT = targetAnchor.time;
            if (inter.handleId.includes('e')) rightT = targetAnchor.time;
            if (inter.handleId.includes('n')) topP = targetAnchor.price;
            if (inter.handleId.includes('s')) botP = targetAnchor.price;

            next = {
              ...orig,
              start: { time: leftT, price: topP },
              end: { time: rightT, price: botP },
            };
            break;
          }
          case 'longPosition':
          case 'shortPosition': {
            if (inter.handleId === 'entry') {
              const dp = targetAnchor.price - orig.entry.price;
              const dt = targetAnchor.time - orig.entry.time;
              next = {
                ...orig,
                entry: targetAnchor,
                endTime: orig.endTime + dt,
                stopLoss: orig.stopLoss + dp,
                takeProfit: orig.takeProfit + dp,
              };
            } else if (inter.handleId === 'width') {
              next = {
                ...orig,
                endTime: Math.max(
                  orig.entry.time + TIMEFRAME_SECONDS[state.timeframe],
                  targetAnchor.time
                ),
              };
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

      // Active whole-drawing move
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
            next = {
              ...orig,
              anchor: { time: orig.anchor.time + dt, price: orig.anchor.price + dp },
            };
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

      // Refresh canvas when panning chart with mouse button down (catches Y-axis price scaling!)
      if (e.buttons === 1) {
        scheduleRender();
        return;
      }

      // Idle hover cursor detection inside plot pane
      if (!insidePlot) {
        setCursorStyle('default');
        return;
      }

      if (state.replay.selectingCut) {
        setCursorStyle('col-resize');
        scheduleRender();
        return;
      }

      if (state.activeTool !== 'cursor' && state.activeTool !== 'crosshair') {
        setCursorStyle('crosshair');
        scheduleRender();
        return;
      }

      if (!state.hideAllDrawings) {
        if (state.selectedDrawingId) {
          const sel = state.drawings.find((d) => d.id === state.selectedDrawingId);
          if (sel && !sel.locked && !sel.hidden) {
            const isTouch = e.pointerType === 'touch';
        const handle = hitTestHandle(getDrawingHandles(coordCtx, sel), x, y, isTouch ? 18 : 9);
            if (handle) {
              setCursorStyle(handle.cursor);
              return;
            }
          }
        }
        const hit = [...state.drawings].reverse().find((d) => hitTestDrawing(coordCtx, d, x, y));
        setCursorStyle(hit ? (hit.locked ? 'not-allowed' : 'move') : 'default');
      } else {
        setCursorStyle('default');
      }
    };

    const onWindowUp = () => {
      const inter = interactionRef.current;
      if (inter.mode === 'creating') {
        if (inter.dragged) {
          commitCreatedDrawing(inter.tool, inter.start, inter.current);
          interactionRef.current = { mode: 'none' };
          setCursorStyle('default');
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

    window.addEventListener('pointermove', onWindowMove);
    window.addEventListener('pointerup', onWindowUp);
    return () => {
      window.removeEventListener('pointermove', onWindowMove);
      window.removeEventListener('pointerup', onWindowUp);
    };
  }, [getCoordCtx, getLocalCoordsFromClient, commitCreatedDrawing, scheduleRender]);

  const handlePointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    const coordCtx = getCoordCtx();
    if (!coordCtx) return;

    const { x, y } = getLocalCoordsFromClient(e.clientX, e.clientY);
    if (x < 0 || y < 0 || x > coordCtx.plotW || y > coordCtx.plotH) return;

    const state = useTradingStore.getState();

    // 1. Cut Tool (Bar Replay Start)
    if (state.replay.selectingCut) {
      const t = xToTime(coordCtx, x);
      if (t !== null) {
        state.startReplayAtTime(t, false);
        setCursorStyle('default');
      }
      return;
    }

    // 2. Completing a two-click drawing
    if (interactionRef.current.mode === 'creating') {
      const inter = interactionRef.current;
      const useMagnet = state.magnetMode && !e.shiftKey && inter.tool !== 'rectangle';
      const snap = snapAnchorToOhlc(coordCtx, x, y, useMagnet);
      commitCreatedDrawing(inter.tool, inter.start, snap?.anchor ?? inter.current);
      interactionRef.current = { mode: 'none' };
      setCursorStyle('default');
      scheduleRender();
      return;
    }

    // 3. Single-click horizontal tools
    if (state.activeTool === 'hline') {
      const snap = snapAnchorToOhlc(coordCtx, x, y, state.magnetMode && !e.shiftKey);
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
        setCursorStyle('default');
      }
      return;
    }

    if (state.activeTool === 'hray') {
      const snap = snapAnchorToOhlc(coordCtx, x, y, state.magnetMode && !e.shiftKey);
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
        setCursorStyle('default');
      }
      return;
    }

    // 4. Two-point drawing tools
    if (
      state.activeTool === 'rectangle' ||
      state.activeTool === 'trendline' ||
      state.activeTool === 'fib' ||
      state.activeTool === 'longPosition' ||
      state.activeTool === 'shortPosition'
    ) {
      const useMagnet = state.magnetMode && !e.shiftKey && state.activeTool !== 'rectangle';
      const snap = snapAnchorToOhlc(coordCtx, x, y, useMagnet);
      if (snap) {
        interactionRef.current = {
          mode: 'creating',
          tool: state.activeTool,
          start: snap.anchor,
          current: snap.anchor,
          startedAtPx: { x, y },
          dragged: false,
        };
        scheduleRender();
      }
      return;
    }

    // 5. Cursor mode: check selected drawing resize handles first
    if (state.selectedDrawingId && !state.hideAllDrawings) {
      const sel = state.drawings.find((d) => d.id === state.selectedDrawingId);
      if (sel && !sel.locked && !sel.hidden) {
        const isTouch = e.pointerType === 'touch';
        const handle = hitTestHandle(getDrawingHandles(coordCtx, sel), x, y, isTouch ? 18 : 9);
        if (handle) {
          interactionRef.current = {
            mode: 'dragging-handle',
            drawingId: sel.id,
            handleId: handle.id,
            snapshot: JSON.parse(JSON.stringify(state.drawings)),
            original: JSON.parse(JSON.stringify(sel)),
          };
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
            }
          }
          scheduleRender();
          return;
        }
      }
    }

    // Clicked empty chart area -> deselect & reset cursor cleanly
    if (state.selectedDrawingId) {
      state.selectDrawing(null);
    }
    setCursorStyle('default');
    scheduleRender();
  };

  // Double-click any Rectangle zone to edit its inline label
  const handleDoubleClick = (e: React.MouseEvent) => {
    const coordCtx = getCoordCtx();
    if (!coordCtx) return;
    const { x, y } = getLocalCoordsFromClient(e.clientX, e.clientY);
    const state = useTradingStore.getState();
    const hit = [...state.drawings]
      .reverse()
      .find((d) => d.type === 'rectangle' && hitTestDrawing(coordCtx, d, x, y));
    if (hit) {
      setInlineEdit({ id: hit.id, x, y, value: hit.label ?? '' });
    }
  };

  const interceptPointer =
    selectingCut ||
    (activeTool !== 'cursor' && activeTool !== 'crosshair') ||
    cursorStyle !== 'default' ||
    interactionRef.current.mode !== 'none';

  return (
    <div className="absolute inset-0 pointer-events-none z-10">
      <canvas
        ref={canvasRef}
        style={{
          width: '100%',
          height: '100%',
          cursor: cursorStyle,
          pointerEvents: interceptPointer ? 'auto' : 'none',
          touchAction: interceptPointer ? 'none' : 'auto',
        }}
        onPointerDown={handlePointerDown}
        onDoubleClick={handleDoubleClick}
      />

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
          placeholder="Zone label (e.g. 1H OB, Demand)"
          style={{
            left: Math.min(inlineEdit.x, Math.max(12, width - 260)),
            top: Math.max(8, inlineEdit.y - 12),
          }}
          className="absolute z-40 pointer-events-auto w-48 px-2 py-1 text-[11px] bg-[#1e222d] border border-[#2962ff] rounded shadow-xl text-[#d1d4dc] outline-none"
        />
      )}
    </div>
  );
};
