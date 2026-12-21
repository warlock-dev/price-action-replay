import React from 'react';
import {
  ChevronLeft,
  ChevronRight,
  FastForward,
  Pause,
  Play,
  Scissors,
  X,
} from 'lucide-react';
import { useTradingStore } from '../../store/useTradingStore';
import { REPLAY_SPEEDS, ReplaySpeed } from '../../types/trading';
import { formatTimestamp } from '../../utils/format';

export const ReplayToolbar: React.FC = () => {
  const replay = useTradingStore((s) => s.replay);
  const baseCandlesCount = useTradingStore((s) => s.baseCandles.length);
  const timezone = useTradingStore((s) => s.timezone);
  const enterCutMode = useTradingStore((s) => s.enterCutMode);
  const togglePlayPause = useTradingStore((s) => s.togglePlayPause);
  const stepForward = useTradingStore((s) => s.stepForward);
  const stepBackward = useTradingStore((s) => s.stepBackward);
  const setReplaySpeed = useTradingStore((s) => s.setReplaySpeed);
  const exitReplay = useTradingStore((s) => s.exitReplay);

  if (!replay.active && !replay.selectingCut) return null;

  return (
    <div className="fixed bottom-4 left-1/2 -translate-x-1/2 z-40 flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#1e222d]/95 backdrop-blur-md border border-[#363c4e] shadow-2xl">
      {/* Cut / Re-jump */}
      <button
        onClick={enterCutMode}
        title="Jump to another candle (Cut Tool)"
        className={`p-1.5 rounded transition-colors ${
          replay.selectingCut
            ? 'bg-[#2962ff] text-white'
            : 'text-[#9ca3af] hover:text-[#e2e8f0] hover:bg-[#2a2e39]'
        }`}
      >
        <Scissors className="w-4 h-4" />
      </button>

      <div className="w-px h-5 bg-[#2a2e39] mx-0.5" />

      {/* Step Back (Practice review) */}
      <button
        onClick={stepBackward}
        disabled={!replay.active || replay.cursorIndex <= 0}
        title="Step Back 1 Bar (Left Arrow)"
        className="p-1.5 rounded text-[#d1d4dc] hover:bg-[#2a2e39] disabled:opacity-30 disabled:pointer-events-none transition-colors"
      >
        <ChevronLeft className="w-4 h-4" />
      </button>

      {/* Play / Pause */}
      <button
        onClick={togglePlayPause}
        disabled={!replay.active}
        title="Play / Pause (Space)"
        className="w-8 h-8 rounded-full bg-[#2962ff] hover:bg-[#1e53e5] disabled:opacity-40 flex items-center justify-center text-white shadow transition-colors"
      >
        {replay.isPlaying ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4 ml-0.5" />}
      </button>

      {/* Step Forward 1 */}
      <button
        onClick={() => stepForward(1)}
        disabled={!replay.active || replay.cursorIndex >= baseCandlesCount - 1}
        title="Step Forward 1 Bar (Right Arrow)"
        className="p-1.5 rounded text-[#d1d4dc] hover:bg-[#2a2e39] disabled:opacity-30 disabled:pointer-events-none transition-colors"
      >
        <ChevronRight className="w-4 h-4" />
      </button>

      {/* Fast-forward 5 bars */}
      <button
        onClick={() => stepForward(5)}
        disabled={!replay.active || replay.cursorIndex >= baseCandlesCount - 1}
        title="Fast-Forward 5 Bars (Shift+Right)"
        className="p-1.5 rounded text-[#9ca3af] hover:text-[#e2e8f0] hover:bg-[#2a2e39] disabled:opacity-30 disabled:pointer-events-none transition-colors"
      >
        <FastForward className="w-3.5 h-3.5" />
      </button>

      <div className="w-px h-5 bg-[#2a2e39] mx-0.5" />

      {/* Speed Selector */}
      <select
        value={replay.speed}
        onChange={(e) => setReplaySpeed(Number(e.target.value) as ReplaySpeed)}
        title="Replay speed (bars per second)"
        className="bg-[#131722] border border-[#2a2e39] rounded px-1.5 py-1 text-[11px] font-mono text-[#e2e8f0] outline-none cursor-pointer"
      >
        {REPLAY_SPEEDS.map((sp) => (
          <option key={sp} value={sp}>
            {sp}x
          </option>
        ))}
      </select>

      {/* Progress / Timestamp */}
      {replay.active && replay.cursorTime !== null && (
        <div className="hidden sm:flex items-center gap-2 pl-2 border-l border-[#2a2e39] text-[10.5px] font-mono text-[#9ca3af] tabular-nums">
          <span>{formatTimestamp(replay.cursorTime, timezone, 'short')}</span>
          <span className="text-[#5d606b]">
            {replay.cursorIndex + 1}/{baseCandlesCount}
          </span>
        </div>
      )}

      {/* Exit */}
      <button
        onClick={exitReplay}
        title="Exit Bar Replay"
        className="ml-1 p-1 rounded text-[#787b86] hover:text-[#ef5350] hover:bg-[#ef5350]/10 transition-colors"
      >
        <X className="w-4 h-4" />
      </button>
    </div>
  );
};
