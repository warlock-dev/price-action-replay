import React, { useEffect, useRef, useState } from 'react';
import {
  Calendar,
  ChevronDown,
  Clock,
  Cloud,
  CloudOff,
  Dices,
  PanelBottom,
  PanelRight,
  RefreshCw,
  RotateCcw,
  Scissors,
  Settings,
  Upload,
} from 'lucide-react';
import { User } from 'firebase/auth';
import { useTradingStore } from '../../store/useTradingStore';
import { getAvailableTimeframes } from '../../data/resampler';
import { DEMO_INSTRUMENTS } from '../../data/sampleData';
import { formatBytesCompact } from '../../data/nseArchive';
import { formatMoney, getLocalTimezoneLabel } from '../../utils/format';

interface TopToolbarProps {
  cloudUser: User | null;
  syncStatus: 'idle' | 'syncing' | 'synced' | 'error';
  onOpenCloud: () => void;
}

export const TopToolbar: React.FC<TopToolbarProps> = ({
  cloudUser,
  syncStatus,
  onOpenCloud,
}) => {
  const datasetMeta = useTradingStore((s) => s.datasetMeta);
  const switchDemoInstrument = useTradingStore((s) => s.switchDemoInstrument);
  const nseManifest = useTradingStore((s) => s.nseManifest);
  const nseLoading = useTradingStore((s) => s.nseLoading);
  const loadNseInstrument = useTradingStore((s) => s.loadNseInstrument);
  const startRandomDrill = useTradingStore((s) => s.startRandomDrill);
  const activeDrill = useTradingStore((s) => s.activeDrill);
  const timeframe = useTradingStore((s) => s.timeframe);
  const setTimeframe = useTradingStore((s) => s.setTimeframe);
  const timezone = useTradingStore((s) => s.timezone);
  const toggleTimezone = useTradingStore((s) => s.toggleTimezone);
  const replay = useTradingStore((s) => s.replay);
  const enterCutMode = useTradingStore((s) => s.enterCutMode);
  const exitReplay = useTradingStore((s) => s.exitReplay);
  const account = useTradingStore((s) => s.account);
  const setCsvModalOpen = useTradingStore((s) => s.setCsvModalOpen);
  const setSettingsModalOpen = useTradingStore((s) => s.setSettingsModalOpen);
  const setGoToDateOpen = useTradingStore((s) => s.setGoToDateOpen);
  const orderTicketOpen = useTradingStore((s) => s.orderTicketOpen);
  const setOrderTicketOpen = useTradingStore((s) => s.setOrderTicketOpen);
  const bottomDrawerOpen = useTradingStore((s) => s.bottomDrawerOpen);
  const setBottomDrawerOpen = useTradingStore((s) => s.setBottomDrawerOpen);
  const triggerResetChart = useTradingStore((s) => s.triggerResetChart);

  const [symOpen, setSymOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!symOpen) return;
    const onOutside = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setSymOpen(false);
      }
    };
    window.addEventListener('mousedown', onOutside);
    return () => window.removeEventListener('mousedown', onOutside);
  }, [symOpen]);

  const availableTfs = getAvailableTimeframes(datasetMeta.baseTimeframe);
  const localTzLabel = getLocalTimezoneLabel();
  const netDelta = account.equity - account.startingBalance;
  const groups: Array<'NIFTY' | 'BANKNIFTY' | 'SENSEX'> = ['NIFTY', 'BANKNIFTY', 'SENSEX'];
  const nseCategories: Array<'Broad' | 'Sectoral' | 'Thematic' | 'Bond'> = [
    'Broad',
    'Sectoral',
    'Thematic',
    'Bond',
  ];
  const activeNseInst =
    datasetMeta.source === 'nse' && nseManifest
      ? nseManifest.instruments.find((i) => i.id === datasetMeta.id) ?? null
      : null;
  const loadedYearsSet = new Set(datasetMeta.loadedYears ?? []);

  return (
    <header className="shrink-0 bg-[#1e222d] border-b border-[#2a2e39] z-30 flex flex-col md:flex-row md:h-11 md:items-center md:justify-between md:px-2.5 md:gap-2">
      {/* Row 1 (full width on mobile, left group on desktop) */}
      <div className="h-11 md:h-auto px-2 md:px-0 flex items-center justify-between md:justify-start gap-1.5 md:gap-2 min-w-0">
        <div className="flex items-center gap-1.5 md:gap-2 min-w-0">
          {/* Compact Brand */}
          <div className="flex items-center gap-1.5 pr-1.5 md:pr-2 border-r border-[#2a2e39] shrink-0">
            <div className="w-6 h-6 rounded bg-gradient-to-br from-[#2962ff] to-[#26a69a] flex items-center justify-center shadow-sm">
              <span className="text-[10px] font-bold text-white tracking-tighter">PA</span>
            </div>
            <span className="font-semibold text-[#e2e8f0] text-[12px] hidden lg:inline tracking-tight">
              PA Replay
            </span>
          </div>

          {/* Instrument Switcher Dropdown */}
          <div ref={menuRef} className="relative flex items-center gap-1 shrink-0">
            <button
              onClick={() => setSymOpen((v) => !v)}
              title="Switch Index / Derivative Instrument"
              className="flex items-center gap-1 px-2 py-1 rounded bg-[#131722] hover:bg-[#252936] border border-[#2a2e39] text-[#d1d4dc] transition-colors"
            >
              <span className="font-semibold text-[11.5px] tracking-tight truncate max-w-[105px] md:max-w-[125px]">
                {datasetMeta.symbol}
              </span>
              {datasetMeta.exchange && datasetMeta.exchange !== 'CSV' && (
                <span className="hidden md:inline text-[9px] font-mono px-1 py-0.2 rounded bg-[#2a2e39] text-[#9ca3af]">
                  {datasetMeta.exchange}
                </span>
              )}
              <ChevronDown className="w-3.5 h-3.5 text-[#787b86]" />
            </button>

            {symOpen && (
              <div className="fixed md:absolute top-12 md:top-9 left-2 right-2 md:left-0 md:right-auto md:w-80 bg-[#1e222d] border border-[#363c4e] rounded-lg shadow-2xl p-1.5 z-50 max-h-[75vh] overflow-y-auto">
                {/* Active Real NSE Instrument Year Loader */}
                {activeNseInst && (
                  <div className="mb-2 p-2 rounded bg-[#131722] border border-[#2a2e39] space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[10px] font-semibold uppercase tracking-wider text-[#26a69a]">
                        {activeNseInst.symbol} Years ({activeNseInst.startDate.slice(0, 4)}–{activeNseInst.endDate.slice(0, 4)})
                      </span>
                      <button
                        onClick={() => {
                          loadNseInstrument(
                            activeNseInst.id,
                            activeNseInst.years.map((y) => y.year)
                          );
                          setSymOpen(false);
                        }}
                        className="px-1.5 py-0.5 rounded bg-[#26a69a]/20 hover:bg-[#26a69a]/35 text-[#5eead4] text-[9.5px] font-mono font-semibold"
                      >
                        Load All ({formatBytesCompact(activeNseInst.totalBytes)})
                      </button>
                    </div>
                    <div className="flex flex-wrap gap-1">
                      {activeNseInst.years.map((y) => {
                        const isLoaded = loadedYearsSet.has(y.year);
                        return (
                          <button
                            key={y.year}
                            onClick={() => {
                              const nextYears = isLoaded
                                ? datasetMeta.loadedYears && datasetMeta.loadedYears.length > 1
                                  ? datasetMeta.loadedYears.filter((yr) => yr !== y.year)
                                  : [y.year]
                                : [...(datasetMeta.loadedYears ?? []), y.year];
                              loadNseInstrument(activeNseInst.id, nextYears);
                              setSymOpen(false);
                            }}
                            title={`${y.year}: ${y.bars.toLocaleString()} 1m bars (${formatBytesCompact(y.bytes)})`}
                            className={`px-1.5 py-0.5 rounded text-[10px] font-mono border transition-colors ${
                              isLoaded
                                ? 'bg-[#2962ff]/25 border-[#2962ff]/60 text-white font-semibold'
                                : 'bg-[#1e222d] border-[#2a2e39] text-[#9ca3af] hover:text-white hover:border-[#4c5265]'
                            }`}
                          >
                            {y.year}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* Real Hosted NSE Historical Archive (All 21 Indices) */}
                {nseManifest && nseManifest.instruments.length > 0 && (
                  <div className="mb-2">
                    <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-[#26a69a]">
                      Real NSE Indices (2015–2026 • 1m)
                    </div>
                    {nseCategories.map((cat) => {
                      const items = nseManifest.instruments.filter((i) => i.category === cat);
                      if (items.length === 0) return null;
                      return (
                        <div key={cat} className="mt-1">
                          <div className="px-2 py-0.5 text-[10px] font-mono text-[#26a69a]/90 bg-[#131722]/70 rounded">
                            {cat}
                          </div>
                          <div className="mt-0.5 space-y-0.5">
                            {items.map((inst) => {
                              const active = inst.id === datasetMeta.id;
                              return (
                                <button
                                  key={inst.id}
                                  onClick={() => {
                                    loadNseInstrument(inst.id);
                                    setSymOpen(false);
                                  }}
                                  className={`w-full px-2 py-1.5 rounded flex items-center justify-between text-left transition-colors ${
                                    active
                                      ? 'bg-[#26a69a]/20 text-white'
                                      : 'hover:bg-[#252936] text-[#d1d4dc]'
                                  }`}
                                >
                                  <div className="flex items-center gap-1.5 min-w-0">
                                    <span className="px-1 py-0.2 rounded text-[8.5px] font-mono font-semibold bg-[#26a69a]/20 text-[#5eead4]">
                                      NSE
                                    </span>
                                    <span className="text-[11.5px] font-medium truncate">
                                      {inst.symbol}
                                    </span>
                                  </div>
                                  <div className="flex items-center gap-1.5 text-[9.5px] font-mono text-[#787b86] shrink-0">
                                    <span>{inst.startDate.slice(0, 4)}–{inst.endDate.slice(0, 4)}</span>
                                    <span className="text-[#5d606b]">{formatBytesCompact(inst.totalBytes)}</span>
                                  </div>
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      );
                    })}
                    <div className="my-2 border-t border-[#2a2e39]" />
                  </div>
                )}

                <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-[#787b86]">
                  Synthetic Futures &amp; Options (Demo)
                </div>

                {groups.map((grp) => (
                  <div key={grp} className="mt-1">
                    <div className="px-2 py-0.5 text-[10px] font-mono text-[#5b8cff] bg-[#131722]/70 rounded">
                      {grp}
                    </div>
                    <div className="mt-0.5 space-y-0.5">
                      {DEMO_INSTRUMENTS.filter((d) => d.group === grp).map((inst) => {
                        const active = inst.id === datasetMeta.id;
                        const badgeColor =
                          inst.contractType === 'call'
                            ? 'bg-[#26a69a]/20 text-[#2bbd9e]'
                            : inst.contractType === 'put'
                              ? 'bg-[#ef5350]/20 text-[#f87171]'
                              : 'bg-[#2962ff]/20 text-[#60a5fa]';
                        const badgeText =
                          inst.contractType === 'call'
                            ? 'CE'
                            : inst.contractType === 'put'
                              ? 'PE'
                              : 'FUT';
                        return (
                          <button
                            key={inst.id}
                            onClick={() => {
                              switchDemoInstrument(inst.id);
                              setSymOpen(false);
                            }}
                            className={`w-full px-2 py-2 md:py-1.5 rounded flex items-center justify-between text-left transition-colors ${
                              active
                                ? 'bg-[#2962ff]/20 text-white'
                                : 'hover:bg-[#252936] text-[#d1d4dc]'
                            }`}
                          >
                            <div className="flex items-center gap-1.5 min-w-0">
                              <span className={`px-1 py-0.2 rounded text-[9px] font-mono font-semibold ${badgeColor}`}>
                                {badgeText}
                              </span>
                              <span className="text-[11.5px] font-medium truncate">
                                {inst.symbol}
                              </span>
                            </div>
                            <div className="flex items-center gap-1.5 text-[10px] font-mono text-[#787b86] shrink-0">
                              <span>Lot {inst.lotSize}</span>
                              <span className="text-[#5d606b]">{inst.exchange}</span>
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ))}

                <div className="mt-2 pt-1.5 border-t border-[#2a2e39]">
                  <button
                    onClick={() => {
                      setSymOpen(false);
                      setCsvModalOpen(true);
                    }}
                    className="w-full px-2 py-2 md:py-1.5 rounded hover:bg-[#252936] flex items-center gap-2 text-[11px] text-[#5b8cff] font-medium"
                  >
                    <Upload className="w-3.5 h-3.5" />
                    <span>Upload Custom OHLCV CSV…</span>
                  </button>
                </div>
              </div>
            )}

            <button
              onClick={() => setCsvModalOpen(true)}
              title="Upload Historical OHLCV CSV"
              className="p-1.5 rounded bg-[#131722] hover:bg-[#252936] border border-[#2a2e39] text-[#5b8cff] transition-colors shrink-0"
            >
              <Upload className="w-3.5 h-3.5" />
            </button>

            {nseLoading && (
              <span className="hidden sm:flex items-center gap-1 px-2 py-0.5 rounded bg-[#26a69a]/15 border border-[#26a69a]/40 text-[#5eead4] text-[10px] font-mono shrink-0">
                <RefreshCw className="w-3 h-3 animate-spin" />
                <span>{nseLoading.label} ({nseLoading.done}/{nseLoading.total})</span>
              </span>
            )}
          </div>

          {/* Desktop Timeframe Strip */}
          <div className="hidden md:flex items-center bg-[#131722] border border-[#2a2e39] rounded p-0.5">
            {availableTfs.map((tf) => (
              <button
                key={tf}
                onClick={() => setTimeframe(tf)}
                className={`px-1.5 py-0.5 rounded text-[11px] font-mono transition-colors ${
                  timeframe === tf
                    ? 'bg-[#2962ff] text-white font-semibold'
                    : 'text-[#9ca3af] hover:text-[#e2e8f0] hover:bg-[#252936]'
                }`}
              >
                {tf}
              </button>
            ))}
          </div>

          {/* Desktop Replay, Random Drill & Go to Date */}
          <div className="hidden md:flex pl-1.5 border-l border-[#2a2e39] items-center gap-1">
            <button
              onClick={() => void startRandomDrill()}
              title="Jump to a random day/minute on the current index to practice Price Action"
              className={`flex items-center gap-1.5 px-2 py-1 rounded border text-[11px] font-medium transition-colors ${
                activeDrill?.active
                  ? 'bg-[#7e57c2]/25 border-[#a78bfa]/60 text-[#e9d5ff]'
                  : 'bg-[#7e57c2]/12 hover:bg-[#7e57c2]/25 border-[#7e57c2]/40 text-[#c4b5fd]'
              }`}
            >
              <Dices className="w-3.5 h-3.5" />
              <span className="hidden xl:inline">Random Drill</span>
            </button>

            <button
              onClick={() => setGoToDateOpen(true)}
              title="Jump to any past date & start Replay"
              className="flex items-center gap-1.5 px-2 py-1 rounded bg-[#131722] hover:bg-[#252936] border border-[#2a2e39] text-[#d1d4dc] text-[11px] font-medium transition-colors"
            >
              <Calendar className="w-3.5 h-3.5 text-[#5b8cff]" />
              <span className="hidden xl:inline">Go to Date</span>
            </button>

            {replay.active ? (
              <button
                onClick={exitReplay}
                title="Exit Bar Replay"
                className="flex items-center gap-1.5 px-2 py-1 rounded bg-[#ef5350]/15 hover:bg-[#ef5350]/25 border border-[#ef5350]/40 text-[#f87171] text-[11px] font-medium transition-colors"
              >
                <Scissors className="w-3.5 h-3.5" />
                <span>Exit</span>
              </button>
            ) : (
              <button
                onClick={enterCutMode}
                title="Start Bar Replay (select any candle)"
                className={`flex items-center gap-1.5 px-2 py-1 rounded border text-[11px] font-medium transition-colors ${
                  replay.selectingCut
                    ? 'bg-[#2962ff] border-[#2962ff] text-white'
                    : 'bg-[#2962ff]/12 hover:bg-[#2962ff]/22 border-[#2962ff]/40 text-[#5b8cff]'
                }`}
              >
                <Scissors className="w-3.5 h-3.5" />
                <span>Replay</span>
              </button>
            )}
          </div>
        </div>

        {/* Mobile Right Quick Actions (Random Drill + Cloud + Go to Date + Settings) */}
        <div className="flex md:hidden items-center gap-1 shrink-0">
          <button
            onClick={() => void startRandomDrill()}
            title="Random PA Drill"
            className={`p-1.5 rounded border ${
              activeDrill?.active
                ? 'bg-[#7e57c2]/25 border-[#a78bfa]/60 text-[#e9d5ff]'
                : 'bg-[#131722] border-[#2a2e39] text-[#c4b5fd]'
            }`}
          >
            <Dices className="w-3.5 h-3.5" />
          </button>

          <button
            onClick={() => setGoToDateOpen(true)}
            title="Go to past date"
            className="p-1.5 rounded bg-[#131722] border border-[#2a2e39] text-[#5b8cff]"
          >
            <Calendar className="w-3.5 h-3.5" />
          </button>

          <button
            onClick={onOpenCloud}
            title="Firebase Cloud Sync"
            className="relative p-1.5 rounded bg-[#131722] border border-[#2a2e39] text-[#d1d4dc]"
          >
            {syncStatus === 'syncing' ? (
              <RefreshCw className="w-3.5 h-3.5 animate-spin text-[#5b8cff]" />
            ) : cloudUser ? (
              <Cloud className="w-3.5 h-3.5 text-[#26a69a]" />
            ) : (
              <CloudOff className="w-3.5 h-3.5 text-[#9ca3af]" />
            )}
          </button>

          <button
            onClick={() => setSettingsModalOpen(true)}
            title="Settings"
            className="p-1.5 rounded text-[#9ca3af] hover:text-[#e2e8f0]"
          >
            <Settings className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Mobile Row 2: Horizontally Scrollable Timeframes + Equity Mini Pill */}
      <div className="flex md:hidden items-center justify-between gap-2 px-2 pb-1.5 border-t border-[#2a2e39]/60 pt-1 overflow-x-auto">
        <div className="flex items-center gap-0.5 shrink-0">
          {availableTfs.map((tf) => (
            <button
              key={tf}
              onClick={() => setTimeframe(tf)}
              className={`px-2 py-0.5 rounded text-[11px] font-mono transition-colors ${
                timeframe === tf
                  ? 'bg-[#2962ff] text-white font-semibold'
                  : 'text-[#9ca3af] bg-[#131722]'
              }`}
            >
              {tf}
            </button>
          ))}
        </div>
        <span
          className={`text-[10.5px] font-mono shrink-0 tabular-nums ${
            netDelta >= 0 ? 'text-[#26a69a]' : 'text-[#ef5350]'
          }`}
        >
          {formatMoney(account.equity, account.currency, { decimals: 0 })}
        </span>
      </div>

      {/* Desktop Right Group: Equity + Cloud Sync + TZ + Layout + Settings */}
      <div className="hidden md:flex items-center gap-1.5 shrink-0">
        <div className="hidden lg:flex items-center gap-2.5 px-2.5 py-1 rounded bg-[#131722] border border-[#2a2e39] text-[11px] font-mono tabular-nums">
          <div className="flex items-center gap-1">
            <span className="text-[#787b86]">Eq</span>
            <span className="text-[#e2e8f0] font-semibold">
              {formatMoney(account.equity, account.currency, { decimals: 0 })}
            </span>
          </div>
          <div className="w-px h-3 bg-[#2a2e39]" />
          <div className="flex items-center gap-1">
            <span className="text-[#787b86]">Net</span>
            <span className={netDelta >= 0 ? 'text-[#26a69a] font-medium' : 'text-[#ef5350] font-medium'}>
              {formatMoney(netDelta, account.currency, { signed: true, decimals: 0 })}
            </span>
          </div>
        </div>

        {/* Cloud Sync Pill */}
        <button
          onClick={onOpenCloud}
          title="Firebase Cloud Sync (save & access journal + drawings anywhere)"
          className={`flex items-center gap-1.5 px-2 py-1 rounded border text-[11px] font-medium transition-colors ${
            cloudUser
              ? 'bg-[#26a69a]/12 border-[#26a69a]/40 text-[#5eead4] hover:bg-[#26a69a]/20'
              : 'bg-[#131722] border-[#2a2e39] text-[#9ca3af] hover:text-[#e2e8f0] hover:bg-[#252936]'
          }`}
        >
          {syncStatus === 'syncing' ? (
            <RefreshCw className="w-3.5 h-3.5 animate-spin text-[#5b8cff]" />
          ) : cloudUser ? (
            <Cloud className="w-3.5 h-3.5" />
          ) : (
            <CloudOff className="w-3.5 h-3.5" />
          )}
          <span className="hidden xl:inline">
            {syncStatus === 'syncing' ? 'Syncing' : cloudUser ? 'Synced' : 'Cloud'}
          </span>
        </button>

        <button
          onClick={toggleTimezone}
          title="Toggle display timezone (UTC / Local)"
          className="flex items-center gap-1 px-2 py-1 rounded bg-[#131722] hover:bg-[#252936] border border-[#2a2e39] text-[11px] font-mono text-[#9ca3af] hover:text-[#e2e8f0] transition-colors"
        >
          <Clock className="w-3.5 h-3.5 text-[#787b86]" />
          <span>{timezone === 'UTC' ? 'UTC' : localTzLabel}</span>
        </button>

        <button
          onClick={triggerResetChart}
          title="Reset Chart Scale & View"
          className="p-1.5 rounded hover:bg-[#2a2e39] text-[#9ca3af] hover:text-[#e2e8f0] transition-colors"
        >
          <RotateCcw className="w-3.5 h-3.5" />
        </button>

        <button
          onClick={() => setBottomDrawerOpen(!bottomDrawerOpen)}
          title="Toggle Trade Journal & Analytics Drawer"
          className={`p-1.5 rounded transition-colors ${
            bottomDrawerOpen ? 'bg-[#2a2e39] text-[#e2e8f0]' : 'text-[#9ca3af] hover:text-[#e2e8f0] hover:bg-[#2a2e39]'
          }`}
        >
          <PanelBottom className="w-3.5 h-3.5" />
        </button>

        <button
          onClick={() => setOrderTicketOpen(!orderTicketOpen)}
          title="Toggle Order Execution Panel"
          className={`p-1.5 rounded transition-colors ${
            orderTicketOpen ? 'bg-[#2a2e39] text-[#e2e8f0]' : 'text-[#9ca3af] hover:text-[#e2e8f0] hover:bg-[#2a2e39]'
          }`}
        >
          <PanelRight className="w-3.5 h-3.5" />
        </button>

        <button
          onClick={() => setSettingsModalOpen(true)}
          title="Account & Simulation Settings"
          className="p-1.5 rounded hover:bg-[#2a2e39] text-[#9ca3af] hover:text-[#e2e8f0] transition-colors"
        >
          <Settings className="w-3.5 h-3.5" />
        </button>
      </div>
    </header>
  );
};
