import {
  GoogleAuthProvider,
  User,
  createUserWithEmailAndPassword,
  onAuthStateChanged,
  signInWithEmailAndPassword,
  signInWithPopup,
  signInWithRedirect,
  signOut,
} from 'firebase/auth';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  query,
  serverTimestamp,
  setDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import {
  AccountState,
  ClosedTrade,
  DatasetMeta,
  DrawingObject,
  EquityPoint,
  Order,
  Position,
  Timeframe,
} from '../types/trading';
import { getFirebaseServices } from './config';
import { selectNewestOrders } from './syncSafety';

export interface SavedChartSummary {
  chartId: string;
  symbol: string;
  datasetId: string;
  timeframe: Timeframe;
  drawingCount: number;
  updatedAtMs: number;
}

export interface CloudPullResult {
  account: AccountState | null;
  positions: Position[] | null;
  orders: Order[] | null;
  equityCurve: EquityPoint[] | null;
  closedTrades: ClosedTrade[] | null;
  drawings: DrawingObject[] | null;
  chartTimeframe: Timeframe | null;
  savedCharts: SavedChartSummary[];
}

export function sanitizeCloudId(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 96) || 'default_chart';
}

function stripUndefined<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export function subscribeToAuth(cb: (user: User | null) => void): () => void {
  const svc = getFirebaseServices();
  if (!svc) {
    cb(null);
    return () => {};
  }
  return onAuthStateChanged(svc.auth, cb);
}

export async function signInWithGoogle(): Promise<User | null> {
  const svc = getFirebaseServices();
  if (!svc) throw new Error('Firebase is not configured yet.');
  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: 'select_account' });
  try {
    const cred = await signInWithPopup(svc.auth, provider);
    return cred.user;
  } catch (err: unknown) {
    const code = (err as { code?: string })?.code ?? '';
    if (code === 'auth/popup-blocked' || code === 'auth/operation-not-supported-in-this-environment') {
      await signInWithRedirect(svc.auth, provider);
      return null;
    }
    throw err;
  }
}

export async function signInWithEmail(email: string, password: string): Promise<User> {
  const svc = getFirebaseServices();
  if (!svc) throw new Error('Firebase is not configured yet.');
  const cred = await signInWithEmailAndPassword(svc.auth, email.trim(), password);
  return cred.user;
}

export async function signUpWithEmail(email: string, password: string): Promise<User> {
  const svc = getFirebaseServices();
  if (!svc) throw new Error('Firebase is not configured yet.');
  const cred = await createUserWithEmailAndPassword(svc.auth, email.trim(), password);
  return cred.user;
}

export async function signOutCloud(): Promise<void> {
  const svc = getFirebaseServices();
  if (!svc) return;
  await signOut(svc.auth);
}

export async function upsertUserProfile(user: User): Promise<void> {
  const svc = getFirebaseServices();
  if (!svc) return;
  await setDoc(
    doc(svc.db, 'users', user.uid),
    {
      displayName: user.displayName ? user.displayName.slice(0, 120) : null,
      email: user.email ? user.email.slice(0, 254) : null,
      schemaVersion: 1,
      updatedAt: serverTimestamp(),
    },
    { merge: true }
  );
}

/**
 * Save drawn graph objects for one instrument to `/users/{uid}/charts/{chartId}`.
 */
export async function pushDrawingsToCloud(
  uid: string,
  meta: DatasetMeta,
  timeframe: Timeframe,
  drawings: DrawingObject[]
): Promise<void> {
  const svc = getFirebaseServices();
  if (!svc) return;
  const chartId = sanitizeCloudId(meta.id);
  const capped = stripUndefined(drawings.slice(-500));
  await setDoc(doc(svc.db, 'users', uid, 'charts', chartId), {
    symbol: meta.symbol.slice(0, 60),
    datasetId: meta.id.slice(0, 100),
    timeframe,
    drawings: capped,
    drawingCount: capped.length,
    updatedAt: serverTimestamp(),
  });
}

/**
 * Save account settings AND per-dataset journal state (positions, newest 500 orders, equity curve).
 */
export async function pushJournalStateToCloud(
  uid: string,
  payload: {
    datasetId: string;
    symbol: string;
    account: AccountState;
    positions: Position[];
    orders: Order[];
    equityCurve: EquityPoint[];
  }
): Promise<void> {
  const svc = getFirebaseServices();
  if (!svc) return;

  const safeDatasetId = sanitizeCloudId(payload.datasetId);
  const safeSymbol = payload.symbol.slice(0, 60) || 'NIFTY50';
  const newestOrders = selectNewestOrders(payload.orders, 500);
  const cappedPositions = stripUndefined(payload.positions.slice(-200));
  const cappedEquity = stripUndefined(payload.equityCurve.slice(-2000));

  const batch = writeBatch(svc.db);

  batch.set(doc(svc.db, 'users', uid, 'settings', 'account'), {
    startingBalance: payload.account.startingBalance,
    balance: payload.account.balance,
    equity: payload.account.equity,
    unrealizedPnL: payload.account.unrealizedPnL,
    realizedPnL: payload.account.realizedPnL,
    defaultRiskPercent: payload.account.defaultRiskPercent,
    currency: payload.account.currency,
    commissionPerOrder: payload.account.commissionPerOrder,
    slippagePoints: payload.account.slippagePoints,
    fillAssumption: payload.account.fillAssumption,
    updatedAt: serverTimestamp(),
  });

  // Per-dataset journal doc so pulling one instrument never mixes in another instrument
  batch.set(doc(svc.db, 'users', uid, 'datasetJournals', safeDatasetId), {
    datasetId: safeDatasetId,
    symbol: safeSymbol,
    account: stripUndefined(payload.account),
    positions: cappedPositions,
    orders: stripUndefined(newestOrders),
    equityPoints: cappedEquity,
    updatedAt: serverTimestamp(),
  });

  await batch.commit();
}

/**
 * Save closed trade journal entries tagged with `datasetId` so pulls never mix instruments.
 */
export async function pushTradesToCloud(
  uid: string,
  symbol: string,
  trades: ClosedTrade[],
  datasetId: string
): Promise<void> {
  const svc = getFirebaseServices();
  if (!svc || trades.length === 0) return;

  const safeSymbol = symbol.slice(0, 60) || 'NIFTY50';
  const safeDatasetId = sanitizeCloudId(datasetId);
  const chunkSize = 350;
  for (let i = 0; i < trades.length; i += chunkSize) {
    const batch = writeBatch(svc.db);
    const slice = trades.slice(i, i + chunkSize);
    for (const t of slice) {
      batch.set(doc(svc.db, 'users', uid, 'trades', t.id), {
        id: t.id,
        positionId: t.positionId,
        datasetId: sanitizeCloudId(t.datasetId ?? safeDatasetId),
        symbol: (t.symbol ?? safeSymbol).slice(0, 60),
        side: t.side,
        entryTime: t.entryTime,
        exitTime: t.exitTime,
        entryPrice: Math.max(0.0001, t.entryPrice),
        exitPrice: Math.max(0.0001, t.exitPrice),
        quantity: Math.max(0.0001, t.quantity),
        grossPnL: t.grossPnL,
        commission: Math.max(0, t.commission),
        netPnL: t.netPnL,
        rMultiple: t.rMultiple !== null && Number.isFinite(t.rMultiple) ? t.rMultiple : null,
        exitReason: t.exitReason.slice(0, 60),
        note: t.note ? t.note.slice(0, 500) : null,
        equityAfter: t.equityAfter,
        updatedAt: serverTimestamp(),
      });
    }
    await batch.commit();
  }
}

export async function pushAllToCloud(
  user: User,
  payload: {
    meta: DatasetMeta;
    timeframe: Timeframe;
    drawings: DrawingObject[];
    account: AccountState;
    positions: Position[];
    orders: Order[];
    closedTrades: ClosedTrade[];
    equityCurve: EquityPoint[];
  }
): Promise<void> {
  await upsertUserProfile(user);
  await Promise.all([
    pushDrawingsToCloud(user.uid, payload.meta, payload.timeframe, payload.drawings),
    pushJournalStateToCloud(user.uid, {
      datasetId: payload.meta.id,
      symbol: payload.meta.symbol,
      account: payload.account,
      positions: payload.positions,
      orders: payload.orders,
      equityCurve: payload.equityCurve,
    }),
    pushTradesToCloud(user.uid, payload.meta.symbol, payload.closedTrades, payload.meta.id),
  ]);
}

/**
 * Explicitly deletes cloud trades and per-dataset journal state for ONE dataset.
 * Called ONLY after explicit user confirmation on Reset Account so deleted trades
 * do not reappear on a later pull.
 */
export async function deleteCloudDatasetJournal(uid: string, datasetId: string): Promise<number> {
  const svc = getFirebaseServices();
  if (!svc) return 0;

  const safeDatasetId = sanitizeCloudId(datasetId);
  const tradesQuery = query(
    collection(svc.db, 'users', uid, 'trades'),
    where('datasetId', '==', safeDatasetId)
  );
  const tradesSnap = await getDocs(tradesQuery);

  let deletedCount = 0;
  const refs = tradesSnap.docs.map((d) => d.ref);
  const chunkSize = 400;
  for (let i = 0; i < refs.length; i += chunkSize) {
    const batch = writeBatch(svc.db);
    for (const ref of refs.slice(i, i + chunkSize)) {
      batch.delete(ref);
      deletedCount += 1;
    }
    await batch.commit();
  }

  await deleteDoc(doc(svc.db, 'users', uid, 'datasetJournals', safeDatasetId));
  return deletedCount;
}

export async function listSavedCharts(uid: string): Promise<SavedChartSummary[]> {
  const svc = getFirebaseServices();
  if (!svc) return [];
  const snap = await getDocs(collection(svc.db, 'users', uid, 'charts'));
  const list: SavedChartSummary[] = [];
  snap.forEach((d) => {
    const data = d.data();
    const ts = data.updatedAt?.toMillis?.() ?? 0;
    list.push({
      chartId: d.id,
      symbol: String(data.symbol ?? d.id),
      datasetId: String(data.datasetId ?? d.id),
      timeframe: (data.timeframe as Timeframe) ?? '15m',
      drawingCount: Number(data.drawingCount ?? 0),
      updatedAtMs: ts,
    });
  });
  return list.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
}

export async function pullDrawingsForChart(
  uid: string,
  datasetId: string
): Promise<{ drawings: DrawingObject[]; timeframe: Timeframe } | null> {
  const svc = getFirebaseServices();
  if (!svc) return null;
  const chartId = sanitizeCloudId(datasetId);
  const snap = await getDoc(doc(svc.db, 'users', uid, 'charts', chartId));
  if (!snap.exists()) return null;
  const data = snap.data();
  return {
    drawings: (Array.isArray(data.drawings) ? data.drawings : []) as DrawingObject[],
    timeframe: (data.timeframe as Timeframe) ?? '15m',
  };
}

/**
 * Pull cloud data scoped strictly to `datasetId` so instruments never mix together.
 */
export async function pullAllFromCloud(uid: string, datasetId: string): Promise<CloudPullResult> {
  const svc = getFirebaseServices();
  if (!svc) throw new Error('Firebase is not configured.');

  const safeDatasetId = sanitizeCloudId(datasetId);

  const [acctSnap, dsJournalSnap, chartSnap, tradesSnap, savedCharts] = await Promise.all([
    getDoc(doc(svc.db, 'users', uid, 'settings', 'account')),
    getDoc(doc(svc.db, 'users', uid, 'datasetJournals', safeDatasetId)),
    getDoc(doc(svc.db, 'users', uid, 'charts', safeDatasetId)),
    getDocs(
      query(
        collection(svc.db, 'users', uid, 'trades'),
        where('datasetId', '==', safeDatasetId)
      )
    ),
    listSavedCharts(uid),
  ]);

  const trades: ClosedTrade[] = [];
  tradesSnap.forEach((docSnap) => {
    const t = docSnap.data();
    trades.push({
      id: String(t.id ?? docSnap.id),
      positionId: String(t.positionId ?? ''),
      datasetId: typeof t.datasetId === 'string' ? t.datasetId : safeDatasetId,
      symbol: typeof t.symbol === 'string' ? t.symbol : undefined,
      side: t.side === 'sell' ? 'sell' : 'buy',
      entryTime: Number(t.entryTime ?? 0),
      exitTime: Number(t.exitTime ?? 0),
      entryPrice: Number(t.entryPrice ?? 0),
      exitPrice: Number(t.exitPrice ?? 0),
      quantity: Number(t.quantity ?? 1),
      grossPnL: Number(t.grossPnL ?? 0),
      commission: Number(t.commission ?? 0),
      netPnL: Number(t.netPnL ?? 0),
      rMultiple: typeof t.rMultiple === 'number' ? t.rMultiple : null,
      exitReason: (t.exitReason ?? 'Manual Close') as ClosedTrade['exitReason'],
      note: t.note ?? undefined,
      equityAfter: Number(t.equityAfter ?? 0),
    });
  });
  trades.sort((a, b) => b.exitTime - a.exitTime);

  const dsData = dsJournalSnap.exists() ? dsJournalSnap.data() : null;

  return {
    account: (dsData?.account as AccountState | undefined) ?? (acctSnap.exists() ? (acctSnap.data() as AccountState) : null),
    positions: dsData ? ((dsData.positions ?? []) as Position[]) : null,
    orders: dsData ? ((dsData.orders ?? []) as Order[]) : null,
    equityCurve: dsData ? ((dsData.equityPoints ?? []) as EquityPoint[]) : null,
    closedTrades: trades.length > 0 ? trades : dsData ? [] : null,
    drawings: chartSnap.exists() ? ((chartSnap.data().drawings ?? []) as DrawingObject[]) : null,
    chartTimeframe: chartSnap.exists() ? ((chartSnap.data().timeframe as Timeframe) ?? null) : null,
    savedCharts,
  };
}
