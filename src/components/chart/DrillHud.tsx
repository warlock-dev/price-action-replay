import React, { useState } from 'react';
import {
  CheckCircle2,
  Dices,
  Eye,
  EyeOff,
  SkipForward,
  Target,
  TrendingDown,
  TrendingUp,
  X,
} from 'lucide-react';
import { useTradingStore } from '../../store/useTradingStore';
import { DRILL_SETUP_TAGS, DrillMode } from '../../types/trading';
import { formatMoney, formatPrice } from '../../utils/format';

export const DrillHud: React.FC = () => {
  const activeDrill = useTradingStore((s) => s.activeDrill);
  const currency = useTradingStore((s) => s.account.currency);
  const precision = useTradingStore((s) => s.datasetMeta.pricePrecision);
  const setDrillMode = useTradingStore((s) => s.setDrillMode);
  const setDrillBlindMode = useTradingStore((s) => s.setDrillBlindMode);
  const setDrillSetupTag = useTradingStore((s) => s.setDrillSetupTag);
  const setDrillNote = useTradingStore((s) => s.setDrillNote);
  const startRandomDrill = useTradingStore((s) => s.startRandomDrill);
  const revealActiveDrill = useTradingStore((s) => s.revealActiveDrill);
  const finishActiveDrill = useTradingStore((s) => s.finishActiveDrill);
  const exitDrillMode = useTradingStore((s) => s.exitDrillMode);

  const [hideDebrief, setHideDebrief] = useState(false);

  if (!activeDrill || !activeDrill.active) return null;

  const isBlindHidden = activeDrill.blindMode && !activeDrill.revealed;
  const showDebrief = activeDrill.debriefOpen && !hideDebrief;

  const outcomeStyles =
    activeDrill.outcome === 'win'
      ? 'bg-[#26a69a]/20 border-[#26a69a]/50 text-[#5eead4]'
      : activeDrill.outcome === 'loss'
        ? 'bg-[#ef5350]/20 border-[#ef5350]/50 text-[#fca5a5]'
        : activeDrill.outcome === 'skipped'
          ? 'bg-[#363c4e]/60 border-[#4c5265] text-[#d1d4dc]'
          : 'bg-[#f59e0b]/20 border-[#f59e0b]/50 text-[#fcd34d]';

  const outcomeLabel =
    activeDrill.outcome === 'win'
      ? 'WIN'
      : activeDrill.outcome === 'loss'
        ? 'LOSS'
        : activeDrill.outcome === 'skipped'
          ? 'SKIPPED'
          : 'BREAKEVEN';

  return (
    <>
      {/* Compact Floating Drill Status Pill */}
      <div className="fixed top-[86px] md:top-12 left-1/2 -translate-x-1/2 z-30 flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-[#1e222d]/95 border border-[#363c4e] shadow-xl backdrop-blur text-[10.5px] max-w-[96vw] overflow-x-auto">
        <div className="flex items-center gap-1 shrink-0 text-[#a78bfa] font-semibold">
          <Dices className="w-3.5 h-3.5" />
          <span>Drill #{activeDrill.number}</span>
        </div>

        <span className="text-[#363c4e]">|</span>

        <span className="font-mono text-[#d1d4dc] shrink-0">
          {isBlindHidden ? 'Date Hidden' : activeDrill.dayKey}
        </span>

        <select
          value={activeDrill.mode}
          onChange={(e) => setDrillMode(e.target.value as DrillMode)}
          title="Next random drill landing mode"
          className="bg-[#131722] border border-[#2a2e39] rounded px-1.5 py-0.5 text-[10px] font-mono text-[#9ca3af] outline-none cursor-pointer shrink-0"
        >
          <option value="intraday">Intraday</option>
          <option value="open">Open/Gap</option>
          <option value="any">Any Min</option>
        </select>

        <button
          onClick={() => setDrillBlindMode(!activeDrill.blindMode)}
          title="Toggle Blind Mode (hide dates until trade closes or revealed)"
          className={`flex items-center gap-1 px-1.5 py-0.5 rounded border text-[10px] shrink-0 transition-colors ${
            activeDrill.blindMode
              ? 'bg-[#7e57c2]/25 border-[#7e57c2]/60 text-[#ddd6fe]'
              : 'bg-[#131722] border-[#2a2e39] text-[#787b86] hover:text-[#d1d4dc]'
          }`}
        >
          {activeDrill.blindMode ? <EyeOff className="w-3 h-3" /> : <Eye className="w-3 h-3" />}
          <span className="hidden sm:inline">Blind</span>
        </button>

        {isBlindHidden && (
          <button
            onClick={revealActiveDrill}
            className="px-1.5 py-0.5 rounded bg-[#2962ff]/20 hover:bg-[#2962ff]/35 text-[#93c5fd] text-[10px] font-medium shrink-0"
          >
            Reveal
          </button>
        )}

        {!activeDrill.debriefOpen && (
          <>
            <button
              onClick={() => {
                setHideDebrief(false);
                finishActiveDrill(true);
              }}
              title="Skip this setup and jump to debrief"
              className="flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-[#252936] hover:bg-[#363c4e] text-[#d1d4dc] text-[10px] shrink-0"
            >
              <SkipForward className="w-3 h-3" />
              <span className="hidden sm:inline">Skip</span>
            </button>
            <button
              onClick={() => {
                setHideDebrief(false);
                finishActiveDrill(false);
              }}
              title="End drill and log debrief"
              className="px-1.5 py-0.5 rounded bg-[#26a69a]/20 hover:bg-[#26a69a]/35 text-[#5eead4] text-[10px] font-medium shrink-0"
            >
              Debrief
            </button>
          </>
        )}

        <button
          onClick={() => {
            setHideDebrief(false);
            void startRandomDrill();
          }}
          title="Jump straight to another random day"
          className="px-1.5 py-0.5 rounded bg-[#7e57c2]/25 hover:bg-[#7e57c2]/45 text-[#e9d5ff] text-[10px] font-semibold shrink-0"
        >
          Next →
        </button>

        <button
          onClick={exitDrillMode}
          title="Exit Drill Mode (restore main drawings)"
          className="p-0.5 rounded text-[#787b86] hover:text-[#f87171] shrink-0"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>

      {/* Instant Drill Debrief Card */}
      {showDebrief && (
        <div className="fixed inset-x-3 bottom-20 md:inset-x-auto md:right-4 md:bottom-16 z-40 md:w-[340px] bg-[#1e222d]/98 border border-[#363c4e] rounded-xl shadow-2xl backdrop-blur-md overflow-hidden">
          <div className="px-3.5 py-2.5 border-b border-[#2a2e39] flex items-center justify-between bg-[#1a1e28]">
            <div className="flex items-center gap-2">
              <span className={`px-2 py-0.5 rounded border text-[10px] font-bold tracking-wider ${outcomeStyles}`}>
                {outcomeLabel}
              </span>
              <span className="text-[12px] font-semibold text-[#e2e8f0]">
                Drill #{activeDrill.number}
              </span>
            </div>
            <button
              onClick={() => setHideDebrief(true)}
              title="Minimize debrief to inspect chart"
              className="p-1 rounded text-[#787b86] hover:text-[#e2e8f0] hover:bg-[#2a2e39]"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>

          <div className="p-3.5 space-y-3 text-[11px]">
            {/* Revealed Context */}
            <div className="flex items-center justify-between px-2.5 py-1.5 rounded bg-[#131722] border border-[#2a2e39]">
              <span className="text-[#787b86]">Revealed Session</span>
              <span className="font-mono text-[#e2e8f0] font-medium">
                {activeDrill.symbol} • {activeDrill.dayKey}
              </span>
            </div>

            {/* Key Metrics Grid */}
            <div className="grid grid-cols-2 gap-2 font-mono">
              <div className="px-2.5 py-1.5 rounded bg-[#131722] border border-[#2a2e39]">
                <div className="text-[9.5px] font-sans text-[#787b86] uppercase">Net PnL</div>
                <div
                  className={`text-[13px] font-bold tabular-nums ${
                    activeDrill.netPnL > 0
                      ? 'text-[#26a69a]'
                      : activeDrill.netPnL < 0
                        ? 'text-[#ef5350]'
                        : 'text-[#e2e8f0]'
                  }`}
                >
                  {formatMoney(activeDrill.netPnL, currency, { signed: true })}
                </div>
              </div>

              <div className="px-2.5 py-1.5 rounded bg-[#131722] border border-[#2a2e39]">
                <div className="text-[9.5px] font-sans text-[#787b86] uppercase">R-Multiple</div>
                <div className="text-[13px] font-bold text-[#e2e8f0] tabular-nums">
                  {activeDrill.rMultiple !== null
                    ? `${activeDrill.rMultiple >= 0 ? '+' : ''}${activeDrill.rMultiple.toFixed(2)}R`
                    : '—'}
                </div>
              </div>

              <div className="px-2.5 py-1.5 rounded bg-[#131722] border border-[#2a2e39] flex items-center justify-between">
                <span className="text-[9.5px] font-sans text-[#787b86] flex items-center gap-1">
                  <TrendingUp className="w-3 h-3 text-[#26a69a]" /> MFE
                </span>
                <span className="text-[#5eead4] tabular-nums">
                  +{activeDrill.mfePoints.toFixed(precision)} pts
                </span>
              </div>

              <div className="px-2.5 py-1.5 rounded bg-[#131722] border border-[#2a2e39] flex items-center justify-between">
                <span className="text-[9.5px] font-sans text-[#787b86] flex items-center gap-1">
                  <TrendingDown className="w-3 h-3 text-[#ef5350]" /> MAE
                </span>
                <span className="text-[#fca5a5] tabular-nums">
                  -{activeDrill.maePoints.toFixed(precision)} pts
                </span>
              </div>
            </div>

            {activeDrill.entryPrice !== null && (
              <div className="flex items-center justify-between text-[10.5px] text-[#9ca3af] font-mono px-0.5">
                <span className="flex items-center gap-1">
                  <Target className="w-3 h-3 text-[#5b8cff]" />
                  {activeDrill.entrySide?.toUpperCase()} {activeDrill.entryQty} @{' '}
                  {formatPrice(activeDrill.entryPrice, precision)}
                </span>
                <span>{activeDrill.barsPlayed}m played</span>
              </div>
            )}

            {/* Quick Setup Tag Selector */}
            <div>
              <div className="text-[10px] text-[#787b86] uppercase tracking-wide mb-1">
                Tag Your Setup
              </div>
              <div className="flex flex-wrap gap-1">
                {DRILL_SETUP_TAGS.map((tag) => {
                  const selected = activeDrill.setupTag === tag;
                  return (
                    <button
                      key={tag}
                      onClick={() => setDrillSetupTag(selected ? null : tag)}
                      className={`px-2 py-0.5 rounded-full text-[10px] border transition-colors ${
                        selected
                          ? 'bg-[#7e57c2]/30 border-[#a78bfa] text-white font-medium'
                          : 'bg-[#131722] border-[#2a2e39] text-[#9ca3af] hover:text-[#e2e8f0]'
                      }`}
                    >
                      {selected && <CheckCircle2 className="w-2.5 h-2.5 inline mr-1" />}
                      {tag}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* 1-Line Lesson / Note */}
            <input
              type="text"
              value={activeDrill.note}
              onChange={(e) => setDrillNote(e.target.value)}
              placeholder="Quick lesson (e.g., waited for sweep, stop too tight)..."
              className="w-full px-2.5 py-1.5 rounded bg-[#131722] border border-[#2a2e39] focus:border-[#7e57c2] text-[11px] text-[#e2e8f0] outline-none"
            />

            {/* Actions */}
            <div className="flex items-center gap-2 pt-1">
              <button
                onClick={exitDrillMode}
                className="px-2.5 py-1.5 rounded bg-[#252936] hover:bg-[#363c4e] text-[#d1d4dc] text-[11px]"
              >
                Exit
              </button>
              <button
                onClick={() => setHideDebrief(true)}
                className="px-2.5 py-1.5 rounded bg-[#131722] border border-[#2a2e39] hover:border-[#4c5265] text-[#9ca3af] text-[11px]"
              >
                View Chart
              </button>
              <button
                onClick={() => {
                  setHideDebrief(false);
                  void startRandomDrill();
                }}
                className="flex-1 flex items-center justify-center gap-1.5 px-3 py-1.5 rounded bg-[#7e57c2] hover:bg-[#6d46b5] text-white text-[11.5px] font-semibold transition-colors"
              >
                <Dices className="w-3.5 h-3.5" />
                <span>Next Random Drill →</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
};
