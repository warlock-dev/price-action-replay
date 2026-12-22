import React, { useEffect, useState } from 'react';
import { AlertTriangle, Upload, X } from 'lucide-react';
import { TopToolbar } from './components/layout/TopToolbar';
import { LeftDrawingRail, MobileDrawingStrip } from './components/layout/LeftDrawingRail';
import { TradingChart } from './components/chart/TradingChart';
import { OrderTicketPanel } from './components/layout/OrderTicketPanel';
import { BottomDrawer } from './components/layout/BottomDrawer';
import { ReplayToolbar } from './components/layout/ReplayToolbar';
import { DrillHud } from './components/chart/DrillHud';
import { MobileNavBar, MobilePanel } from './components/layout/MobileNavBar';
import { CsvUploadModal } from './components/modals/CsvUploadModal';
import { SettingsModal } from './components/modals/SettingsModal';
import { GoToDateModal } from './components/modals/GoToDateModal';
import { CloudSyncModal } from './components/modals/CloudSyncModal';
import { useKeyboardShortcuts } from './hooks/useKeyboardShortcuts';
import { useReplayLoop } from './hooks/useReplayLoop';
import { useCloudSync } from './hooks/useCloudSync';
import { useTradingStore } from './store/useTradingStore';

const ToastStack: React.FC = () => {
  const toasts = useTradingStore((s) => s.toasts);
  const dismissToast = useTradingStore((s) => s.dismissToast);
  if (toasts.length === 0) return null;

  return (
    <div className="fixed top-20 md:top-14 right-2 md:right-4 z-50 flex flex-col gap-1.5 pointer-events-none max-w-[90vw]">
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

  const [mobilePanel, setMobilePanel] = useState<MobilePanel>('chart');
  const [cloudModalOpen, setCloudModalOpen] = useState(false);
  const [configVersion, setConfigVersion] = useState(0);

  const cloud = useCloudSync(configVersion);
  const hydratePersistedDataset = useTradingStore((s) => s.hydratePersistedDataset);
  const initNseArchive = useTradingStore((s) => s.initNseArchive);
  const missingDatasetMeta = useTradingStore((s) => s.missingDatasetMeta);
  const storageWarning = useTradingStore((s) => s.storageWarning);
  const legacyAlignmentWarning = useTradingStore((s) => s.legacyAlignmentWarning);
  const dismissStorageWarning = useTradingStore((s) => s.dismissStorageWarning);
  const dismissLegacyAlignmentWarning = useTradingStore((s) => s.dismissLegacyAlignmentWarning);
  const setCsvModalOpen = useTradingStore((s) => s.setCsvModalOpen);

  useEffect(() => {
    void hydratePersistedDataset().then(() => initNseArchive());
  }, [hydratePersistedDataset, initNseArchive]);

  return (
    <div className="h-[100dvh] w-screen flex flex-col bg-[#131722] text-[#d1d4dc] overflow-hidden">
      {/* Top Control Bar (Responsive Phone + Desktop) */}
      <TopToolbar
        cloudUser={cloud.user}
        syncStatus={cloud.syncStatus}
        onOpenCloud={() => setCloudModalOpen(true)}
      />

      {/* Non-destructive data safety banners */}
      {(missingDatasetMeta || storageWarning || legacyAlignmentWarning) && (
        <div className="shrink-0 flex flex-col divide-y divide-[#2a2e39]/60 border-b border-[#f59e0b]/40 bg-[#2c2212] text-[#fcd34d] text-[11px]">
          {(storageWarning || missingDatasetMeta) && (
            <div className="px-3 py-1.5 flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                <span className="truncate">
                  {storageWarning ??
                    `Missing candle data for "${missingDatasetMeta?.symbol}" (${missingDatasetMeta?.name}). Re-upload the CSV to restore the chart.`}
                </span>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                {missingDatasetMeta && (
                  <button
                    onClick={() => setCsvModalOpen(true)}
                    className="flex items-center gap-1 px-2 py-0.5 rounded bg-[#f59e0b] hover:bg-[#d97706] text-[#131722] font-semibold"
                  >
                    <Upload className="w-3 h-3" />
                    Re-upload CSV
                  </button>
                )}
                {storageWarning && (
                  <button
                    onClick={dismissStorageWarning}
                    aria-label="Dismiss storage warning"
                    className="p-0.5 rounded hover:bg-black/20"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
            </div>
          )}
          {legacyAlignmentWarning && (
            <div className="px-3 py-1.5 flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                <span className="truncate">{legacyAlignmentWarning}</span>
              </div>
              <button
                onClick={dismissLegacyAlignmentWarning}
                aria-label="Dismiss legacy dataset warning"
                className="p-0.5 rounded hover:bg-black/20 shrink-0"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}
        </div>
      )}

      {/* Main Workspace Row */}
      <div className="flex-1 flex min-h-0 min-w-0 overflow-hidden relative">
        {/* Desktop Left Drawing Tools Rail */}
        <LeftDrawingRail />

        {/* Center Column: Chart Stage + Desktop Bottom Trade Journal / Analytics Drawer */}
        <div className="flex-1 flex flex-col min-w-0 min-h-0 overflow-hidden">
          <TradingChart />
          <BottomDrawer
            mobileOpen={mobilePanel === 'journal'}
            onMobileClose={() => setMobilePanel('chart')}
          />
        </div>

        {/* Desktop Right Paper Trading Order Ticket / Mobile Slide-Up Sheet */}
        <OrderTicketPanel
          mobileOpen={mobilePanel === 'trade'}
          onMobileClose={() => setMobilePanel('chart')}
        />
      </div>

      {/* Mobile Drawing Tool Strip (visible above bottom nav when "Draw" tab active) */}
      {mobilePanel === 'draw' && (
        <MobileDrawingStrip onToolPicked={() => setMobilePanel('chart')} />
      )}

      {/* Mobile Bottom Navigation Bar */}
      <MobileNavBar activePanel={mobilePanel} onSelectPanel={setMobilePanel} />

      {/* Floating Bar Replay Transport Controls & Random Drill HUD */}
      <DrillHud />
      <ReplayToolbar />

      {/* Modals & Toasts */}
      <GoToDateModal />
      <CsvUploadModal />
      <SettingsModal
        cloudUser={cloud.user}
        onCloudDatasetCleared={cloud.resetDatasetSyncState}
      />
      <CloudSyncModal
        open={cloudModalOpen}
        onClose={() => setCloudModalOpen(false)}
        user={cloud.user}
        syncStatus={cloud.syncStatus}
        lastSyncedAt={cloud.lastSyncedAt}
        autoSync={cloud.autoSync}
        onToggleAutoSync={cloud.toggleAutoSync}
        onConfigChanged={() => setConfigVersion((v) => v + 1)}
        onSyncComplete={(st) => cloud.markSynced(st)}
      />
      <ToastStack />
    </div>
  );
}

export default App;
