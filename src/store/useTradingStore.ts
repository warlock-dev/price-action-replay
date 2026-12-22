import { create } from 'zustand';
import { persist, createJSONStorage } from 'zustand/middleware';
import {
  AccountState,
  ActiveDrillState,
  Candle,
  ClosedTrade,
  CurrencyCode,
  DatasetMeta,
  DrawingObject,
  DrawingTool,
  DrillMode,
  DrillRecord,
  DrillSetupTag,
  DrillTradeOverlay,
  EquityPoint,
  FillAssumption,
  Order,
  OrderDraft,
  OrderSide,
  OrderType,
  Position,
  ReplaySpeed,
  ReplayState,
  TIMEFRAME_SECONDS,
  Timeframe,
  TimezoneMode,
  ToastMessage,
} from '../types/trading';
import {
  classifyDrillOutcome,
  findNextSessionOpenIndex,
  findNextZoneTouchIndex,
  getIstDayKey,
  pickRandomDrillIndex,
  pickWeightedYear,
  updateMfeMae,
} from '../engine/drillEngine';
import {
  DEMO_INSTRUMENT_IDS,
  LEGACY_DEMO_ID_MAP,
  generateDemoDataset,
  generateSampleNiftyDataset,
} from '../data/sampleData';
import {
  findLastIndexAtOrBefore,
  getAvailableTimeframes,
  getBucketStart,
  resampleCandles,
  resampleCandlesIncremental,
} from '../data/resampler';
import {
  NseArchiveManifest,
  fetchNseManifest,
  fetchNseYearsCandles,
  findNseInstrumentById,
} from '../data/nseArchive';
import {
  closePositionInternal,
  exitPriceWithSlippage,
  markToMarket,
  openMarketPosition,
  processBarExecution,
  updateLastEquityPoint,
  validateLevelsForSide,
} from '../engine/matchingEngine';
import { IdbSaveResult, loadCandlesFromIdb, saveCandlesToIdb } from './persistence';
import { createId } from '../utils/id';

interface ReplaySnapshot {
  cursorIndex: number;
  cursorTime: number | null;
  account: AccountState;
  positions: Position[];
  orders: Order[];
  closedTrades: ClosedTrade[];
  equityCurve: EquityPoint[];
}

export interface DatasetWorkspace {
  datasetMeta: DatasetMeta;
  timeframe: Timeframe;
  drawings: DrawingObject[];
  account: AccountState;
  positions: Position[];
  orders: Order[];
  closedTrades: ClosedTrade[];
  equityCurve: EquityPoint[];
  replay: ReplayState;
}

export type BottomTab = 'positions' | 'orders' | 'history' | 'analytics' | 'drills';

interface DrillReturnState {
  datasetId: string;
  drawings: DrawingObject[];
  replay: ReplayState;
  timeframe: Timeframe;
}

const STORAGE_KEY = 'pa-replay-state-v2';
const BACKUP_KEY_PREFIX = 'pa-replay-backup-v2';
const LEGACY_ALIGNMENT_MESSAGE =
  'Your saved work came from an older unversioned demo dataset whose dates shifted daily. It has been kept intact under the pinned dataset (ending 21 Dec 2026), but drawings and trades may not line up with the new candle dates. A backup of your previous local state was saved.';

function backupLegacyLocalState(): void {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return;
    const backupKey = `${BACKUP_KEY_PREFIX}-pre-v2`;
    if (localStorage.getItem(backupKey) === null) {
      localStorage.setItem(backupKey, raw);
    }
  } catch {
    // Ignore storage access errors (e.g., private mode quota)
  }
}

function captureWorkspace(state: TradingStore): DatasetWorkspace {
  return {
    datasetMeta: state.datasetMeta,
    timeframe: state.timeframe,
    drawings: state.drawings,
    account: state.account,
    positions: state.positions,
    orders: state.orders,
    closedTrades: state.closedTrades,
    equityCurve: state.equityCurve,
    replay: {
      ...state.replay,
      isPlaying: false,
      selectingCut: false,
    },
  };
}

function resolveDemoId(id: string): { id: string; wasLegacy: boolean } {
  const mapped = LEGACY_DEMO_ID_MAP[id];
  if (mapped) return { id: mapped, wasLegacy: true };
  return { id, wasLegacy: false };
}

function restoreReplayForCandles(savedReplay: ReplayState | undefined, candles: Candle[]): ReplayState {
  if (!savedReplay || !savedReplay.active || savedReplay.cursorTime === null) {
    return createInitialReplayState(candles);
  }
  const idx = Math.max(0, findLastIndexAtOrBefore(candles, savedReplay.cursorTime));
  return {
    ...savedReplay,
    stepMode: savedReplay.stepMode ?? 'timeframe',
    isPlaying: false,
    selectingCut: false,
    cursorIndex: idx,
    cursorTime: candles[idx]?.time ?? null,
  };
}

const DEFAULT_ACCOUNT: AccountState = {
  startingBalance: 100000,
  balance: 100000,
  equity: 100000,
  unrealizedPnL: 0,
  realizedPnL: 0,
  defaultRiskPercent: 1.0,
  currency: 'INR',
  commissionPerOrder: 20,
  slippagePoints: 0,
  fillAssumption: 'conservative',
};

const MAX_DRAWING_HISTORY = 60;
const MAX_REPLAY_UNDO = 250;

const initialDemo = generateSampleNiftyDataset();

// Non-persisted ephemeral history stacks (kept in module scope for speed & clean serialization)
let drawingPast: DrawingObject[][] = [];
let drawingFuture: DrawingObject[][] = [];
let replayUndoStack: ReplaySnapshot[] = [];

// Per-timeline timestamped ledger checkpoints captured ONLY on trade events.
// Scoped by `datasetId::drillId` (or `datasetId::replay`) so jumping randomly across
// historical years in Random Drill Mode NEVER wipes completed trades from earlier drills!
interface LedgerCheckpoint {
  time: number;
  account: AccountState;
  positions: Position[];
  orders: Order[];
  closedTrades: ClosedTrade[];
  equityCurve: EquityPoint[];
}
const ledgerCheckpointsByTimeline = new Map<string, LedgerCheckpoint[]>();
const timelineBaselineByKey = new Map<string, ReturnType<typeof cloneLedger>>();

function getTimelineKey(datasetId: string, activeDrillId: string | undefined): string {
  return `${datasetId}::${activeDrillId ?? 'replay'}`;
}

function cloneLedger(state: {
  account: AccountState;
  positions: Position[];
  orders: Order[];
  closedTrades: ClosedTrade[];
  equityCurve: EquityPoint[];
}) {
  return {
    account: { ...state.account },
    positions: state.positions.map((p) => ({ ...p })),
    orders: state.orders.map((o) => ({ ...o })),
    closedTrades: state.closedTrades.map((t) => ({ ...t })),
    equityCurve: state.equityCurve.map((e) => ({ ...e })),
  };
}

function setTimelineBaseline(
  timelineKey: string,
  ledger: {
    account: AccountState;
    positions: Position[];
    orders: Order[];
    closedTrades: ClosedTrade[];
    equityCurve: EquityPoint[];
  }
) {
  timelineBaselineByKey.set(timelineKey, cloneLedger(ledger));
}

function recordLedgerCheckpoint(
  timelineKey: string,
  time: number,
  ledger: {
    account: AccountState;
    positions: Position[];
    orders: Order[];
    closedTrades: ClosedTrade[];
    equityCurve: EquityPoint[];
  },
  pruneFutureAfter = false
) {
  let list = ledgerCheckpointsByTimeline.get(timelineKey) ?? [];
  if (pruneFutureAfter) {
    list = list.filter((cp) => cp.time < time);
  } else {
    list = list.filter((cp) => cp.time !== time);
  }
  list.push({ time, ...cloneLedger(ledger) });
  if (list.length > 500) list = list.slice(-500);
  list.sort((a, b) => a.time - b.time);
  ledgerCheckpointsByTimeline.set(timelineKey, list);
}

function clearDatasetCheckpoints(datasetId: string) {
  const prefix = `${datasetId}::`;
  for (const key of Array.from(ledgerCheckpointsByTimeline.keys())) {
    if (key.startsWith(prefix)) ledgerCheckpointsByTimeline.delete(key);
  }
  for (const key of Array.from(timelineBaselineByKey.keys())) {
    if (key.startsWith(prefix)) timelineBaselineByKey.delete(key);
  }
}

/**
 * Strictly rewinds the CURRENT session/drill's ledger to `cutoffTime` so NO position,
 * order, closed trade, or equity point from the future of THIS session can survive a rewind,
 * while NEVER wiping completed trades from previous drills on other historical years!
 */
function rewindLedgerToTime(
  datasetId: string,
  activeDrillId: string | undefined,
  state: {
    account: AccountState;
    positions: Position[];
    orders: Order[];
    closedTrades: ClosedTrade[];
    equityCurve: EquityPoint[];
  },
  cutoffTime: number,
  barClose: number,
  firstBarTime: number,
  drillStartBalance?: number
) {
  const timelineKey = getTimelineKey(datasetId, activeDrillId);
  const cps = ledgerCheckpointsByTimeline.get(timelineKey) ?? [];
  const baseline = timelineBaselineByKey.get(timelineKey);
  const isCurrentTimeline = (itemDrillId?: string) => itemDrillId === activeDrillId;

  let chosen: LedgerCheckpoint | null = null;
  for (let i = cps.length - 1; i >= 0; i--) {
    if (cps[i].time <= cutoffTime) {
      chosen = cps[i];
      break;
    }
  }

  let base: ReturnType<typeof cloneLedger>;
  if (chosen) {
    base = cloneLedger(chosen);
  } else if (baseline) {
    // Rewound before the first trade of THIS drill/session — restore this drill's exact entry baseline
    // so previous completed drills & balance remain 100% intact!
    base = cloneLedger(baseline);
  } else if (activeDrillId !== undefined) {
    // Safety net when entering a new drill on an earlier year without an explicit baseline:
    // keep ALL completed trades from previous drills & preserve the drill's starting balance!
    const preservedClosed = state.closedTrades.filter((t) => !isCurrentTimeline(t.drillId));
    const preservedOrders = state.orders.filter((o) => !isCurrentTimeline(o.drillId));
    const preservedPositions = state.positions.filter((p) => !isCurrentTimeline(p.drillId));
    const closedSum = preservedClosed.reduce((sum, t) => sum + t.netPnL, 0);
    const bal =
      drillStartBalance !== undefined
        ? drillStartBalance
        : state.account.startingBalance + closedSum;
    base = {
      account: {
        ...state.account,
        balance: bal,
        equity: bal,
        unrealizedPnL: 0,
        realizedPnL: bal - state.account.startingBalance,
      },
      positions: preservedPositions,
      orders: preservedOrders,
      closedTrades: preservedClosed,
      equityCurve: state.equityCurve.length > 0
        ? state.equityCurve
        : [{ time: Math.min(firstBarTime, cutoffTime), balance: bal, equity: bal, drawdownPct: 0 }],
    };
  } else {
    // Normal replay mode: preserve any completed drill trades from other random years,
    // while strictly stripping non-drill trades dated strictly after `cutoffTime`!
    const preservedPositions = state.positions.filter(
      (p) => (p.drillId !== undefined) || p.entryTime <= cutoffTime
    );
    const preservedOrders = state.orders
      .filter((o) => (o.drillId !== undefined) || o.createdAtTime <= cutoffTime)
      .map((o) =>
        o.drillId === undefined && o.filledAtTime !== undefined && o.filledAtTime > cutoffTime
          ? { ...o, status: 'pending' as const, filledAtTime: undefined, filledPrice: undefined }
          : o
      );
    const preservedClosed = state.closedTrades.filter(
      (t) => (t.drillId !== undefined) || (t.entryTime <= cutoffTime && t.exitTime <= cutoffTime)
    );
    const closedSum = preservedClosed.reduce((sum, t) => sum + t.netPnL, 0);
    const openFees = preservedPositions.reduce(
      (sum, p) => sum + (p.entryCommission ?? state.account.commissionPerOrder),
      0
    );
    const hadAnyFutureRemoved =
      preservedClosed.length !== state.closedTrades.length ||
      preservedPositions.length !== state.positions.length;
    const bal = hadAnyFutureRemoved
      ? state.account.startingBalance + closedSum - openFees
      : state.account.balance;
    const equityCurve = state.equityCurve.filter((pt) => pt.time <= cutoffTime);
    base = {
      account: {
        ...state.account,
        balance: bal,
        equity: bal,
        unrealizedPnL: 0,
        realizedPnL: bal - state.account.startingBalance,
      },
      positions: preservedPositions,
      orders: preservedOrders,
      closedTrades: preservedClosed,
      equityCurve:
        equityCurve.length > 0
          ? equityCurve
          : [{ time: Math.min(firstBarTime, cutoffTime), balance: bal, equity: bal, drawdownPct: 0 }],
    };
  }

  // Final hard invariant guard for the CURRENT session/drill ONLY:
  // NEVER allow any item created inside THIS session/drill strictly after `cutoffTime`
  const safePositions = base.positions.filter(
    (p) => !isCurrentTimeline(p.drillId) || p.entryTime <= cutoffTime
  );
  const safeOrders = base.orders
    .filter((o) => !isCurrentTimeline(o.drillId) || o.createdAtTime <= cutoffTime)
    .map((o) =>
      isCurrentTimeline(o.drillId) && o.filledAtTime !== undefined && o.filledAtTime > cutoffTime
        ? { ...o, status: 'pending' as const, filledAtTime: undefined, filledPrice: undefined }
        : o
    );
  const safeClosed = base.closedTrades.filter(
    (t) => !isCurrentTimeline(t.drillId) || (t.entryTime <= cutoffTime && t.exitTime <= cutoffTime)
  );
  const safeCurve =
    activeDrillId !== undefined
      ? base.equityCurve
      : base.equityCurve.filter((pt) => pt.time <= cutoffTime);
  const marked = markToMarket(base.account, safePositions, barClose);

  return {
    account: marked.account,
    positions: marked.positions,
    orders: safeOrders,
    closedTrades: safeClosed,
    equityCurve:
      safeCurve.length > 0
        ? safeCurve
        : [{ time: Math.min(firstBarTime, cutoffTime), balance: marked.account.balance, equity: marked.account.equity, drawdownPct: 0 }],
  };
}

function drawingsEqualFast(a: DrawingObject[], b: DrawingObject[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) {
      if (JSON.stringify(a[i]) !== JSON.stringify(b[i])) return false;
    }
  }
  return true;
}

function cloneDrawings(drawings: DrawingObject[]): DrawingObject[] {
  return JSON.parse(JSON.stringify(drawings)) as DrawingObject[];
}

function createInitialReplayState(candles: Candle[]): ReplayState {
  const lastIdx = Math.max(0, candles.length - 1);
  return {
    active: false,
    isPlaying: false,
    cursorTime: candles[lastIdx]?.time ?? null,
    cursorIndex: lastIdx,
    speed: 2,
    stepMode: 'timeframe',
    selectingCut: false,
  };
}

export interface TradingStore {
  // --- Dataset & View ---
  datasetMeta: DatasetMeta;
  baseCandles: Candle[];
  displayCandles: Candle[];
  timeframe: Timeframe;
  timezone: TimezoneMode;
  hydratingDataset: boolean;
  datasetWorkspaces: Record<string, DatasetWorkspace>;
  legacyAlignmentWarning: string | null;
  missingDatasetMeta: DatasetMeta | null;
  storageWarning: string | null;
  nseManifest: NseArchiveManifest | null;
  nseLoading: { label: string; done: number; total: number } | null;

  // --- Drawing Suite ---
  activeTool: DrawingTool;
  magnetMode: boolean;
  hideAllDrawings: boolean;
  drawings: DrawingObject[];
  selectedDrawingId: string | null;
  canUndoDrawing: boolean;
  canRedoDrawing: boolean;

  // --- Replay ---
  replay: ReplayState;

  // --- Paper Account & Orders ---
  account: AccountState;
  positions: Position[];
  orders: Order[];
  closedTrades: ClosedTrade[];
  equityCurve: EquityPoint[];
  orderDraft: OrderDraft | null;

  // --- Drill Mode ---
  drillMode: DrillMode;
  drillBlindDefault: boolean;
  drillHistory: DrillRecord[];
  activeDrill: ActiveDrillState | null;
  drillReturnState: DrillReturnState | null;
  /** Read-only entry→exit trade overlay displayed when reviewing a completed drill */
  reviewTradeOverlay: DrillTradeOverlay | null;
  /** Optional trade ID cutoff timestamp for chart trade markers (auto-cleared on Next Random Drill) */
  chartTradesSinceTime: number | null;

  // --- UI Chrome ---
  bottomDrawerOpen: boolean;
  bottomTab: BottomTab;
  orderTicketOpen: boolean;
  csvModalOpen: boolean;
  settingsModalOpen: boolean;
  goToDateOpen: boolean;
  toasts: ToastMessage[];
  resetChartToken: number;
  jumpChartToken: number;

  // --- Actions ---
  hydratePersistedDataset: () => Promise<void>;
  initNseArchive: () => Promise<void>;
  loadNseInstrument: (instrumentId: string, years?: number[]) => Promise<void>;
  loadDataset: (meta: DatasetMeta, candles: Candle[]) => Promise<IdbSaveResult>;
  switchDemoInstrument: (instrumentId: string) => void;
  resetToDemoDataset: () => void;
  dismissLegacyAlignmentWarning: () => void;
  dismissStorageWarning: () => void;
  setTimeframe: (tf: Timeframe) => void;
  toggleTimezone: () => void;
  triggerResetChart: () => void;

  // Drawing actions
  setActiveTool: (tool: DrawingTool) => void;
  toggleMagnet: () => void;
  toggleHideAllDrawings: () => void;
  addDrawing: (drawing: DrawingObject) => void;
  updateDrawing: (id: string, patch: Partial<DrawingObject>, recordHistory?: boolean) => void;
  replaceDrawingSilent: (id: string, drawing: DrawingObject) => void;
  commitDrawingSnapshot: (snapshot: DrawingObject[]) => void;
  deleteDrawing: (id: string) => void;
  clearAllDrawings: () => void;
  selectDrawing: (id: string | null) => void;
  undoDrawing: () => void;
  redoDrawing: () => void;

  // Replay actions
  enterCutMode: () => void;
  cancelCutMode: () => void;
  startReplayAtTime: (time: number, autoPlay?: boolean) => void;
  startReplayAtIndex: (index: number, autoPlay?: boolean) => void;
  exitReplay: () => void;
  togglePlayPause: () => void;
  setReplayPlaying: (playing: boolean) => void;
  setReplaySpeed: (speed: ReplaySpeed) => void;
  setReplayStepMode: (mode: 'timeframe' | 'base') => void;
  stepForward: (steps?: number) => void;
  stepBackward: () => void;
  fastForwardMinutes: (minutes: number) => void;
  fastForwardToNextSession: () => void;
  fastForwardToZone: (zoneLow: number, zoneHigh: number, label?: string) => void;

  // Trading actions
  placeOrder: (params: {
    side: OrderSide;
    type: OrderType;
    quantity: number;
    limitPrice?: number;
    stopLoss: number | null;
    takeProfit: number | null;
    note?: string;
  }) => void;
  cancelOrder: (orderId: string) => void;
  modifyOrder: (orderId: string, patch: Partial<Pick<Order, 'limitPrice' | 'stopLoss' | 'takeProfit'>>) => void;
  updatePositionLevels: (positionId: string, stopLoss: number | null, takeProfit: number | null) => void;
  moveSlToBreakeven: (positionId: string) => void;
  partialClosePosition: (positionId: string) => void;
  closePosition: (positionId: string) => void;
  closeAllPositions: () => void;
  setOrderDraft: (draft: OrderDraft | null) => void;
  resetAccount: (options?: Partial<{ startingBalance: number; currency: CurrencyCode }>) => void;
  updateAccountSettings: (patch: Partial<{
    startingBalance: number;
    defaultRiskPercent: number;
    currency: CurrencyCode;
    commissionPerOrder: number;
    slippagePoints: number;
    fillAssumption: FillAssumption;
  }>) => void;

  // --- Drill actions ---
  setDrillMode: (mode: DrillMode) => void;
  setDrillBlindMode: (blind: boolean) => void;
  setDrillSetupTag: (tag: DrillSetupTag | null) => void;
  setDrillNote: (note: string) => void;
  startRandomDrill: (options?: { mode?: DrillMode; blindMode?: boolean }) => Promise<void>;
  revealActiveDrill: () => void;
  finishActiveDrill: (skipped?: boolean) => void;
  reviewDrillRecord: (recordId: string) => Promise<void>;
  exitDrillMode: () => void;
  clearDrillHistory: () => void;

  // UI actions
  setBottomDrawerOpen: (open: boolean) => void;
  setBottomTab: (tab: BottomTab) => void;
  setOrderTicketOpen: (open: boolean) => void;
  setCsvModalOpen: (open: boolean) => void;
  setSettingsModalOpen: (open: boolean) => void;
  setGoToDateOpen: (open: boolean) => void;
  applyCloudSnapshot: (snap: Partial<{
    datasetId: string;
    account: AccountState;
    positions: Position[];
    orders: Order[];
    closedTrades: ClosedTrade[];
    equityCurve: EquityPoint[];
    drawings: DrawingObject[];
    timeframe: Timeframe;
  }>) => void;
  pushToast: (message: string, tone?: ToastMessage['tone']) => void;
  dismissToast: (id: string) => void;
}

export const useTradingStore = create<TradingStore>()(
  persist(
    (set, get) => ({
      datasetMeta: initialDemo.meta,
      baseCandles: initialDemo.candles,
      displayCandles: resampleCandles(initialDemo.candles, initialDemo.meta.baseTimeframe, '15m'),
      timeframe: '15m',
      timezone: 'LOCAL',
      hydratingDataset: false,
      datasetWorkspaces: {},
      legacyAlignmentWarning: null,
      missingDatasetMeta: null,
      storageWarning: null,
      nseManifest: null,
      nseLoading: null,

      activeTool: 'cursor',
      magnetMode: true,
      hideAllDrawings: false,
      drawings: [],
      selectedDrawingId: null,
      canUndoDrawing: false,
      canRedoDrawing: false,

      replay: createInitialReplayState(initialDemo.candles),

      account: { ...DEFAULT_ACCOUNT },
      positions: [],
      orders: [],
      closedTrades: [],
      equityCurve: [
        {
          time: initialDemo.candles[0].time,
          balance: DEFAULT_ACCOUNT.startingBalance,
          equity: DEFAULT_ACCOUNT.startingBalance,
          drawdownPct: 0,
        },
      ],
      orderDraft: null,

      drillMode: 'intraday',
      drillBlindDefault: false,
      drillHistory: [],
      activeDrill: null,
      drillReturnState: null,
      reviewTradeOverlay: null,
      chartTradesSinceTime: null,

      bottomDrawerOpen: true,
      bottomTab: 'positions',
      orderTicketOpen: true,
      csvModalOpen: false,
      settingsModalOpen: false,
      goToDateOpen: false,
      toasts: [],
      resetChartToken: 0,
      jumpChartToken: 0,

      hydratePersistedDataset: async () => {
        const state = get();
        if (state.datasetMeta.source === 'nse') {
          set({ hydratingDataset: true });
          try {
            const manifest = await fetchNseManifest();
            set({ nseManifest: manifest });
            const inst = findNseInstrumentById(manifest, state.datasetMeta.id);
            if (!inst) {
              set({ hydratingDataset: false });
              return;
            }
            const defaultYears = inst.years.slice(-2).map((y) => y.year);
            const years =
              state.datasetMeta.loadedYears && state.datasetMeta.loadedYears.length > 0
                ? state.datasetMeta.loadedYears
                : defaultYears;
            set({ nseLoading: { label: `Loading ${inst.symbol}`, done: 0, total: years.length } });
            const candles = await fetchNseYearsCandles(inst.slug, years, (done, total) => {
              set({ nseLoading: { label: `Loading ${inst.symbol}`, done, total } });
            });
            const validTfs = getAvailableTimeframes('1m');
            const tf = validTfs.includes(state.timeframe) ? state.timeframe : '15m';
            const replay = restoreReplayForCandles(state.replay, candles);
            const cutoff = replay.active ? replay.cursorTime : null;
            set({
              datasetMeta: {
                ...state.datasetMeta,
                lotSize: inst.lotSize,
                barCount: candles.length,
                startTime: candles[0]?.time ?? inst.startTime,
                endTime: candles[candles.length - 1]?.time ?? inst.endTime,
                loadedYears: [...new Set(years)].sort((a, b) => a - b),
              },
              baseCandles: candles,
              timeframe: tf,
              displayCandles: resampleCandles(candles, '1m', tf, cutoff),
              replay,
              hydratingDataset: false,
              nseLoading: null,
            });
          } catch (err) {
            const msg = err instanceof Error ? err.message : 'Failed to load NSE archive';
            set({
              hydratingDataset: false,
              nseLoading: null,
              storageWarning: `Could not load hosted NSE data for "${state.datasetMeta.symbol}": ${msg}. Your drawings and journal are preserved.`,
            });
          }
          return;
        }
        if (state.datasetMeta.source === 'demo') {
          const { id: mappedId, wasLegacy } = resolveDemoId(state.datasetMeta.id);
          if (wasLegacy) backupLegacyLocalState();
          const targetId = DEMO_INSTRUMENT_IDS.has(mappedId) ? mappedId : initialDemo.meta.id;
          const fresh = targetId === initialDemo.meta.id ? initialDemo : generateDemoDataset(targetId);
          const validTfs = getAvailableTimeframes(fresh.meta.baseTimeframe);
          const tf = validTfs.includes(state.timeframe) ? state.timeframe : '15m';
          const isSameOrMigrated = targetId === mappedId;
          const idx =
            isSameOrMigrated && state.replay.active && state.replay.cursorTime !== null
              ? Math.max(0, findLastIndexAtOrBefore(fresh.candles, state.replay.cursorTime))
              : fresh.candles.length - 1;
          const cutoff = isSameOrMigrated && state.replay.active ? fresh.candles[idx].time : null;
          const nextWorkspaces = { ...state.datasetWorkspaces };
          if (wasLegacy && nextWorkspaces[state.datasetMeta.id]) {
            nextWorkspaces[targetId] = {
              ...nextWorkspaces[state.datasetMeta.id],
              datasetMeta: fresh.meta,
            };
          }
          set({
            datasetMeta: fresh.meta,
            baseCandles: fresh.candles,
            timeframe: tf,
            displayCandles: resampleCandles(fresh.candles, fresh.meta.baseTimeframe, tf, cutoff),
            datasetWorkspaces: nextWorkspaces,
            legacyAlignmentWarning: wasLegacy
              ? LEGACY_ALIGNMENT_MESSAGE
              : state.legacyAlignmentWarning,
            replay: isSameOrMigrated
              ? {
                  ...state.replay,
                  stepMode: state.replay.stepMode ?? 'timeframe',
                  isPlaying: false,
                  cursorIndex: idx,
                  cursorTime: fresh.candles[idx].time,
                }
              : createInitialReplayState(fresh.candles),
          });
          return;
        }
        set({ hydratingDataset: true });
        const saved = await loadCandlesFromIdb(state.datasetMeta.id);
        if (saved && saved.length > 0) {
          const validTfs = getAvailableTimeframes(state.datasetMeta.baseTimeframe);
          const tf = validTfs.includes(state.timeframe) ? state.timeframe : state.datasetMeta.baseTimeframe;
          const idx = state.replay.active && state.replay.cursorTime !== null
            ? Math.max(0, findLastIndexAtOrBefore(saved, state.replay.cursorTime))
            : saved.length - 1;
          const cutoff = state.replay.active ? saved[idx].time : null;
          set({
            baseCandles: saved,
            timeframe: tf,
            displayCandles: resampleCandles(saved, state.datasetMeta.baseTimeframe, tf, cutoff),
            missingDatasetMeta: null,
            storageWarning: null,
            replay: {
              ...state.replay,
              isPlaying: false,
              cursorIndex: idx,
              cursorTime: saved[idx].time,
            },
            hydratingDataset: false,
          });
        } else {
          // Keep the saved CSV journal, drawings, and metadata intact — ask the user to re-upload the CSV
          const msg = `Stored candle data for "${state.datasetMeta.symbol}" (${state.datasetMeta.name}) is missing from browser storage. Your drawings, orders, and trade journal were kept intact — please re-upload the CSV file to restore the chart.`;
          set({
            baseCandles: [],
            displayCandles: [],
            missingDatasetMeta: state.datasetMeta,
            storageWarning: msg,
            replay: {
              ...state.replay,
              isPlaying: false,
              selectingCut: false,
            },
            hydratingDataset: false,
          });
        }
      },

      initNseArchive: async () => {
        try {
          const manifest = await fetchNseManifest();
          set({ nseManifest: manifest });
          // Auto-switch ONLY on a pristine first visit with zero saved drawings/trades/orders
          const s = get();
          const isPristineDemo =
            s.datasetMeta.source === 'demo' &&
            s.datasetMeta.id === initialDemo.meta.id &&
            s.drawings.length === 0 &&
            s.positions.length === 0 &&
            s.orders.length === 0 &&
            s.closedTrades.length === 0 &&
            Object.keys(s.datasetWorkspaces).length === 0;
          if (isPristineDemo && manifest.instruments.length > 0) {
            await get().loadNseInstrument(manifest.instruments[0].id);
          }
        } catch {
          // Silently fall back to built-in synthetic demo data when archive is unavailable (e.g. offline/tests)
        }
      },

      loadNseInstrument: async (instrumentId, requestedYears) => {
        let manifest = get().nseManifest;
        if (!manifest) {
          try {
            manifest = await fetchNseManifest();
            set({ nseManifest: manifest });
          } catch (err) {
            get().pushToast(
              err instanceof Error ? err.message : 'Hosted NSE archive unavailable',
              'danger'
            );
            return;
          }
        }
        const inst = findNseInstrumentById(manifest, instrumentId);
        if (!inst) {
          get().pushToast(`Unknown NSE instrument: ${instrumentId}`, 'warning');
          return;
        }

        const before = get();
        const isSameActive = before.datasetMeta.id === inst.id;
        const savedWorkspace = isSameActive ? undefined : before.datasetWorkspaces[inst.id];
        const existingYears = isSameActive
          ? before.datasetMeta.loadedYears ?? []
          : savedWorkspace?.datasetMeta.loadedYears ?? [];
        const defaultYears = inst.years.slice(-2).map((y) => y.year);
        const targetYears = [
          ...new Set(
            requestedYears && requestedYears.length > 0
              ? requestedYears
              : existingYears.length > 0
                ? existingYears
                : defaultYears
          ),
        ]
          .filter((yr) => inst.years.some((ym) => ym.year === yr))
          .sort((a, b) => a - b);

        if (targetYears.length === 0) return;

        set({ nseLoading: { label: `Loading ${inst.symbol}`, done: 0, total: targetYears.length } });
        let candles: Candle[];
        try {
          candles = await fetchNseYearsCandles(inst.slug, targetYears, (done, total) => {
            set({ nseLoading: { label: `Loading ${inst.symbol}`, done, total } });
          });
        } catch (err) {
          set({ nseLoading: null });
          get().pushToast(
            err instanceof Error ? err.message : `Failed to load ${inst.symbol}`,
            'danger'
          );
          return;
        }

        const state = get();
        const meta: DatasetMeta = {
          id: inst.id,
          name: inst.name,
          symbol: inst.symbol,
          source: 'nse',
          baseTimeframe: '1m',
          barCount: candles.length,
          startTime: candles[0].time,
          endTime: candles[candles.length - 1].time,
          tickSize: inst.tickSize,
          pricePrecision: inst.pricePrecision,
          currency: 'INR',
          lotSize: inst.lotSize,
          contractType: 'spot',
          exchange: 'NSE',
          archiveSlug: inst.slug,
          loadedYears: targetYears,
        };

        // Expanding/updating years on the SAME active instrument preserves live workspace & undo stacks
        if (state.datasetMeta.id === inst.id) {
          const available = getAvailableTimeframes('1m');
          const tf = available.includes(state.timeframe) ? state.timeframe : '15m';
          const replay = restoreReplayForCandles(state.replay, candles);
          const cutoff = replay.active ? replay.cursorTime : null;
          set({
            datasetMeta: meta,
            baseCandles: candles,
            displayCandles: resampleCandles(candles, '1m', tf, cutoff),
            replay,
            nseLoading: null,
            storageWarning: null,
            missingDatasetMeta: null,
          });
          get().pushToast(
            `${inst.symbol}: ${targetYears[0]}–${targetYears[targetYears.length - 1]} (${candles.length.toLocaleString()} 1m bars)`,
            'success'
          );
          return;
        }

        // Switching to a different NSE instrument: preserve outgoing workspace & restore target workspace
        replayUndoStack = [];
        drawingPast = [];
        drawingFuture = [];

        const nextWorkspaces: Record<string, DatasetWorkspace> = {
          ...state.datasetWorkspaces,
          [state.datasetMeta.id]: captureWorkspace(state),
        };
        const saved = nextWorkspaces[inst.id];
        const available = getAvailableTimeframes('1m');
        const tf =
          saved && available.includes(saved.timeframe)
            ? saved.timeframe
            : available.includes(state.timeframe)
              ? state.timeframe
              : '15m';
        const replay = restoreReplayForCandles(saved?.replay, candles);
        const cutoff = replay.active ? replay.cursorTime : null;
        const display = resampleCandles(candles, '1m', tf, cutoff);
        const startBal = state.account.startingBalance;
        const baseAccount: AccountState = saved
          ? { ...saved.account, currency: 'INR' }
          : {
              ...state.account,
              currency: 'INR',
              balance: startBal,
              equity: startBal,
              unrealizedPnL: 0,
              realizedPnL: 0,
            };
        const marked = markToMarket(
          baseAccount,
          saved ? saved.positions : [],
          candles[replay.cursorIndex]?.close ?? candles[candles.length - 1].close
        );

        set((s) => ({
          datasetMeta: meta,
          baseCandles: candles,
          displayCandles: display,
          timeframe: tf,
          datasetWorkspaces: nextWorkspaces,
          missingDatasetMeta: null,
          storageWarning: null,
          nseLoading: null,
          drawings: saved ? saved.drawings : [],
          selectedDrawingId: null,
          canUndoDrawing: false,
          canRedoDrawing: false,
          replay,
          account: marked.account,
          positions: marked.positions,
          orders: saved ? saved.orders : [],
          closedTrades: saved ? saved.closedTrades : [],
          equityCurve:
            saved && saved.equityCurve.length > 0
              ? saved.equityCurve
              : [
                  {
                    time: candles[0].time,
                    balance: startBal,
                    equity: startBal,
                    drawdownPct: 0,
                  },
                ],
          resetChartToken: s.resetChartToken + 1,
        }));
        get().pushToast(
          `Loaded ${inst.symbol} (${targetYears[0]}–${targetYears[targetYears.length - 1]} • ${candles.length.toLocaleString()} real 1m bars)`,
          'success'
        );
      },

      loadDataset: async (meta, candles) => {
        const state = get();
        const saveResult = await saveCandlesToIdb(meta.id, candles);
        replayUndoStack = [];
        drawingPast = [];
        drawingFuture = [];

        const nextWorkspaces: Record<string, DatasetWorkspace> = {
          ...state.datasetWorkspaces,
          [state.datasetMeta.id]: captureWorkspace(state),
        };
        const isReattachingActive = meta.id === state.datasetMeta.id;
        const saved = isReattachingActive ? captureWorkspace(state) : nextWorkspaces[meta.id];
        const available = getAvailableTimeframes(meta.baseTimeframe);
        const preferredTf: Timeframe =
          saved && available.includes(saved.timeframe)
            ? saved.timeframe
            : available.includes('5m')
              ? '5m'
              : available[0];
        const replay = restoreReplayForCandles(saved?.replay, candles);
        const cutoff = replay.active ? replay.cursorTime : null;
        const display = resampleCandles(candles, meta.baseTimeframe, preferredTf, cutoff);
        const startBal = state.account.startingBalance;
        const nextAccount: AccountState = saved
          ? { ...saved.account, currency: meta.currency }
          : {
              ...state.account,
              currency: meta.currency,
              balance: startBal,
              equity: startBal,
              unrealizedPnL: 0,
              realizedPnL: 0,
            };
        const nextPositions = saved ? saved.positions : [];
        const marked = markToMarket(
          nextAccount,
          nextPositions,
          candles[replay.cursorIndex]?.close ?? candles[candles.length - 1].close
        );

        const nextWarning = saveResult.ok
          ? null
          : `Failed to persist candles for "${meta.symbol}" to browser storage: ${saveResult.error}. The chart is loaded for this session, but you will need to re-upload the CSV after reloading.`;

        set((s) => ({
          datasetMeta: meta,
          baseCandles: candles,
          displayCandles: display,
          timeframe: preferredTf,
          datasetWorkspaces: nextWorkspaces,
          missingDatasetMeta: null,
          storageWarning: nextWarning,
          drawings: saved ? saved.drawings : [],
          selectedDrawingId: null,
          canUndoDrawing: false,
          canRedoDrawing: false,
          replay,
          account: marked.account,
          positions: marked.positions,
          orders: saved ? saved.orders : [],
          closedTrades: saved ? saved.closedTrades : [],
          equityCurve:
            saved && saved.equityCurve.length > 0
              ? saved.equityCurve
              : [
                  {
                    time: candles[0].time,
                    balance: startBal,
                    equity: startBal,
                    drawdownPct: 0,
                  },
                ],
          resetChartToken: s.resetChartToken + 1,
        }));
        if (saveResult.ok) {
          get().pushToast(`Loaded ${meta.name} (${candles.length.toLocaleString()} bars)`, 'success');
        } else {
          get().pushToast(`Loaded ${meta.name}, but browser storage failed: ${saveResult.error}`, 'warning');
        }
        return saveResult;
      },

      switchDemoInstrument: (instrumentId) => {
        const state = get();
        const { id: resolvedId } = resolveDemoId(instrumentId);
        const { meta, candles } = generateDemoDataset(resolvedId);
        if (meta.id === state.datasetMeta.id && state.baseCandles.length > 0) {
          return;
        }
        replayUndoStack = [];
        drawingPast = [];
        drawingFuture = [];

        const nextWorkspaces: Record<string, DatasetWorkspace> = {
          ...state.datasetMeta ? { [state.datasetMeta.id]: captureWorkspace(state) } : {},
        };
        const mergedWorkspaces: Record<string, DatasetWorkspace> = {
          ...state.datasetWorkspaces,
          ...nextWorkspaces,
        };
        const saved = mergedWorkspaces[meta.id];
        const available = getAvailableTimeframes(meta.baseTimeframe);
        const tf =
          saved && available.includes(saved.timeframe)
            ? saved.timeframe
            : available.includes(state.timeframe)
              ? state.timeframe
              : '15m';
        const replay = restoreReplayForCandles(saved?.replay, candles);
        const cutoff = replay.active ? replay.cursorTime : null;
        const display = resampleCandles(candles, meta.baseTimeframe, tf, cutoff);
        const startBal = state.account.startingBalance;
        const baseAccount: AccountState = saved
          ? { ...saved.account, currency: meta.currency }
          : {
              ...state.account,
              currency: meta.currency,
              balance: startBal,
              equity: startBal,
              unrealizedPnL: 0,
              realizedPnL: 0,
            };
        const marked = markToMarket(
          baseAccount,
          saved ? saved.positions : [],
          candles[replay.cursorIndex]?.close ?? candles[candles.length - 1].close
        );

        set((s) => ({
          datasetMeta: meta,
          baseCandles: candles,
          displayCandles: display,
          timeframe: tf,
          datasetWorkspaces: mergedWorkspaces,
          missingDatasetMeta: null,
          drawings: saved ? saved.drawings : [],
          selectedDrawingId: null,
          canUndoDrawing: false,
          canRedoDrawing: false,
          replay,
          account: marked.account,
          positions: marked.positions,
          orders: saved ? saved.orders : [],
          closedTrades: saved ? saved.closedTrades : [],
          equityCurve:
            saved && saved.equityCurve.length > 0
              ? saved.equityCurve
              : [
                  {
                    time: candles[0].time,
                    balance: startBal,
                    equity: startBal,
                    drawdownPct: 0,
                  },
                ],
          resetChartToken: s.resetChartToken + 1,
        }));
        get().pushToast(
          `Switched to ${meta.symbol} (${meta.exchange ?? 'NSE'} • Lot ${meta.lotSize ?? 1} • 1m)`,
          'success'
        );
      },

      resetToDemoDataset: () => {
        get().switchDemoInstrument('demo_nifty50_1m_6m_v1');
      },

      dismissLegacyAlignmentWarning: () => set({ legacyAlignmentWarning: null }),
      dismissStorageWarning: () => set({ storageWarning: null }),

      setTimeframe: (tf) => {
        const state = get();
        const available = getAvailableTimeframes(state.datasetMeta.baseTimeframe);
        if (!available.includes(tf)) {
          state.pushToast(`Cannot downsample ${state.datasetMeta.baseTimeframe} source data to ${tf}`, 'warning');
          return;
        }
        const cutoff = state.replay.active ? state.replay.cursorTime : null;
        const display = resampleCandles(state.baseCandles, state.datasetMeta.baseTimeframe, tf, cutoff);
        set({ timeframe: tf, displayCandles: display });
      },

      toggleTimezone: () => set((s) => ({ timezone: s.timezone === 'UTC' ? 'LOCAL' : 'UTC' })),
      triggerResetChart: () => set((s) => ({ resetChartToken: s.resetChartToken + 1 })),

      // --- Drawing Actions ---
      setActiveTool: (tool) =>
        set((s) => ({
          activeTool: tool,
          replay: {
            ...s.replay,
            selectingCut: tool === 'cut',
          },
        })),

      toggleMagnet: () => set((s) => ({ magnetMode: !s.magnetMode })),
      toggleHideAllDrawings: () => set((s) => ({ hideAllDrawings: !s.hideAllDrawings })),

      addDrawing: (drawing) => {
        const state = get();
        drawingPast = [...drawingPast.slice(-(MAX_DRAWING_HISTORY - 1)), cloneDrawings(state.drawings)];
        drawingFuture = [];
        set({
          drawings: [...state.drawings, drawing],
          selectedDrawingId: drawing.id,
          activeTool: 'cursor',
          canUndoDrawing: true,
          canRedoDrawing: false,
        });
      },

      updateDrawing: (id, patch, recordHistory = true) => {
        const state = get();
        if (recordHistory) {
          drawingPast = [...drawingPast.slice(-(MAX_DRAWING_HISTORY - 1)), cloneDrawings(state.drawings)];
          drawingFuture = [];
        }
        set({
          drawings: state.drawings.map((d) => (d.id === id ? ({ ...d, ...patch } as DrawingObject) : d)),
          canUndoDrawing: drawingPast.length > 0,
          canRedoDrawing: drawingFuture.length > 0,
        });
      },

      replaceDrawingSilent: (id, drawing) => {
        set((s) => ({
          drawings: s.drawings.map((d) => (d.id === id ? drawing : d)),
        }));
      },

      commitDrawingSnapshot: (snapshot) => {
        if (drawingsEqualFast(snapshot, get().drawings)) return;
        drawingPast = [...drawingPast.slice(-(MAX_DRAWING_HISTORY - 1)), cloneDrawings(snapshot)];
        drawingFuture = [];
        set({ canUndoDrawing: drawingPast.length > 0, canRedoDrawing: false });
      },

      deleteDrawing: (id) => {
        const state = get();
        if (!state.drawings.some((d) => d.id === id)) return;
        drawingPast = [...drawingPast.slice(-(MAX_DRAWING_HISTORY - 1)), cloneDrawings(state.drawings)];
        drawingFuture = [];
        set({
          drawings: state.drawings.filter((d) => d.id !== id),
          selectedDrawingId: state.selectedDrawingId === id ? null : state.selectedDrawingId,
          canUndoDrawing: true,
          canRedoDrawing: false,
        });
      },

      clearAllDrawings: () => {
        const state = get();
        if (state.drawings.length === 0) return;
        drawingPast = [...drawingPast.slice(-(MAX_DRAWING_HISTORY - 1)), cloneDrawings(state.drawings)];
        drawingFuture = [];
        set({
          drawings: [],
          selectedDrawingId: null,
          canUndoDrawing: true,
          canRedoDrawing: false,
        });
        state.pushToast('Cleared all drawings', 'info');
      },

      selectDrawing: (id) => set({ selectedDrawingId: id }),

      undoDrawing: () => {
        if (drawingPast.length === 0) return;
        const state = get();
        const prev = drawingPast[drawingPast.length - 1];
        drawingPast = drawingPast.slice(0, -1);
        drawingFuture = [...drawingFuture, cloneDrawings(state.drawings)];
        set({
          drawings: prev,
          selectedDrawingId: null,
          canUndoDrawing: drawingPast.length > 0,
          canRedoDrawing: true,
        });
      },

      redoDrawing: () => {
        if (drawingFuture.length === 0) return;
        const state = get();
        const next = drawingFuture[drawingFuture.length - 1];
        drawingFuture = drawingFuture.slice(0, -1);
        drawingPast = [...drawingPast, cloneDrawings(state.drawings)];
        set({
          drawings: next,
          selectedDrawingId: null,
          canUndoDrawing: true,
          canRedoDrawing: drawingFuture.length > 0,
        });
      },

      // --- Replay Actions ---
      enterCutMode: () =>
        set((s) => ({
          activeTool: 'cut',
          replay: { ...s.replay, isPlaying: false, selectingCut: true },
        })),

      cancelCutMode: () =>
        set((s) => ({
          activeTool: s.activeTool === 'cut' ? 'cursor' : s.activeTool,
          replay: { ...s.replay, selectingCut: false },
        })),

      startReplayAtTime: (time, autoPlay = false) => {
        const state = get();
        const idx = Math.max(0, findLastIndexAtOrBefore(state.baseCandles, time));
        state.startReplayAtIndex(idx, autoPlay);
      },

      startReplayAtIndex: (rawIdx, autoPlay = false) => {
        const state = get();
        if (state.baseCandles.length === 0) return;
        const maxIdx = Math.max(0, state.baseCandles.length - 1);
        const idx = Math.max(0, Math.min(maxIdx, rawIdx));
        const cutoff = state.baseCandles[idx].time;
        const display = resampleCandles(state.baseCandles, state.datasetMeta.baseTimeframe, state.timeframe, cutoff);
        const isBackward =
          state.replay.cursorTime !== null ? cutoff < state.replay.cursorTime : idx < state.replay.cursorIndex;
        replayUndoStack = [];

        let nextLedger: {
          account: AccountState;
          positions: Position[];
          orders: Order[];
          closedTrades: ClosedTrade[];
          equityCurve: EquityPoint[];
        };

        const currentDrillId = state.activeDrill?.active ? state.activeDrill.id : undefined;
        const timelineKey = getTimelineKey(state.datasetMeta.id, currentDrillId);

        if (isBackward) {
          nextLedger = rewindLedgerToTime(
            state.datasetMeta.id,
            currentDrillId,
            state,
            cutoff,
            state.baseCandles[idx].close,
            state.baseCandles[0].time,
            state.activeDrill?.active ? state.activeDrill.startBalance : undefined
          );
        } else if (idx > state.replay.cursorIndex && state.replay.active) {
          // Jumping forward: run stops, targets, and pending orders across every skipped candle
          let account = state.account;
          let positions = state.positions;
          let orders = state.orders;
          let closedTrades = state.closedTrades;
          let equityCurve = state.equityCurve;
          for (let i = state.replay.cursorIndex + 1; i <= idx; i++) {
            if (positions.length === 0 && !orders.some((o) => o.status === 'pending')) break;
            const prevPosCount = positions.length;
            const prevTrdCount = closedTrades.length;
            const res = processBarExecution(
              state.baseCandles[i],
              account,
              positions,
              orders,
              closedTrades,
              equityCurve,
              { datasetId: state.datasetMeta.id, symbol: state.datasetMeta.symbol, drillId: currentDrillId }
            );
            account = res.account;
            positions = res.positions;
            orders = res.orders;
            closedTrades = res.closedTrades;
            equityCurve = res.equityCurve;
            if (positions.length !== prevPosCount || closedTrades.length !== prevTrdCount) {
              recordLedgerCheckpoint(timelineKey, state.baseCandles[i].time, {
                account,
                positions,
                orders,
                closedTrades,
                equityCurve,
              });
            }
          }
          const marked = markToMarket(account, positions, state.baseCandles[idx].close);
          nextLedger = {
            account: marked.account,
            positions: marked.positions,
            orders,
            closedTrades,
            equityCurve,
          };
        } else {
          const marked = markToMarket(state.account, state.positions, state.baseCandles[idx].close);
          nextLedger = {
            account: marked.account,
            positions: marked.positions,
            orders: state.orders,
            closedTrades: state.closedTrades,
            equityCurve: state.equityCurve,
          };
        }

        set((s) => ({
          activeTool: 'cursor',
          displayCandles: display,
          account: nextLedger.account,
          positions: nextLedger.positions,
          orders: nextLedger.orders,
          closedTrades: nextLedger.closedTrades,
          equityCurve: nextLedger.equityCurve,
          goToDateOpen: false,
          jumpChartToken: s.jumpChartToken + 1,
          replay: {
            ...state.replay,
            active: true,
            isPlaying: autoPlay && idx < maxIdx,
            selectingCut: false,
            cursorIndex: idx,
            cursorTime: cutoff,
          },
        }));
        const d = new Date(cutoff * 1000);
        state.pushToast(
          `Replay set to ${d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })} ${d.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: false })}`,
          'info'
        );
      },

      exitReplay: () => {
        const state = get();
        replayUndoStack = [];
        const lastIdx = Math.max(0, state.baseCandles.length - 1);
        const display = resampleCandles(state.baseCandles, state.datasetMeta.baseTimeframe, state.timeframe, null);
        const lastClose = state.baseCandles[lastIdx]?.close ?? 0;
        const marked = markToMarket(state.account, state.positions, lastClose);
        set((s) => ({
          displayCandles: display,
          account: marked.account,
          positions: marked.positions,
          activeTool: state.activeTool === 'cut' ? 'cursor' : state.activeTool,
          jumpChartToken: s.jumpChartToken + 1,
          replay: {
            ...state.replay,
            active: false,
            isPlaying: false,
            selectingCut: false,
            cursorIndex: lastIdx,
            cursorTime: state.baseCandles[lastIdx]?.time ?? null,
          },
        }));
        state.pushToast('Exited Bar Replay mode', 'info');
      },

      togglePlayPause: () => {
        const state = get();
        if (!state.replay.active) {
          state.pushToast('Click the Replay scissors icon to pick a starting candle first', 'warning');
          return;
        }
        if (state.replay.cursorIndex >= state.baseCandles.length - 1) {
          state.pushToast('Reached end of dataset', 'info');
          set({ replay: { ...state.replay, isPlaying: false } });
          return;
        }
        set({ replay: { ...state.replay, isPlaying: !state.replay.isPlaying } });
      },

      setReplayPlaying: (playing) => set((s) => ({ replay: { ...s.replay, isPlaying: playing } })),
      setReplaySpeed: (speed) => set((s) => ({ replay: { ...s.replay, speed } })),
      setReplayStepMode: (stepMode) => set((s) => ({ replay: { ...s.replay, stepMode } })),

      stepForward: (steps = 1) => {
        const state = get();
        if (!state.replay.active) return;
        const maxIdx = state.baseCandles.length - 1;
        if (state.replay.cursorIndex >= maxIdx) {
          set({ replay: { ...state.replay, isPlaying: false } });
          state.pushToast('Reached end of historical data', 'info');
          return;
        }

        let curIdx = state.replay.cursorIndex;
        let account = state.account;
        let positions = state.positions;
        let orders = state.orders;
        let closedTrades = state.closedTrades;
        let equityCurve = state.equityCurve;
        const collectedEvents: string[] = [];
        const collectedTones: ToastMessage['tone'][] = [];

        // In 'timeframe' step mode, advance to the end of the next chart candle
        // while STILL executing SL/TP/Limit checks on every underlying base candle!
        const baseSec = TIMEFRAME_SECONDS[state.datasetMeta.baseTimeframe];
        const tfSec = TIMEFRAME_SECONDS[state.timeframe];
        const useTfStep = state.replay.stepMode === 'timeframe' && tfSec > baseSec;

        let baseStepsToRun = Math.min(steps, maxIdx - curIdx);
        if (useTfStep) {
          // Record single undo snapshot for the whole timeframe candle step
          replayUndoStack.push({
            cursorIndex: curIdx,
            cursorTime: state.baseCandles[curIdx].time,
            account,
            positions,
            orders,
            closedTrades,
            equityCurve,
          });
          if (replayUndoStack.length > MAX_REPLAY_UNDO) replayUndoStack.shift();

          let tfCompleted = 0;
          let probe = curIdx;
          while (probe < maxIdx && tfCompleted < steps) {
            const curBucket = getBucketStart(state.baseCandles[probe].time, tfSec);
            probe += 1;
            const nextBucket = getBucketStart(state.baseCandles[probe].time, tfSec);
            if (nextBucket !== curBucket) {
              // Advance through this newly started candle until its last sub-bar or next bucket
              while (probe + 1 <= maxIdx && getBucketStart(state.baseCandles[probe + 1].time, tfSec) === nextBucket) {
                probe += 1;
              }
              tfCompleted += 1;
            }
          }
          baseStepsToRun = probe - curIdx;
        }

        const prevPositionsCount = positions.length;
        const prevClosedIds = new Set(closedTrades.map((t) => t.id));
        let nextDrill = state.activeDrill;

        for (let s = 0; s < baseStepsToRun; s++) {
          if (!useTfStep) {
            replayUndoStack.push({
              cursorIndex: curIdx,
              cursorTime: state.baseCandles[curIdx].time,
              account,
              positions,
              orders,
              closedTrades,
              equityCurve,
            });
            if (replayUndoStack.length > MAX_REPLAY_UNDO) replayUndoStack.shift();
          }

          curIdx += 1;
          const nextBar = state.baseCandles[curIdx];
          const prevPosLen = positions.length;
          const prevTrdLen = closedTrades.length;
          const curDrillId = state.activeDrill?.active ? state.activeDrill.id : undefined;
          const res = processBarExecution(
            nextBar,
            account,
            positions,
            orders,
            closedTrades,
            equityCurve,
            { datasetId: state.datasetMeta.id, symbol: state.datasetMeta.symbol, drillId: curDrillId }
          );
          account = res.account;
          positions = res.positions;
          orders = res.orders;
          closedTrades = res.closedTrades;
          equityCurve = res.equityCurve;
          if (positions.length !== prevPosLen || closedTrades.length !== prevTrdLen) {
            recordLedgerCheckpoint(
              getTimelineKey(state.datasetMeta.id, curDrillId),
              nextBar.time,
              {
                account,
                positions,
                orders,
                closedTrades,
                equityCurve,
              }
            );
          }

          if (nextDrill && nextDrill.active && !nextDrill.debriefOpen) {
            let entrySide = nextDrill.entrySide;
            let entryPrice = nextDrill.entryPrice;
            let entryQty = nextDrill.entryQty;
            if (entryPrice === null && positions.length > 0) {
              const p = positions[0];
              entrySide = p.side;
              entryPrice = p.entryPrice;
              entryQty = p.quantity;
            }
            let mfePoints = nextDrill.mfePoints;
            let maePoints = nextDrill.maePoints;
            if (entrySide !== null && entryPrice !== null) {
              const mm = updateMfeMae(entrySide, entryPrice, nextBar, mfePoints, maePoints);
              mfePoints = mm.mfePoints;
              maePoints = mm.maePoints;
            }
            nextDrill = {
              ...nextDrill,
              entrySide,
              entryPrice,
              entryQty,
              mfePoints,
              maePoints,
              barsPlayed: nextDrill.barsPlayed + 1,
            };
          }

          for (const ev of res.events) {
            collectedEvents.push(ev.label);
            collectedTones.push(ev.type === 'tp' ? 'success' : ev.type === 'sl' ? 'danger' : 'info');
          }
        }

        // Check if active drill just closed its trade(s) during this step
        let nextDrillHistory = state.drillHistory;
        let autoDebriefPause = false;
        if (nextDrill && nextDrill.active && !nextDrill.debriefOpen) {
          const newlyClosed = closedTrades.filter((t) => !prevClosedIds.has(t.id));
          if (newlyClosed.length > 0) {
            const addedIds = newlyClosed.map((t) => t.id);
            const tradeIds = [...nextDrill.tradeIds, ...addedIds];
            const netPnL = newlyClosed.reduce((acc, t) => acc + t.netPnL, nextDrill.netPnL);
            const lastR = newlyClosed[0]?.rMultiple ?? nextDrill.rMultiple;
            const entrySide = nextDrill.entrySide ?? newlyClosed[0]?.side ?? null;
            const entryPrice = nextDrill.entryPrice ?? newlyClosed[0]?.entryPrice ?? null;
            const entryQty = nextDrill.entryQty || newlyClosed[0]?.quantity || 0;
            const hasMoreOpen = positions.length > 0;
            if (!hasMoreOpen && (prevPositionsCount > 0 || newlyClosed.length > 0)) {
              const outcome = classifyDrillOutcome(netPnL, true);
              nextDrill = {
                ...nextDrill,
                entrySide,
                entryPrice,
                entryQty,
                tradeIds,
                netPnL,
                rMultiple: lastR,
                revealed: true,
                debriefOpen: true,
                outcome,
              };
              const record: DrillRecord = {
                id: nextDrill.id,
                number: nextDrill.number,
                datasetId: nextDrill.datasetId,
                symbol: nextDrill.symbol,
                mode: nextDrill.mode,
                dayKey: nextDrill.dayKey,
                startTime: nextDrill.startTime,
                endTime: state.baseCandles[curIdx].time,
                outcome,
                side: entrySide,
                entryPrice,
                quantity: entryQty,
                netPnL,
                rMultiple: lastR,
                mfePoints: nextDrill.mfePoints,
                maePoints: nextDrill.maePoints,
                setupTag: nextDrill.setupTag,
                note: nextDrill.note || undefined,
                barsPlayed: nextDrill.barsPlayed,
                blindUsed: nextDrill.blindMode,
                drawings: cloneDrawings(state.drawings),
                tradeOverlay:
                  entrySide && entryPrice !== null
                    ? {
                        side: entrySide,
                        entryTime: newlyClosed[newlyClosed.length - 1]?.entryTime ?? nextDrill.startTime,
                        entryPrice,
                        exitTime: state.baseCandles[curIdx].time,
                        exitPrice: newlyClosed[0]?.exitPrice ?? state.baseCandles[curIdx].close,
                        quantity: entryQty,
                        netPnL,
                        exitReason: newlyClosed[0]?.exitReason,
                      }
                    : null,
                completedAt: Date.now(),
              };
              nextDrillHistory = [record, ...state.drillHistory.filter((r) => r.id !== record.id)].slice(0, 200);
              autoDebriefPause = true;
            } else {
              nextDrill = { ...nextDrill, entrySide, entryPrice, entryQty, tradeIds, netPnL, rMultiple: lastR };
            }
          }
        }

        const cutoff = state.baseCandles[curIdx].time;
        const display = resampleCandlesIncremental(
          state.displayCandles,
          state.baseCandles,
          state.replay.cursorIndex,
          curIdx,
          state.datasetMeta.baseTimeframe,
          state.timeframe
        );
        const reachedEnd = curIdx >= maxIdx;

        set({
          displayCandles: display,
          account,
          positions,
          orders,
          closedTrades,
          equityCurve,
          activeDrill: nextDrill,
          drillHistory: nextDrillHistory,
          replay: {
            ...state.replay,
            cursorIndex: curIdx,
            cursorTime: cutoff,
            isPlaying: reachedEnd || autoDebriefPause ? false : state.replay.isPlaying,
          },
        });

        for (let i = 0; i < Math.min(collectedEvents.length, 3); i++) {
          state.pushToast(collectedEvents[i], collectedTones[i]);
        }
        if (reachedEnd) {
          state.pushToast('Replay reached final candle', 'info');
        }
      },

      stepBackward: () => {
        const state = get();
        if (!state.replay.active) return;
        const curDrillId = state.activeDrill?.active ? state.activeDrill.id : undefined;
        const prev = replayUndoStack.pop();
        if (prev) {
          const display = resampleCandles(
            state.baseCandles,
            state.datasetMeta.baseTimeframe,
            state.timeframe,
            prev.cursorTime
          );
          const cutoff = prev.cursorTime ?? state.baseCandles[prev.cursorIndex]?.time ?? 0;
          const safe = rewindLedgerToTime(
            state.datasetMeta.id,
            curDrillId,
            prev,
            cutoff,
            state.baseCandles[prev.cursorIndex]?.close ?? 0,
            state.baseCandles[0]?.time ?? cutoff,
            state.activeDrill?.active ? state.activeDrill.startBalance : undefined
          );
          set({
            displayCandles: display,
            account: safe.account,
            positions: safe.positions,
            orders: safe.orders,
            closedTrades: safe.closedTrades,
            equityCurve: safe.equityCurve,
            replay: {
              ...state.replay,
              isPlaying: false,
              cursorIndex: prev.cursorIndex,
              cursorTime: prev.cursorTime,
            },
          });
        } else if (state.replay.cursorIndex > 0) {
          const prevIdx = state.replay.cursorIndex - 1;
          const cutoff = state.baseCandles[prevIdx].time;
          const display = resampleCandles(
            state.baseCandles,
            state.datasetMeta.baseTimeframe,
            state.timeframe,
            cutoff
          );
          const rewound = rewindLedgerToTime(
            state.datasetMeta.id,
            curDrillId,
            state,
            cutoff,
            state.baseCandles[prevIdx].close,
            state.baseCandles[0].time,
            state.activeDrill?.active ? state.activeDrill.startBalance : undefined
          );
          set({
            displayCandles: display,
            account: rewound.account,
            positions: rewound.positions,
            orders: rewound.orders,
            closedTrades: rewound.closedTrades,
            equityCurve: rewound.equityCurve,
            replay: {
              ...state.replay,
              isPlaying: false,
              cursorIndex: prevIdx,
              cursorTime: cutoff,
            },
          });
        }
      },

      fastForwardMinutes: (minutes) => {
        const state = get();
        if (!state.replay.active) return;
        const maxIdx = state.baseCandles.length - 1;
        if (state.replay.cursorIndex >= maxIdx) {
          state.pushToast('Already at the end of loaded data', 'info');
          return;
        }
        const targetTime = state.baseCandles[state.replay.cursorIndex].time + minutes * 60;
        let targetIdx = state.replay.cursorIndex + 1;
        while (targetIdx < maxIdx && state.baseCandles[targetIdx].time < targetTime) {
          targetIdx += 1;
        }
        const deltaBase = Math.max(1, targetIdx - state.replay.cursorIndex);
        // Temporarily step in base mode so exact target minute is reached while checking every bar
        const prevMode = state.replay.stepMode;
        set({ replay: { ...state.replay, isPlaying: false, stepMode: 'base' } });
        get().stepForward(deltaBase);
        set((s) => ({ replay: { ...s.replay, stepMode: prevMode } }));
      },

      fastForwardToNextSession: () => {
        const state = get();
        if (!state.replay.active) return;
        const targetIdx = findNextSessionOpenIndex(state.baseCandles, state.replay.cursorIndex);
        if (targetIdx < 0) {
          state.pushToast('No later trading day in loaded data', 'info');
          return;
        }
        const deltaBase = targetIdx - state.replay.cursorIndex;
        const prevMode = state.replay.stepMode;
        set({ replay: { ...state.replay, isPlaying: false, stepMode: 'base' } });
        get().stepForward(deltaBase);
        set((s) => ({
          jumpChartToken: s.jumpChartToken + 1,
          replay: { ...s.replay, stepMode: prevMode },
        }));
      },

      fastForwardToZone: (zoneLow, zoneHigh, label) => {
        const state = get();
        if (!state.replay.active) {
          state.pushToast('Start Replay or a Random Drill first to wait for price', 'warning');
          return;
        }
        const targetIdx = findNextZoneTouchIndex(
          state.baseCandles,
          state.replay.cursorIndex,
          zoneLow,
          zoneHigh
        );
        const desc = label?.trim() || (zoneLow === zoneHigh ? `${zoneLow.toFixed(2)}` : `${Math.min(zoneLow, zoneHigh).toFixed(2)}–${Math.max(zoneLow, zoneHigh).toFixed(2)}`);
        if (targetIdx < 0) {
          state.pushToast(`Price did not reach "${desc}" in the loaded data`, 'warning');
          return;
        }
        const deltaBase = targetIdx - state.replay.cursorIndex;
        const prevMode = state.replay.stepMode;
        set({ replay: { ...state.replay, isPlaying: false, stepMode: 'base' } });
        get().stepForward(deltaBase);
        set((s) => ({
          jumpChartToken: s.jumpChartToken + 1,
          replay: { ...s.replay, isPlaying: false, stepMode: prevMode },
        }));
        const bar = get().baseCandles[get().replay.cursorIndex];
        get().pushToast(
          `Paused — price tapped "${desc}" (${deltaBase}m skipped, close ${bar?.close.toFixed(2) ?? ''})`,
          'success'
        );
      },

      // --- Paper Trading Actions ---
      placeOrder: ({ side, type, quantity, limitPrice, stopLoss, takeProfit, note }) => {
        const state = get();
        const activeBar = state.baseCandles[state.replay.active ? state.replay.cursorIndex : state.baseCandles.length - 1];
        if (!activeBar) return;

        if (!Number.isFinite(quantity) || quantity <= 0) {
          state.pushToast('Quantity must be a positive number', 'warning');
          return;
        }
        const refPrice = type === 'market' ? activeBar.close : (limitPrice ?? activeBar.close);
        const levelCheck = validateLevelsForSide(side, refPrice, stopLoss, takeProfit);
        if (!levelCheck.ok) {
          state.pushToast(levelCheck.error, 'warning');
          return;
        }
        const qty = Math.max(1, Math.round(quantity));
        const curDrillId = state.activeDrill?.active ? state.activeDrill.id : undefined;
        const timelineKey = getTimelineKey(state.datasetMeta.id, curDrillId);

        if (type === 'market') {
          const res = openMarketPosition(
            side,
            qty,
            activeBar.close,
            activeBar.time,
            stopLoss,
            takeProfit,
            note,
            state.account,
            state.positions,
            state.orders,
            state.equityCurve,
            curDrillId
          );
          recordLedgerCheckpoint(
            timelineKey,
            activeBar.time,
            {
              account: res.account,
              positions: res.positions,
              orders: res.orders,
              closedTrades: state.closedTrades,
              equityCurve: res.equityCurve,
            },
            true
          );
          set({
            account: res.account,
            positions: res.positions,
            orders: res.orders,
            equityCurve: res.equityCurve,
            orderDraft: null,
            activeDrill:
              state.activeDrill && state.activeDrill.active && state.activeDrill.entryPrice === null
                ? {
                    ...state.activeDrill,
                    entrySide: side,
                    entryPrice: res.position.entryPrice,
                    entryQty: qty,
                  }
                : state.activeDrill,
          });
          state.pushToast(
            `Opened ${side.toUpperCase()} ${qty} @ ${res.position.entryPrice.toFixed(2)}`,
            side === 'buy' ? 'success' : 'danger'
          );
          return;
        }

        // Pending Limit / Stop Order
        const trigger = limitPrice ?? activeBar.close;
        const newOrder: Order = {
          id: createId('ord'),
          side,
          type,
          status: 'pending',
          quantity: qty,
          limitPrice: trigger,
          stopLoss,
          takeProfit,
          note,
          createdAtTime: activeBar.time,
          ...(curDrillId ? { drillId: curDrillId } : {}),
        };
        const nextOrders = [newOrder, ...state.orders];
        recordLedgerCheckpoint(
          timelineKey,
          activeBar.time,
          {
            account: state.account,
            positions: state.positions,
            orders: nextOrders,
            closedTrades: state.closedTrades,
            equityCurve: state.equityCurve,
          },
          true
        );
        set({
          orders: nextOrders,
          bottomTab: 'orders',
          bottomDrawerOpen: true,
          orderDraft: null,
        });
        state.pushToast(
          `Placed ${side.toUpperCase()} ${type.toUpperCase()} @ ${trigger.toFixed(2)}`,
          'info'
        );
      },

      cancelOrder: (orderId) => {
        const state = get();
        const bar = state.baseCandles[state.replay.active ? state.replay.cursorIndex : state.baseCandles.length - 1];
        const nextOrders = state.orders.map((o) =>
          o.id === orderId ? { ...o, status: 'cancelled' as const } : o
        );
        if (bar) {
          const curDrillId = state.activeDrill?.active ? state.activeDrill.id : undefined;
          recordLedgerCheckpoint(
            getTimelineKey(state.datasetMeta.id, curDrillId),
            bar.time,
            {
              account: state.account,
              positions: state.positions,
              orders: nextOrders,
              closedTrades: state.closedTrades,
              equityCurve: state.equityCurve,
            },
            true
          );
        }
        set({ orders: nextOrders });
        state.pushToast('Order cancelled', 'info');
      },

      modifyOrder: (orderId, patch) => {
        const state = get();
        const ord = state.orders.find((o) => o.id === orderId);
        if (!ord) return;
        const nextPrice = patch.limitPrice ?? ord.limitPrice;
        const nextSl = patch.stopLoss !== undefined ? patch.stopLoss : ord.stopLoss;
        const nextTp = patch.takeProfit !== undefined ? patch.takeProfit : ord.takeProfit;
        const check = validateLevelsForSide(ord.side, nextPrice, nextSl, nextTp);
        if (!check.ok) return;
        set({
          orders: state.orders.map((o) => (o.id === orderId ? { ...o, ...patch } : o)),
        });
      },

      updatePositionLevels: (positionId, stopLoss, takeProfit) => {
        const state = get();
        const pos = state.positions.find((p) => p.id === positionId);
        if (!pos) return;
        const check = validateLevelsForSide(pos.side, pos.entryPrice, stopLoss, takeProfit);
        if (!check.ok) return;
        set({
          positions: state.positions.map((p) => (p.id === positionId ? { ...p, stopLoss, takeProfit } : p)),
        });
      },

      moveSlToBreakeven: (positionId) => {
        const state = get();
        const pos = state.positions.find((p) => p.id === positionId);
        if (!pos) return;
        const bar = state.baseCandles[state.replay.active ? state.replay.cursorIndex : state.baseCandles.length - 1];
        if (bar) {
          const isLosing = pos.side === 'buy' ? bar.close <= pos.entryPrice : bar.close >= pos.entryPrice;
          if (isLosing) {
            state.pushToast('Cannot move SL to breakeven while the trade is at or below entry', 'warning');
            return;
          }
        }
        set({
          positions: state.positions.map((p) =>
            p.id === positionId ? { ...p, stopLoss: p.entryPrice } : p
          ),
        });
        state.pushToast(`SL moved to breakeven @ ${pos.entryPrice.toFixed(2)}`, 'info');
      },

      partialClosePosition: (positionId) => {
        const state = get();
        const pos = state.positions.find((p) => p.id === positionId);
        if (!pos) return;
        const bar = state.baseCandles[state.replay.active ? state.replay.cursorIndex : state.baseCandles.length - 1];
        if (!bar) return;

        const lot = Math.max(1, state.datasetMeta.lotSize ?? 1);
        const closeQty = Math.floor(pos.quantity / lot / 2) * lot;
        if (closeQty <= 0) {
          state.pushToast(`Position (${pos.quantity}) is too small to split into whole lots (lot ${lot})`, 'warning');
          return;
        }
        const exitPx = exitPriceWithSlippage(pos.side, bar.close, state.account.slippagePoints);
        const res = closePositionInternal(
          pos,
          exitPx,
          bar.time,
          closeQty,
          closeQty < pos.quantity ? 'Partial Close (50%)' : 'Manual Close',
          state.account,
          state.closedTrades,
          state.equityCurve,
          {
            datasetId: state.datasetMeta.id,
            symbol: state.datasetMeta.symbol,
            drillId: pos.drillId ?? (state.activeDrill?.active ? state.activeDrill.id : undefined),
          }
        );
        const nextPositions = res.updatedPosition
          ? state.positions.map((p) => (p.id === positionId ? res.updatedPosition! : p))
          : state.positions.filter((p) => p.id !== positionId);
        const marked = markToMarket(res.account, nextPositions, bar.close);
        const nextCurve = updateLastEquityPoint(res.equityCurve, bar.time, marked.account);
        recordLedgerCheckpoint(
          getTimelineKey(state.datasetMeta.id, state.activeDrill?.active ? state.activeDrill.id : undefined),
          bar.time,
          {
            account: marked.account,
            positions: marked.positions,
            orders: state.orders,
            closedTrades: res.closedTrades,
            equityCurve: nextCurve,
          },
          true
        );
        set({
          account: marked.account,
          positions: marked.positions,
          closedTrades: res.closedTrades,
          equityCurve: nextCurve,
        });
        if (state.activeDrill && state.activeDrill.active && !state.activeDrill.debriefOpen) {
          set((s) => ({
            activeDrill: s.activeDrill
              ? {
                  ...s.activeDrill,
                  tradeIds: [...s.activeDrill.tradeIds, res.trade.id],
                  netPnL: s.activeDrill.netPnL + res.trade.netPnL,
                  rMultiple: res.trade.rMultiple ?? s.activeDrill.rMultiple,
                }
              : null,
          }));
          if (marked.positions.length === 0) {
            get().finishActiveDrill(false);
          }
        }
        state.pushToast(
          `Closed 50% (${closeQty}) @ ${exitPx.toFixed(2)} (${res.trade.netPnL >= 0 ? '+' : ''}${res.trade.netPnL.toFixed(2)})`,
          res.trade.netPnL >= 0 ? 'success' : 'danger'
        );
      },

      closePosition: (positionId) => {
        const state = get();
        const pos = state.positions.find((p) => p.id === positionId);
        if (!pos) return;
        const bar = state.baseCandles[state.replay.active ? state.replay.cursorIndex : state.baseCandles.length - 1];
        if (!bar) return;

        const exitPx = exitPriceWithSlippage(pos.side, bar.close, state.account.slippagePoints);
        const res = closePositionInternal(
          pos,
          exitPx,
          bar.time,
          pos.quantity,
          'Manual Close',
          state.account,
          state.closedTrades,
          state.equityCurve,
          {
            datasetId: state.datasetMeta.id,
            symbol: state.datasetMeta.symbol,
            drillId: pos.drillId ?? (state.activeDrill?.active ? state.activeDrill.id : undefined),
          }
        );
        const nextPositions = state.positions.filter((p) => p.id !== positionId);
        const marked = markToMarket(res.account, nextPositions, bar.close);
        const nextCurve = updateLastEquityPoint(res.equityCurve, bar.time, marked.account);
        recordLedgerCheckpoint(
          getTimelineKey(state.datasetMeta.id, state.activeDrill?.active ? state.activeDrill.id : undefined),
          bar.time,
          {
            account: marked.account,
            positions: marked.positions,
            orders: state.orders,
            closedTrades: res.closedTrades,
            equityCurve: nextCurve,
          },
          true
        );
        set({
          account: marked.account,
          positions: marked.positions,
          closedTrades: res.closedTrades,
          equityCurve: nextCurve,
        });
        if (state.activeDrill && state.activeDrill.active && !state.activeDrill.debriefOpen) {
          set((s) => ({
            activeDrill: s.activeDrill
              ? {
                  ...s.activeDrill,
                  tradeIds: [...s.activeDrill.tradeIds, res.trade.id],
                  netPnL: s.activeDrill.netPnL + res.trade.netPnL,
                  rMultiple: res.trade.rMultiple ?? s.activeDrill.rMultiple,
                }
              : null,
          }));
          if (marked.positions.length === 0) {
            get().finishActiveDrill(false);
          }
        }
        state.pushToast(
          `Closed ${pos.side.toUpperCase()} @ ${exitPx.toFixed(2)} (${res.trade.netPnL >= 0 ? '+' : ''}${res.trade.netPnL.toFixed(2)})`,
          res.trade.netPnL >= 0 ? 'success' : 'danger'
        );
      },

      closeAllPositions: () => {
        const state = get();
        if (state.positions.length === 0) return;
        const bar = state.baseCandles[state.replay.active ? state.replay.cursorIndex : state.baseCandles.length - 1];
        if (!bar) return;

        let account = state.account;
        let closedTrades = state.closedTrades;
        let equityCurve = state.equityCurve;
        for (const pos of state.positions) {
          const exitPx = exitPriceWithSlippage(pos.side, bar.close, account.slippagePoints);
          const res = closePositionInternal(
            pos,
            exitPx,
            bar.time,
            pos.quantity,
            'Close All',
            account,
            closedTrades,
            equityCurve,
            {
              datasetId: state.datasetMeta.id,
              symbol: state.datasetMeta.symbol,
              drillId: pos.drillId ?? (state.activeDrill?.active ? state.activeDrill.id : undefined),
            }
          );
          account = res.account;
          closedTrades = res.closedTrades;
          equityCurve = res.equityCurve;
        }
        const marked = markToMarket(account, [], bar.close);
        const nextCurve = updateLastEquityPoint(equityCurve, bar.time, marked.account);
        recordLedgerCheckpoint(
          getTimelineKey(state.datasetMeta.id, state.activeDrill?.active ? state.activeDrill.id : undefined),
          bar.time,
          {
            account: marked.account,
            positions: [],
            orders: state.orders,
            closedTrades,
            equityCurve: nextCurve,
          },
          true
        );
        set({
          account: marked.account,
          positions: [],
          closedTrades,
          equityCurve: nextCurve,
        });
        if (state.activeDrill && state.activeDrill.active && !state.activeDrill.debriefOpen) {
          const prevIds = new Set(state.closedTrades.map((t) => t.id));
          const added = closedTrades.filter((t) => !prevIds.has(t.id));
          if (added.length > 0) {
            const addedPnL = added.reduce((acc, t) => acc + t.netPnL, 0);
            set((s) => ({
              activeDrill: s.activeDrill
                ? {
                    ...s.activeDrill,
                    tradeIds: [...s.activeDrill.tradeIds, ...added.map((t) => t.id)],
                    netPnL: s.activeDrill.netPnL + addedPnL,
                    rMultiple: added[0]?.rMultiple ?? s.activeDrill.rMultiple,
                  }
                : null,
            }));
            get().finishActiveDrill(false);
          }
        }
        state.pushToast(`Closed all ${state.positions.length} position(s)`, 'info');
      },

      setOrderDraft: (draft) => {
        set({ orderDraft: draft, orderTicketOpen: true });
      },

      resetAccount: (options) => {
        const state = get();
        const startBal = options?.startingBalance ?? state.account.startingBalance;
        const currency = options?.currency ?? state.account.currency;
        const bar = state.baseCandles[state.replay.active ? state.replay.cursorIndex : state.baseCandles.length - 1];
        replayUndoStack = [];
        clearDatasetCheckpoints(state.datasetMeta.id);
        set({
          account: {
            ...state.account,
            startingBalance: startBal,
            balance: startBal,
            equity: startBal,
            unrealizedPnL: 0,
            realizedPnL: 0,
            currency,
          },
          positions: [],
          orders: [],
          closedTrades: [],
          equityCurve: [
            {
              time: bar?.time ?? state.baseCandles[0]?.time ?? state.datasetMeta.startTime,
              balance: startBal,
              equity: startBal,
              drawdownPct: 0,
            },
          ],
        });
        state.pushToast('Paper account ledger reset', 'info');
      },

      updateAccountSettings: (patch) => {
        set((s) => ({
          account: { ...s.account, ...patch },
        }));
        get().pushToast('Account settings updated', 'success');
      },

      setDrillMode: (mode) =>
        set((s) => ({
          drillMode: mode,
          activeDrill: s.activeDrill ? { ...s.activeDrill, mode } : null,
        })),

      setDrillBlindMode: (blind) =>
        set((s) => ({
          drillBlindDefault: blind,
          activeDrill: s.activeDrill ? { ...s.activeDrill, blindMode: blind } : null,
        })),

      setDrillSetupTag: (tag) =>
        set((s) => ({
          activeDrill: s.activeDrill ? { ...s.activeDrill, setupTag: tag } : null,
          drillHistory:
            s.activeDrill && s.activeDrill.debriefOpen
              ? s.drillHistory.map((r) => (r.id === s.activeDrill!.id ? { ...r, setupTag: tag } : r))
              : s.drillHistory,
        })),

      setDrillNote: (note) =>
        set((s) => ({
          activeDrill: s.activeDrill ? { ...s.activeDrill, note } : null,
          drillHistory:
            s.activeDrill && s.activeDrill.debriefOpen
              ? s.drillHistory.map((r) =>
                  r.id === s.activeDrill!.id ? { ...r, note: note || undefined } : r
                )
              : s.drillHistory,
        })),

      startRandomDrill: async (options) => {
        const state = get();
        const mode = options?.mode ?? state.drillMode;
        const blindMode = options?.blindMode ?? state.drillBlindDefault;
        const datasetId = state.datasetMeta.id;

        // Snapshot main chart drawings & replay ONCE when first entering Drill Mode
        const returnState: DrillReturnState = state.drillReturnState ?? {
          datasetId,
          drawings: cloneDrawings(state.drawings),
          replay: { ...state.replay, isPlaying: false, selectingCut: false },
          timeframe: state.timeframe,
        };

        const recentDays = new Set(
          state.drillHistory
            .filter((r) => r.datasetId === datasetId)
            .slice(0, 30)
            .map((r) => r.dayKey)
        );

        let targetYear: number | undefined;
        // For hosted NSE indices, pick a random year across ALL 2015–2026 chunks for this index
        if (state.datasetMeta.source === 'nse' && state.nseManifest) {
          const inst = findNseInstrumentById(state.nseManifest, datasetId);
          if (inst && inst.years.length > 0) {
            targetYear = pickWeightedYear(inst.years);
            const yrIdx = inst.years.findIndex((y) => y.year === targetYear);
            const yearsToLoad =
              yrIdx > 0 && inst.years[yrIdx - 1].year === targetYear - 1
                ? [targetYear - 1, targetYear]
                : [targetYear];
            await get().loadNseInstrument(inst.id, yearsToLoad);
          }
        }

        const afterLoad = get();
        if (afterLoad.baseCandles.length === 0) {
          afterLoad.pushToast('No candles available to start a drill', 'warning');
          return;
        }

        const idx = pickRandomDrillIndex(afterLoad.baseCandles, {
          mode,
          recentDayKeys: recentDays,
          targetYear,
          minPriorBars: 220,
          minFutureBars: 90,
        });
        const bar = afterLoad.baseCandles[idx];
        const dayKey = getIstDayKey(bar.time);
        const drillNumber =
          afterLoad.drillHistory.length > 0
            ? Math.max(...afterLoad.drillHistory.map((r) => r.number)) + 1
            : 1;

        const nextDrill: ActiveDrillState = {
          id: createId('drill'),
          number: drillNumber,
          active: true,
          datasetId: afterLoad.datasetMeta.id,
          symbol: afterLoad.datasetMeta.symbol,
          mode,
          blindMode,
          revealed: !blindMode,
          startTime: bar.time,
          startIndex: idx,
          dayKey,
          startBalance: afterLoad.account.balance,
          setupTag: null,
          note: '',
          entrySide: null,
          entryPrice: null,
          entryQty: 0,
          mfePoints: 0,
          maePoints: 0,
          tradeIds: [],
          debriefOpen: false,
          outcome: null,
          netPnL: 0,
          rMultiple: null,
          barsPlayed: 0,
        };

        drawingPast = [];
        drawingFuture = [];
        replayUndoStack = [];
        const display = resampleCandles(
          afterLoad.baseCandles,
          afterLoad.datasetMeta.baseTimeframe,
          afterLoad.timeframe,
          bar.time
        );

        // Save exact pre-drill baseline so rewinding inside THIS drill NEVER touches earlier drills!
        setTimelineBaseline(getTimelineKey(afterLoad.datasetMeta.id, nextDrill.id), {
          account: afterLoad.account,
          positions: afterLoad.positions,
          orders: afterLoad.orders,
          closedTrades: afterLoad.closedTrades,
          equityCurve: afterLoad.equityCurve,
        });

        set((s) => ({
          drillMode: mode,
          drillBlindDefault: blindMode,
          drillReturnState: returnState,
          activeDrill: nextDrill,
          // Auto-clear previous drill's on-chart trade markers & review overlay when jumping to a new drill
          reviewTradeOverlay: null,
          chartTradesSinceTime: bar.time,
          drawings: [],
          selectedDrawingId: null,
          canUndoDrawing: false,
          canRedoDrawing: false,
          activeTool: 'cursor',
          displayCandles: display,
          jumpChartToken: s.jumpChartToken + 1,
          replay: {
            ...afterLoad.replay,
            active: true,
            isPlaying: false,
            selectingCut: false,
            cursorIndex: idx,
            cursorTime: bar.time,
          },
        }));

        afterLoad.pushToast(
          blindMode
            ? `Drill #${drillNumber} ready (Blind Mode — analyze & trade!)`
            : `Drill #${drillNumber} jumped to ${dayKey}`,
          'info'
        );
      },

      revealActiveDrill: () =>
        set((s) => ({
          activeDrill: s.activeDrill ? { ...s.activeDrill, revealed: true } : null,
        })),

      finishActiveDrill: (skipped = false) => {
        const state = get();
        const drill = state.activeDrill;
        if (!drill || drill.debriefOpen) return;
        const traded = !skipped && (drill.tradeIds.length > 0 || drill.entryPrice !== null);
        const outcome = classifyDrillOutcome(drill.netPnL, traded);
        const curBar = state.baseCandles[state.replay.cursorIndex];
        const endTime = curBar?.time ?? drill.startTime;

        const matchedClosed = state.closedTrades.filter((t) => drill.tradeIds.includes(t.id));
        const record: DrillRecord = {
          id: drill.id,
          number: drill.number,
          datasetId: drill.datasetId,
          symbol: drill.symbol,
          mode: drill.mode,
          dayKey: drill.dayKey,
          startTime: drill.startTime,
          endTime,
          outcome,
          side: drill.entrySide,
          entryPrice: drill.entryPrice,
          quantity: drill.entryQty,
          netPnL: drill.netPnL,
          rMultiple: drill.rMultiple,
          mfePoints: drill.mfePoints,
          maePoints: drill.maePoints,
          setupTag: drill.setupTag,
          note: drill.note || undefined,
          barsPlayed: drill.barsPlayed,
          blindUsed: drill.blindMode,
          drawings: cloneDrawings(state.drawings),
          tradeOverlay:
            traded && drill.entrySide && drill.entryPrice !== null
              ? {
                  side: drill.entrySide,
                  entryTime: matchedClosed[matchedClosed.length - 1]?.entryTime ?? drill.startTime,
                  entryPrice: drill.entryPrice,
                  exitTime: matchedClosed[0]?.exitTime ?? endTime,
                  exitPrice: matchedClosed[0]?.exitPrice ?? curBar?.close ?? drill.entryPrice,
                  quantity: drill.entryQty,
                  netPnL: drill.netPnL,
                  exitReason: matchedClosed[0]?.exitReason,
                }
              : null,
          completedAt: Date.now(),
        };

        set({
          activeDrill: {
            ...drill,
            revealed: true,
            debriefOpen: true,
            outcome,
          },
          drillHistory: [record, ...state.drillHistory.filter((r) => r.id !== record.id)].slice(0, 200),
          replay: { ...state.replay, isPlaying: false },
        });
      },

      reviewDrillRecord: async (recordId) => {
        const state = get();
        const rec = state.drillHistory.find((r) => r.id === recordId);
        if (!rec) return;

        if (rec.datasetId.startsWith('nse_') && state.nseManifest) {
          const inst = findNseInstrumentById(state.nseManifest, rec.datasetId);
          if (inst) {
            const yr = Number(rec.dayKey.slice(0, 4));
            const yrIdx = inst.years.findIndex((y) => y.year === yr);
            const years =
              yrIdx > 0 && inst.years[yrIdx - 1].year === yr - 1 ? [yr - 1, yr] : [yr];
            await get().loadNseInstrument(inst.id, years);
          }
        }

        const after = get();
        const idx = Math.max(0, findLastIndexAtOrBefore(after.baseCandles, rec.startTime));
        const cutoff = after.baseCandles[idx]?.time ?? rec.startTime;
        const display = resampleCandles(
          after.baseCandles,
          after.datasetMeta.baseTimeframe,
          after.timeframe,
          cutoff
        );
        set((s) => ({
          drawings: cloneDrawings(rec.drawings),
          selectedDrawingId: null,
          displayCandles: display,
          jumpChartToken: s.jumpChartToken + 1,
          reviewTradeOverlay: rec.tradeOverlay ?? null,
          chartTradesSinceTime: null,
          activeDrill: {
            id: rec.id,
            number: rec.number,
            active: true,
            datasetId: rec.datasetId,
            symbol: rec.symbol,
            mode: rec.mode,
            blindMode: false,
            revealed: true,
            startTime: rec.startTime,
            startIndex: idx,
            dayKey: rec.dayKey,
            startBalance: s.account.balance,
            setupTag: rec.setupTag,
            note: rec.note ?? '',
            entrySide: rec.side,
            entryPrice: rec.entryPrice,
            entryQty: rec.quantity,
            mfePoints: rec.mfePoints,
            maePoints: rec.maePoints,
            tradeIds: [],
            debriefOpen: true,
            outcome: rec.outcome,
            netPnL: rec.netPnL,
            rMultiple: rec.rMultiple,
            barsPlayed: rec.barsPlayed,
          },
          replay: {
            ...after.replay,
            active: true,
            isPlaying: false,
            selectingCut: false,
            cursorIndex: idx,
            cursorTime: cutoff,
          },
        }));
      },

      exitDrillMode: () => {
        const state = get();
        const ret = state.drillReturnState;
        if (ret && ret.datasetId === state.datasetMeta.id) {
          const restoredReplay = restoreReplayForCandles(ret.replay, state.baseCandles);
          const cutoff = restoredReplay.active ? restoredReplay.cursorTime : null;
          set((s) => ({
            activeDrill: null,
            drillReturnState: null,
            reviewTradeOverlay: null,
            chartTradesSinceTime: null,
            drawings: ret.drawings,
            selectedDrawingId: null,
            timeframe: ret.timeframe,
            displayCandles: resampleCandles(
              state.baseCandles,
              state.datasetMeta.baseTimeframe,
              ret.timeframe,
              cutoff
            ),
            replay: restoredReplay,
            jumpChartToken: s.jumpChartToken + 1,
          }));
        } else {
          set({
            activeDrill: null,
            drillReturnState: null,
            reviewTradeOverlay: null,
            chartTradesSinceTime: null,
          });
        }
        state.pushToast('Exited Drill Mode (main drawings restored)', 'info');
      },

      clearDrillHistory: () => {
        set({ drillHistory: [] });
        get().pushToast('Cleared drill history', 'info');
      },

      setBottomDrawerOpen: (open) => set({ bottomDrawerOpen: open }),
      setBottomTab: (tab) => set({ bottomTab: tab, bottomDrawerOpen: true }),
      setOrderTicketOpen: (open) => set({ orderTicketOpen: open }),
      setCsvModalOpen: (open) => set({ csvModalOpen: open }),
      setSettingsModalOpen: (open) => set({ settingsModalOpen: open }),
      setGoToDateOpen: (open) => set({ goToDateOpen: open }),

      applyCloudSnapshot: (snap) => {
        const state = get();
        const targetId = snap.datasetId ? resolveDemoId(snap.datasetId).id : state.datasetMeta.id;

        if (targetId !== state.datasetMeta.id) {
          const existing = state.datasetWorkspaces[targetId];
          const demoMeta =
            DEMO_INSTRUMENT_IDS.has(targetId) ? generateDemoDataset(targetId).meta : undefined;
          const baseMeta = existing?.datasetMeta ?? demoMeta;
          if (!baseMeta) return;
          const nextWorkspace: DatasetWorkspace = {
            datasetMeta: baseMeta,
            timeframe: snap.timeframe ?? existing?.timeframe ?? '15m',
            drawings: snap.drawings ?? existing?.drawings ?? [],
            account: snap.account
              ? { ...(existing?.account ?? DEFAULT_ACCOUNT), ...snap.account }
              : existing?.account ?? { ...DEFAULT_ACCOUNT, currency: baseMeta.currency },
            positions: snap.positions ?? existing?.positions ?? [],
            orders: snap.orders ?? existing?.orders ?? [],
            closedTrades: snap.closedTrades ?? existing?.closedTrades ?? [],
            equityCurve: snap.equityCurve ?? existing?.equityCurve ?? [],
            replay: existing?.replay ?? createInitialReplayState([]),
          };
          set({
            datasetWorkspaces: {
              ...state.datasetWorkspaces,
              [targetId]: nextWorkspace,
            },
          });
          return;
        }

        const validTfs = getAvailableTimeframes(state.datasetMeta.baseTimeframe);
        const nextTf =
          snap.timeframe && validTfs.includes(snap.timeframe) ? snap.timeframe : state.timeframe;
        const cutoff = state.replay.active ? state.replay.cursorTime : null;
        const nextDisplay =
          nextTf !== state.timeframe && state.baseCandles.length > 0
            ? resampleCandles(state.baseCandles, state.datasetMeta.baseTimeframe, nextTf, cutoff)
            : state.displayCandles;
        set({
          account: snap.account ? { ...state.account, ...snap.account } : state.account,
          positions: snap.positions ?? state.positions,
          orders: snap.orders ?? state.orders,
          closedTrades: snap.closedTrades ?? state.closedTrades,
          equityCurve: snap.equityCurve ?? state.equityCurve,
          drawings: snap.drawings ?? state.drawings,
          timeframe: nextTf,
          displayCandles: nextDisplay,
        });
      },

      pushToast: (message, tone = 'info') => {
        const id = createId('toast');
        set((s) => ({
          toasts: [...s.toasts.slice(-3), { id, message, tone }],
        }));
        setTimeout(() => {
          get().dismissToast(id);
        }, 3200);
      },

      dismissToast: (id) =>
        set((s) => ({
          toasts: s.toasts.filter((t) => t.id !== id),
        })),
    }),
    {
      name: STORAGE_KEY,
      version: 2,
      storage: createJSONStorage(() => localStorage),
      migrate: (persistedState: unknown, version: number) => {
        if (!persistedState || typeof persistedState !== 'object') {
          return persistedState as TradingStore;
        }
        const s = persistedState as Partial<TradingStore> & {
          datasetMeta?: DatasetMeta;
          datasetWorkspaces?: Record<string, DatasetWorkspace>;
        };
        if (version < 2) {
          backupLegacyLocalState();
          const workspaces: Record<string, DatasetWorkspace> = {
            ...(s.datasetWorkspaces ?? {}),
          };
          let datasetMeta = s.datasetMeta;
          let legacyAlignmentWarning = s.legacyAlignmentWarning ?? null;
          if (datasetMeta?.source === 'demo') {
            const { id: mappedId, wasLegacy } = resolveDemoId(datasetMeta.id);
            if (wasLegacy) {
              datasetMeta = { ...datasetMeta, id: mappedId };
              legacyAlignmentWarning = LEGACY_ALIGNMENT_MESSAGE;
            }
          }
          return {
            ...s,
            datasetMeta,
            datasetWorkspaces: workspaces,
            legacyAlignmentWarning,
          } as TradingStore;
        }
        return s as TradingStore;
      },
      partialize: (state) => ({
        datasetMeta: state.datasetMeta,
        timeframe: state.timeframe,
        timezone: state.timezone,
        magnetMode: state.magnetMode,
        drawings: state.drawings,
        account: state.account,
        positions: state.positions,
        orders: state.orders,
        closedTrades: state.closedTrades,
        equityCurve: state.equityCurve,
        datasetWorkspaces: state.datasetWorkspaces,
        legacyAlignmentWarning: state.legacyAlignmentWarning,
        drillMode: state.drillMode,
        drillBlindDefault: state.drillBlindDefault,
        drillHistory: state.drillHistory,
        replay: {
          ...state.replay,
          isPlaying: false,
          selectingCut: false,
        },
      }),
    }
  )
);
