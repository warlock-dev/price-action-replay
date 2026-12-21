import React, { useEffect } from 'react';
import { TopToolbar } from './components/layout/TopToolbar';
import { LeftDrawingRail } from './components/layout/LeftDrawingRail';
import { TradingChart } from './components/chart/TradingChart';
import { OrderTicketPanel } from './components/layout/OrderTicketPanel';
import { BottomDrawer } from './components/layout/BottomDrawer';
import { ReplayToolbar } from './components/layout/ReplayToolbar';
import { CsvUploadModal } from './components/modals/CsvUploadModal';
import { SettingsModal } from './components/modals/SettingsModal';
import { GoToDateModal } from './components/modals/GoToDateModal';
import { useKeyboardShortcuts } from './hooks/useKeyboardShortcuts';
import { useReplayLoop } from './hooks/useReplayLoop';
import { useTradingStore } from './store/useTradingStore';

const ToastStack: React.FC = () => {
  const toasts = useTradingStore((s) => s.toasts);
  const dismissToast = useTradingStore((s) => s.dismissToast);
  if (toasts.length === 0) return null;

  return (
    <div className="fixed top-14 right-4 z-50 flex flex-col gap-1.5 pointer-events-none">
      {toasts.map((t) => {
        const colors =
          t.tone === 'success'
            ? 'border-[#26a69a]/60 bg-[#142a28]/95 text-[#5eead4]'
            : t.tone === 'danger'
              ? 'border-[#ef5350]/60 bg-[#2f1719]/95 text-[#fca5a5]'
              : t.tone === 'warning'
                ? 'border-[#f59e0b]/60 bg-[#2c2212]/95 text-[#fcd34d]'
                : 'border-[#363c4e] bg-[#1e222d]/95 text-[#e2e8f0]';
        return (
          <button
            key={t.id}
            onClick={() => dismissToast(t.id)}
            className={`pointer-events-auto px-3 py-1.5 rounded border shadow-xl text-[11px] font-medium backdrop-blur text-left ${colors}`}
          >
            {t.message}
          </button>
        );
      })}
    </div>
  );
};

export function App() {
  useKeyboardShortcuts();
  useReplayLoop();

  const hydratePersistedDataset = useTradingStore((s) => s.hydratePersistedDataset);

  useEffect(() => {
    hydratePersistedDataset();
  }, [hydratePersistedDataset]);

  return (
    <div className="h-screen w-screen flex flex-col bg-[#131722] text-[#d1d4dc] overflow-hidden">
      {/* Top Control Bar */}
      <TopToolbar />

      {/* Main Workspace Row */}
      <div className="flex-1 flex min-h-0 min-w-0 overflow-hidden">
        {/* Left Drawing Tools Rail */}
        <LeftDrawingRail />

        {/* Center Column: Chart Stage + Bottom Trade Journal / Analytics Drawer */}
        <div className="flex-1 flex flex-col min-w-0 min-h-0 overflow-hidden">
          <TradingChart />
          <BottomDrawer />
        </div>

        {/* Right Paper Trading Order Ticket */}
        <OrderTicketPanel />
      </div>

      {/* Floating Bar Replay Transport Controls */}
      <ReplayToolbar />

      {/* Modals & Toasts */}
      <GoToDateModal />
      <CsvUploadModal />
      <SettingsModal />
      <ToastStack />
    </div>
  );
}

export default App;
