/**
 * Real IndexedDB binary storage for downloaded offline MP4 videos.
 */

const DB_NAME = 'mullahmax_offline_vault_v1';
const DB_VERSION = 1;
const STORE_NAME = 'videos';

function openOfflineDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof window === 'undefined' || !('indexedDB' in window)) {
      reject(new Error('IndexedDB is unavailable in this browser.'));
      return;
    }
    const req = window.indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Failed to open offline storage database.'));
  });
}

export async function saveOfflineVideoBlob(downloadId: string, blob: Blob): Promise<void> {
  const db = await openOfflineDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).put(blob, downloadId);
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error || new Error('Failed to write offline video to storage.'));
    };
  });
}

export async function getOfflineVideoBlob(downloadId: string): Promise<Blob | null> {
  try {
    const db = await openOfflineDb();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(downloadId);
      req.onsuccess = () => {
        db.close();
        const res = req.result;
        resolve(res instanceof Blob ? res : null);
      };
      req.onerror = () => {
        db.close();
        reject(req.error);
      };
    });
  } catch {
    return null;
  }
}

export async function deleteOfflineVideoBlob(downloadId: string): Promise<void> {
  try {
    const db = await openOfflineDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).delete(downloadId);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        reject(tx.error);
      };
    });
  } catch {}
}

export async function clearAllOfflineVideoBlobs(): Promise<void> {
  try {
    const db = await openOfflineDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).clear();
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        reject(tx.error);
      };
    });
  } catch {}
}

export async function getBrowserStorageEstimate(): Promise<{
  quotaMb: number;
  usageMb: number;
  freeMb: number;
}> {
  try {
    if (typeof navigator !== 'undefined' && navigator.storage?.estimate) {
      const est = await navigator.storage.estimate();
      const quotaMb = est.quota ? Math.round(est.quota / (1024 * 1024)) : 4096;
      const usageMb = est.usage ? Math.round((est.usage / (1024 * 1024)) * 10) / 10 : 0;
      const freeMb = Math.max(0, Math.round((quotaMb - usageMb) * 10) / 10);
      return { quotaMb, usageMb, freeMb };
    }
  } catch {}
  return { quotaMb: 4096, usageMb: 0, freeMb: 4096 };
}
