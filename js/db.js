/**
 * Trading Playbook - IndexedDB v2 Storage Layer (Hardened for Long-Term Stability)
 *
 * Stores:
 * - meta       : lightweight playbook metadata + tiny preview thumbnails (fast list/filter)
 * - images     : full-resolution chart images (loaded on demand in detail/editor views)
 * - outbox     : offline-safe queue of pending cloud mutations w/ exponential backoff
 * - tombstones : IDs deleted locally/remotely (auto-pruned after 180 days)
 * - settings   : local-only preferences (auth token, sort mode, custom pairs, last backup)
 * - playbooks  : legacy v1 store kept intact strictly as a read-only safety backup
 */

import {
  FRAME_KEYS,
  FRAME_ROLES,
  PRESETS,
  SCHEMA_VERSION,
  estimateDataUrlBytes,
  generateId,
  isQuotaError,
  isSafeImageSrc,
  normalizePlaybook
} from './ui/dom.js';

const DB_NAME = 'TradingPlaybookDB';
const DB_VERSION = 2;

const STORE_LEGACY = 'playbooks';
const STORE_META = 'meta';
const STORE_IMAGES = 'images';
const STORE_OUTBOX = 'outbox';
const STORE_TOMBSTONES = 'tombstones';
const STORE_SETTINGS = 'settings';

export const CLEAR_ALL_OUTBOX_ID = '__CLEAR_ALL__';
export const MAX_OUTBOX_RETRIES = 5;
const RETRY_DELAYS_MS = [10000, 30000, 120000, 600000, 1800000];
const DEFAULT_TOMBSTONE_MAX_AGE_MS = 180 * 24 * 60 * 60 * 1000;

function reqToPromise(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => {
      const err = tx.error || new Error('IndexedDB transaction error');
      if (isQuotaError(err)) {
        const qErr = new Error('Bộ nhớ trình duyệt đã đầy. Hãy xuất sao lưu JSON và nén/xóa bớt ảnh cũ.');
        qErr.name = 'QuotaExceededError';
        qErr.cause = err;
        reject(qErr);
      } else {
        reject(err);
      }
    };
    tx.onabort = () => {
      const err = tx.error || new Error('IndexedDB transaction aborted');
      if (isQuotaError(err)) {
        const qErr = new Error('Bộ nhớ trình duyệt đã đầy. Hãy xuất sao lưu JSON và nén/xóa bớt ảnh cũ.');
        qErr.name = 'QuotaExceededError';
        qErr.cause = err;
        reject(qErr);
      } else {
        reject(err);
      }
    };
  });
}

export function extractMetaFromFull(full, existingMeta = null) {
  const frames = {};
  for (let i = 0; i < FRAME_KEYS.length; i++) {
    const key = FRAME_KEYS[i];
    const src = full.frames?.[key] || {};
    const prev = existingMeta?.frames?.[key] || {};
    const img = typeof src.image === 'string' && isSafeImageSrc(src.image) ? src.image : '';
    const hasImg = Boolean(img || src.hasImage);
    const thumb = (typeof src.thumb === 'string' && isSafeImageSrc(src.thumb))
      ? src.thumb
      : (hasImg && prev.thumb ? prev.thumb : '');
    const sizeBytes = Number(src.sizeBytes) || (img ? estimateDataUrlBytes(img) : (hasImg ? (prev.sizeBytes || 0) : 0));

    frames[key] = {
      role: src.role || FRAME_ROLES[key],
      timeframe: src.timeframe || PRESETS.swing.tfs[i],
      note: typeof src.note === 'string' ? src.note : '',
      hasImage: hasImg,
      sizeBytes,
      thumb
    };
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    id: full.id,
    title: full.title || '',
    pair: full.pair || 'XAU',
    position: full.position === 'SELL' ? 'SELL' : 'BUY',
    outcome: full.outcome || 'Quan sát',
    rr: full.rr || '',
    tags: Array.isArray(full.tags) ? full.tags : [],
    createdAt: Number(full.createdAt) || Date.now(),
    updatedAt: Number(full.updatedAt) || Date.now(),
    syncedAt: Number(full.syncedAt) || Number(existingMeta?.syncedAt) || 0,
    imagesStale: Boolean(full.imagesStale),
    frames
  };
}

export function extractImagesFromFull(full) {
  const frames = {};
  for (const key of FRAME_KEYS) {
    const img = full.frames?.[key]?.image;
    frames[key] = typeof img === 'string' && isSafeImageSrc(img) ? img : '';
  }
  return {
    id: full.id,
    frames,
    updatedAt: Number(full.updatedAt) || Date.now()
  };
}

export function combineMetaAndImages(meta, imageRecord) {
  if (!meta) return null;
  const imgFrames = imageRecord?.frames || {};
  const frames = {};
  for (let i = 0; i < FRAME_KEYS.length; i++) {
    const key = FRAME_KEYS[i];
    const m = meta.frames?.[key] || {};
    const image = imgFrames[key] || '';
    frames[key] = {
      role: m.role || FRAME_ROLES[key],
      timeframe: m.timeframe || PRESETS.swing.tfs[i],
      note: m.note || '',
      hasImage: Boolean(image || m.hasImage),
      sizeBytes: m.sizeBytes || (image ? estimateDataUrlBytes(image) : 0),
      thumb: m.thumb || '',
      image
    };
  }
  return {
    schemaVersion: meta.schemaVersion || SCHEMA_VERSION,
    id: meta.id,
    title: meta.title || '',
    pair: meta.pair || 'XAU',
    position: meta.position || 'BUY',
    outcome: meta.outcome || 'Quan sát',
    rr: meta.rr || '',
    tags: Array.isArray(meta.tags) ? meta.tags : [],
    createdAt: Number(meta.createdAt) || 0,
    updatedAt: Number(meta.updatedAt) || 0,
    syncedAt: Number(meta.syncedAt) || 0,
    imagesStale: Boolean(meta.imagesStale),
    frames
  };
}

class PlaybookDB {
  constructor() {
    this.db = null;
    this.openPromise = null;
    this.migrationDone = false;
    this.onVersionChange = null;
  }

  async open() {
    if (this.db) return this.db;
    if (this.openPromise) return this.openPromise;

    this.openPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);

      request.onupgradeneeded = (event) => {
        const db = event.target.result;
        if (!db.objectStoreNames.contains(STORE_LEGACY)) {
          const legacy = db.createObjectStore(STORE_LEGACY, { keyPath: 'id' });
          legacy.createIndex('pair', 'pair', { unique: false });
          legacy.createIndex('position', 'position', { unique: false });
          legacy.createIndex('outcome', 'outcome', { unique: false });
          legacy.createIndex('updatedAt', 'updatedAt', { unique: false });
        }
        if (!db.objectStoreNames.contains(STORE_META)) {
          const meta = db.createObjectStore(STORE_META, { keyPath: 'id' });
          meta.createIndex('pair', 'pair', { unique: false });
          meta.createIndex('position', 'position', { unique: false });
          meta.createIndex('outcome', 'outcome', { unique: false });
          meta.createIndex('updatedAt', 'updatedAt', { unique: false });
        }
        if (!db.objectStoreNames.contains(STORE_IMAGES)) {
          db.createObjectStore(STORE_IMAGES, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(STORE_OUTBOX)) {
          db.createObjectStore(STORE_OUTBOX, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(STORE_TOMBSTONES)) {
          db.createObjectStore(STORE_TOMBSTONES, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(STORE_SETTINGS)) {
          db.createObjectStore(STORE_SETTINGS, { keyPath: 'key' });
        }
      };

      request.onblocked = () => {
        console.warn('IndexedDB upgrade bị chặn bởi tab khác.');
        if (this.onVersionChange) this.onVersionChange('blocked');
      };

      request.onsuccess = (event) => {
        const db = event.target.result;
        db.onversionchange = () => {
          db.close();
          this.db = null;
          this.openPromise = null;
          if (this.onVersionChange) this.onVersionChange('reload');
        };
        db.onclose = () => {
          this.db = null;
          this.openPromise = null;
        };
        this.db = db;
        resolve(db);
      };

      request.onerror = () => {
        this.openPromise = null;
        console.error('IndexedDB open error:', request.error);
        reject(request.error);
      };
    });

    const db = await this.openPromise;
    if (!this.migrationDone) {
      this.migrationDone = true;
      await this.migrateLegacyV1IfNeeded();
    }
    return db;
  }

  async migrateLegacyV1IfNeeded() {
    const db = this.db;
    if (!db || !db.objectStoreNames.contains(STORE_LEGACY)) return 0;

    const alreadyMigrated = await this.getSetting('migrated_v1_to_v2', false);
    if (alreadyMigrated) return 0;

    const legacyTx = db.transaction([STORE_LEGACY, STORE_META], 'readonly');
    const legacyItems = await reqToPromise(legacyTx.objectStore(STORE_LEGACY).getAll());
    const existingMetaCount = await reqToPromise(legacyTx.objectStore(STORE_META).count());
    await txDone(legacyTx);

    let migratedCount = 0;
    if (legacyItems.length > 0 && existingMetaCount === 0) {
      const tx = db.transaction([STORE_META, STORE_IMAGES, STORE_SETTINGS], 'readwrite');
      const metaStore = tx.objectStore(STORE_META);
      const imgStore = tx.objectStore(STORE_IMAGES);

      for (const raw of legacyItems) {
        const normalized = normalizePlaybook(raw);
        if (!normalized) continue;
        normalized.syncedAt = 0;
        metaStore.put(extractMetaFromFull(normalized));
        imgStore.put(extractImagesFromFull(normalized));
        migratedCount++;
      }

      tx.objectStore(STORE_SETTINGS).put({
        key: 'migrated_v1_to_v2',
        value: true,
        migratedAt: Date.now(),
        count: migratedCount
      });
      await txDone(tx);
    } else {
      await this.setSetting('migrated_v1_to_v2', true);
    }

    return migratedCount;
  }

  async requestPersistentStorage() {
    if (!navigator.storage || typeof navigator.storage.persist !== 'function') {
      return { supported: false, persisted: false };
    }
    try {
      const already = typeof navigator.storage.persisted === 'function'
        ? await navigator.storage.persisted()
        : false;
      if (already) return { supported: true, persisted: true };
      const granted = await navigator.storage.persist();
      return { supported: true, persisted: Boolean(granted) };
    } catch (err) {
      console.debug('Storage persist check skipped:', err?.message || err);
      return { supported: true, persisted: false };
    }
  }

  async getPersistStatus() {
    if (!navigator.storage || typeof navigator.storage.persisted !== 'function') return false;
    try {
      return Boolean(await navigator.storage.persisted());
    } catch (err) {
      console.debug('persisted() error:', err?.message || err);
      return false;
    }
  }

  // ---------------------------------------------------------------------------
  // SETTINGS
  // ---------------------------------------------------------------------------
  async getSetting(key, fallback = null) {
    const db = await this.open();
    const tx = db.transaction([STORE_SETTINGS], 'readonly');
    const rec = await reqToPromise(tx.objectStore(STORE_SETTINGS).get(key));
    return rec ? rec.value : fallback;
  }

  async setSetting(key, value) {
    const db = await this.open();
    const tx = db.transaction([STORE_SETTINGS], 'readwrite');
    tx.objectStore(STORE_SETTINGS).put({ key, value, updatedAt: Date.now() });
    await txDone(tx);
    return value;
  }

  // ---------------------------------------------------------------------------
  // READS
  // ---------------------------------------------------------------------------
  async getAllMeta() {
    const db = await this.open();
    const tx = db.transaction([STORE_META], 'readonly');
    const list = (await reqToPromise(tx.objectStore(STORE_META).getAll())) || [];
    list.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    return list;
  }

  async getMetaById(id) {
    if (!id) return null;
    const db = await this.open();
    const tx = db.transaction([STORE_META], 'readonly');
    return (await reqToPromise(tx.objectStore(STORE_META).get(id))) || null;
  }

  async getImagesById(id) {
    if (!id) return null;
    const db = await this.open();
    const tx = db.transaction([STORE_IMAGES], 'readonly');
    return (await reqToPromise(tx.objectStore(STORE_IMAGES).get(id))) || null;
  }

  async getFullById(id) {
    if (!id) return null;
    const db = await this.open();
    const tx = db.transaction([STORE_META, STORE_IMAGES], 'readonly');
    const [meta, images] = await Promise.all([
      reqToPromise(tx.objectStore(STORE_META).get(id)),
      reqToPromise(tx.objectStore(STORE_IMAGES).get(id))
    ]);
    await txDone(tx);
    if (!meta) return null;
    return combineMetaAndImages(meta, images);
  }

  async getAllFull() {
    const db = await this.open();
    const tx = db.transaction([STORE_META, STORE_IMAGES], 'readonly');
    const [metas, imgList] = await Promise.all([
      reqToPromise(tx.objectStore(STORE_META).getAll()),
      reqToPromise(tx.objectStore(STORE_IMAGES).getAll())
    ]);
    await txDone(tx);

    const imgMap = new Map();
    for (const img of imgList || []) imgMap.set(img.id, img);
    const list = (metas || []).map((m) => combineMetaAndImages(m, imgMap.get(m.id)));
    list.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    return list;
  }

  // ---------------------------------------------------------------------------
  // WRITES (ATOMIC SINGLE-TRANSACTION)
  // ---------------------------------------------------------------------------
  async saveFull(playbookInput, options = {}) {
    const {
      preserveTimestamp = false,
      fromRemote = false,
      queueSync = true,
      syncedAt = undefined
    } = options;

    const db = await this.open();
    const now = Date.now();
    const isNew = !playbookInput.id;
    const normalized = normalizePlaybook({
      ...playbookInput,
      id: playbookInput.id || generateId(),
      createdAt: playbookInput.createdAt || now,
      updatedAt: preserveTimestamp && playbookInput.updatedAt ? Number(playbookInput.updatedAt) : now
    });
    if (!normalized) throw new Error('Dữ liệu mô hình không hợp lệ');

    const stores = [STORE_META, STORE_IMAGES];
    const shouldQueue = queueSync && !fromRemote;
    if (shouldQueue) stores.push(STORE_OUTBOX, STORE_TOMBSTONES);

    const tx = db.transaction(stores, 'readwrite');
    const metaStore = tx.objectStore(STORE_META);
    const imgStore = tx.objectStore(STORE_IMAGES);

    const existingMeta = isNew ? null : await reqToPromise(metaStore.get(normalized.id));
    if (existingMeta && !playbookInput.createdAt && existingMeta.createdAt) {
      normalized.createdAt = existingMeta.createdAt;
    }

    const meta = extractMetaFromFull(normalized, existingMeta);
    meta.imagesStale = false;
    meta.syncedAt = syncedAt !== undefined ? syncedAt : (fromRemote ? now : (existingMeta?.syncedAt || 0));

    const images = extractImagesFromFull(normalized);
    metaStore.put(meta);
    imgStore.put(images);

    if (shouldQueue) {
      tx.objectStore(STORE_OUTBOX).put({
        id: normalized.id,
        op: 'upsert',
        updatedAt: normalized.updatedAt,
        queuedAt: now,
        retries: 0,
        nextAttemptAt: 0,
        failed: false,
        lastError: ''
      });
      tx.objectStore(STORE_TOMBSTONES).delete(normalized.id);
    }

    await txDone(tx);
    return { full: combineMetaAndImages(meta, images), meta };
  }

  async savePartialUpdate(playbookInput, { protectedFrames = [], changedImageKeys = [] } = {}) {
    const db = await this.open();
    const now = Date.now();
    const id = playbookInput.id;
    if (!id) throw new Error('Thiếu ID mô hình khi cập nhật một phần');

    const protectedSet = new Set(protectedFrames);
    const changedSet = new Set(changedImageKeys);

    const tx = db.transaction([STORE_META, STORE_IMAGES, STORE_OUTBOX, STORE_TOMBSTONES], 'readwrite');
    const metaStore = tx.objectStore(STORE_META);
    const imgStore = tx.objectStore(STORE_IMAGES);
    const outboxStore = tx.objectStore(STORE_OUTBOX);
    const tombStore = tx.objectStore(STORE_TOMBSTONES);

    const existingMeta = await reqToPromise(metaStore.get(id));
    if (!existingMeta) throw new Error('Không tìm thấy mô hình để cập nhật');

    const existingImages = (await reqToPromise(imgStore.get(id))) || {
      id,
      frames: { f1: '', f2: '', f3: '', f4: '' },
      updatedAt: existingMeta.updatedAt || now
    };
    const prevOutbox = await reqToPromise(outboxStore.get(id));

    const nextFramesMeta = {};
    const nextImgFrames = { ...existingImages.frames };

    for (let i = 0; i < FRAME_KEYS.length; i++) {
      const key = FRAME_KEYS[i];
      const src = playbookInput.frames?.[key] || {};
      const prevMeta = existingMeta.frames?.[key] || {};

      if (protectedSet.has(key) && !changedSet.has(key)) {
        nextFramesMeta[key] = {
          role: src.role || prevMeta.role || FRAME_ROLES[key],
          timeframe: src.timeframe || prevMeta.timeframe || PRESETS.swing.tfs[i],
          note: typeof src.note === 'string' ? src.note : '',
          hasImage: Boolean(prevMeta.hasImage),
          sizeBytes: Number(prevMeta.sizeBytes) || 0,
          thumb: prevMeta.thumb || ''
        };
      } else {
        const img = typeof src.image === 'string' && isSafeImageSrc(src.image) ? src.image : '';
        const thumb = typeof src.thumb === 'string' && isSafeImageSrc(src.thumb)
          ? src.thumb
          : (img && prevMeta.thumb ? prevMeta.thumb : '');
        nextImgFrames[key] = img;
        nextFramesMeta[key] = {
          role: src.role || prevMeta.role || FRAME_ROLES[key],
          timeframe: src.timeframe || prevMeta.timeframe || PRESETS.swing.tfs[i],
          note: typeof src.note === 'string' ? src.note : '',
          hasImage: Boolean(img),
          sizeBytes: img ? (Number(src.sizeBytes) || estimateDataUrlBytes(img)) : 0,
          thumb
        };
      }
    }

    const updatedMeta = {
      ...existingMeta,
      schemaVersion: SCHEMA_VERSION,
      title: String(playbookInput.title || '').trim(),
      pair: String(playbookInput.pair || 'XAU').trim().toUpperCase(),
      position: playbookInput.position === 'SELL' ? 'SELL' : 'BUY',
      outcome: ['Thắng', 'Thua', 'Hòa', 'Quan sát'].includes(playbookInput.outcome) ? playbookInput.outcome : 'Quan sát',
      rr: String(playbookInput.rr || '').trim().slice(0, 24),
      tags: Array.isArray(playbookInput.tags) ? playbookInput.tags : [],
      updatedAt: now,
      imagesStale: protectedSet.size > 0,
      frames: nextFramesMeta
    };

    const updatedImages = { id, frames: nextImgFrames, updatedAt: now };
    metaStore.put(updatedMeta);
    imgStore.put(updatedImages);

    const mergedChangedKeys = [
      ...new Set([
        ...(prevOutbox?.op === 'patch' && Array.isArray(prevOutbox.changedImageKeys) ? prevOutbox.changedImageKeys : []),
        ...changedSet
      ])
    ];

    outboxStore.put({
      id,
      op: 'patch',
      updatedAt: now,
      changedImageKeys: mergedChangedKeys,
      queuedAt: now,
      retries: 0,
      nextAttemptAt: 0,
      failed: false,
      lastError: ''
    });
    tombStore.delete(id);

    await txDone(tx);
    return { full: combineMetaAndImages(updatedMeta, updatedImages), meta: updatedMeta };
  }

  async saveMetaFromRemote(remoteMeta) {
    if (!remoteMeta || !remoteMeta.id) return null;
    const db = await this.open();
    const tx = db.transaction([STORE_META], 'readwrite');
    const metaStore = tx.objectStore(STORE_META);
    const existing = await reqToPromise(metaStore.get(remoteMeta.id));

    const remoteUpdated = Number(remoteMeta.updatedAt) || 0;
    const localUpdated = Number(existing?.updatedAt) || 0;
    const imagesChanged = !existing || remoteUpdated > localUpdated;

    const frames = {};
    for (let i = 0; i < FRAME_KEYS.length; i++) {
      const key = FRAME_KEYS[i];
      const rm = remoteMeta.frames?.[key] || {};
      const lm = existing?.frames?.[key] || {};
      const hasImage = Boolean(rm.hasImage || (rm.thumb && isSafeImageSrc(rm.thumb)));
      // Keep existing local thumb if remote meta is text-only and record hasn't changed images
      const thumb = (typeof rm.thumb === 'string' && isSafeImageSrc(rm.thumb))
        ? rm.thumb
        : (hasImage && !imagesChanged ? (lm.thumb || '') : '');
      frames[key] = {
        role: rm.role || FRAME_ROLES[key],
        timeframe: rm.timeframe || PRESETS.swing.tfs[i],
        note: typeof rm.note === 'string' ? rm.note : '',
        hasImage,
        sizeBytes: Number(rm.sizeBytes) || (hasImage ? (lm.sizeBytes || 0) : 0),
        thumb
      };
    }

    const merged = {
      schemaVersion: remoteMeta.schemaVersion || SCHEMA_VERSION,
      id: remoteMeta.id,
      title: remoteMeta.title || existing?.title || '',
      pair: remoteMeta.pair || 'XAU',
      position: remoteMeta.position === 'SELL' ? 'SELL' : 'BUY',
      outcome: remoteMeta.outcome || 'Quan sát',
      rr: typeof remoteMeta.rr === 'string' ? remoteMeta.rr : '',
      tags: Array.isArray(remoteMeta.tags) ? remoteMeta.tags : [],
      createdAt: Number(remoteMeta.createdAt) || existing?.createdAt || Date.now(),
      updatedAt: remoteUpdated || Date.now(),
      syncedAt: Date.now(),
      imagesStale: imagesChanged ? FRAME_KEYS.some((k) => frames[k].hasImage) : Boolean(existing?.imagesStale),
      frames
    };

    metaStore.put(merged);
    await txDone(tx);
    return merged;
  }

  async saveImagesOnly(id, imageFrames, updatedAt, thumbs = null) {
    if (!id) return null;
    const db = await this.open();
    const tx = db.transaction([STORE_META, STORE_IMAGES], 'readwrite');
    const metaStore = tx.objectStore(STORE_META);
    const imgStore = tx.objectStore(STORE_IMAGES);

    const existingMeta = await reqToPromise(metaStore.get(id));
    const safeFrames = {};
    for (const key of FRAME_KEYS) {
      const val = imageFrames?.[key];
      safeFrames[key] = typeof val === 'string' && isSafeImageSrc(val) ? val : '';
    }

    imgStore.put({ id, frames: safeFrames, updatedAt: Number(updatedAt) || existingMeta?.updatedAt || Date.now() });

    if (existingMeta) {
      for (const key of FRAME_KEYS) {
        const img = safeFrames[key];
        existingMeta.frames[key].hasImage = Boolean(img);
        existingMeta.frames[key].sizeBytes = img ? estimateDataUrlBytes(img) : 0;
        if (thumbs && thumbs[key] !== undefined) {
          existingMeta.frames[key].thumb = (typeof thumbs[key] === 'string' && isSafeImageSrc(thumbs[key])) ? thumbs[key] : '';
        }
      }
      existingMeta.imagesStale = false;
      metaStore.put(existingMeta);
    }

    await txDone(tx);
    return existingMeta;
  }

  async updateThumbsOnly(id, thumbs) {
    if (!id || !thumbs) return null;
    const db = await this.open();
    const tx = db.transaction([STORE_META], 'readwrite');
    const metaStore = tx.objectStore(STORE_META);
    const existing = await reqToPromise(metaStore.get(id));
    if (!existing) {
      await txDone(tx);
      return null;
    }

    let changed = false;
    for (const key of FRAME_KEYS) {
      if (typeof thumbs[key] === 'string' && isSafeImageSrc(thumbs[key])) {
        existing.frames[key].thumb = thumbs[key];
        changed = true;
      }
    }
    if (changed) metaStore.put(existing);
    await txDone(tx);
    return existing;
  }

  async markSynced(id, syncedAt = Date.now()) {
    if (!id) return;
    const db = await this.open();
    const tx = db.transaction([STORE_META], 'readwrite');
    const store = tx.objectStore(STORE_META);
    const meta = await reqToPromise(store.get(id));
    if (meta) {
      meta.syncedAt = syncedAt;
      store.put(meta);
    }
    await txDone(tx);
  }

  async deletePlaybook(id, options = {}) {
    const { fromRemote = false, queueSync = true, deletedAt = Date.now() } = options;
    if (!id) return false;
    const db = await this.open();
    const stores = [STORE_META, STORE_IMAGES, STORE_TOMBSTONES];
    if (queueSync && !fromRemote) stores.push(STORE_OUTBOX);

    const tx = db.transaction(stores, 'readwrite');
    tx.objectStore(STORE_META).delete(id);
    tx.objectStore(STORE_IMAGES).delete(id);
    tx.objectStore(STORE_TOMBSTONES).put({ id, deletedAt });

    if (queueSync && !fromRemote) {
      tx.objectStore(STORE_OUTBOX).put({
        id,
        op: 'delete',
        updatedAt: deletedAt,
        queuedAt: Date.now(),
        retries: 0,
        nextAttemptAt: 0,
        failed: false,
        lastError: ''
      });
    }

    await txDone(tx);
    return true;
  }

  async clearAll(options = {}) {
    const { fromRemote = false, queueSync = true } = options;
    const db = await this.open();
    const now = Date.now();
    const tx = db.transaction([STORE_META, STORE_IMAGES, STORE_TOMBSTONES, STORE_OUTBOX], 'readwrite');
    tx.objectStore(STORE_META).clear();
    tx.objectStore(STORE_IMAGES).clear();
    tx.objectStore(STORE_TOMBSTONES).clear();
    tx.objectStore(STORE_OUTBOX).clear();

    if (queueSync && !fromRemote) {
      tx.objectStore(STORE_OUTBOX).put({
        id: CLEAR_ALL_OUTBOX_ID,
        op: 'clear',
        updatedAt: now,
        queuedAt: now,
        retries: 0,
        nextAttemptAt: 0,
        failed: false,
        lastError: ''
      });
    }

    await txDone(tx);
    return true;
  }

  // ---------------------------------------------------------------------------
  // OUTBOX (WITH EXPONENTIAL BACKOFF) & TOMBSTONES (AUTO-PRUNE)
  // ---------------------------------------------------------------------------
  async getOutbox() {
    const db = await this.open();
    const tx = db.transaction([STORE_OUTBOX], 'readonly');
    return (await reqToPromise(tx.objectStore(STORE_OUTBOX).getAll())) || [];
  }

  async getOutboxItem(id) {
    if (!id) return null;
    const db = await this.open();
    const tx = db.transaction([STORE_OUTBOX], 'readonly');
    return (await reqToPromise(tx.objectStore(STORE_OUTBOX).get(id))) || null;
  }

  async removeOutboxItemIfMatch(id, expectedOp, expectedUpdatedAt) {
    const db = await this.open();
    const tx = db.transaction([STORE_OUTBOX], 'readwrite');
    const store = tx.objectStore(STORE_OUTBOX);
    const cur = await reqToPromise(store.get(id));
    if (cur && cur.op === expectedOp && Number(cur.updatedAt) === Number(expectedUpdatedAt)) {
      store.delete(id);
    }
    await txDone(tx);
  }

  async removeOutboxItem(id) {
    const db = await this.open();
    const tx = db.transaction([STORE_OUTBOX], 'readwrite');
    tx.objectStore(STORE_OUTBOX).delete(id);
    await txDone(tx);
  }

  async bumpOutboxRetry(id, errorMessage = '', nonRetryable = false) {
    const db = await this.open();
    const tx = db.transaction([STORE_OUTBOX], 'readwrite');
    const store = tx.objectStore(STORE_OUTBOX);
    const rec = await reqToPromise(store.get(id));
    if (rec) {
      const retries = nonRetryable ? MAX_OUTBOX_RETRIES : (rec.retries || 0) + 1;
      const delay = RETRY_DELAYS_MS[Math.min(retries - 1, RETRY_DELAYS_MS.length - 1)];
      rec.retries = retries;
      rec.failed = nonRetryable || retries >= MAX_OUTBOX_RETRIES;
      rec.lastAttemptAt = Date.now();
      rec.nextAttemptAt = rec.failed ? 0 : (Date.now() + delay);
      rec.lastError = String(errorMessage || '').slice(0, 180);
      store.put(rec);
    }
    await txDone(tx);
  }

  async resetOutboxRetries() {
    const db = await this.open();
    const tx = db.transaction([STORE_OUTBOX], 'readwrite');
    const store = tx.objectStore(STORE_OUTBOX);
    const list = (await reqToPromise(store.getAll())) || [];
    for (const rec of list) {
      rec.retries = 0;
      rec.failed = false;
      rec.nextAttemptAt = 0;
      rec.lastError = '';
      store.put(rec);
    }
    await txDone(tx);
    return list.length;
  }

  async getTombstonesMap() {
    const db = await this.open();
    const tx = db.transaction([STORE_TOMBSTONES], 'readonly');
    const list = (await reqToPromise(tx.objectStore(STORE_TOMBSTONES).getAll())) || [];
    const map = new Map();
    for (const t of list) map.set(t.id, t.deletedAt || 0);
    return map;
  }

  async removeTombstone(id) {
    const db = await this.open();
    const tx = db.transaction([STORE_TOMBSTONES], 'readwrite');
    tx.objectStore(STORE_TOMBSTONES).delete(id);
    await txDone(tx);
  }

  async pruneTombstones(maxAgeMs = DEFAULT_TOMBSTONE_MAX_AGE_MS) {
    const db = await this.open();
    const cutoff = Date.now() - maxAgeMs;
    const tx = db.transaction([STORE_TOMBSTONES], 'readwrite');
    const store = tx.objectStore(STORE_TOMBSTONES);
    const list = (await reqToPromise(store.getAll())) || [];
    let removed = 0;
    for (const t of list) {
      if ((Number(t.deletedAt) || 0) < cutoff) {
        store.delete(t.id);
        removed++;
      }
    }
    await txDone(tx);
    return removed;
  }

  // ---------------------------------------------------------------------------
  // EXPORT / CHUNKED IMPORT & STATS
  // ---------------------------------------------------------------------------
  async exportAll() {
    const playbooks = await this.getAllFull();
    return {
      app: 'TradingPlaybook',
      schemaVersion: SCHEMA_VERSION,
      version: '2.1',
      exportedAt: new Date().toISOString(),
      total: playbooks.length,
      data: playbooks
    };
  }

  /**
   * Chunked import (12 items/tx) prevents OOM crashes on mobile Safari with large backups,
   * and preserves newer local records by default (`preferNewer = true`).
   */
  async importAll(jsonData, { overwrite = false, preferNewer = true, onProgress = null } = {}) {
    if (!jsonData || !Array.isArray(jsonData.data)) {
      throw new Error('Định dạng file sao lưu không hợp lệ');
    }

    const db = await this.open();
    const now = Date.now();
    const CHUNK_SIZE = 12;

    if (overwrite) {
      const clearTx = db.transaction([STORE_META, STORE_IMAGES, STORE_OUTBOX, STORE_TOMBSTONES], 'readwrite');
      clearTx.objectStore(STORE_META).clear();
      clearTx.objectStore(STORE_IMAGES).clear();
      clearTx.objectStore(STORE_OUTBOX).clear();
      clearTx.objectStore(STORE_TOMBSTONES).clear();
      await txDone(clearTx);
    }

    let count = 0;
    let skipped = 0;
    let keptNewer = 0;
    const importedIds = [];
    const total = jsonData.data.length;

    for (let start = 0; start < total; start += CHUNK_SIZE) {
      const slice = jsonData.data.slice(start, start + CHUNK_SIZE);
      const tx = db.transaction([STORE_META, STORE_IMAGES, STORE_OUTBOX, STORE_TOMBSTONES], 'readwrite');
      const metaStore = tx.objectStore(STORE_META);
      const imgStore = tx.objectStore(STORE_IMAGES);
      const outboxStore = tx.objectStore(STORE_OUTBOX);
      const tombStore = tx.objectStore(STORE_TOMBSTONES);

      for (const raw of slice) {
        if (!raw || typeof raw !== 'object' || !String(raw.title || '').trim()) {
          skipped++;
          continue;
        }
        const normalized = normalizePlaybook(raw);
        if (!normalized) {
          skipped++;
          continue;
        }

        if (!overwrite && preferNewer) {
          const existing = await reqToPromise(metaStore.get(normalized.id));
          if (existing && (Number(existing.updatedAt) || 0) > (Number(normalized.updatedAt) || 0)) {
            keptNewer++;
            continue;
          }
        }

        const meta = extractMetaFromFull(normalized);
        meta.imagesStale = false;
        meta.syncedAt = 0;
        metaStore.put(meta);
        imgStore.put(extractImagesFromFull(normalized));
        tombStore.delete(normalized.id);
        outboxStore.put({
          id: normalized.id,
          op: 'upsert',
          updatedAt: normalized.updatedAt,
          queuedAt: now,
          retries: 0,
          nextAttemptAt: 0,
          failed: false,
          lastError: ''
        });
        importedIds.push(normalized.id);
        count++;
      }

      await txDone(tx);
      if (onProgress) onProgress(Math.min(start + slice.length, total), total);
    }

    return { count, skipped, keptNewer, importedIds };
  }

  async getStorageStats() {
    const db = await this.open();
    const stores = [STORE_META, STORE_OUTBOX];
    const hasLegacy = db.objectStoreNames.contains(STORE_LEGACY);
    if (hasLegacy) stores.push(STORE_LEGACY);

    const tx = db.transaction(stores, 'readonly');
    const metas = (await reqToPromise(tx.objectStore(STORE_META).getAll())) || [];
    const outboxList = (await reqToPromise(tx.objectStore(STORE_OUTBOX).getAll())) || [];
    const legacyCount = hasLegacy ? await reqToPromise(tx.objectStore(STORE_LEGACY).count()) : 0;
    await txDone(tx);

    let totalImageBytes = 0;
    let totalImageCount = 0;
    let largeImageCount = 0;
    for (const m of metas) {
      for (const key of FRAME_KEYS) {
        const f = m.frames?.[key];
        if (f?.hasImage) {
          totalImageCount++;
          const sz = Number(f.sizeBytes) || 0;
          totalImageBytes += sz;
          if (sz > 350 * 1024) largeImageCount++;
        }
      }
    }

    let quotaUsed = 0;
    let quotaTotal = 0;
    if (navigator.storage && typeof navigator.storage.estimate === 'function') {
      try {
        const est = await navigator.storage.estimate();
        quotaUsed = est.usage || 0;
        quotaTotal = est.quota || 0;
      } catch (err) {
        console.debug('Storage estimate unavailable:', err?.message || err);
      }
    }

    const persisted = await this.getPersistStatus();
    const lastBackupAt = Number(await this.getSetting('last_backup_at', 0)) || 0;
    const failedOutboxCount = outboxList.filter((o) => o.failed).length;

    return {
      playbookCount: metas.length,
      totalImageCount,
      totalImageBytes,
      largeImageCount,
      outboxCount: outboxList.length,
      failedOutboxCount,
      legacyCount,
      quotaUsed,
      quotaTotal,
      persisted,
      lastBackupAt
    };
  }

  async clearLegacyBackupStore() {
    const db = await this.open();
    if (!db.objectStoreNames.contains(STORE_LEGACY)) return 0;
    const tx = db.transaction([STORE_LEGACY], 'readwrite');
    const count = await reqToPromise(tx.objectStore(STORE_LEGACY).count());
    tx.objectStore(STORE_LEGACY).clear();
    await txDone(tx);
    return count;
  }
}

export const playbookDB = new PlaybookDB();
