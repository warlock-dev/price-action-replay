import {
  AccountState,
  Candle,
  ClosedTrade,
  EquityPoint,
  ExitReason,
  Order,
  OrderSide,
  Position,
} from '../types/trading';
import { createId } from '../utils/id';

export function computeUnrealizedPnL(side: OrderSide, entryPrice: number, currentPrice: number, quantity: number): number {
  const diff = side === 'buy' ? currentPrice - entryPrice : entryPrice - currentPrice;
  return diff * quantity;
}

export function computeRMultiple(
  side: OrderSide,
  entryPrice: number,
  initialStopLoss: number | null,
  netPnL: number,
  quantity: number
): number | null {
  if (initialStopLoss === null) return null;
  const riskPerUnit = side === 'buy' ? entryPrice - initialStopLoss : initialStopLoss - entryPrice;
  const totalRisk = Math.abs(riskPerUnit) * quantity;
  if (totalRisk <= 1e-9) return null;
  return netPnL / totalRisk;
}

export interface RiskSizingResult {
  lots: number;
  quantity: number;
  targetRiskAmount: number;
  actualRiskAmount: number;
  actualRiskPct: number;
  minLotRiskAmount: number;
  exceedsRisk: boolean;
}

/**
 * Exact lot-aware risk sizing calculator.
 * Never silently allocates more than the requested risk % — if even 1 lot exceeds
 * the user's risk budget, `recommendedLots` (`lots`) is 0 and `exceedsRisk` is true.
 */
export function calculateRiskSizing(
  balance: number,
  riskPercent: number,
  entryPrice: number,
  stopLoss: number | null,
  lotSize = 1
): RiskSizingResult {
  const safeLot = Math.max(1, Math.round(lotSize));
  const targetRiskAmount = balance > 0 && riskPercent > 0 ? balance * (riskPercent / 100) : 0;
  const dist = stopLoss !== null ? Math.abs(entryPrice - stopLoss) : 0;
  const minLotRiskAmount = dist * safeLot;

  if (stopLoss === null || !Number.isFinite(dist) || dist <= 1e-6 || targetRiskAmount <= 0) {
    return {
      lots: 0,
      quantity: 0,
      targetRiskAmount,
      actualRiskAmount: 0,
      actualRiskPct: 0,
      minLotRiskAmount,
      exceedsRisk: false,
    };
  }

  const rawUnits = Math.floor(targetRiskAmount / dist);
  const lots = Math.floor(rawUnits / safeLot);
  const quantity = lots * safeLot;
  const actualRiskAmount = quantity * dist;
  const actualRiskPct = balance > 0 ? (actualRiskAmount / balance) * 100 : 0;

  return {
    lots,
    quantity,
    targetRiskAmount,
    actualRiskAmount,
    actualRiskPct,
    minLotRiskAmount,
    exceedsRisk: lots < 1,
  };
}

/**
 * Compute position quantity from fixed risk % of account balance and SL distance.
 * Rounds strictly DOWN to the nearest valid lot multiple (returns 0 if even 1 lot exceeds risk).
 */
export function calculateRiskQuantity(
  balance: number,
  riskPercent: number,
  entryPrice: number,
  stopLoss: number | null,
  lotSize = 1
): number {
  return calculateRiskSizing(balance, riskPercent, entryPrice, stopLoss, lotSize).quantity;
}

/**
 * Recompute equity, unrealized PnL, and keep balance accurate.
 */
export function markToMarket(
  account: AccountState,
  positions: Position[],
  currentPrice: number
): { account: AccountState; positions: Position[] } {
  let totalUnrealized = 0;
  const nextPositions = positions.map((pos) => {
    const unrealized = computeUnrealizedPnL(pos.side, pos.entryPrice, currentPrice, pos.quantity);
    totalUnrealized += unrealized;
    return { ...pos, unrealizedPnL: unrealized };
  });

  return {
    account: {
      ...account,
      unrealizedPnL: totalUnrealized,
      equity: account.balance + totalUnrealized,
    },
    positions: nextPositions,
  };
}

export function exitPriceWithSlippage(side: OrderSide, price: number, slippagePoints: number): number {
  const slip = Math.max(0, slippagePoints);
  return side === 'buy' ? price - slip : price + slip;
}

export function validateLevelsForSide(
  side: OrderSide,
  refPrice: number,
  stopLoss: number | null,
  takeProfit: number | null
): { ok: true } | { ok: false; error: string } {
  if (!Number.isFinite(refPrice) || refPrice <= 0) {
    return { ok: false, error: 'Reference price must be a positive finite number' };
  }
  const dir = side === 'buy' ? 1 : -1;
  if (stopLoss !== null) {
    if (!Number.isFinite(stopLoss) || stopLoss <= 0) {
      return { ok: false, error: 'Stop Loss must be a positive price' };
    }
    if ((refPrice - stopLoss) * dir <= 0) {
      return {
        ok: false,
        error: side === 'buy' ? 'BUY Stop Loss must be below entry price' : 'SELL Stop Loss must be above entry price',
      };
    }
  }
  if (takeProfit !== null) {
    if (!Number.isFinite(takeProfit) || takeProfit <= 0) {
      return { ok: false, error: 'Take Profit must be a positive price' };
    }
    if ((takeProfit - refPrice) * dir <= 0) {
      return {
        ok: false,
        error: side === 'buy' ? 'BUY Take Profit must be above entry price' : 'SELL Take Profit must be below entry price',
      };
    }
  }
  return { ok: true };
}

export function updateLastEquityPoint(
  equityCurve: EquityPoint[],
  time: number,
  account: AccountState
): EquityPoint[] {
  let peak = account.startingBalance;
  for (const pt of equityCurve) {
    if (pt.equity > peak) peak = pt.equity;
  }
  peak = Math.max(peak, account.equity);
  const drawdownPct = peak > 0 ? ((peak - account.equity) / peak) * 100 : 0;
  if (equityCurve.length > 0 && equityCurve[equityCurve.length - 1].time === time) {
    const copy = equityCurve.slice();
    copy[copy.length - 1] = { time, balance: account.balance, equity: account.equity, drawdownPct };
    return copy;
  }
  return [...equityCurve, { time, balance: account.balance, equity: account.equity, drawdownPct }];
}

function appendEquityPoint(
  equityCurve: EquityPoint[],
  time: number,
  balance: number,
  equity: number
): EquityPoint[] {
  let peak = balance;
  for (const pt of equityCurve) {
    if (pt.equity > peak) peak = pt.equity;
  }
  peak = Math.max(peak, equity);
  const drawdownPct = peak > 0 ? ((peak - equity) / peak) * 100 : 0;

  // Replace last point if same timestamp to avoid crowding
  if (equityCurve.length > 0 && equityCurve[equityCurve.length - 1].time === time) {
    const copy = equityCurve.slice();
    copy[copy.length - 1] = { time, balance, equity, drawdownPct };
    return copy;
  }
  return [...equityCurve, { time, balance, equity, drawdownPct }];
}

export interface ExecutionEvent {
  type: 'fill' | 'sl' | 'tp' | 'close';
  side: OrderSide;
  price: number;
  quantity: number;
  pnl?: number;
  label: string;
}

export interface ExecutionResult {
  account: AccountState;
  positions: Position[];
  orders: Order[];
  closedTrades: ClosedTrade[];
  equityCurve: EquityPoint[];
  events: ExecutionEvent[];
}

export interface TradeTag {
  datasetId?: string;
  symbol?: string;
  drillId?: string;
}

/**
 * Close full or partial quantity of a position and update ledger.
 */
export function closePositionInternal(
  position: Position,
  exitPrice: number,
  exitTime: number,
  quantityToClose: number,
  reason: ExitReason,
  account: AccountState,
  closedTrades: ClosedTrade[],
  equityCurve: EquityPoint[],
  tag?: TradeTag
): {
  updatedPosition: Position | null;
  account: AccountState;
  closedTrades: ClosedTrade[];
  equityCurve: EquityPoint[];
  trade: ClosedTrade;
} {
  const qty = Math.min(position.quantity, Math.max(0, quantityToClose));
  const grossPnL = computeUnrealizedPnL(position.side, position.entryPrice, exitPrice, qty);
  const exitFee = account.commissionPerOrder;
  const entryFeeTotal = position.entryCommission ?? account.commissionPerOrder;
  const entryFeeShare = position.initialQuantity > 0 ? (entryFeeTotal * qty) / position.initialQuantity : entryFeeTotal;
  const commission = exitFee + entryFeeShare;
  const netPnL = grossPnL - commission;
  const rMultiple = computeRMultiple(position.side, position.entryPrice, position.initialStopLoss, netPnL, qty);

  // Entry commission already left account.balance when the position opened; only deduct exitFee now
  const nextBalance = account.balance + grossPnL - exitFee;
  const nextRealized = account.realizedPnL + grossPnL - exitFee;

  const trade: ClosedTrade = {
    id: createId('trd'),
    positionId: position.id,
    ...(tag?.datasetId ? { datasetId: tag.datasetId } : {}),
    ...(tag?.symbol ? { symbol: tag.symbol } : {}),
    ...(position.drillId || tag?.drillId ? { drillId: position.drillId ?? tag?.drillId } : {}),
    side: position.side,
    entryTime: position.entryTime,
    exitTime,
    entryPrice: position.entryPrice,
    exitPrice,
    quantity: qty,
    grossPnL,
    commission,
    netPnL,
    rMultiple,
    exitReason: reason,
    note: position.note,
    equityAfter: nextBalance,
  };

  const remaining = position.quantity - qty;
  const updatedPosition: Position | null =
    remaining > 1e-8
      ? {
          ...position,
          quantity: remaining,
          realizedPnL: position.realizedPnL + netPnL,
          unrealizedPnL: computeUnrealizedPnL(position.side, position.entryPrice, exitPrice, remaining),
        }
      : null;

  const nextAccount: AccountState = {
    ...account,
    balance: nextBalance,
    realizedPnL: nextRealized,
    equity: nextBalance + (updatedPosition ? updatedPosition.unrealizedPnL : 0),
  };

  return {
    updatedPosition,
    account: nextAccount,
    closedTrades: [trade, ...closedTrades],
    equityCurve: appendEquityPoint(equityCurve, exitTime, nextBalance, nextAccount.equity),
    trade,
  };
}

/**
 * Process a newly revealed replay candle against all pending orders and open positions.
 * Enforces realistic intra-bar fills:
 * - Gap-aware limit/stop fills
 * - Conservative (SL first, default) or Optimistic (TP first) when both SL & TP hit inside same bar
 */
export function processBarExecution(
  bar: Candle,
  inputAccount: AccountState,
  inputPositions: Position[],
  inputOrders: Order[],
  inputClosedTrades: ClosedTrade[],
  inputEquityCurve: EquityPoint[],
  tag?: TradeTag
): ExecutionResult {
  let account = { ...inputAccount };
  let positions = inputPositions.map((p) => ({ ...p }));
  let orders = inputOrders.map((o) => ({ ...o }));
  let closedTrades = [...inputClosedTrades];
  let equityCurve = [...inputEquityCurve];
  const events: ExecutionEvent[] = [];

  // Step 1: Check pending orders for trigger inside [bar.low, bar.high]
  const newlyOpenedIds = new Set<string>();
  const limitFillIds = new Set<string>();
  orders = orders.map((order) => {
    if (order.status !== 'pending') return order;

    let triggered = false;
    let fillPrice = order.limitPrice;

    if (order.type === 'limit') {
      if (order.side === 'buy' && bar.low <= order.limitPrice) {
        triggered = true;
        fillPrice = Math.min(bar.open, order.limitPrice);
      } else if (order.side === 'sell' && bar.high >= order.limitPrice) {
        triggered = true;
        fillPrice = Math.max(bar.open, order.limitPrice);
      }
    } else if (order.type === 'stop') {
      if (order.side === 'buy' && bar.high >= order.limitPrice) {
        triggered = true;
        fillPrice = Math.max(bar.open, order.limitPrice) + account.slippagePoints;
      } else if (order.side === 'sell' && bar.low <= order.limitPrice) {
        triggered = true;
        fillPrice = Math.min(bar.open, order.limitPrice) - account.slippagePoints;
      }
    }

    if (!triggered) return order;

    const commission = account.commissionPerOrder;
    account.balance -= commission;
    account.realizedPnL -= commission;

    const posId = createId('pos');
    const newPos: Position = {
      id: posId,
      side: order.side,
      entryPrice: fillPrice,
      entryTime: bar.time,
      quantity: order.quantity,
      initialQuantity: order.quantity,
      stopLoss: order.stopLoss,
      takeProfit: order.takeProfit,
      initialStopLoss: order.stopLoss,
      unrealizedPnL: computeUnrealizedPnL(order.side, fillPrice, bar.close, order.quantity),
      realizedPnL: -commission,
      entryCommission: commission,
      ...(order.drillId || tag?.drillId ? { drillId: order.drillId ?? tag?.drillId } : {}),
      note: order.note,
    };
    positions.push(newPos);
    newlyOpenedIds.add(posId);
    if (order.type === 'limit') limitFillIds.add(posId);

    events.push({
      type: 'fill',
      side: order.side,
      price: fillPrice,
      quantity: order.quantity,
      label: `${order.side.toUpperCase()} ${order.type.toUpperCase()} filled @ ${fillPrice.toFixed(2)}`,
    });

    return {
      ...order,
      status: 'filled' as const,
      filledAtTime: bar.time,
      filledPrice: fillPrice,
    };
  });

  // Step 2: Check SL/TP hits for all open positions
  const survivingPositions: Position[] = [];
  for (const pos of positions) {
    const isBuy = pos.side === 'buy';
    const isSameBarFill = newlyOpenedIds.has(pos.id);

    let slHit = false;
    let tpHit = false;
    let slFill = pos.stopLoss ?? 0;
    let tpFill = pos.takeProfit ?? 0;

    if (pos.stopLoss !== null) {
      if (isBuy && bar.low <= pos.stopLoss) {
        slHit = true;
        slFill = (isSameBarFill ? pos.stopLoss : Math.min(bar.open, pos.stopLoss)) - account.slippagePoints;
      } else if (!isBuy && bar.high >= pos.stopLoss) {
        slHit = true;
        slFill = (isSameBarFill ? pos.stopLoss : Math.max(bar.open, pos.stopLoss)) + account.slippagePoints;
      }
    }

    if (pos.takeProfit !== null) {
      if (isBuy && bar.high >= pos.takeProfit) {
        tpHit = true;
        tpFill = isSameBarFill ? pos.takeProfit : Math.max(bar.open, pos.takeProfit);
      } else if (!isBuy && bar.low <= pos.takeProfit) {
        tpHit = true;
        tpFill = isSameBarFill ? pos.takeProfit : Math.min(bar.open, pos.takeProfit);
      }
    }

    // On a limit fill candle in conservative mode, the high/low may have printed before the fill;
    // only credit TP if the bar's close proves price reached/exceeded TP after filling.
    if (tpHit && limitFillIds.has(pos.id) && account.fillAssumption === 'conservative' && pos.takeProfit !== null) {
      const tp = pos.takeProfit;
      tpHit = isBuy ? bar.close >= tp : bar.close <= tp;
    }

    // Resolve SL/TP hit (with ambiguity rule when both hit in the same bar)
    if (slHit || tpHit) {
      const chooseSL = slHit && (!tpHit || account.fillAssumption === 'conservative');
      const isBE =
        chooseSL && pos.stopLoss !== null && Math.abs(pos.stopLoss - pos.entryPrice) <= 0.05;
      const reason: ExitReason = chooseSL ? (isBE ? 'Breakeven SL' : 'Stop Loss') : 'Take Profit';
      const fillPrice = chooseSL ? slFill : tpFill;

      const res = closePositionInternal(
        pos,
        fillPrice,
        bar.time,
        pos.quantity,
        reason,
        account,
        closedTrades,
        equityCurve,
        tag
      );
      account = res.account;
      closedTrades = res.closedTrades;
      equityCurve = res.equityCurve;

      events.push({
        type: chooseSL ? 'sl' : 'tp',
        side: pos.side,
        price: fillPrice,
        quantity: pos.quantity,
        pnl: res.trade.netPnL,
        label: `${reason} @ ${fillPrice.toFixed(2)}`,
      });
    } else {
      survivingPositions.push(pos);
    }
  }

  // Step 3: Mark surviving positions to current bar Close
  const marked = markToMarket(account, survivingPositions, bar.close);
  account = marked.account;
  positions = marked.positions;

  return { account, positions, orders, closedTrades, equityCurve, events };
}

/**
 * Open a market order immediately at the supplied current close price.
 */
export function openMarketPosition(
  side: OrderSide,
  quantity: number,
  currentPrice: number,
  barTime: number,
  stopLoss: number | null,
  takeProfit: number | null,
  note: string | undefined,
  account: AccountState,
  positions: Position[],
  orders: Order[],
  equityCurve: EquityPoint[],
  drillId?: string
): {
  account: AccountState;
  positions: Position[];
  orders: Order[];
  equityCurve: EquityPoint[];
  position: Position;
} {
  const fillPrice = side === 'buy' ? currentPrice + account.slippagePoints : currentPrice - account.slippagePoints;
  const commission = account.commissionPerOrder;

  const position: Position = {
    id: createId('pos'),
    side,
    entryPrice: fillPrice,
    entryTime: barTime,
    quantity,
    initialQuantity: quantity,
    stopLoss,
    takeProfit,
    initialStopLoss: stopLoss,
    unrealizedPnL: computeUnrealizedPnL(side, fillPrice, currentPrice, quantity),
    realizedPnL: -commission,
    entryCommission: commission,
    ...(drillId ? { drillId } : {}),
    note,
  };

  const filledOrder: Order = {
    id: createId('ord'),
    side,
    type: 'market',
    status: 'filled',
    quantity,
    limitPrice: currentPrice,
    stopLoss,
    takeProfit,
    note,
    createdAtTime: barTime,
    filledAtTime: barTime,
    filledPrice: fillPrice,
    ...(drillId ? { drillId } : {}),
  };

  const nextBalance = account.balance - commission;
  const nextRealized = account.realizedPnL - commission;
  const nextPositions = [...positions, position];
  const marked = markToMarket(
    { ...account, balance: nextBalance, realizedPnL: nextRealized },
    nextPositions,
    currentPrice
  );

  return {
    account: marked.account,
    positions: marked.positions,
    orders: [filledOrder, ...orders],
    equityCurve: appendEquityPoint(equityCurve, barTime, marked.account.balance, marked.account.equity),
    position,
  };
}
