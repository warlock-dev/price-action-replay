import { useEffect, useRef, useState } from 'react';
import { User } from 'firebase/auth';
import { useTradingStore } from '../store/useTradingStore';
import {
  pullAllFromCloud,
  pushDrawingsToCloud,
  pushJournalStateToCloud,
  pushTradesToCloud,
  subscribeToAuth,
  upsertUserProfile,
} from '../firebase/cloudSync';
import {
  AUTOSYNC_KEY,
  DEFAULT_AUTO_SYNC,
  canAutoPushDrawings,
  canAutoPushJournal,
  mergeById,
  mergeEquityPoints,
  readAutoSyncPreference,
} from '../firebase/syncSafety';

export function useCloudSync(configVersion: number) {
  const [user, setUser] = useState<User | null>(null);
  const [syncStatus, setSyncStatus] = useState<'idle' | 'syncing' | 'synced' | 'error'>('idle');
  const [lastSyncedAt, setLastSyncedAt] = useState<number | null>(null);
  // Opt-in by default so an empty device can never overwrite non-empty cloud data on sign-in
  const [autoSync, setAutoSync] = useState<boolean>(() => {
    try {
      return readAutoSyncPreference(localStorage.getItem(AUTOSYNC_KEY));
    } catch {
      return DEFAULT_AUTO_SYNC;
    }
  });

  const drawings = useTradingStore((s) => s.drawings);
  const datasetMeta = useTradingStore((s) => s.datasetMeta);
  const timeframe = useTradingStore((s) => s.timeframe);
  const account = useTradingStore((s) => s.account);
  const positions = useTradingStore((s) => s.positions);
  const orders = useTradingStore((s) => s.orders);
  const closedTrades = useTradingStore((s) => s.closedTrades);
  const equityCurve = useTradingStore((s) => s.equityCurve);

  const drawingsTimerRef = useRef<number | null>(null);
  const journalTimerRef = useRef<number | null>(null);
  const hasPulledForUserRef = useRef<string | null>(null);
  const cloudDrawingsCountRef = useRef<Record<string, number>>({});
  const cloudJournalHasDataRef = useRef<Record<string, boolean>>({});
  const prevTradesIdsRef = useRef<Set<string>>(new Set(closedTrades.map((t) => t.id)));

  // Subscribe to Firebase auth changes and PULL+MERGE before allowing any auto-push
  useEffect(() => {
    const unsub = subscribeToAuth(async (nextUser) => {
      setUser(nextUser);
      hasPulledForUserRef.current = null;

      if (!nextUser) {
        setSyncStatus('idle');
        return;
      }

      setSyncStatus('syncing');
      try {
        await upsertUserProfile(nextUser);
        const store = useTradingStore.getState();
        const datasetId = store.datasetMeta.id;
        const pulled = await pullAllFromCloud(nextUser.uid, datasetId);

        cloudDrawingsCountRef.current[datasetId] = pulled.drawings?.length ?? 0;
        cloudJournalHasDataRef.current[datasetId] = Boolean(
          (pulled.positions && pulled.positions.length > 0) ||
            (pulled.orders && pulled.orders.length > 0) ||
            (pulled.closedTrades && pulled.closedTrades.length > 0)
        );

        // Merge cloud data with local data by ID — never discard either side automatically
        const mergedDrawings = pulled.drawings
          ? mergeById(store.drawings, pulled.drawings)
          : store.drawings;
        const mergedPositions = pulled.positions
          ? mergeById(store.positions, pulled.positions)
          : store.positions;
        const mergedOrders = pulled.orders
          ? mergeById(store.orders, pulled.orders).sort((a, b) => b.createdAtTime - a.createdAtTime)
          : store.orders;
        const mergedTrades = pulled.closedTrades
          ? mergeById(store.closedTrades, pulled.closedTrades).sort((a, b) => b.exitTime - a.exitTime)
          : store.closedTrades;
        const mergedEquity = pulled.equityCurve
          ? mergeEquityPoints(store.equityCurve, pulled.equityCurve)
          : store.equityCurve;

        const hasLocalJournal =
          store.positions.length > 0 || store.orders.length > 0 || store.closedTrades.length > 0;

        store.applyCloudSnapshot({
          datasetId,
          account: !hasLocalJournal && pulled.account ? pulled.account : undefined,
          drawings: mergedDrawings,
          positions: mergedPositions,
          orders: mergedOrders,
          closedTrades: mergedTrades,
          equityCurve: mergedEquity,
          timeframe: pulled.chartTimeframe ?? undefined,
        });

        prevTradesIdsRef.current = new Set(mergedTrades.map((t) => t.id));
        hasPulledForUserRef.current = nextUser.uid;
        setSyncStatus('synced');
        setLastSyncedAt(Date.now());
      } catch {
        setSyncStatus('error');
      }
    });
    return () => unsub();
  }, [configVersion]);

  // Debounced opt-in auto-sync for drawn graphs (only after pull, never overwrites non-empty with empty)
  useEffect(() => {
    if (!user || !autoSync) return;
    const datasetId = datasetMeta.id;
    const hasPulled = hasPulledForUserRef.current === user.uid;
    const cloudCount = cloudDrawingsCountRef.current[datasetId] ?? 0;

    if (!canAutoPushDrawings({ hasPulledFromCloud: hasPulled, localCount: drawings.length, cloudCount })) {
      return;
    }

    if (drawingsTimerRef.current) window.clearTimeout(drawingsTimerRef.current);
    drawingsTimerRef.current = window.setTimeout(async () => {
      setSyncStatus('syncing');
      try {
        await pushDrawingsToCloud(user.uid, datasetMeta, timeframe, drawings);
        cloudDrawingsCountRef.current[datasetId] = drawings.length;
        setSyncStatus('synced');
        setLastSyncedAt(Date.now());
      } catch {
        setSyncStatus('error');
      }
    }, 2500);

    return () => {
      if (drawingsTimerRef.current) window.clearTimeout(drawingsTimerRef.current);
    };
  }, [drawings, timeframe, datasetMeta, user, autoSync]);

  // Debounced opt-in auto-sync for trading journal (only after pull, never overwrites non-empty with empty)
  useEffect(() => {
    if (!user || !autoSync) return;
    const datasetId = datasetMeta.id;
    const hasPulled = hasPulledForUserRef.current === user.uid;
    const localHasData = positions.length > 0 || orders.length > 0 || closedTrades.length > 0;
    const cloudHasData = cloudJournalHasDataRef.current[datasetId] ?? false;

    if (!canAutoPushJournal({ hasPulledFromCloud: hasPulled, localHasData, cloudHasData })) {
      return;
    }

    if (journalTimerRef.current) window.clearTimeout(journalTimerRef.current);
    journalTimerRef.current = window.setTimeout(async () => {
      setSyncStatus('syncing');
      try {
        await pushJournalStateToCloud(user.uid, {
          datasetId,
          symbol: datasetMeta.symbol,
          account,
          positions,
          orders,
          equityCurve,
        });
        const newTrades = closedTrades.filter((t) => !prevTradesIdsRef.current.has(t.id));
        if (newTrades.length > 0) {
          await pushTradesToCloud(user.uid, datasetMeta.symbol, newTrades, datasetId);
          for (const t of newTrades) prevTradesIdsRef.current.add(t.id);
        }
        cloudJournalHasDataRef.current[datasetId] = localHasData;
        setSyncStatus('synced');
        setLastSyncedAt(Date.now());
      } catch {
        setSyncStatus('error');
      }
    }, 2500);

    return () => {
      if (journalTimerRef.current) window.clearTimeout(journalTimerRef.current);
    };
  }, [account, positions, orders, closedTrades, equityCurve, datasetMeta, user, autoSync]);

  const toggleAutoSync = () => {
    setAutoSync((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(AUTOSYNC_KEY, String(next));
      } catch {
        // Ignore
      }
      return next;
    });
  };

  const markSynced = (status: 'synced' | 'error') => {
    setSyncStatus(status);
    if (status === 'synced') {
      setLastSyncedAt(Date.now());
      if (user) {
        hasPulledForUserRef.current = user.uid;
        cloudDrawingsCountRef.current[datasetMeta.id] = drawings.length;
        cloudJournalHasDataRef.current[datasetMeta.id] =
          positions.length > 0 || orders.length > 0 || closedTrades.length > 0;
      }
    }
  };

  const resetDatasetSyncState = (datasetId: string) => {
    cloudJournalHasDataRef.current[datasetId] = false;
    prevTradesIdsRef.current = new Set();
  };

  return {
    user,
    syncStatus,
    lastSyncedAt,
    autoSync,
    toggleAutoSync,
    markSynced,
    resetDatasetSyncState,
  };
}
