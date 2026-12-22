import React, { useEffect, useState } from 'react';
import { ArrowDownRight, ArrowUpRight, Calculator, ShieldAlert } from 'lucide-react';
import { useTradingStore } from '../../store/useTradingStore';
import { OrderSide, OrderType } from '../../types/trading';
import { calculateRiskSizing } from '../../engine/matchingEngine';
import { formatMoney, formatPrice, formatRatio } from '../../utils/format';

export const OrderTicketPanel: React.FC<{ mobileOpen?: boolean; onMobileClose?: () => void }> = ({
  mobileOpen = false,
  onMobileClose,
}) => {
  const orderTicketOpen = useTradingStore((s) => s.orderTicketOpen);
  const account = useTradingStore((s) => s.account);
  const baseCandles = useTradingStore((s) => s.baseCandles);
  const replay = useTradingStore((s) => s.replay);
  const precision = useTradingStore((s) => s.datasetMeta.pricePrecision);
  const lotSize = useTradingStore((s) => s.datasetMeta.lotSize ?? 1);
  const datasetId = useTradingStore((s) => s.datasetMeta.id);
  const orderDraft = useTradingStore((s) => s.orderDraft);
  const setOrderDraft = useTradingStore((s) => s.setOrderDraft);
  const placeOrder = useTradingStore((s) => s.placeOrder);
  const closeAllPositions = useTradingStore((s) => s.closeAllPositions);
  const positionsCount = useTradingStore((s) => s.positions.length);

  const activeBar = baseCandles[replay.active ? replay.cursorIndex : baseCandles.length - 1];
  const currentClose = activeBar?.close ?? 0;

  const [side, setSide] = useState<OrderSide>('buy');
  const [orderType, setOrderType] = useState<OrderType>('market');
  const [limitPrice, setLimitPrice] = useState<string>('');
  const [stopLoss, setStopLoss] = useState<string>('');
  const [takeProfit, setTakeProfit] = useState<string>('');
  const [riskPct, setRiskPct] = useState<string>(String(account.defaultRiskPercent));
  const [lotsInput, setLotsInput] = useState<string>('1');
  const [sizeHint, setSizeHint] = useState<string | null>(null);
  const [note, setNote] = useState<string>('');

  // Reset to 1 lot & clear stale prices when switching instruments
  useEffect(() => {
    setLotsInput('1');
    setLimitPrice('');
    setStopLoss('');
    setTakeProfit('');
    setSizeHint(null);
  }, [lotSize, datasetId]);

  // Keep synced when "Place Order from Box" populates a draft
  useEffect(() => {
    if (!orderDraft) return;
    setSide(orderDraft.side);
    setOrderType(orderDraft.type);
    setLimitPrice(orderDraft.limitPrice.toFixed(precision));
    setStopLoss(orderDraft.stopLoss !== null ? orderDraft.stopLoss.toFixed(precision) : '');
    setTakeProfit(orderDraft.takeProfit !== null ? orderDraft.takeProfit.toFixed(precision) : '');
    if (orderDraft.quantity) {
      const lots = lotSize > 1 ? Math.max(1, Math.round(orderDraft.quantity / lotSize)) : Math.max(1, Math.round(orderDraft.quantity));
      setLotsInput(String(lots));
    }
    if (orderDraft.sourceLabel) setNote(orderDraft.sourceLabel);
    setSizeHint(null);
    setOrderDraft(null);
  }, [orderDraft, precision, lotSize, setOrderDraft]);

  useEffect(() => {
    setRiskPct(String(account.defaultRiskPercent));
  }, [account.defaultRiskPercent]);

  if (!orderTicketOpen && !mobileOpen) return null;

  const entryRef =
    orderType === 'market' ? currentClose : Number(limitPrice) || currentClose;
  const slNum = stopLoss.trim() !== '' && Number.isFinite(Number(stopLoss)) ? Number(stopLoss) : null;
  const tpNum = takeProfit.trim() !== '' && Number.isFinite(Number(takeProfit)) ? Number(takeProfit) : null;
  const isLotInstrument = lotSize > 1;
  const lotsNum = Math.max(1, Math.round(Number(lotsInput) || 1));
  const qtyNum = isLotInstrument ? lotsNum * lotSize : lotsNum;

  const targetRiskPct = Math.max(0.05, Number(riskPct) || account.defaultRiskPercent);
  const sizing = calculateRiskSizing(account.balance, targetRiskPct, entryRef, slNum, lotSize);

  const riskDist = slNum !== null ? Math.abs(entryRef - slNum) : 0;
  const rewardDist = tpNum !== null ? Math.abs(tpNum - entryRef) : 0;
  const rr = riskDist > 1e-6 && rewardDist > 0 ? rewardDist / riskDist : null;
  const riskAmount = riskDist * qtyNum;
  const rewardAmount = rewardDist * qtyNum;
  const riskOfBalancePct = account.balance > 0 ? (riskAmount / account.balance) * 100 : 0;
  const overRiskLimit = slNum !== null && riskAmount > sizing.targetRiskAmount + 0.5;

  const handleAutoSize = () => {
    if (slNum === null) {
      setSizeHint('Enter a Stop Loss price first to calculate lot size.');
      return;
    }
    if (sizing.exceedsRisk) {
      setSizeHint(
        `1 lot (${lotSize}) risks ${formatMoney(sizing.minLotRiskAmount, account.currency, { decimals: 0 })} (${((sizing.minLotRiskAmount / Math.max(1, account.balance)) * 100).toFixed(2)}%), above your ${targetRiskPct}% limit (${formatMoney(sizing.targetRiskAmount, account.currency, { decimals: 0 })}). Widen balance, raise Risk %, or tighten SL.`
      );
      return;
    }
    setLotsInput(String(isLotInstrument ? sizing.lots : sizing.quantity));
    setSizeHint(null);
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    placeOrder({
      side,
      type: orderType,
      quantity: qtyNum,
      limitPrice: orderType === 'market' ? currentClose : entryRef,
      stopLoss: slNum,
      takeProfit: tpNum,
      note: note.trim() || undefined,
    });
    setNote('');
  };

  const slInvalid =
    slNum !== null && ((side === 'buy' && slNum >= entryRef) || (side === 'sell' && slNum <= entryRef));
  const tpInvalid =
    tpNum !== null && ((side === 'buy' && tpNum <= entryRef) || (side === 'sell' && tpNum >= entryRef));

  return (
    <>
      {mobileOpen && (
        <div
          className="md:hidden fixed inset-0 bg-black/60 z-40"
          onClick={onMobileClose}
        />
      )}
      <aside
        className={`${
          mobileOpen
            ? 'fixed inset-x-0 bottom-14 z-50 max-h-[78vh] rounded-t-xl border-t border-[#363c4e] shadow-2xl flex'
            : 'hidden md:flex w-[264px] border-l border-[#2a2e39]'
        } shrink-0 bg-[#1e222d] flex-col overflow-y-auto md:z-20`}
      >
        {mobileOpen && (
          <div className="flex items-center justify-between px-3 py-2 border-b border-[#2a2e39] bg-[#1a1e28]">
            <span className="text-[12px] font-semibold text-[#e2e8f0]">Order Ticket</span>
            <button
              type="button"
              onClick={onMobileClose}
              className="px-2 py-0.5 rounded bg-[#2a2e39] text-[11px] text-[#d1d4dc]"
            >
              Done
            </button>
          </div>
        )}
      {/* Account Summary Header */}
      <div className="p-3 border-b border-[#2a2e39] bg-[#1a1e28]">
        <div className="flex items-center justify-between mb-2">
          <span className="text-[10.5px] font-semibold uppercase tracking-wider text-[#787b86]">
            Paper Account
          </span>
          <span className="px-1.5 py-0.5 rounded bg-[#2a2e39] text-[10px] font-mono text-[#9ca3af]">
            {account.fillAssumption === 'conservative' ? 'SL-First' : 'TP-First'}
          </span>
        </div>
        <div className="grid grid-cols-2 gap-2 text-[11px] font-mono tabular-nums">
          <div>
            <div className="text-[10px] text-[#787b86] font-sans">Balance</div>
            <div className="text-[#e2e8f0] font-semibold">
              {formatMoney(account.balance, account.currency, { decimals: 2 })}
            </div>
          </div>
          <div>
            <div className="text-[10px] text-[#787b86] font-sans">Equity</div>
            <div className="text-[#e2e8f0] font-semibold">
              {formatMoney(account.equity, account.currency, { decimals: 2 })}
            </div>
          </div>
          <div>
            <div className="text-[10px] text-[#787b86] font-sans">Unrealized</div>
            <div className={account.unrealizedPnL >= 0 ? 'text-[#26a69a]' : 'text-[#ef5350]'}>
              {formatMoney(account.unrealizedPnL, account.currency, { signed: true })}
            </div>
          </div>
          <div>
            <div className="text-[10px] text-[#787b86] font-sans">Realized</div>
            <div className={account.realizedPnL >= 0 ? 'text-[#26a69a]' : 'text-[#ef5350]'}>
              {formatMoney(account.realizedPnL, account.currency, { signed: true })}
            </div>
          </div>
        </div>
      </div>

      {/* Order Execution Form */}
      <form onSubmit={handleSubmit} className="p-3 flex flex-col gap-3 flex-1">
        {/* Buy / Sell Toggle */}
        <div className="grid grid-cols-2 gap-1.5">
          <button
            type="button"
            onClick={() => setSide('buy')}
            className={`py-2 rounded font-semibold text-[12px] flex items-center justify-center gap-1 transition-all ${
              side === 'buy'
                ? 'bg-[#26a69a] text-white shadow-sm'
                : 'bg-[#131722] text-[#9ca3af] border border-[#2a2e39] hover:border-[#26a69a]/50'
            }`}
          >
            <ArrowUpRight className="w-3.5 h-3.5" />
            <span>BUY</span>
          </button>
          <button
            type="button"
            onClick={() => setSide('sell')}
            className={`py-2 rounded font-semibold text-[12px] flex items-center justify-center gap-1 transition-all ${
              side === 'sell'
                ? 'bg-[#ef5350] text-white shadow-sm'
                : 'bg-[#131722] text-[#9ca3af] border border-[#2a2e39] hover:border-[#ef5350]/50'
            }`}
          >
            <ArrowDownRight className="w-3.5 h-3.5" />
            <span>SELL</span>
          </button>
        </div>

        {/* Order Type Tabs */}
        <div className="grid grid-cols-3 bg-[#131722] border border-[#2a2e39] rounded p-0.5">
          {(['market', 'limit', 'stop'] as OrderType[]).map((t) => (
            <button
              key={t}
              type="button"
              onClick={() => {
                setOrderType(t);
                if (t !== 'market' && !limitPrice) {
                  setLimitPrice(currentClose.toFixed(precision));
                }
              }}
              className={`py-1 rounded text-[11px] font-medium capitalize transition-colors ${
                orderType === t
                  ? 'bg-[#2a2e39] text-[#e2e8f0]'
                  : 'text-[#787b86] hover:text-[#d1d4dc]'
              }`}
            >
              {t}
            </button>
          ))}
        </div>

        {/* Execution / Trigger Price */}
        <div>
          <div className="flex items-center justify-between mb-1">
            <label className="text-[11px] text-[#9ca3af]">
              {orderType === 'market' ? 'Market Price (Close)' : `${orderType === 'limit' ? 'Limit' : 'Stop'} Price`}
            </label>
            {orderType !== 'market' && (
              <button
                type="button"
                onClick={() => setLimitPrice(currentClose.toFixed(precision))}
                className="text-[10px] text-[#5b8cff] hover:underline font-mono"
              >
                Use {formatPrice(currentClose, precision)}
              </button>
            )}
          </div>
          {orderType === 'market' ? (
            <div className="px-2.5 py-1.5 rounded bg-[#131722] border border-[#2a2e39] font-mono text-[12px] text-[#e2e8f0] tabular-nums">
              {formatPrice(currentClose, precision)}
            </div>
          ) : (
            <input
              type="number"
              step="any"
              value={limitPrice}
              onChange={(e) => setLimitPrice(e.target.value)}
              placeholder={currentClose.toFixed(precision)}
              className="w-full px-2.5 py-1.5 rounded bg-[#131722] border border-[#2a2e39] focus:border-[#2962ff] font-mono text-[12px] text-[#e2e8f0] outline-none tabular-nums"
            />
          )}
        </div>

        {/* Risk % & Quantity Sizing (Lot-aware for F&O derivatives) */}
        <div className="space-y-1.5">
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="text-[11px] text-[#9ca3af] block mb-1">Risk %</label>
              <div className="flex items-center">
                <input
                  type="number"
                  step="0.1"
                  min="0.1"
                  max="20"
                  value={riskPct}
                  onChange={(e) => setRiskPct(e.target.value)}
                  className="w-full px-2 py-1.5 rounded-l bg-[#131722] border border-[#2a2e39] focus:border-[#2962ff] font-mono text-[12px] text-[#e2e8f0] outline-none tabular-nums"
                />
                <button
                  type="button"
                  onClick={handleAutoSize}
                  disabled={slNum === null}
                  title="Calculate lot-aligned quantity from Risk % and Stop Loss"
                  className="px-1.5 py-1.5 rounded-r bg-[#252936] hover:bg-[#363c4e] border border-l-0 border-[#2a2e39] text-[#5b8cff] disabled:opacity-40"
                >
                  <Calculator className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="text-[11px] text-[#9ca3af]">
                  {isLotInstrument ? 'Lots' : 'Qty'}
                </label>
                {isLotInstrument && (
                  <span className="text-[9.5px] font-mono text-[#787b86]">
                    = {qtyNum} ({lotSize}/lot)
                  </span>
                )}
              </div>
              <input
                type="number"
                min="1"
                step="1"
                value={lotsInput}
                onChange={(e) => {
                  setLotsInput(e.target.value);
                  setSizeHint(null);
                }}
                className="w-full px-2.5 py-1.5 rounded bg-[#131722] border border-[#2a2e39] focus:border-[#2962ff] font-mono text-[12px] text-[#e2e8f0] outline-none tabular-nums"
              />
            </div>
          </div>

          {isLotInstrument && (
            <div className="flex items-center justify-between gap-1">
              {[1, 2, 5, 10].map((lots) => (
                <button
                  key={lots}
                  type="button"
                  onClick={() => {
                    setLotsInput(String(lots));
                    setSizeHint(null);
                  }}
                  className={`flex-1 py-0.5 rounded text-[10px] font-mono border transition-colors ${
                    lotsNum === lots
                      ? 'bg-[#2962ff]/20 border-[#2962ff]/60 text-[#60a5fa]'
                      : 'bg-[#131722] border-[#2a2e39] text-[#9ca3af] hover:text-[#e2e8f0]'
                  }`}
                >
                  {lots}L
                </button>
              ))}
            </div>
          )}

          {sizeHint && (
            <div className="flex items-start gap-1.5 text-[10px] text-[#fcd34d] bg-[#f59e0b]/10 border border-[#f59e0b]/35 rounded px-2 py-1.5">
              <ShieldAlert className="w-3.5 h-3.5 shrink-0 mt-0.5" />
              <span>{sizeHint}</span>
            </div>
          )}
        </div>

        {/* Stop Loss & Take Profit */}
        <div className="grid grid-cols-2 gap-2">
          <div>
            <label className="text-[11px] text-[#ef5350] block mb-1">Stop Loss</label>
            <input
              type="number"
              step="any"
              value={stopLoss}
              onChange={(e) => setStopLoss(e.target.value)}
              placeholder="Optional"
              className={`w-full px-2 py-1.5 rounded bg-[#131722] border focus:border-[#ef5350] font-mono text-[12px] text-[#e2e8f0] outline-none tabular-nums ${
                slInvalid ? 'border-[#ef5350]' : 'border-[#2a2e39]'
              }`}
            />
          </div>
          <div>
            <label className="text-[11px] text-[#26a69a] block mb-1">Take Profit</label>
            <input
              type="number"
              step="any"
              value={takeProfit}
              onChange={(e) => setTakeProfit(e.target.value)}
              placeholder="Optional"
              className="w-full px-2 py-1.5 rounded bg-[#131722] border border-[#2a2e39] focus:border-[#26a69a] font-mono text-[12px] text-[#e2e8f0] outline-none tabular-nums"
            />
          </div>
        </div>

        {slInvalid && (
          <div className="flex items-center gap-1.5 text-[10.5px] text-[#f87171] bg-[#ef5350]/10 border border-[#ef5350]/30 rounded px-2 py-1">
            <ShieldAlert className="w-3.5 h-3.5 shrink-0" />
            <span>SL must be {side === 'buy' ? 'below' : 'above'} entry price</span>
          </div>
        )}
        {tpInvalid && (
          <div className="flex items-center gap-1.5 text-[10.5px] text-[#f87171] bg-[#ef5350]/10 border border-[#ef5350]/30 rounded px-2 py-1">
            <ShieldAlert className="w-3.5 h-3.5 shrink-0" />
            <span>TP must be {side === 'buy' ? 'above' : 'below'} entry price</span>
          </div>
        )}
        {overRiskLimit && !slInvalid && !sizeHint && (
          <div className="flex items-center gap-1.5 text-[10px] text-[#fcd34d] bg-[#f59e0b]/10 border border-[#f59e0b]/35 rounded px-2 py-1">
            <ShieldAlert className="w-3 h-3 shrink-0" />
            <span>Exceeds your {targetRiskPct}% risk limit ({formatMoney(sizing.targetRiskAmount, account.currency, { decimals: 0 })})</span>
          </div>
        )}

        {/* Trade Setup Note */}
        <div>
          <label className="text-[11px] text-[#9ca3af] block mb-1">Setup Tag (Optional)</label>
          <input
            type="text"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="e.g. 15m OB retest, Liquidity sweep"
            className="w-full px-2.5 py-1.5 rounded bg-[#131722] border border-[#2a2e39] focus:border-[#2962ff] text-[11px] text-[#d1d4dc] outline-none placeholder:text-[#5d606b]"
          />
        </div>

        {/* Live Risk:Reward Preview Card */}
        <div className="p-2.5 rounded bg-[#131722] border border-[#2a2e39] space-y-1 text-[11px] font-mono tabular-nums">
          <div className="flex items-center justify-between">
            <span className="text-[#787b86] font-sans">Est. R:R</span>
            <span className="text-[#e2e8f0] font-semibold">{formatRatio(rr)}</span>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-[#787b86] font-sans">Risk</span>
            <span className="text-[#ef5350]">
              {slNum !== null
                ? `${formatMoney(-riskAmount, account.currency, { decimals: 0 })} (${riskOfBalancePct.toFixed(1)}%)`
                : '—'}
            </span>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-[#787b86] font-sans">Reward</span>
            <span className="text-[#26a69a]">
              {tpNum !== null ? formatMoney(rewardAmount, account.currency, { signed: true, decimals: 0 }) : '—'}
            </span>
          </div>
        </div>

        {/* Primary Submit Button */}
        <button
          type="submit"
          disabled={slInvalid || tpInvalid}
          className={`w-full py-2.5 rounded font-semibold text-[12px] text-white shadow transition-colors disabled:opacity-40 ${
            side === 'buy'
              ? 'bg-[#26a69a] hover:bg-[#2bbd9e]'
              : 'bg-[#ef5350] hover:bg-[#f7525f]'
          }`}
        >
          {side === 'buy' ? 'Buy' : 'Sell'}{' '}
          {isLotInstrument ? `${lotsNum}L (${qtyNum})` : qtyNum} @{' '}
          {orderType === 'market' ? 'Market' : formatPrice(entryRef, precision)}
        </button>

        {/* Quick Close All Button */}
        {positionsCount > 0 && (
          <button
            type="button"
            onClick={closeAllPositions}
            className="w-full py-1.5 rounded border border-[#363c4e] bg-[#252936] hover:bg-[#ef5350]/20 hover:border-[#ef5350]/50 hover:text-[#f87171] text-[#d1d4dc] text-[11px] font-medium transition-colors"
          >
            Close All Positions ({positionsCount})
          </button>
        )}
      </form>
    </aside>
    </>
  );
};
