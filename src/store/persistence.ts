import { Candle } from '../types/trading';

const DB_NAME = 'pa_replay_db';
const DB_VERSION = 1;
const STORE_CANDLES = 'datasets';

export type IdbSaveResult = { ok: true } | { ok: false; error: string };

function formatIdbError(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === 'object' && err !== null && 'message' in err) {
    const msg = String((err as { message?: unknown }).message ?? '').trim();
    if (msg) return msg;
  }
  return String(err || 'IndexedDB operation failed');
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB is unavailable in this browser context'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_CANDLES)) {
        db.createObjectStore(STORE_CANDLES);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('Failed to open IndexedDB'));
  });
}

export async function saveCandlesToIdb(datasetId: string, candles: Candle[]): Promise<IdbSaveResult> {
  let db: IDBDatabase | null = null;
  try {
    db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db!.transaction(STORE_CANDLES, 'readwrite');
      tx.objectStore(STORE_CANDLES).put(candles, datasetId);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('IndexedDB write transaction failed'));
      tx.onabort = () => reject(tx.error ?? new Error('IndexedDB write transaction aborted'));
    });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: formatIdbError(err) };
  } finally {
    db?.close();
  }
}

export async function loadCandlesFromIdb(datasetId: string): Promise<Candle[] | null> {
  let db: IDBDatabase | null = null;
  try {
    db = await openDb();
    const result = await new Promise<Candle[] | null>((resolve, reject) => {
      const tx = db!.transaction(STORE_CANDLES, 'readonly');
      const req = tx.objectStore(STORE_CANDLES).get(datasetId);
      req.onsuccess = () => resolve((req.result as Candle[] | undefined) ?? null);
      req.onerror = () => reject(req.error ?? new Error('IndexedDB read failed'));
    });
    return result;
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

export async function deleteCandlesFromIdb(datasetId: string): Promise<IdbSaveResult> {
  let db: IDBDatabase | null = null;
  try {
    db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db!.transaction(STORE_CANDLES, 'readwrite');
      tx.objectStore(STORE_CANDLES).delete(datasetId);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('IndexedDB delete transaction failed'));
      tx.onabort = () => reject(tx.error ?? new Error('IndexedDB delete transaction aborted'));
    });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: formatIdbError(err) };
  } finally {
    db?.close();
  }
}
