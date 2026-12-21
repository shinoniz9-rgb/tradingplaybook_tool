/**
 * Trading Playbook - Delta Cloud Sync Engine (Firebase RTDB)
 *
 * Key upgrades over v1:
 * - Zero `suppressOutbound` self-blocking bug (remote writes never touch outbox)
 * - Offline Outbox + Tombstones + Last-Write-Wins (`updatedAt`) reconciliation
 * - Lightweight Delta Sync via `tradingplaybook/meta` + lazy full-image fetch
 * - Backward-compatible with existing `tradingplaybook/playbooks` data (and falls back gracefully if rules restrict sibling paths)
 * - Eliminates duplicate REST + SSE full-database downloads
 * - Listens to both `put` and `patch` SSE events + closes SSE cleanly on `pagehide`
 * - Honest `{ ok, offline, message }` return values so UI never fakes success
 * - Optional local-only Firebase Auth token (`?auth=...`) & URL override
 */

import { CLEAR_ALL_OUTBOX_ID, extractMetaFromFull, playbookDB } from './db.js';
import { generateThumbnail } from './image.js';
import { FRAME_KEYS, normalizePlaybook, sanitizeId } from './ui/dom.js';

const DEFAULT_FIREBASE_URL = 'https://aihoctap-4722c-default-rtdb.asia-southeast1.firebasedatabase.app';
const PATH_PLAYBOOKS = 'tradingplaybook/playbooks';
const PATH_META = 'tradingplaybook/meta';
const PATH_TOMBSTONES = 'tradingplaybook/tombstones';
const PATH_RESET_AT = 'tradingplaybook/resetAt';

function stripThumbForSafeSize(meta) {
  // Keep thumbnails compact in RTDB meta; if somehow a full legacy image ended up inside thumb, drop it.
  const copy = { ...meta, frames: {} };
  for (const key of FRAME_KEYS) {
    const f = meta.frames?.[key] || {};
    const thumb = (typeof f.thumb === 'string' && f.thumb.length < 90000) ? f.thumb : '';
    copy.frames[key] = {
      role: f.role,
      timeframe: f.timeframe,
      note: f.note || '',
      hasImage: Boolean(f.hasImage),
      sizeBytes: Number(f.sizeBytes) || 0,
      thumb
    };
  }
  return copy;
}

class CloudSyncEngine {
  constructor() {
    this.baseUrl = DEFAULT_FIREBASE_URL;
    this.authToken = '';
    this.activeSse = null;
    this.sseMode = 'meta'; // 'meta' | 'none'
    this.ignoreInitialSseRoot = false;
    this.syncPromise = null;
    this._serialQueue = Promise.resolve();
    this.metaSupported = true;
    this.tombstonesSupported = true;
    this.resetAtSupported = true;
    this.status = 'idle'; // 'synced' | 'syncing' | 'error' | 'offline' | 'pending'
    this.onDataChange = null;
    this.onStatusChange = null;
    this.inFlightImageLoads = new Map();
    this.lifecycleBound = false;
    this.lastSyncAt = 0;
  }

  // Serial mutex shared by BOTH syncAll() and notifyLocalMutation() so Undo/Delete/Edit never race.
  enqueueTask(fn) {
    const run = this._serialQueue.then(() => fn(), () => fn());
    this._serialQueue = run.catch(() => {});
    return run;
  }

  buildUrl(path, params = {}) {
    const url = new URL(`${this.baseUrl.replace(/\/+$/, '')}/${path}.json`);
    if (this.authToken) url.searchParams.set('auth', this.authToken);
    for (const [k, v] of Object.entries(params)) {
      url.searchParams.set(k, String(v));
    }
    return url.toString();
  }

  updateStatus(status, label = '') {
    this.status = status;
    if (this.onStatusChange) {
      this.onStatusChange({ status, label });
    }
  }

  async loadConfig() {
    const savedUrl = await playbookDB.getSetting('firebase_url_override', '');
    const savedToken = await playbookDB.getSetting('firebase_auth_token', '');
    const savedLastSync = await playbookDB.getSetting('last_sync_at', 0);
    this.baseUrl = (savedUrl && /^https:\/\//i.test(savedUrl)) ? savedUrl.replace(/\/+$/, '') : DEFAULT_FIREBASE_URL;
    this.authToken = typeof savedToken === 'string' ? savedToken.trim() : '';
    this.lastSyncAt = Number(savedLastSync) || 0;
  }

  async saveConfig({ urlOverride = '', authToken = '' }) {
    const cleanUrl = String(urlOverride || '').trim().replace(/\/+$/, '');
    if (cleanUrl && !/^https:\/\//i.test(cleanUrl)) {
      throw new Error('URL Firebase phải bắt đầu bằng https://');
    }
    await playbookDB.setSetting('firebase_url_override', cleanUrl);
    await playbookDB.setSetting('firebase_auth_token', String(authToken || '').trim());
    this.baseUrl = cleanUrl || DEFAULT_FIREBASE_URL;
    this.authToken = String(authToken || '').trim();
    this.metaSupported = true;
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
      baseUrl: this.baseUrl,
      urlOverride: this.baseUrl === DEFAULT_FIREBASE_URL ? '' : this.baseUrl,
      hasAuthToken: Boolean(this.authToken),
      authToken: this.authToken,
      lastSyncAt: this.lastSyncAt,
      metaSupported: this.metaSupported
    };
  }

  async init({ onDataChange, onStatusChange } = {}) {
    this.onDataChange = onDataChange || null;
    this.onStatusChange = onStatusChange || null;
    await this.loadConfig();
    this.bindLifecycleEvents();

    const outbox = await playbookDB.getOutbox();
    if (!navigator.onLine) {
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

    window.addEventListener('pagehide', () => {
      this.closeRealtimeListener();
    });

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

  // ---------------------------------------------------------------------------
  // FETCH HELPERS
  // ---------------------------------------------------------------------------
  async fetchJson(path, options = {}, params = {}, timeoutMs = 12000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(this.buildUrl(path, params), {
        ...options,
        signal: controller.signal
      });
      if (!res.ok) {
        const err = new Error(`HTTP ${res.status}`);
        err.status = res.status;
        throw err;
      }
      if (res.status === 204) return null;
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  }

  // ---------------------------------------------------------------------------
  // OUTBOX FLUSH (OFFLINE-FIRST MUTATION QUEUE)
  // ---------------------------------------------------------------------------
  async flushOutbox() {
    if (!navigator.onLine) return { flushed: 0, remaining: (await playbookDB.getOutbox()).length };

    const outbox = await playbookDB.getOutbox();
    if (outbox.length === 0) return { flushed: 0, remaining: 0 };

    // Handle clear-all first if queued
    const clearEntry = outbox.find((x) => x.id === CLEAR_ALL_OUTBOX_ID);
    if (clearEntry) {
      const clearAt = Number(clearEntry.updatedAt) || Date.now();
      await this.fetchJson(PATH_PLAYBOOKS, { method: 'DELETE' });
      if (this.metaSupported) {
        try { await this.fetchJson(PATH_META, { method: 'DELETE' }); } catch (e) { this.handleOptionalRuleError(e, 'meta'); }
      }
      if (this.tombstonesSupported) {
        try { await this.fetchJson(PATH_TOMBSTONES, { method: 'DELETE' }); } catch (e) { this.handleOptionalRuleError(e, 'tombstones'); }
      }
      if (this.resetAtSupported) {
        try {
          await this.fetchJson(PATH_RESET_AT, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(clearAt)
          });
        } catch (e) {
          this.handleOptionalRuleError(e, 'resetAt');
        }
      }
      await playbookDB.setSetting('last_reset_at', clearAt);
      await playbookDB.removeOutboxItemIfMatch(CLEAR_ALL_OUTBOX_ID, clearEntry.op, clearEntry.updatedAt);
      return { flushed: 1, remaining: 0, cleared: true };
    }

    let flushed = 0;
    let remaining = 0;

    for (const entry of outbox) {
      try {
        // Re-read entry right before pushing in case user hit Undo or edited again
        const freshEntry = await playbookDB.getOutboxItem(entry.id);
        if (!freshEntry) continue;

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
          // Skip pushing stale placeholder if full images haven't loaded yet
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
        await playbookDB.bumpOutboxRetry(entry.id);
        console.warn(`Lỗi đồng bộ outbox (${entry.id}):`, err);
        if (err.status === 401 || err.status === 403) {
          throw err;
        }
      }
    }

    return { flushed, remaining };
  }

  handleOptionalRuleError(err, kind) {
    if (err && (err.status === 401 || err.status === 403)) {
      if (kind === 'meta') this.metaSupported = false;
      if (kind === 'tombstones') this.tombstonesSupported = false;
      if (kind === 'resetAt') this.resetAtSupported = false;
      return true;
    }
    return false;
  }

  async pushPartialUpdateNow(fullPlaybook, changedImageKeys = []) {
    const id = sanitizeId(fullPlaybook.id);
    if (!id) return;

    const changedSet = new Set(changedImageKeys);
    const metaBase = extractMetaFromFull(fullPlaybook);

    // Multi-path PATCH so untouched remote frame images are NEVER overwritten with empty strings
    const patchPayload = {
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
      if (changedSet.has(key)) {
        patchPayload[`frames/${key}/image`] = src.image || '';
      }
    }

    await this.fetchJson(`${PATH_PLAYBOOKS}/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patchPayload)
    }, {}, 25000);

    if (this.metaSupported) {
      try {
        await this.fetchJson(`${PATH_META}/${encodeURIComponent(id)}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(stripThumbForSafeSize(metaBase))
        });
      } catch (e) {
        if (!this.handleOptionalRuleError(e, 'meta')) throw e;
      }
    }

    if (this.tombstonesSupported) {
      try {
        await this.fetchJson(`${PATH_TOMBSTONES}/${encodeURIComponent(id)}`, { method: 'DELETE' });
      } catch (e) {
        this.handleOptionalRuleError(e, 'tombstones');
      }
    }
  }

  async pushUpsertNow(fullPlaybook) {
    const id = sanitizeId(fullPlaybook.id);
    if (!id) return;

    // Ensure clean thumbnails exist before uploading meta
    const metaBase = extractMetaFromFull(fullPlaybook);
    for (const key of FRAME_KEYS) {
      const f = fullPlaybook.frames?.[key];
      if (f?.image && !metaBase.frames[key].thumb) {
        try {
          metaBase.frames[key].thumb = await generateThumbnail(f.image);
        } catch {}
      }
    }

    // Store canonical full record in tradingplaybook/playbooks/{id} (v1 compatible)
    const canonical = {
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

    await this.fetchJson(`${PATH_PLAYBOOKS}/${encodeURIComponent(id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(canonical)
    }, {}, 25000);

    if (this.metaSupported) {
      try {
        await this.fetchJson(`${PATH_META}/${encodeURIComponent(id)}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(stripThumbForSafeSize(metaBase))
        });
      } catch (e) {
        if (!this.handleOptionalRuleError(e, 'meta')) throw e;
      }
    }

    if (this.tombstonesSupported) {
      try {
        await this.fetchJson(`${PATH_TOMBSTONES}/${encodeURIComponent(id)}`, { method: 'DELETE' });
      } catch (e) {
        this.handleOptionalRuleError(e, 'tombstones');
      }
    }
  }

  async pushDeleteNow(id, deletedAt = Date.now()) {
    const safeId = sanitizeId(id);
    if (!safeId) return;

    await this.fetchJson(`${PATH_PLAYBOOKS}/${encodeURIComponent(safeId)}`, { method: 'DELETE' });

    if (this.metaSupported) {
      try {
        await this.fetchJson(`${PATH_META}/${encodeURIComponent(safeId)}`, { method: 'DELETE' });
      } catch (e) {
        if (!this.handleOptionalRuleError(e, 'meta')) throw e;
      }
    }

    if (this.tombstonesSupported) {
      try {
        await this.fetchJson(`${PATH_TOMBSTONES}/${encodeURIComponent(safeId)}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(deletedAt)
        });
      } catch (e) {
        this.handleOptionalRuleError(e, 'tombstones');
      }
    }
  }

  // Trigger immediate background push after a local mutation (strictly serialized via _serialQueue)
  async notifyLocalMutation() {
    if (!navigator.onLine) {
      const outbox = await playbookDB.getOutbox();
      this.updateStatus('offline', outbox.length > 0 ? `Ngoại tuyến (${outbox.length})` : 'Ngoại tuyến');
      return { ok: false, offline: true, message: 'Đã lưu trên máy (chờ có mạng sẽ tự đồng bộ).' };
    }

    return this.enqueueTask(async () => {
      this.updateStatus('syncing', 'Đang lưu Cloud...');
      try {
        const { flushed, remaining } = await this.flushOutbox();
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
          message: isAuth ? 'Firebase từ chối quyền ghi. Kiểm tra Auth Token trong Cài đặt.' : 'Chưa thể đồng bộ lên Cloud (đã lưu an toàn trên máy).'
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
      // 1. Push pending offline mutations first
      const flushRes = await this.flushOutbox();

      // 2. Fetch lightweight meta index, tombstones, resetAt, and shallow playbooks keys in parallel
      // Shallow keys (~bytes) ensures devices still on legacy v1 writing only to playbooks/ are immediately detected!
      let cloudMetaMap = null;
      let cloudTombstones = null;
      let remoteResetAt = 0;
      let legacyIds = null;

      const tasks = [
        this.fetchJson(PATH_PLAYBOOKS, {}, { shallow: 'true' }).then((d) => {
          legacyIds = d && typeof d === 'object' ? Object.keys(d) : [];
        })
      ];
      if (this.metaSupported) {
        tasks.push(
          this.fetchJson(PATH_META).then((d) => { cloudMetaMap = d || {}; }).catch((e) => {
            if (!this.handleOptionalRuleError(e, 'meta')) throw e;
          })
        );
      }
      if (this.tombstonesSupported) {
        tasks.push(
          this.fetchJson(PATH_TOMBSTONES).then((d) => { cloudTombstones = d || {}; }).catch((e) => {
            if (!this.handleOptionalRuleError(e, 'tombstones')) {
              cloudTombstones = {};
            }
          })
        );
      }
      if (this.resetAtSupported) {
        tasks.push(
          this.fetchJson(PATH_RESET_AT).then((d) => { remoteResetAt = Number(d) || 0; }).catch((e) => {
            if (!this.handleOptionalRuleError(e, 'resetAt')) {
              remoteResetAt = 0;
            }
          })
        );
      }
      await Promise.all(tasks);

      const outboxList = await playbookDB.getOutbox();
      const outboxIds = new Set(outboxList.map((o) => o.id));
      let localList = await playbookDB.getAllMeta();
      let localMap = new Map(localList.map((m) => [m.id, m]));
      const localTombs = await playbookDB.getTombstonesMap();
      const remoteTombs = cloudTombstones || {};
      const lastResetAt = Number(await playbookDB.getSetting('last_reset_at', 0)) || 0;

      let changed = false;

      // 2b. Apply remote Clear-All marker (`resetAt`) so offline devices never resurrect cleared data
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

      // 3. Reconcile any legacy playbooks missing from cloud meta index
      if (legacyIds && legacyIds.length > 0) {
        const metaKeys = new Set(cloudMetaMap ? Object.keys(cloudMetaMap) : []);
        const missingInMeta = legacyIds.filter((id) => !metaKeys.has(id));

        if (missingInMeta.length > 0) {
          // Pull missing legacy records in small parallel batches (concurrency 3)
          const queue = [...missingInMeta];
          const workers = Array.from({ length: Math.min(3, queue.length) }, async () => {
            while (queue.length > 0) {
              const id = queue.shift();
              if (!id || outboxIds.has(id)) continue;

              const localTombAt = localTombs.get(id) || 0;
              const localMeta = localMap.get(id);

              // Skip already up-to-date local record? We still want to backfill cloud meta if supported.
              let raw = null;
              try {
                raw = await this.fetchJson(`${PATH_PLAYBOOKS}/${encodeURIComponent(id)}`, {}, {}, 25000);
              } catch {
                continue;
              }
              if (!raw || !raw.title) continue;
              const normalized = normalizePlaybook({ ...raw, id });
              if (!normalized) continue;

              if (localTombAt && localTombAt >= normalized.updatedAt) continue;

              if (!localMeta || normalized.updatedAt > localMeta.updatedAt) {
                // Generate tiny thumbnails before saving so library grid looks crisp immediately
                for (const key of FRAME_KEYS) {
                  if (normalized.frames[key].image && !normalized.frames[key].thumb) {
                    try {
                      normalized.frames[key].thumb = await generateThumbnail(normalized.frames[key].image);
                    } catch {}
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

                if (this.metaSupported) {
                  try {
                    await this.fetchJson(`${PATH_META}/${encodeURIComponent(id)}`, {
                      method: 'PUT',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify(stripThumbForSafeSize(saved.meta))
                    });
                  } catch (e) {
                    this.handleOptionalRuleError(e, 'meta');
                  }
                }
              } else if (this.metaSupported && localMeta) {
                // Cloud legacy record exists & local is same/newer -> backfill meta index
                if (localMeta.updatedAt > normalized.updatedAt) {
                  const fullLocal = await playbookDB.getFullById(id);
                  if (fullLocal && !fullLocal.imagesStale) await this.pushUpsertNow(fullLocal);
                } else {
                  try {
                    await this.fetchJson(`${PATH_META}/${encodeURIComponent(id)}`, {
                      method: 'PUT',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify(stripThumbForSafeSize(localMeta))
                    });
                  } catch (e) {
                    this.handleOptionalRuleError(e, 'meta');
                  }
                }
              }
            }
          });
          await Promise.all(workers);
        }
      }

      // 4. Reconcile fast meta map against local meta + tombstones (LWW)
      if (cloudMetaMap && typeof cloudMetaMap === 'object') {
        for (const [id, rMeta] of Object.entries(cloudMetaMap)) {
          if (!rMeta || !id || outboxIds.has(id)) continue;
          const remoteItem = { ...rMeta, id };
          const remoteUpdated = Number(remoteItem.updatedAt) || 0;
          const localTombAt = localTombs.get(id) || 0;

          if (localTombAt && localTombAt >= remoteUpdated) {
            // Local delete is newer -> re-apply delete on cloud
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
          } else if ((Number(localMeta.updatedAt) || 0) > remoteUpdated && !localMeta.imagesStale) {
            const fullLocal = await playbookDB.getFullById(id);
            if (fullLocal) {
              await this.pushUpsertNow(fullLocal);
              await playbookDB.markSynced(id, Date.now());
            }
          }
        }
      }

      // 5. Apply remote tombstones to local store
      for (const [id, delAtRaw] of Object.entries(remoteTombs)) {
        if (!id || outboxIds.has(id)) continue;
        const deletedAt = Number(delAtRaw) || 0;
        const localMeta = localMap.get(id);
        if (localMeta && deletedAt >= (Number(localMeta.updatedAt) || 0)) {
          await playbookDB.deletePlaybook(id, { fromRemote: true, queueSync: false, deletedAt });
          localMap.delete(id);
          changed = true;
        }
      }

      // 6. Push local items missing from cloud (and NOT tombstoned remotely)
      // Fixes the old v1 bug where cloud being empty blocked local uploads!
      const knownCloudIds = new Set([
        ...(cloudMetaMap ? Object.keys(cloudMetaMap) : []),
        ...(legacyIds || [])
      ]);

      for (const [id, localMeta] of localMap.entries()) {
        if (outboxIds.has(id)) continue;
        if (knownCloudIds.has(id)) continue;

        const remoteTombAt = Number(remoteTombs[id]) || 0;
        const effectiveResetAt = Math.max(remoteResetAt, lastResetAt);
        const itemUpdated = Number(localMeta.updatedAt) || 0;

        if ((remoteTombAt && remoteTombAt >= itemUpdated) || (effectiveResetAt && itemUpdated <= effectiveResetAt)) {
          await playbookDB.deletePlaybook(id, {
            fromRemote: true,
            queueSync: false,
            deletedAt: Math.max(remoteTombAt, effectiveResetAt)
          });
          changed = true;
          continue;
        }

        // Only push if we actually have images (or item genuinely has no images)
        if (!localMeta.imagesStale) {
          const fullLocal = await playbookDB.getFullById(id);
          if (fullLocal) {
            await this.pushUpsertNow(fullLocal);
            await playbookDB.markSynced(id, Date.now());
            changed = true;
          }
        }
      }

      // 7. Save sync timestamp & notify UI
      this.lastSyncAt = Date.now();
      await playbookDB.setSetting('last_sync_at', this.lastSyncAt);

      const finalOutbox = await playbookDB.getOutbox();
      if (finalOutbox.length > 0) {
        this.updateStatus('pending', `Chờ đồng bộ (${finalOutbox.length})`);
      } else {
        this.updateStatus('synced', 'Đã đồng bộ');
      }

      if ((changed || flushRes.cleared) && this.onDataChange) {
        this.onDataChange({ type: 'sync-all' });
      }

      const finalCount = (await playbookDB.getAllMeta()).length;
      return {
        ok: true,
        count: finalCount,
        message: `Đã đồng bộ Cloud (${finalCount} mô hình)`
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
  // LAZY FULL-IMAGE FETCH (ONLY WHEN OPENING DETAIL/EDITOR)
  // ---------------------------------------------------------------------------
  async ensurePlaybookImages(id) {
    const meta = await playbookDB.getMetaById(id);
    if (!meta) return null;

    const existingImages = await playbookDB.getImagesById(id);
    const needsAnyImage = FRAME_KEYS.some((k) => meta.frames?.[k]?.hasImage && !existingImages?.frames?.[k]);

    if (!meta.imagesStale && !needsAnyImage) {
      return playbookDB.getFullById(id);
    }

    if (!navigator.onLine) {
      return playbookDB.getFullById(id);
    }

    if (this.inFlightImageLoads.has(id)) {
      return this.inFlightImageLoads.get(id);
    }

    const promise = (async () => {
      try {
        const pending = await playbookDB.getOutboxItem(id);
        const pendingChanged = new Set(pending?.op === 'patch' ? (pending.changedImageKeys || []) : []);
        // If a full local upsert is waiting to be pushed, keep local images intact
        if (pending?.op === 'upsert') {
          return playbookDB.getFullById(id);
        }

        const raw = await this.fetchJson(`${PATH_PLAYBOOKS}/${encodeURIComponent(id)}`, {}, {}, 30000);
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
            } catch {}
          }
        }
        await playbookDB.saveImagesOnly(id, imgFrames, normalized.updatedAt, Object.keys(thumbs).length ? thumbs : null);
        if (this.onDataChange && Object.keys(thumbs).length) {
          this.onDataChange({ type: 'thumb', id });
        }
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
  // SSE REALTIME LISTENER (LIGHTWEIGHT META CHANNEL — NO DOUBLE IMAGE DOWNLOAD)
  // ---------------------------------------------------------------------------
  closeRealtimeListener() {
    if (this.activeSse) {
      try { this.activeSse.close(); } catch {}
      this.activeSse = null;
    }
    this.sseMode = 'none';
  }

  initRealtimeListener() {
    this.closeRealtimeListener();
    if (!navigator.onLine || !this.metaSupported) return;

    try {
      const sseUrl = this.buildUrl(PATH_META);
      this.ignoreInitialSseRoot = true;
      this.sseMode = 'meta';
      const es = new EventSource(sseUrl);
      this.activeSse = es;

      const handleEvent = async (e) => {
        try {
          const payload = JSON.parse(e.data);
          if (!payload) return;

          // Ignore the initial root snapshot right after opening (syncAll already fetched it)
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
              // Confirm via clear-all only if no local outbox items exist
              if (outboxIds.size === 0) {
                let remoteReset = Date.now();
                if (this.resetAtSupported) {
                  try {
                    const r = await this.fetchJson(PATH_RESET_AT);
                    if (r) remoteReset = Number(r) || remoteReset;
                  } catch (err2) {
                    this.handleOptionalRuleError(err2, 'resetAt');
                  }
                }
                await playbookDB.clearAll({ fromRemote: true, queueSync: false });
                await playbookDB.setSetting('last_reset_at', remoteReset);
                changed = true;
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
              // Sub-path patch/put -> fetch the single lightweight meta node
              const singleMeta = await this.fetchJson(`${PATH_META}/${encodeURIComponent(id)}`);
              if (singleMeta) {
                await playbookDB.saveMetaFromRemote({ ...singleMeta, id });
                changed = true;
              }
            }
          }

          if (changed) {
            this.lastSyncAt = Date.now();
            this.updateStatus('synced', 'Đã đồng bộ');
            if (this.onDataChange) {
              this.onDataChange({ type: 'remote-update', id: affectedId });
            }
          }
        } catch (err) {
          console.warn('Lỗi xử lý SSE:', err);
        }
      };

      es.addEventListener('put', handleEvent);
      es.addEventListener('patch', handleEvent);
      es.onerror = () => {
        if (!navigator.onLine) {
          this.updateStatus('offline', 'Ngoại tuyến');
        }
      };
    } catch (err) {
      console.warn('Không thể khởi tạo SSE Firebase:', err);
    }
  }
}

export const cloudSync = new CloudSyncEngine();
