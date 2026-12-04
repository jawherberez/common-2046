/**
 * IndexedDB persistence. Stores only on-device data:
 *   archives  : signed records (versioned, content addressed)
 *   chunks    : verified file bytes [archiveId, index]
 *   acks      : replica acknowledgements observed per peer
 *   pending   : queued operations replayed after reconnection
 *   kv        : settings, mode, last room
 * If IndexedDB is unavailable (private browsing) we degrade to memory and say so.
 */
const DB_NAME = 'common2046';
const DB_VERSION = 1;
const STORES = ['archives', 'chunks', 'acks', 'pending', 'kv'];

const memory = {
  archives: new Map(),
  chunks: new Map(),
  acks: new Map(),
  pending: new Map(),
  kv: new Map(),
  seq: 0
};

let dbPromise = null;

function req(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

export class Store {
  constructor() {
    this.mode = 'idb';
    this.db = null;
  }

  async open() {
    if (this.db) return this;
    if (typeof indexedDB === 'undefined') {
      this.mode = 'memory';
      return this;
    }
    try {
      this.db = await new Promise((resolve, reject) => {
        const request = indexedDB.open(DB_NAME, DB_VERSION);
        request.onupgradeneeded = () => {
          const db = request.result;
          if (!db.objectStoreNames.contains('archives')) db.createObjectStore('archives', { keyPath: 'id' });
          if (!db.objectStoreNames.contains('chunks')) {
            const chunks = db.createObjectStore('chunks', { keyPath: ['archiveId', 'index'] });
            chunks.createIndex('archiveId', 'archiveId');
          }
          if (!db.objectStoreNames.contains('acks')) {
            const acks = db.createObjectStore('acks', { keyPath: ['archiveId', 'peer'] });
            acks.createIndex('archiveId', 'archiveId');
          }
          if (!db.objectStoreNames.contains('pending')) db.createObjectStore('pending', { keyPath: 'id', autoIncrement: true });
          if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv', { keyPath: 'k' });
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
        request.onblocked = () => reject(new Error('indexeddb-blocked'));
      });
      this.mode = 'idb';
    } catch {
      this.mode = 'memory';
      this.db = null;
    }
    return this;
  }

  /* archives */
  async putArchive(record) {
    if (this.mode === 'memory') {
      memory.archives.set(record.id, record);
      return record;
    }
    const tx = this.db.transaction('archives', 'readwrite');
    tx.objectStore('archives').put(record);
    await txDone(tx);
    return record;
  }

  async getArchive(id) {
    if (this.mode === 'memory') return memory.archives.get(id) || null;
    return (await req(this.db.transaction('archives').objectStore('archives').get(id))) || null;
  }

  async listArchives() {
    if (this.mode === 'memory') return [...memory.archives.values()];
    return (await req(this.db.transaction('archives').objectStore('archives').getAll())) || [];
  }

  async deleteArchive(id) {
    if (this.mode === 'memory') {
      memory.archives.delete(id);
      for (const key of [...memory.chunks.keys()]) if (key.startsWith(`${id}:`)) memory.chunks.delete(key);
      return;
    }
    // Collect keys in separate read transactions first: awaiting inside a
    // readwrite transaction can let IndexedDB auto-commit it.
    const chunkKeys = await req(
      this.db.transaction('chunks').objectStore('chunks').index('archiveId').getAllKeys(IDBKeyRange.only(id))
    );
    const ackKeys = await req(
      this.db.transaction('acks').objectStore('acks').index('archiveId').getAllKeys(IDBKeyRange.only(id))
    );
    const tx = this.db.transaction(['archives', 'chunks', 'acks'], 'readwrite');
    tx.objectStore('archives').delete(id);
    for (const key of chunkKeys || []) tx.objectStore('chunks').delete(key);
    for (const key of ackKeys || []) tx.objectStore('acks').delete(key);
    await txDone(tx);
  }

  /* chunks */
  async putChunk(archiveId, index, bytes, hash) {
    const value = { archiveId, index, bytes, hash, at: Date.now() };
    if (this.mode === 'memory') {
      memory.chunks.set(`${archiveId}:${index}`, value);
      return value;
    }
    const tx = this.db.transaction('chunks', 'readwrite');
    tx.objectStore('chunks').put(value);
    await txDone(tx);
    return value;
  }

  async getChunk(archiveId, index) {
    if (this.mode === 'memory') return memory.chunks.get(`${archiveId}:${index}`) || null;
    return (await req(this.db.transaction('chunks').objectStore('chunks').get([archiveId, index]))) || null;
  }

  async chunkIndices(archiveId) {
    if (this.mode === 'memory') {
      return [...memory.chunks.keys()]
        .filter((key) => key.startsWith(`${archiveId}:`))
        .map((key) => Number(key.split(':')[1]))
        .sort((a, b) => a - b);
    }
    const keys = await req(this.db.transaction('chunks').objectStore('chunks').index('archiveId').getAllKeys(IDBKeyRange.only(archiveId)));
    return keys.map((key) => Number(key[1])).sort((a, b) => a - b);
  }

  async deleteChunk(archiveId, index) {
    if (this.mode === 'memory') {
      memory.chunks.delete(`${archiveId}:${index}`);
      return;
    }
    const tx = this.db.transaction('chunks', 'readwrite');
    tx.objectStore('chunks').delete([archiveId, index]);
    await txDone(tx);
  }

  async allChunks(archiveId) {
    if (this.mode === 'memory') {
      return [...memory.chunks.values()].filter((c) => c.archiveId === archiveId).sort((a, b) => a.index - b.index);
    }
    const rows = await req(
      this.db.transaction('chunks').objectStore('chunks').index('archiveId').getAll(IDBKeyRange.only(archiveId))
    );
    return (rows || []).sort((a, b) => a.index - b.index);
  }

  /* acks */
  async setAck(archiveId, peer, ack) {
    const value = { archiveId, peer, ...ack, at: ack.at || Date.now() };
    if (this.mode === 'memory') {
      memory.acks.set(`${archiveId}:${peer}`, value);
      return value;
    }
    const tx = this.db.transaction('acks', 'readwrite');
    tx.objectStore('acks').put(value);
    await txDone(tx);
    return value;
  }

  async listAcks(archiveId) {
    if (this.mode === 'memory') {
      return [...memory.acks.values()].filter((a) => a.archiveId === archiveId);
    }
    return (
      (await req(this.db.transaction('acks').objectStore('acks').index('archiveId').getAll(IDBKeyRange.only(archiveId)))) || []
    );
  }

  async removeAck(archiveId, peer) {
    if (this.mode === 'memory') {
      memory.acks.delete(`${archiveId}:${peer}`);
      return;
    }
    const tx = this.db.transaction('acks', 'readwrite');
    tx.objectStore('acks').delete([archiveId, peer]);
    await txDone(tx);
  }

  /* pending operations (offline first) */
  async queuePending(op) {
    const record = { ...op, queuedAt: Date.now() };
    if (this.mode === 'memory') {
      memory.seq += 1;
      memory.pending.set(memory.seq, { ...record, id: memory.seq });
      return memory.seq;
    }
    const tx = this.db.transaction('pending', 'readwrite');
    const key = await req(tx.objectStore('pending').add(record));
    await txDone(tx);
    return key;
  }

  async listPending() {
    if (this.mode === 'memory') return [...memory.pending.values()];
    return (await req(this.db.transaction('pending').objectStore('pending').getAll())) || [];
  }

  async clearPending(id) {
    if (this.mode === 'memory') {
      memory.pending.delete(id);
      return;
    }
    const tx = this.db.transaction('pending', 'readwrite');
    tx.objectStore('pending').delete(id);
    await txDone(tx);
  }

  /* kv */
  async set(key, value) {
    if (this.mode === 'memory') {
      memory.kv.set(key, value);
      return value;
    }
    const tx = this.db.transaction('kv', 'readwrite');
    tx.objectStore('kv').put({ k: key, v: value });
    await txDone(tx);
    return value;
  }

  async get(key, fallback = null) {
    if (this.mode === 'memory') return memory.kv.has(key) ? memory.kv.get(key) : fallback;
    const row = await req(this.db.transaction('kv').objectStore('kv').get(key));
    return row ? row.v : fallback;
  }

  async usage() {
    const out = { mode: this.mode, archives: 0, chunks: 0, bytes: 0, quota: null, usage: null };
    try {
      const archives = await this.listArchives();
      out.archives = archives.length;
      if (this.mode === 'idb') {
        const count = await req(this.db.transaction('chunks').objectStore('chunks').count());
        out.chunks = count;
      } else {
        out.chunks = memory.chunks.size;
      }
      let total = 0;
      for (const a of archives) total += Number(a.size) || 0;
      out.bytes = total;
      if (navigator.storage?.estimate) {
        const estimate = await navigator.storage.estimate();
        out.quota = estimate.quota ?? null;
        out.usage = estimate.usage ?? null;
      }
    } catch {
      /* storage diagnostics are best effort */
    }
    return out;
  }

  async wipe() {
    if (this.mode === 'memory') {
      for (const key of STORES) if (memory[key] instanceof Map) memory[key].clear();
      return;
    }
    const tx = this.db.transaction(STORES, 'readwrite');
    for (const name of STORES) tx.objectStore(name).clear();
    await txDone(tx);
  }
}

export const store = new Store();
