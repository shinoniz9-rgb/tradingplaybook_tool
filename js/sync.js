/**
 * Trading Playbook - Delta Cloud Sync Engine (Firebase RTDB)
 * v2.1 upgrades:
 * - Split Firebase REST client into `firebaseClient.js` (timeout + payload guards)
 * - Separated `tradingplaybook/meta` (text-only ~300B/item) & `tradingplaybook/thumbs` (lazy previews)
 * - Full backward compatibility with existing `tradingplaybook/playbooks` & embedded meta thumbs
 * - SSE events serialized through `_serialQueue` (zero race with syncAll/mutations)
 * - `resetAt` written BEFORE deleting meta/playbooks during Clear-All
 * - Outbox retry cap + exponential backoff + read-only share mode write-blocking
 * - Auto-prune tombstones older than 180 days
 */

import { CLEAR_ALL_OUTBOX_ID, MAX_OUTBOX_RETRIES, extractMetaFromFull, playbookDB } from './db.js';
import { DEFAULT_FIREBASE_URL, FirebaseClient } from './firebaseClient.js';
import { generateThumbnail } from './image.js';
import { state } from './state.js';
import { FRAME_KEYS, isSafeImageSrc, normalizePlaybook, sanitizeId } from './ui/dom.js';

const PATH_PLAYBOOKS = 'tradingplaybook/playbooks';
const PATH_META = 'tradingplaybook/meta';
const PATH_THUMBS = 'tradingplaybook/thumbs';
const PATH_TOMBSTONES = 'tradingplaybook/tombstones';
const PATH_RESET_AT = 'tradingplaybook/resetAt';

const TOMBSTONE_MAX_AGE_MS = 180 * 24 * 60 * 60 * 1000;

function extractTextOnlyMeta(meta) {
  const frames = {};
  for (const key of FRAME_KEYS) {
    const f = meta.frames?.[key] || {};
    frames[key] = {
      role: f.role,
      timeframe: f.timeframe,
      note: f.note || '',
      hasImage: Boolean(f.hasImage),
      sizeBytes: Number(f.sizeBytes) || 0
    };
  }
  return {
    schemaVersion: meta.schemaVersion || 2,
    id: meta.id,
    title: meta.title || '',
    pair: meta.pair || 'XAU',
    position: meta.position === 'SELL' ? 'SELL' : 'BUY',
    outcome: meta.outcome || 'Quan sát',
    rr: meta.rr || '',
    tags: Array.isArray(meta.tags) ? meta.tags : [],
    createdAt: Number(meta.createdAt) || Date.now(),
    updatedAt: Number(meta.updatedAt) || Date.now(),
    frames
  };
}

function extractThumbsPayload(meta) {
  const out = {};
  let hasAny = false;
  for (const key of FRAME_KEYS) {
    const t = meta.frames?.[key]?.thumb;
    if (typeof t === 'string' && isSafeImageSrc(t) && t.length < 90000) {
      out[key] = t;
      hasAny = true;
    } else {
      out[key] = '';
    }
  }
  return { out, hasAny };
}

class CloudSyncEngine {
  constructor() {
    this.client = new FirebaseClient(DEFAULT_FIREBASE_URL, '');
    this.activeSse = null;
    this.ignoreInitialSseRoot = false;
    this.syncPromise = null;
    this._serialQueue = Promise.resolve();
    this.metaSupported = true;
    this.thumbsSupported = true;
    this.tombstonesSupported = true;
    this.resetAtSupported = true;
    this.status = 'idle';
    this.onDataChange = null;
    this.onStatusChange = null;
    this.inFlightImageLoads = new Map();
    this.inFlightThumbLoads = new Set();
    this.lifecycleBound = false;
    this.lastSyncAt = 0;
  }

  enqueueTask(fn) {
    const run = this._serialQueue.then(() => fn(), () => fn());
    this._serialQueue = run.catch(() => {});
    return run;
  }

  updateStatus(status, label = '') {
    this.status = status;
    if (this.onStatusChange) this.onStatusChange({ status, label });
  }

  async loadConfig() {
    const savedUrl = await playbookDB.getSetting('firebase_url_override', '');
    const savedToken = await playbookDB.getSetting('firebase_auth_token', '');
    const savedLastSync = await playbookDB.getSetting('last_sync_at', 0);
    this.client.configure({ baseUrl: savedUrl, authToken: savedToken });
    this.lastSyncAt = Number(savedLastSync) || 0;
  }

  async saveConfig({ urlOverride = '', authToken = '' }) {
    if (state.readOnly) {
      throw new Error('Đang ở chế độ Chỉ xem — không thể thay đổi cấu hình Cloud.');
    }
    const cleanUrl = String(urlOverride || '').trim().replace(/\/+$/, '');
    if (cleanUrl && !/^https:\/\//i.test(cleanUrl)) {
      throw new Error('URL Firebase phải bắt đầu bằng https://');
    }
    await playbookDB.setSetting('firebase_url_override', cleanUrl);
    await playbookDB.setSetting('firebase_auth_token', String(authToken || '').trim());
    this.client.configure({ baseUrl: cleanUrl, authToken });
    this.metaSupported = true;
    this.thumbsSupported = true;
    this.tombstonesSupported = true;
    this.resetAtSupported = true;
    this.closeRealtimeListener();
    const res = await this.syncAll({ forceFullCheck: true });
    this.initRealtimeListener();
    return res;
  }

  getConfig() {
    return {
      defaultUrl: DEFAULT_FIREBASE_URL,
      baseUrl: this.client.baseUrl,
      urlOverride: this.client.baseUrl === DEFAULT_FIREBASE_URL ? '' : this.client.baseUrl,
      hasAuthToken: Boolean(this.client.authToken),
      authToken: this.client.authToken,
      lastSyncAt: this.lastSyncAt,
      metaSupported: this.metaSupported,
      thumbsSupported: this.thumbsSupported
    };
  }

  async init({ onDataChange, onStatusChange } = {}) {
    this.onDataChange = onDataChange || null;
    this.onStatusChange = onStatusChange || null;
    await this.loadConfig();
    this.bindLifecycleEvents();

    if (!navigator.onLine) {
      const outbox = await playbookDB.getOutbox();
      this.updateStatus('offline', outbox.length > 0 ? `Ngoại tuyến (${outbox.length})` : 'Ngoại tuyến');
      return { ok: false, offline: true, message: 'Đang ngoại tuyến, sử dụng dữ liệu trên máy.' };
    }

    const result = await this.syncAll({ forceFullCheck: false });
    this.initRealtimeListener();
    return result;
  }

  bindLifecycleEvents() {
    if (this.lifecycleBound) return;
    this.lifecycleBound = true;

    window.addEventListener('online', async () => {
      this.updateStatus('syncing', 'Kết nối lại...');
      await this.syncAll({ forceFullCheck: false });
      this.initRealtimeListener();
    });

    window.addEventListener('offline', async () => {
      this.closeRealtimeListener();
      const outbox = await playbookDB.getOutbox();
      this.updateStatus('offline', outbox.length > 0 ? `Ngoại tuyến (${outbox.length})` : 'Ngoại tuyến');
    });

    window.addEventListener('pagehide', () => this.closeRealtimeListener());

    window.addEventListener('pageshow', (e) => {
      if (e.persisted && navigator.onLine) {
        this.syncAll({ forceFullCheck: false }).then(() => this.initRealtimeListener());
      }
    });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && navigator.onLine && !this.activeSse) {
        this.syncAll({ forceFullCheck: false }).then(() => this.initRealtimeListener());
      }
    });
  }

  handleOptionalRuleError(err, kind) {
    if (err && (err.status === 401 || err.status === 403)) {
      if (kind === 'meta') this.metaSupported = false;
      if (kind === 'thumbs') this.thumbsSupported = false;
      if (kind === 'tombstones') this.tombstonesSupported = false;
      if (kind === 'resetAt') this.resetAtSupported = false;
      return true;
    }
    return false;
  }

  async writeMetaAndThumbs(metaBase) {
    const id = sanitizeId(metaBase.id);
    if (!id || state.readOnly) return;

    if (this.metaSupported) {
      try {
        await this.client.put(`${PATH_META}/${encodeURIComponent(id)}`, extractTextOnlyMeta(metaBase));
      } catch (e) {
        if (!this.handleOptionalRuleError(e, 'meta')) throw e;
      }
    }

    if (this.thumbsSupported) {
      const { out, hasAny } = extractThumbsPayload(metaBase);
      try {
        if (hasAny) {
          await this.client.put(`${PATH_THUMBS}/${encodeURIComponent(id)}`, out);
        } else {
          await this.client.delete(`${PATH_THUMBS}/${encodeURIComponent(id)}`);
        }
      } catch (e) {
        if (!this.handleOptionalRuleError(e, 'thumbs')) {
          console.debug(`Không thể ghi thumbnail (${id}):`, e?.message || e);
        }
      }
    }
  }

  // ---------------------------------------------------------------------------
  // OUTBOX FLUSH (WITH RETRY CAP, BACKOFF & READ-ONLY GUARD)
  // ---------------------------------------------------------------------------
  async flushOutbox({ ignoreBackoff = false } = {}) {
    if (state.readOnly) return { flushed: 0, remaining: 0, failed: 0 };
    if (!navigator.onLine) {
      const outbox = await playbookDB.getOutbox();
      return { flushed: 0, remaining: outbox.length, failed: outbox.filter((o) => o.failed).length };
    }

    const outbox = await playbookDB.getOutbox();
    if (outbox.length === 0) return { flushed: 0, remaining: 0, failed: 0 };

    const clearEntry = outbox.find((x) => x.id === CLEAR_ALL_OUTBOX_ID);
    if (clearEntry) {
      const clearAt = Number(clearEntry.updatedAt) || Date.now();
      // Write resetAt FIRST so concurrent SSE listeners see the authoritative reset timestamp immediately
      if (this.resetAtSupported) {
        try {
          await this.client.put(PATH_RESET_AT, clearAt);
        } catch (e) {
          this.handleOptionalRuleError(e, 'resetAt');
        }
      }
      await this.client.delete(PATH_PLAYBOOKS);
      if (this.metaSupported) {
        try { await this.client.delete(PATH_META); } catch (e) { this.handleOptionalRuleError(e, 'meta'); }
      }
      if (this.thumbsSupported) {
        try { await this.client.delete(PATH_THUMBS); } catch (e) { this.handleOptionalRuleError(e, 'thumbs'); }
      }
      if (this.tombstonesSupported) {
        try { await this.client.delete(PATH_TOMBSTONES); } catch (e) { this.handleOptionalRuleError(e, 'tombstones'); }
      }
      await playbookDB.setSetting('last_reset_at', clearAt);
      await playbookDB.removeOutboxItemIfMatch(CLEAR_ALL_OUTBOX_ID, clearEntry.op, clearEntry.updatedAt);
      return { flushed: 1, remaining: 0, failed: 0, cleared: true };
    }

    let flushed = 0;
    let remaining = 0;
    let failed = 0;
    const now = Date.now();

    for (const entry of outbox) {
      const freshEntry = await playbookDB.getOutboxItem(entry.id);
      if (!freshEntry) continue;

      if (!ignoreBackoff && (freshEntry.failed || (freshEntry.retries || 0) >= MAX_OUTBOX_RETRIES)) {
        failed++;
        remaining++;
        continue;
      }
      if (!ignoreBackoff && freshEntry.nextAttemptAt && freshEntry.nextAttemptAt > now) {
        remaining++;
        continue;
      }

      try {
        if (freshEntry.op === 'delete') {
          await this.pushDeleteNow(freshEntry.id, freshEntry.updatedAt || Date.now());
          await playbookDB.removeOutboxItemIfMatch(freshEntry.id, freshEntry.op, freshEntry.updatedAt);
          flushed++;
        } else if (freshEntry.op === 'patch') {
          const full = await playbookDB.getFullById(freshEntry.id);
          if (!full) {
            await playbookDB.removeOutboxItemIfMatch(freshEntry.id, freshEntry.op, freshEntry.updatedAt);
            continue;
          }
          await this.pushPartialUpdateNow(full, freshEntry.changedImageKeys || []);
          await playbookDB.markSynced(freshEntry.id, Date.now());
          await playbookDB.removeOutboxItemIfMatch(freshEntry.id, freshEntry.op, freshEntry.updatedAt);
          flushed++;
        } else if (freshEntry.op === 'upsert') {
          const full = await playbookDB.getFullById(freshEntry.id);
          if (!full) {
            await playbookDB.removeOutboxItemIfMatch(freshEntry.id, freshEntry.op, freshEntry.updatedAt);
            continue;
          }
          if (full.imagesStale) {
            remaining++;
            continue;
          }
          await this.pushUpsertNow(full);
          await playbookDB.markSynced(freshEntry.id, Date.now());
          await playbookDB.removeOutboxItemIfMatch(freshEntry.id, freshEntry.op, freshEntry.updatedAt);
          flushed++;
        }
      } catch (err) {
        remaining++;
        const nonRetryable = Boolean(err?.nonRetryable);
        await playbookDB.bumpOutboxRetry(freshEntry.id, err?.message || 'Lỗi đồng bộ', nonRetryable);
        if (nonRetryable || (freshEntry.retries || 0) + 1 >= MAX_OUTBOX_RETRIES) failed++;
        console.warn(`Lỗi đồng bộ outbox (${freshEntry.id}):`, err);
        if (err?.status === 401 || err?.status === 403) throw err;
      }
    }

    return { flushed, remaining, failed };
  }

  async pushPartialUpdateNow(fullPlaybook, changedImageKeys = []) {
    if (state.readOnly) return;
    const id = sanitizeId(fullPlaybook.id);
    if (!id) return;

    const changedSet = new Set(changedImageKeys);
    const metaBase = extractMetaFromFull(fullPlaybook);
    const patchPayload = {
      schemaVersion: 2,
      id,
      title: fullPlaybook.title,
      pair: fullPlaybook.pair,
      position: fullPlaybook.position,
      outcome: fullPlaybook.outcome,
      rr: fullPlaybook.rr || '',
      tags: Array.isArray(fullPlaybook.tags) ? fullPlaybook.tags : [],
      updatedAt: fullPlaybook.updatedAt || Date.now()
    };

    for (const key of FRAME_KEYS) {
      const src = fullPlaybook.frames?.[key] || {};
      patchPayload[`frames/${key}/role`] = src.role || metaBase.frames[key].role;
      patchPayload[`frames/${key}/timeframe`] = src.timeframe || metaBase.frames[key].timeframe;
      patchPayload[`frames/${key}/note`] = src.note || '';
      if (changedSet.has(key)) patchPayload[`frames/${key}/image`] = src.image || '';
    }

    await this.client.patch(`${PATH_PLAYBOOKS}/${encodeURIComponent(id)}`, patchPayload);
    await this.writeMetaAndThumbs(metaBase);

    if (this.tombstonesSupported) {
      try {
        await this.client.delete(`${PATH_TOMBSTONES}/${encodeURIComponent(id)}`);
      } catch (e) {
        this.handleOptionalRuleError(e, 'tombstones');
      }
    }
  }

  async pushUpsertNow(fullPlaybook) {
    if (state.readOnly) return;
    const id = sanitizeId(fullPlaybook.id);
    if (!id) return;

    const metaBase = extractMetaFromFull(fullPlaybook);
    for (const key of FRAME_KEYS) {
      const f = fullPlaybook.frames?.[key];
      if (f?.image && !metaBase.frames[key].thumb) {
        try {
          metaBase.frames[key].thumb = await generateThumbnail(f.image);
        } catch (err) {
          console.debug(`Không thể tạo thumbnail cho ${id}.${key}:`, err?.message || err);
        }
      }
    }

    const canonical = {
      schemaVersion: 2,
      id,
      title: fullPlaybook.title,
      pair: fullPlaybook.pair,
      position: fullPlaybook.position,
      outcome: fullPlaybook.outcome,
      rr: fullPlaybook.rr || '',
      tags: Array.isArray(fullPlaybook.tags) ? fullPlaybook.tags : [],
      createdAt: fullPlaybook.createdAt || Date.now(),
      updatedAt: fullPlaybook.updatedAt || Date.now(),
      frames: {}
    };
    for (const key of FRAME_KEYS) {
      const src = fullPlaybook.frames?.[key] || {};
      canonical.frames[key] = {
        role: src.role || metaBase.frames[key].role,
        timeframe: src.timeframe || metaBase.frames[key].timeframe,
        note: src.note || '',
        image: src.image || ''
      };
    }

    await this.client.put(`${PATH_PLAYBOOKS}/${encodeURIComponent(id)}`, canonical);
    await this.writeMetaAndThumbs(metaBase);

    if (this.tombstonesSupported) {
      try {
        await this.client.delete(`${PATH_TOMBSTONES}/${encodeURIComponent(id)}`);
      } catch (e) {
        this.handleOptionalRuleError(e, 'tombstones');
      }
    }
  }

  async pushDeleteNow(id, deletedAt = Date.now()) {
    if (state.readOnly) return;
    const safeId = sanitizeId(id);
    if (!safeId) return;

    await this.client.delete(`${PATH_PLAYBOOKS}/${encodeURIComponent(safeId)}`);
    if (this.metaSupported) {
      try { await this.client.delete(`${PATH_META}/${encodeURIComponent(safeId)}`); } catch (e) { if (!this.handleOptionalRuleError(e, 'meta')) throw e; }
    }
    if (this.thumbsSupported) {
      try { await this.client.delete(`${PATH_THUMBS}/${encodeURIComponent(safeId)}`); } catch (e) { this.handleOptionalRuleError(e, 'thumbs'); }
    }
    if (this.tombstonesSupported) {
      try { await this.client.put(`${PATH_TOMBSTONES}/${encodeURIComponent(safeId)}`, deletedAt); } catch (e) { this.handleOptionalRuleError(e, 'tombstones'); }
    }
  }

  async notifyLocalMutation({ ignoreBackoff = false } = {}) {
    if (state.readOnly) {
      return { ok: false, readOnly: true, message: 'Đang ở chế độ Chỉ xem — thay đổi không được đẩy lên Cloud.' };
    }
    if (!navigator.onLine) {
      const outbox = await playbookDB.getOutbox();
      this.updateStatus('offline', outbox.length > 0 ? `Ngoại tuyến (${outbox.length})` : 'Ngoại tuyến');
      return { ok: false, offline: true, message: 'Đã lưu trên máy (chờ có mạng sẽ tự đồng bộ).' };
    }

    return this.enqueueTask(async () => {
      this.updateStatus('syncing', 'Đang lưu Cloud...');
      try {
        const { flushed, remaining, failed } = await this.flushOutbox({ ignoreBackoff });
        if (failed > 0) {
          this.updateStatus('error', `Lỗi đồng bộ (${failed})`);
          return { ok: false, failed, message: `Có ${failed} mục lỗi đồng bộ — mở Cài đặt để xem và thử lại.` };
        }
        if (remaining > 0) {
          this.updateStatus('pending', `Chờ đồng bộ (${remaining})`);
          return { ok: false, message: `Còn ${remaining} thay đổi chưa đồng bộ lên Cloud.` };
        }
        this.lastSyncAt = Date.now();
        await playbookDB.setSetting('last_sync_at', this.lastSyncAt);
        this.updateStatus('synced', 'Đã đồng bộ');
        return { ok: true, message: flushed > 0 ? 'Đã đồng bộ lên Cloud' : 'Đã đồng bộ' };
      } catch (err) {
        const isAuth = err && (err.status === 401 || err.status === 403);
        this.updateStatus('error', isAuth ? 'Cần quyền Cloud' : 'Lỗi lưu Cloud');
        return {
          ok: false,
          message: isAuth
            ? 'Firebase từ chối quyền ghi. Kiểm tra Auth Token trong Cài đặt.'
            : 'Chưa thể đồng bộ lên Cloud (đã lưu an toàn trên máy).'
        };
      }
    });
  }

  // ---------------------------------------------------------------------------
  // FULL DELTA RECONCILIATION (SERIALIZED MUTEX)
  // ---------------------------------------------------------------------------
  async syncAll({ forceFullCheck = false } = {}) {
    if (this.syncPromise) return this.syncPromise;
    this.syncPromise = this.enqueueTask(() => this._runSyncAll({ forceFullCheck })).finally(() => {
      this.syncPromise = null;
    });
    return this.syncPromise;
  }

  async _runSyncAll({ forceFullCheck }) {
    if (!navigator.onLine) {
      const outbox = await playbookDB.getOutbox();
      this.updateStatus('offline', outbox.length > 0 ? `Ngoại tuyến (${outbox.length})` : 'Ngoại tuyến');
      return { ok: false, offline: true, message: 'Đang ngoại tuyến, hiển thị dữ liệu lưu trên máy.' };
    }

    this.updateStatus('syncing', 'Đang đồng bộ...');
    try {
      const flushRes = state.readOnly
        ? { flushed: 0, remaining: 0, failed: 0, cleared: false }
        : await this.flushOutbox({ ignoreBackoff: forceFullCheck });

      let cloudMetaMap = null;
      let cloudTombstones = null;
      let remoteResetAt = 0;
      let legacyIds = null;

      const tasks = [
        this.client.get(PATH_PLAYBOOKS, { shallow: 'true' }).then((d) => {
          legacyIds = d && typeof d === 'object' ? Object.keys(d) : [];
        })
      ];
      if (this.metaSupported) {
        tasks.push(
          this.client.get(PATH_META).then((d) => { cloudMetaMap = d || {}; }).catch((e) => {
            if (!this.handleOptionalRuleError(e, 'meta')) throw e;
          })
        );
      }
      if (this.tombstonesSupported) {
        tasks.push(
          this.client.get(PATH_TOMBSTONES).then((d) => { cloudTombstones = d || {}; }).catch((e) => {
            if (!this.handleOptionalRuleError(e, 'tombstones')) cloudTombstones = {};
          })
        );
      }
      if (this.resetAtSupported) {
        tasks.push(
          this.client.get(PATH_RESET_AT).then((d) => { remoteResetAt = Number(d) || 0; }).catch((e) => {
            if (!this.handleOptionalRuleError(e, 'resetAt')) remoteResetAt = 0;
          })
        );
      }
      await Promise.all(tasks);

      const outboxIds = new Set((await playbookDB.getOutbox()).map((o) => o.id));
      let localMap = new Map((await playbookDB.getAllMeta()).map((m) => [m.id, m]));
      const localTombs = await playbookDB.getTombstonesMap();
      const remoteTombs = cloudTombstones || {};
      const lastResetAt = Number(await playbookDB.getSetting('last_reset_at', 0)) || 0;

      let changed = false;

      // Apply remote Clear-All marker (`resetAt`)
      if (remoteResetAt > 0 && remoteResetAt > lastResetAt) {
        for (const [id, localMeta] of localMap.entries()) {
          if (outboxIds.has(id)) continue;
          if ((Number(localMeta.updatedAt) || 0) <= remoteResetAt) {
            await playbookDB.deletePlaybook(id, { fromRemote: true, queueSync: false, deletedAt: remoteResetAt });
            localMap.delete(id);
            changed = true;
          }
        }
        await playbookDB.setSetting('last_reset_at', remoteResetAt);
      }

      // Discover any legacy playbooks missing from cloud meta index
      if (legacyIds && legacyIds.length > 0) {
        const metaKeys = new Set(cloudMetaMap ? Object.keys(cloudMetaMap) : []);
        const missingInMeta = legacyIds.filter((id) => !metaKeys.has(id));
        if (missingInMeta.length > 0) {
          const queue = [...missingInMeta];
          const workers = Array.from({ length: Math.min(3, queue.length) }, async () => {
            while (queue.length > 0) {
              const id = queue.shift();
              if (!id || outboxIds.has(id)) continue;
              const localTombAt = localTombs.get(id) || 0;
              const localMeta = localMap.get(id);

              let raw = null;
              try {
                raw = await this.client.get(`${PATH_PLAYBOOKS}/${encodeURIComponent(id)}`, {}, 25000);
              } catch (err) {
                console.debug(`Không tải được legacy playbook ${id}:`, err?.message || err);
                continue;
              }
              if (!raw || !raw.title) continue;
              const normalized = normalizePlaybook({ ...raw, id });
              if (!normalized) continue;
              if (localTombAt && localTombAt >= normalized.updatedAt) continue;

              if (!localMeta || normalized.updatedAt > localMeta.updatedAt) {
                for (const key of FRAME_KEYS) {
                  if (normalized.frames[key].image && !normalized.frames[key].thumb) {
                    try {
                      normalized.frames[key].thumb = await generateThumbnail(normalized.frames[key].image);
                    } catch (err) {
                      console.debug(`Lỗi tạo thumb legacy (${id}.${key}):`, err?.message || err);
                    }
                  }
                }
                const saved = await playbookDB.saveFull(normalized, {
                  preserveTimestamp: true,
                  fromRemote: true,
                  queueSync: false,
                  syncedAt: Date.now()
                });
                localMap.set(id, saved.meta);
                changed = true;
                await this.writeMetaAndThumbs(saved.meta);
              } else if (!state.readOnly && localMeta) {
                if (localMeta.updatedAt > normalized.updatedAt && !localMeta.imagesStale) {
                  const fullLocal = await playbookDB.getFullById(id);
                  if (fullLocal) await this.pushUpsertNow(fullLocal);
                } else {
                  await this.writeMetaAndThumbs(localMeta);
                }
              }
            }
          });
          await Promise.all(workers);
        }
      }

      // Reconcile cloud meta map against local meta + tombstones (LWW)
      if (cloudMetaMap && typeof cloudMetaMap === 'object') {
        for (const [id, rMeta] of Object.entries(cloudMetaMap)) {
          if (!rMeta || !id || outboxIds.has(id)) continue;
          const remoteItem = { ...rMeta, id };
          const remoteUpdated = Number(remoteItem.updatedAt) || 0;
          const localTombAt = localTombs.get(id) || 0;

          if (!state.readOnly && localTombAt && localTombAt >= remoteUpdated) {
            await this.pushDeleteNow(id, localTombAt);
            continue;
          }

          const localMeta = localMap.get(id);
          if (!localMeta || remoteUpdated > (Number(localMeta.updatedAt) || 0)) {
            const savedMeta = await playbookDB.saveMetaFromRemote(remoteItem);
            if (savedMeta) {
              localMap.set(id, savedMeta);
              changed = true;
            }
          } else if (!state.readOnly && (Number(localMeta.updatedAt) || 0) > remoteUpdated && !localMeta.imagesStale) {
            const fullLocal = await playbookDB.getFullById(id);
            if (fullLocal) {
              await this.pushUpsertNow(fullLocal);
              await playbookDB.markSynced(id, Date.now());
            }
          }
        }
      }

      // Apply remote tombstones + best-effort prune stale remote tombstones (> 180 days)
      const pruneCutoff = Date.now() - TOMBSTONE_MAX_AGE_MS;
      let prunedRemote = 0;
      for (const [id, delAtRaw] of Object.entries(remoteTombs)) {
        if (!id || outboxIds.has(id)) continue;
        const deletedAt = Number(delAtRaw) || 0;
        const localMeta = localMap.get(id);
        if (localMeta && deletedAt >= (Number(localMeta.updatedAt) || 0)) {
          await playbookDB.deletePlaybook(id, { fromRemote: true, queueSync: false, deletedAt });
          localMap.delete(id);
          changed = true;
        }
        if (!state.readOnly && this.tombstonesSupported && deletedAt > 0 && deletedAt < pruneCutoff && prunedRemote < 15) {
          prunedRemote++;
          this.client.delete(`${PATH_TOMBSTONES}/${encodeURIComponent(id)}`).catch(() => {});
        }
      }
      await playbookDB.pruneTombstones(TOMBSTONE_MAX_AGE_MS);

      // Push local items missing from cloud (unless read-only or tombstoned/reset)
      const knownCloudIds = new Set([...(cloudMetaMap ? Object.keys(cloudMetaMap) : []), ...(legacyIds || [])]);
      const effectiveResetAt = Math.max(remoteResetAt, lastResetAt);

      for (const [id, localMeta] of localMap.entries()) {
        if (outboxIds.has(id) || knownCloudIds.has(id)) continue;
        const remoteTombAt = Number(remoteTombs[id]) || 0;
        const itemUpdated = Number(localMeta.updatedAt) || 0;

        if ((remoteTombAt && remoteTombAt >= itemUpdated) || (effectiveResetAt && itemUpdated <= effectiveResetAt)) {
          await playbookDB.deletePlaybook(id, { fromRemote: true, queueSync: false, deletedAt: Math.max(remoteTombAt, effectiveResetAt) });
          changed = true;
          continue;
        }

        if (!state.readOnly && !localMeta.imagesStale) {
          const fullLocal = await playbookDB.getFullById(id);
          if (fullLocal) {
            await this.pushUpsertNow(fullLocal);
            await playbookDB.markSynced(id, Date.now());
            changed = true;
          }
        }
      }

      this.lastSyncAt = Date.now();
      await playbookDB.setSetting('last_sync_at', this.lastSyncAt);

      const finalOutbox = await playbookDB.getOutbox();
      const failedCount = finalOutbox.filter((o) => o.failed).length;
      if (state.readOnly) {
        this.updateStatus('synced', 'Đã đồng bộ');
      } else if (failedCount > 0) {
        this.updateStatus('error', `Lỗi (${failedCount})`);
      } else if (finalOutbox.length > 0) {
        this.updateStatus('pending', `Chờ (${finalOutbox.length})`);
      } else {
        this.updateStatus('synced', 'Đã đồng bộ');
      }

      if ((changed || flushRes.cleared) && this.onDataChange) {
        this.onDataChange({ type: 'sync-all' });
      }

      const finalCount = (await playbookDB.getAllMeta()).length;
      return {
        ok: failedCount === 0,
        count: finalCount,
        message: failedCount > 0
          ? `Đồng bộ xong (${finalCount} mẫu) — còn ${failedCount} mục lỗi, kiểm tra Cài đặt.`
          : `Đã đồng bộ Cloud (${finalCount} mô hình)`
      };
    } catch (err) {
      console.warn('Lỗi đồng bộ Firebase:', err);
      const isAuth = err && (err.status === 401 || err.status === 403);
      this.updateStatus('error', isAuth ? 'Cần quyền Cloud' : 'Lỗi Cloud');
      return {
        ok: false,
        authError: isAuth,
        message: isAuth
          ? 'Firebase từ chối truy cập (401/403). Vui lòng nhập Auth Token trong Cài đặt.'
          : 'Không thể kết nối Firebase Cloud. Dữ liệu trên máy vẫn an toàn.'
      };
    }
  }

  // ---------------------------------------------------------------------------
  // LAZY THUMBNAILS (FROM `thumbs/` NODE) & FULL IMAGES (FROM `playbooks/`)
  // ---------------------------------------------------------------------------
  async ensureThumbnails(ids = []) {
    if (!this.thumbsSupported || !navigator.onLine || !ids.length) return;
    const toFetch = ids.filter((id) => id && !this.inFlightThumbLoads.has(id)).slice(0, 12);
    if (!toFetch.length) return;

    for (const id of toFetch) this.inFlightThumbLoads.add(id);
    let updatedAny = false;
    try {
      await Promise.all(toFetch.map(async (id) => {
        try {
          const thumbs = await this.client.get(`${PATH_THUMBS}/${encodeURIComponent(id)}`, {}, 10000);
          if (thumbs && typeof thumbs === 'object') {
            await playbookDB.updateThumbsOnly(id, thumbs);
            updatedAny = true;
          }
        } catch (err) {
          this.handleOptionalRuleError(err, 'thumbs');
        } finally {
          this.inFlightThumbLoads.delete(id);
        }
      }));
    } finally {
      if (updatedAny && this.onDataChange) {
        this.onDataChange({ type: 'thumb' });
      }
    }
  }

  async ensurePlaybookImages(id) {
    const meta = await playbookDB.getMetaById(id);
    if (!meta) return null;

    const existingImages = await playbookDB.getImagesById(id);
    const needsAnyImage = FRAME_KEYS.some((k) => meta.frames?.[k]?.hasImage && !existingImages?.frames?.[k]);
    if (!meta.imagesStale && !needsAnyImage) return playbookDB.getFullById(id);
    if (!navigator.onLine) return playbookDB.getFullById(id);
    if (this.inFlightImageLoads.has(id)) return this.inFlightImageLoads.get(id);

    const promise = (async () => {
      try {
        const pending = await playbookDB.getOutboxItem(id);
        const pendingChanged = new Set(pending?.op === 'patch' ? (pending.changedImageKeys || []) : []);
        if (pending?.op === 'upsert') return playbookDB.getFullById(id);

        const raw = await this.client.get(`${PATH_PLAYBOOKS}/${encodeURIComponent(id)}`, {}, 30000);
        if (!raw) return playbookDB.getFullById(id);
        const normalized = normalizePlaybook({ ...raw, id });
        if (!normalized) return playbookDB.getFullById(id);

        const localImages = await playbookDB.getImagesById(id);
        const imgFrames = {};
        const thumbs = {};
        for (const key of FRAME_KEYS) {
          if (pendingChanged.has(key)) {
            imgFrames[key] = localImages?.frames?.[key] || '';
            continue;
          }
          imgFrames[key] = normalized.frames[key].image || '';
          if (imgFrames[key] && !meta.frames?.[key]?.thumb) {
            try {
              thumbs[key] = await generateThumbnail(imgFrames[key]);
            } catch (err) {
              console.debug(`Không tạo được thumb khi tải ảnh (${id}.${key}):`, err?.message || err);
            }
          }
        }
        await playbookDB.saveImagesOnly(id, imgFrames, normalized.updatedAt, Object.keys(thumbs).length ? thumbs : null);
        if (this.onDataChange && Object.keys(thumbs).length) this.onDataChange({ type: 'thumb', id });
        return playbookDB.getFullById(id);
      } catch (err) {
        console.warn(`Lỗi tải ảnh chi tiết (${id}):`, err);
        return playbookDB.getFullById(id);
      } finally {
        this.inFlightImageLoads.delete(id);
      }
    })();

    this.inFlightImageLoads.set(id, promise);
    return promise;
  }

  // ---------------------------------------------------------------------------
  // SSE REALTIME LISTENER (SERIALIZED THROUGH `_serialQueue`)
  // ---------------------------------------------------------------------------
  closeRealtimeListener() {
    if (this.activeSse) {
      try {
        this.activeSse.close();
      } catch (err) {
        // Ignore browser close errors during teardown
        console.debug('SSE close skipped:', err?.message || err);
      }
      this.activeSse = null;
    }
  }

  initRealtimeListener() {
    this.closeRealtimeListener();
    if (!navigator.onLine || !this.metaSupported) return;

    try {
      const sseUrl = this.client.buildUrl(PATH_META);
      this.ignoreInitialSseRoot = true;
      const es = new EventSource(sseUrl);
      this.activeSse = es;

      const handleEvent = (e) => {
        this.enqueueTask(async () => {
          try {
            const payload = JSON.parse(e.data);
            if (!payload) return;

            if (payload.path === '/' && e.type === 'put' && this.ignoreInitialSseRoot) {
              this.ignoreInitialSseRoot = false;
              return;
            }
            this.ignoreInitialSseRoot = false;

            const outboxIds = new Set((await playbookDB.getOutbox()).map((o) => o.id));
            let changed = false;
            let affectedId = null;

            if (payload.path === '/') {
              if (payload.data === null && e.type === 'put') {
                // Reconcile safely via resetAt instead of guessing Date.now()
                if (outboxIds.size === 0) {
                  let remoteReset = 0;
                  if (this.resetAtSupported) {
                    try {
                      remoteReset = Number(await this.client.get(PATH_RESET_AT)) || 0;
                    } catch (err2) {
                      this.handleOptionalRuleError(err2, 'resetAt');
                    }
                  }
                  if (remoteReset > 0) {
                    await playbookDB.clearAll({ fromRemote: true, queueSync: false });
                    await playbookDB.setSetting('last_reset_at', remoteReset);
                    changed = true;
                  }
                }
              } else if (payload.data && typeof payload.data === 'object') {
                for (const [id, rMeta] of Object.entries(payload.data)) {
                  if (!id || outboxIds.has(id)) continue;
                  if (rMeta === null) {
                    await playbookDB.deletePlaybook(id, { fromRemote: true, queueSync: false });
                    changed = true;
                    affectedId = id;
                  } else {
                    const local = await playbookDB.getMetaById(id);
                    if (!local || (Number(rMeta.updatedAt) || 0) > (Number(local.updatedAt) || 0)) {
                      await playbookDB.saveMetaFromRemote({ ...rMeta, id });
                      changed = true;
                      affectedId = id;
                    }
                  }
                }
              }
            } else {
              const parts = payload.path.replace(/^\/+/, '').split('/');
              const id = parts[0];
              if (!id || outboxIds.has(id)) return;
              affectedId = id;

              if (parts.length === 1) {
                if (payload.data === null) {
                  await playbookDB.deletePlaybook(id, { fromRemote: true, queueSync: false });
                  changed = true;
                } else if (typeof payload.data === 'object') {
                  const local = await playbookDB.getMetaById(id);
                  if (!local || (Number(payload.data.updatedAt) || 0) > (Number(local.updatedAt) || 0)) {
                    await playbookDB.saveMetaFromRemote({ ...payload.data, id });
                    changed = true;
                  }
                }
              } else {
                const singleMeta = await this.client.get(`${PATH_META}/${encodeURIComponent(id)}`);
                if (singleMeta) {
                  await playbookDB.saveMetaFromRemote({ ...singleMeta, id });
                  changed = true;
                }
              }
            }

            if (changed) {
              this.lastSyncAt = Date.now();
              this.updateStatus('synced', 'Đã đồng bộ');
              if (this.onDataChange) this.onDataChange({ type: 'remote-update', id: affectedId });
            }
          } catch (err) {
            console.warn('Lỗi xử lý SSE:', err);
          }
        });
      };

      es.addEventListener('put', handleEvent);
      es.addEventListener('patch', handleEvent);
      es.onerror = () => {
        if (!navigator.onLine) this.updateStatus('offline', 'Ngoại tuyến');
      };
    } catch (err) {
      console.warn('Không thể khởi tạo SSE Firebase:', err);
    }
  }
}

export const cloudSync = new CloudSyncEngine();
