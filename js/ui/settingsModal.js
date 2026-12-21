/**
 * Trading Playbook - Cloud Settings, Security, Share Link & Storage Optimization Modal
 */

import { playbookDB } from '../db.js';
import { processChartImage } from '../image.js';
import { cloudSync } from '../sync.js';
import { FRAME_KEYS, escapeHtml, formatBytes, formatDateTime } from './dom.js';
import { icons } from './icons.js';
import { showConfirmModal, showToast } from './modal.js';

export async function openSettingsModal({ onAfterOptimize, onAfterConfigSave, onExportBackup } = {}) {
  const prevFocus = document.activeElement;
  const cfg = cloudSync.getConfig();
  const stats = await playbookDB.getStorageStats();
  const readOnlyUrl = (() => {
    const u = new URL(window.location.href);
    u.hash = '';
    u.searchParams.set('view', '1');
    return u.toString();
  })();

  const backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop';
  backdrop.setAttribute('role', 'dialog');
  backdrop.setAttribute('aria-modal', 'true');

  const dialog = document.createElement('div');
  dialog.className = 'modal-dialog modal-dialog-lg';
  const quotaPct = stats.quotaTotal > 0 ? Math.min(100, (stats.quotaUsed / stats.quotaTotal) * 100).toFixed(1) : null;

  dialog.innerHTML = `
    <div class="modal-header">
      <div class="modal-title">${icons.settings(18)}<span>Cài đặt Cloud & Bộ nhớ</span></div>
      <button type="button" class="icon-btn modal-close-btn" aria-label="Đóng">${icons.x(16)}</button>
    </div>

    <div class="modal-body settings-body">
      <section class="settings-section">
        <div class="settings-section-title">${icons.layers(14)}<span>Thống kê bộ nhớ cục bộ (IndexedDB)</span></div>
        <div class="storage-stats-grid">
          <div class="stat-tile">
            <span class="stat-tile-label">Mô hình</span>
            <span class="stat-tile-value">${stats.playbookCount}</span>
          </div>
          <div class="stat-tile">
            <span class="stat-tile-label">Tổng ảnh</span>
            <span class="stat-tile-value">${stats.totalImageCount}</span>
          </div>
          <div class="stat-tile">
            <span class="stat-tile-label">Dung lượng ảnh</span>
            <span class="stat-tile-value">${formatBytes(stats.totalImageBytes)}</span>
          </div>
          <div class="stat-tile">
            <span class="stat-tile-label">Chờ / Lỗi sync</span>
            <span class="stat-tile-value ${stats.failedOutboxCount > 0 ? 'text-danger' : (stats.outboxCount > 0 ? 'text-warning' : '')}">${stats.outboxCount}${stats.failedOutboxCount > 0 ? ` (${stats.failedOutboxCount} lỗi)` : ''}</span>
          </div>
        </div>
        ${quotaPct !== null ? `<div class="settings-hint">Trình duyệt đang dùng ${formatBytes(stats.quotaUsed)} / ${formatBytes(stats.quotaTotal)} (${quotaPct}%) • Lưu bền vững: <strong>${stats.persisted ? 'Đã bảo vệ' : 'Mặc định trình duyệt'}</strong>.</div>` : ''}
        <div class="settings-hint">Đồng bộ gần nhất: ${cfg.lastSyncAt ? formatDateTime(cfg.lastSyncAt) : 'Chưa đồng bộ'} • Sao lưu JSON gần nhất: ${stats.lastBackupAt ? formatDateTime(stats.lastBackupAt) : 'Chưa ghi nhận'}</div>

        <div class="settings-actions-row">
          <button type="button" class="btn btn-secondary" id="btn-opt-images">
            ${icons.sparkles(14)}<span>Nén ảnh cũ (${stats.largeImageCount} ảnh &gt; 350KB)</span>
          </button>
          <button type="button" class="btn btn-secondary" id="btn-quick-export">
            ${icons.download(14)}<span>Xuất JSON ngay</span>
          </button>
          ${stats.outboxCount > 0 ? `
            <button type="button" class="btn btn-secondary" id="btn-retry-outbox">
              ${icons.sync(14)}<span>Thử đồng bộ lại (${stats.outboxCount})</span>
            </button>
          ` : ''}
          ${stats.legacyCount > 0 ? `
            <button type="button" class="btn btn-secondary" id="btn-clean-legacy">
              ${icons.trash(14)}<span>Dọn bản sao v1 (${stats.legacyCount})</span>
            </button>
          ` : ''}
        </div>
        <div id="opt-progress" class="settings-progress hidden"></div>
      </section>

      <section class="settings-section">
        <div class="settings-section-title">${icons.link(14)}<span>Chia sẻ link Chỉ xem</span></div>
        <div class="settings-hint">
          Link có <code>?view=1</code> sẽ ẩn toàn bộ nút Thêm / Sửa / Xóa / Cài đặt trên giao diện. <strong>Lưu ý bảo mật:</strong> để chặn tuyệt đối người hiểu kỹ thuật sửa dữ liệu trực tiếp qua Firebase URL, hãy khóa Firebase Security Rules (chỉ cho đọc công khai, ghi cần Auth Token).
        </div>
        <div class="share-link-row">
          <input type="text" class="input-control" id="cfg-readonly-url" readonly value="${escapeHtml(readOnlyUrl)}">
          <button type="button" class="btn btn-secondary" id="btn-copy-readonly">${icons.copy(14)}<span>Sao chép</span></button>
        </div>
      </section>

      <section class="settings-section">
        <div class="settings-section-title">${icons.shield(14)}<span>Bảo mật Firebase Cloud (chỉ lưu trên thiết bị này)</span></div>
        <div class="settings-hint">
          Token và URL tùy chỉnh chỉ lưu trong IndexedDB của máy này (không bao giờ đẩy lên GitHub).
        </div>
        <div class="form-row">
          <label class="form-label" for="cfg-fb-url">URL Firebase tùy chỉnh (để trống dùng mặc định):</label>
          <input type="url" id="cfg-fb-url" class="input-control" placeholder="${escapeHtml(cfg.defaultUrl)}" value="${escapeHtml(cfg.urlOverride)}">
        </div>
        <div class="form-row">
          <label class="form-label" for="cfg-fb-token">Firebase Auth Token (tùy chọn):</label>
          <input type="password" id="cfg-fb-token" class="input-control" placeholder="${cfg.hasAuthToken ? 'Đang lưu token (nhập mới để thay đổi)' : 'Để trống nếu dùng mặc định'}" value="${escapeHtml(cfg.authToken)}">
        </div>
        <div class="settings-actions-row">
          <button type="button" class="btn btn-primary" id="btn-save-cloud-cfg">${icons.save(14)}<span>Lưu & Đồng bộ lại</span></button>
        </div>
      </section>
    </div>
  `;

  const close = () => {
    document.removeEventListener('keydown', onKeyDown);
    backdrop.remove();
    if (prevFocus && typeof prevFocus.focus === 'function' && document.contains(prevFocus)) prevFocus.focus();
  };
  const onKeyDown = (e) => {
    if (e.key === 'Escape') close();
  };

  dialog.querySelector('.modal-close-btn').addEventListener('click', close);
  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) close();
  });

  dialog.querySelector('#btn-quick-export')?.addEventListener('click', () => {
    if (onExportBackup) onExportBackup();
  });

  dialog.querySelector('#btn-retry-outbox')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    await playbookDB.resetOutboxRetries();
    const res = await cloudSync.notifyLocalMutation({ ignoreBackoff: true });
    showToast(res.message, res.ok ? 'success' : 'error');
    btn.disabled = false;
    if (res.ok) btn.remove();
  });

  dialog.querySelector('#btn-copy-readonly')?.addEventListener('click', async () => {
    const input = dialog.querySelector('#cfg-readonly-url');
    try {
      await navigator.clipboard.writeText(input.value);
      showToast('Đã sao chép link Chỉ xem!', 'success');
    } catch {
      input.select();
      showToast('Hãy nhấn Ctrl+C để sao chép link đã bôi đen', 'info');
    }
  });

  const btnOpt = dialog.querySelector('#btn-opt-images');
  const progressEl = dialog.querySelector('#opt-progress');
  btnOpt.addEventListener('click', async () => {
    const ok = await showConfirmModal({
      title: 'Tối ưu ảnh cũ sang WebP?',
      message: 'Ứng dụng sẽ nén lại các ảnh dung lượng lớn (>350KB) xuống tối đa 1600px (WebP q=0.82) và tạo thumbnail nhẹ. Nên chắc chắn bạn đã có file sao lưu JSON trước khi chạy.',
      confirmText: 'Bắt đầu tối ưu',
      cancelText: 'Hủy'
    });
    if (!ok) return;

    btnOpt.disabled = true;
    progressEl.classList.remove('hidden');
    progressEl.textContent = 'Đang quét ảnh...';

    try {
      const all = await playbookDB.getAllFull();
      let savedBytes = 0;
      let processedCount = 0;

      for (let i = 0; i < all.length; i++) {
        const pb = all[i];
        progressEl.textContent = `Đang kiểm tra ${i + 1}/${all.length}: ${pb.title}...`;
        let dirty = false;

        for (const key of FRAME_KEYS) {
          const f = pb.frames?.[key];
          if (!f?.image) continue;
          const origSz = f.sizeBytes || 0;
          if (origSz > 350 * 1024 || !f.thumb) {
            try {
              const out = await processChartImage(f.image, { skipFullIfSmaller: true });
              if (out.compressedBytes < origSz || !f.thumb) {
                if (out.compressedBytes < origSz) {
                  savedBytes += (origSz - out.compressedBytes);
                  f.image = out.image;
                  f.sizeBytes = out.compressedBytes;
                  processedCount++;
                }
                f.thumb = out.thumb;
                dirty = true;
              }
            } catch (err) {
              console.debug(`Bỏ qua ảnh lỗi khi nén (${pb.id}.${key}):`, err?.message || err);
            }
          }
        }

        if (dirty) {
          await playbookDB.saveFull(pb, { preserveTimestamp: false, fromRemote: false, queueSync: true });
        }
      }

      progressEl.textContent = `Hoàn tất! Đã tối ưu ${processedCount} ảnh, tiết kiệm ${formatBytes(savedBytes)}.`;
      showToast(`Đã tối ưu ${processedCount} ảnh (giảm ${formatBytes(savedBytes)})`, 'success');
      if (processedCount > 0) cloudSync.notifyLocalMutation();
      if (onAfterOptimize) onAfterOptimize();
    } catch (err) {
      console.error('Lỗi tối ưu ảnh:', err);
      progressEl.textContent = err?.message || 'Có lỗi xảy ra khi tối ưu ảnh.';
      showToast(err?.message || 'Lỗi tối ưu ảnh', 'error');
    } finally {
      btnOpt.disabled = false;
    }
  });

  const btnCleanLegacy = dialog.querySelector('#btn-clean-legacy');
  if (btnCleanLegacy) {
    btnCleanLegacy.addEventListener('click', async () => {
      const ok = await showConfirmModal({
        title: 'Dọn bản sao lưu v1 cũ?',
        message: 'Sau khi đã nâng cấp thành công lên v2 và kiểm tra đủ dữ liệu, bạn có thể giải phóng dung lượng bản sao v1 nội bộ.',
        confirmText: 'Dọn bộ nhớ',
        cancelText: 'Giữ lại',
        danger: true
      });
      if (!ok) return;
      await playbookDB.clearLegacyBackupStore();
      btnCleanLegacy.remove();
      showToast('Đã giải phóng bản sao v1 cũ', 'success');
    });
  }

  const btnSaveCfg = dialog.querySelector('#btn-save-cloud-cfg');
  btnSaveCfg.addEventListener('click', async () => {
    const urlOverride = dialog.querySelector('#cfg-fb-url').value.trim();
    const authToken = dialog.querySelector('#cfg-fb-token').value.trim();
    btnSaveCfg.disabled = true;
    try {
      const res = await cloudSync.saveConfig({ urlOverride, authToken });
      showToast(res.message, res.ok ? 'success' : 'error');
      if (onAfterConfigSave) onAfterConfigSave();
      close();
    } catch (err) {
      showToast(err.message || 'Cấu hình không hợp lệ', 'error');
    } finally {
      btnSaveCfg.disabled = false;
    }
  });

  backdrop.appendChild(dialog);
  document.body.appendChild(backdrop);
  document.addEventListener('keydown', onKeyDown);
}
