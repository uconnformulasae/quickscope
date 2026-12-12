/**
 * Keeps a handle to the picked video file across page reloads.
 *
 * A browser cannot reopen a file by path. Chromium can instead keep a
 * FileSystemFileHandle in IndexedDB: the handle points at the file where it
 * already is, so nothing is copied and reconnecting is as fast as attaching.
 * Browsers without the API keep the old behaviour (pick the file again).
 */

const DB_NAME = 'quickscope-video-handles';
const STORE = 'handles';

export type ReadPermission = 'granted' | 'denied' | 'prompt';

/** The parts of FileSystemFileHandle used here. Not in every TS DOM lib yet. */
export interface VideoFileHandle {
  kind: 'file';
  name: string;
  getFile(): Promise<File>;
  queryPermission?(descriptor: { mode: 'read' }): Promise<ReadPermission>;
  requestPermission?(descriptor: { mode: 'read' }): Promise<ReadPermission>;
}

interface PickerWindow {
  showOpenFilePicker?: (options: {
    multiple?: boolean;
    excludeAcceptAllOption?: boolean;
    types?: { description: string; accept: Record<string, string[]> }[];
  }) => Promise<VideoFileHandle[]>;
}

interface HandleItem {
  getAsFileSystemHandle?: () => Promise<{ kind: string } | null>;
}

export const VIDEO_PICKER_TYPES = [{
  description: 'Video',
  accept: { 'video/*': ['.mp4', '.m4v', '.mov', '.webm', '.mkv'] },
}];

/**
 * Only for a plain browser. Electron gives the real path of a picked file,
 * which the backend streams with no permission prompt, so it uses that.
 */
export function canKeepVideoHandles(): boolean {
  if (typeof window === 'undefined') return false;
  if (typeof window.quickscope?.getPathForFile === 'function') return false;
  return typeof (window as PickerWindow).showOpenFilePicker === 'function'
    && typeof indexedDB !== 'undefined';
}

/** Open the system picker and return the file with a handle that survives reload. */
export async function pickVideoWithHandle(): Promise<{ file: File; handle: VideoFileHandle } | null> {
  const picker = (window as PickerWindow).showOpenFilePicker;
  if (!picker) return null;
  try {
    const [handle] = await picker({ multiple: false, types: VIDEO_PICKER_TYPES });
    if (!handle) return null;
    return { file: await handle.getFile(), handle };
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') return null;
    throw err;
  }
}

/**
 * Start reading the handle for a dropped file. Must be called during the drop
 * event: the browser empties the item list once the handler returns.
 */
export function handleFromDropItem(item: DataTransferItem): Promise<VideoFileHandle | null> {
  const getHandle = (item as unknown as HandleItem).getAsFileSystemHandle;
  if (typeof getHandle !== 'function') return Promise.resolve(null);
  return getHandle.call(item)
    .then((handle) => (handle && handle.kind === 'file' ? handle as unknown as VideoFileHandle : null))
    .catch((err) => {
      console.error('Could not keep the dropped video handle:', err);
      return null;
    });
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE)) request.result.createObjectStore(STORE);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Could not open video handle store'));
  });
}

async function withStore<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const db = await openDb();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const request = run(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(request.result);
      tx.onerror = () => reject(tx.error ?? new Error('Video handle store failed'));
      tx.onabort = () => reject(tx.error ?? new Error('Video handle store aborted'));
    });
  } finally {
    db.close();
  }
}

export async function saveVideoHandle(sessionId: string, handle: VideoFileHandle): Promise<void> {
  await withStore('readwrite', (store) => store.put(handle, sessionId));
}

export async function loadVideoHandle(sessionId: string): Promise<VideoFileHandle | null> {
  const handle = await withStore<unknown>('readonly', (store) => store.get(sessionId));
  return handle ? handle as VideoFileHandle : null;
}

export async function deleteVideoHandle(sessionId: string): Promise<void> {
  await withStore('readwrite', (store) => store.delete(sessionId));
}

/** Read access without asking. Browsers that grant on every visit return 'granted'. */
export async function readPermission(handle: VideoFileHandle): Promise<ReadPermission> {
  if (!handle.queryPermission) return 'granted';
  return handle.queryPermission({ mode: 'read' });
}

/** Ask for read access. Needs a click: browsers refuse this outside a user gesture. */
export async function requestReadPermission(handle: VideoFileHandle): Promise<ReadPermission> {
  if (!handle.requestPermission) return 'granted';
  return handle.requestPermission({ mode: 'read' });
}
