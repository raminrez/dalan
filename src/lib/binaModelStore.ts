/**
 * Bina 0.4 Microscopy model store for Dalan.
 * Mirrors Barg's ModelStore: files are fetched (self-hosted under /bina to keep the
 * zero-server promise and avoid cross-origin HF traffic), verified against published
 * SHA-256 hashes, and cached in IndexedDB so the download happens once.
 * Model: Reza2kn/Bina-0.4-Microscopy, CC BY-NC 4.0 — non-commercial use, user consents.
 */

export const BINA = {
  name: "Bina 0.4 Microscopy (ONNX)",
  author: "Reza2kn",
  repository: "Reza2kn/Bina-0.4-Microscopy",
  licenseName: "CC BY-NC 4.0",
  licenseUrl: "https://creativecommons.org/licenses/by-nc/4.0/",
  // Digests verified against the Hugging Face repo at integration time.
  files: [
    { path: "vocab.json", size: 20007, sha256: "d4330d46b65dca6f328fa6191bf02240c819ad83d9216bd9c78c13de895048dc" },
    { path: "vocab_bidi.json", size: 32861, sha256: "a19b9213e7f2831a865182b6c18c9b44522882dc5ad9ba29ba4989c92b6ce8bb" },
    { path: "det_main.onnx", size: 2850005, sha256: "7e7c165543674861b21d38fe69705ad4ca651cdc068cf28ca1fbf8a93cade48b" },
    { path: "det_print.onnx", size: 2849985, sha256: "1dc6aea3a33db941c0cb991d9820dc81cdbd3e8807aa9ef5a4b9b60d207bd8ff" },
    { path: "reader.int8.onnx", size: 8912732, sha256: "6f63a4f371541961c46afe32a7887ff73d173458187eca2971bfd80a06c308e2" },
  ],
} as const;

export const BINA_TOTAL_BYTES = BINA.files.reduce((s, f) => s + f.size, 0);

const DB_NAME = "dalan-bina-models";
const STORE = "files";

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function getCached(path: string): Promise<ArrayBuffer | null> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const req = db.transaction(STORE).objectStore(STORE).get(path);
    req.onsuccess = () => resolve(req.result ?? null);
    req.onerror = () => reject(req.error);
  });
}

async function putCached(path: string, buffer: ArrayBuffer): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const req = db.transaction(STORE, "readwrite").objectStore(STORE).put(buffer, path);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

export async function purgeBinaCache(): Promise<void> {
  await new Promise<void>((resolve) => {
    const req = indexedDB.deleteDatabase(DB_NAME);
    req.onsuccess = req.onerror = req.onblocked = () => resolve();
  });
}

async function sha256Hex(buffer: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", buffer);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** True when every model file is present in IndexedDB and matches its checksum. */
export async function binaReady(): Promise<boolean> {
  try {
    for (const f of BINA.files) {
      const cached = await getCached(f.path);
      if (!cached || (await sha256Hex(cached)) !== f.sha256) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export interface DownloadProgress {
  percent: number;
}

/**
 * Loads every model file, from IndexedDB when valid, otherwise from /bina with
 * checksum verification. `onProgress` reports 0..100 across the whole set.
 */
export async function loadBinaModels(
  onProgress?: (p: DownloadProgress) => void
): Promise<Map<string, ArrayBuffer>> {
  const out = new Map<string, ArrayBuffer>();
  let done = 0;
  for (const f of BINA.files) {
    const cached = await getCached(f.path).catch(() => null);
    if (cached && (await sha256Hex(cached)) === f.sha256) {
      out.set(f.path, cached);
    } else {
      const res = await fetch(`${self.location.origin}/bina/${f.path}`);
      if (!res.ok) throw new Error(`Failed to download ${f.path} (HTTP ${res.status})`);
      const buffer = await res.arrayBuffer();
      if ((await sha256Hex(buffer)) !== f.sha256) {
        throw new Error(`${f.path} did not match its published checksum.`);
      }
      await putCached(f.path, buffer).catch(() => {
        /* cache failure is non-fatal */
      });
      out.set(f.path, buffer);
    }
    done += f.size;
    onProgress?.({ percent: Math.round((done / BINA_TOTAL_BYTES) * 100) });
  }
  return out;
}
