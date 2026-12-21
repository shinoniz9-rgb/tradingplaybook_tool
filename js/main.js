/**
 * Trading Playbook v2.1 - Application Orchestrator (ES Module)
 * Offline-First boot, global error boundary, BroadcastChannel tab sync,
 * read-only share mode (?view=1), backup reminder, and history-synced Lightbox.
 */

import { playbookDB } from './db.js';
import { generateThumbnail } from './image.js';
import { parseHashRoute, setHash, state } from './state.js';
import { cloudSync } from './sync.js';
import { FRAME_KEYS } from './ui/dom.js';
import { hydrateIcons, icons } from './ui/icons.js';
import { showConfirmModal, showToast } from './ui/modal.js';
import { openSettingsModal } from './ui/settingsModal.js';
import { createDetailView } from './views/detailView.js';
import { createEditorView } from './views/editorView.js';
import { createLightbox } from './views/lightbox.js';
import { createListView } from './views/listView.js';

// Hydrate declarative [data-icon] slots before querying buttons/labels
hydrateIcons(document);

const viewList = document.getElementById('view-list');
const viewDetail = document.getElementById('view-detail');
const viewEditor = document.getElementById('view-editor');

const readonlyBadge = document.getElementById('readonly-badge');
const btnBrandHome = document.getElementById('btn-brand-home');
const btnHeaderAdd = document.getElementById('btn-header-add');
const btnEmptyAdd = document.getElementById('btn-empty-add');
const btnCloudSync = document.getElementById('btn-cloud-sync');
const syncStatusLabel = document.getElementById('sync-status-label');
const syncStatusIcon = document.getElementById('sync-status-icon');
const btnMoreMenu = document.getElementById('btn-more-menu');
const dropdownMore = document.getElementById('dropdown-more');
const btnActionSyncNow = document.getElementById('btn-action-sync-now');
const btnActionShareView = document.getElementById('btn-action-share-view');
const btnActionSettings = document.getElementById('btn-action-settings');
const btnActionExport = document.getElementById('btn-action-export');
const inputImportFile = document.getElementById('input-import-file');
const btnActionClearAll = document.getElementById('btn-action-clear-all');

const BACKUP_REMINDER_DAYS = 30;
let backfillingThumbs = false;
let suppressHashGuard = false;
let lightboxPushedHistory = false;
let ignoringNextPopstate = false;
let lastHash = window.location.hash || '#/';

// Cross-tab realtime sync
const tabChannel = typeof BroadcastChannel === 'function'
  ? new BroadcastChannel('trading-playbook-sync')
  : null;

function broadcastTabChange(type, id = null) {
  try {
    tabChannel?.postMessage({ type, id, ts: Date.now() });
  } catch (err) {
    console.debug('BroadcastChannel post skipped:', err?.message || err);
  }
}

if (state.readOnly) {
  document.body.classList.add('read-only-mode');
  readonlyBadge?.classList.remove('hidden');
}

// Views
const lightbox = createLightbox({
  onOpen: () => {
    if (!lightboxPushedHistory) {
      history.pushState({ ...(history.state || {}), lightbox: true }, '', window.location.href);
      lightboxPushedHistory = true;
    }
  },
  onClose: ({ fromPopstate }) => {
    if (!fromPopstate && lightboxPushedHistory) {
      lightboxPushedHistory = false;
      ignoringNextPopstate = true;
      history.back();
      setTimeout(() => { ignoringNextPopstate = false; }, 150);
    } else {
      lightboxPushedHistory = false;
    }
  }
});

const listView = createListView({
  onOpenDetail: (id) => navigate('detail', { id }),
  onOpenEditor: (id) => navigate('editor', { id }),
  onDelete: (id, title) => handleDeletePlaybook(id, title)
});

const detailView = createDetailView({
  onBack: () => navigate('list'),
  onEdit: (id) => navigate('editor', { id }),
  onDuplicate: (pb) => navigate('editor', { duplicateFrom: pb }),
  onDelete: (id, title) => handleDeletePlaybook(id, title),
  onOpenLightbox: (items, index) => lightbox.open(items, index),
  onUpgradeLightbox: (items) => lightbox.updateItems(items),
  onNavigateId: (id) => navigate('detail', { id, replace: true })
});

const editorView = createEditorView({
  onSaved: (id) => {
    listView.refreshFromDB({ force: true });
    broadcastTabChange('mutate', id);
    navigate('detail', { id, replace: true });
  },
  onCancel: () => {
    if (state.editingId) navigate('detail', { id: state.editingId, replace: true });
    else navigate('list', { replace: true });
  }
});

// -----------------------------------------------------------------------------
// GLOBAL ERROR BOUNDARY
// -----------------------------------------------------------------------------
function installGlobalErrorHandlers() {
  let lastToastAt = 0;
  const notifyOnce = (msg) => {
    const now = Date.now();
    if (now - lastToastAt < 4000) return;
    lastToastAt = now;
    showToast(msg, 'error', { duration: 4500 });
  };

  window.addEventListener('error', (e) => {
    console.error('Unhandled error:', e.error || e.message);
    if (e.error?.name === 'QuotaExceededError') {
      notifyOnce('Bộ nhớ trình duyệt đã đầy — hãy xuất sao lưu JSON và nén ảnh cũ.');
    }
  });

  window.addEventListener('unhandledrejection', (e) => {
    console.error('Unhandled promise rejection:', e.reason);
    if (e.reason?.name === 'QuotaExceededError') {
      notifyOnce('Bộ nhớ trình duyệt đã đầy — hãy xuất sao lưu JSON và nén ảnh cũ.');
    }
  });
}

// -----------------------------------------------------------------------------
// VIEW SWITCHING & HASH ROUTING
// -----------------------------------------------------------------------------
function setDropdownOpen(open) {
  dropdownMore.classList.toggle('hidden', !open);
  btnMoreMenu.setAttribute('aria-expanded', open ? 'true' : 'false');
}

function setActiveViewSection(viewName) {
  viewList.classList.toggle('active', viewName === 'list');
  viewDetail.classList.toggle('active', viewName === 'detail');
  viewEditor.classList.toggle('active', viewName === 'editor');
  state.view = viewName;
  setDropdownOpen(false);
}

async function navigate(viewName, { id = null, duplicateFrom = null, replace = false, fromHash = false } = {}) {
  // Always close Lightbox & unlock scroll on route transition (prevents frozen overlay on iOS back-swipe)
  if (lightbox.isOpen()) {
    lightboxPushedHistory = false;
    lightbox.close({ fromPopstate: true, silent: true });
  }
  document.body.style.overflow = '';

  if (fromHash) {
    document.querySelectorAll('.modal-backdrop').forEach((el) => el.remove());
  }

  // Block editor access in Read-Only mode
  if (viewName === 'editor' && state.readOnly) {
    showToast('Đang ở chế độ Chỉ xem — không thể chỉnh sửa', 'info');
    await navigate(id ? 'detail' : 'list', { id, replace: true });
    return;
  }

  if (state.view === 'editor' && state.editorDirty && (viewName !== 'editor' || id !== state.editingId)) {
    const ok = await editorView.confirmDiscardIfDirty();
    if (!ok) {
      if (fromHash) {
        suppressHashGuard = true;
        history.pushState(null, '', lastHash);
        suppressHashGuard = false;
      }
      return;
    }
    editorView.clearDirty();
  }

  if (state.view === 'list' && viewName !== 'list') {
    state.listScrollY = window.scrollY || 0;
  }
  if (viewName !== 'detail') detailView.teardown();

  if (viewName === 'list') {
    setActiveViewSection('list');
    const targetScrollY = state.listScrollY || 0;
    window.scrollTo({ top: targetScrollY, behavior: 'auto' });
    void viewList.offsetHeight;
    if (!fromHash) setHash('list', null, replace);
    lastHash = window.location.hash || '#/';
    await listView.refreshFromDB();
    void viewList.offsetHeight;
    if (window.scrollY !== targetScrollY) window.scrollTo({ top: targetScrollY, behavior: 'auto' });
    requestAnimationFrame(() => {
      if (state.view === 'list' && Math.abs(window.scrollY - targetScrollY) > 2) {
        window.scrollTo({ top: targetScrollY, behavior: 'auto' });
      }
    });
  } else if (viewName === 'detail') {
    setActiveViewSection('detail');
    window.scrollTo({ top: 0, behavior: 'auto' });
    const found = await detailView.renderById(id, { resetFrame: true });
    if (!found) {
      showToast('Không tìm thấy mô hình này', 'error');
      await navigate('list', { replace: true });
      return;
    }
    if (!fromHash) setHash('detail', id, replace);
    lastHash = window.location.hash || '#/';
  } else if (viewName === 'editor') {
    const mode = duplicateFrom ? 'duplicate' : (id ? 'edit' : 'create');
    const opened = await editorView.open({ mode, id, duplicateFrom });
    if (!opened) {
      await navigate('list', { replace: true });
      return;
    }
    setActiveViewSection('editor');
    window.scrollTo({ top: 0, behavior: 'auto' });
    if (!fromHash) setHash('editor', mode === 'edit' ? id : null, replace);
    lastHash = window.location.hash || '#/';
  }
}

// -----------------------------------------------------------------------------
// CLOUD STATUS & THUMBNAIL BACKFILL
// -----------------------------------------------------------------------------
function renderSyncStatus({ status, label }) {
  btnCloudSync.classList.remove('synced', 'syncing', 'error', 'offline', 'pending');
  btnCloudSync.classList.add(status);

  let defaultLabel = 'Đang kết nối';
  let iconHtml = icons.cloud(14);
  if (status === 'synced') {
    defaultLabel = 'Đã đồng bộ';
    iconHtml = icons.cloud(14);
  } else if (status === 'syncing') {
    defaultLabel = 'Đang đồng bộ';
    iconHtml = icons.sync(14);
  } else if (status === 'error') {
    defaultLabel = 'Lỗi Cloud';
    iconHtml = icons.warning(14);
  } else if (status === 'offline') {
    defaultLabel = 'Ngoại tuyến';
    iconHtml = icons.cloudOff(14);
  } else if (status === 'pending') {
    defaultLabel = 'Chờ đồng bộ';
    iconHtml = icons.upload(14);
  }

  syncStatusIcon.innerHTML = iconHtml;
  syncStatusLabel.textContent = label || defaultLabel;
}

async function backfillMissingThumbs() {
  if (backfillingThumbs) return;
  backfillingThumbs = true;
  try {
    const metas = await playbookDB.getAllMeta();
    let updatedAny = false;
    for (const meta of metas) {
      const missingKeys = FRAME_KEYS.filter((k) => meta.frames?.[k]?.hasImage && !meta.frames?.[k]?.thumb);
      if (missingKeys.length === 0) continue;
      const imgs = await playbookDB.getImagesById(meta.id);
      if (!imgs?.frames) continue;

      const thumbs = {};
      for (const k of missingKeys) {
        const raw = imgs.frames[k];
        if (!raw) continue;
        try {
          thumbs[k] = await generateThumbnail(raw);
        } catch (err) {
          console.debug(`backfill thumb failed (${meta.id}.${k}):`, err?.message || err);
        }
      }
      if (Object.keys(thumbs).length > 0) {
        await playbookDB.updateThumbsOnly(meta.id, thumbs);
        updatedAny = true;
      }
    }
    if (updatedAny && state.view === 'list') await listView.refreshFromDB();
  } finally {
    backfillingThumbs = false;
  }
}

async function checkBackupReminder() {
  if (state.readOnly) return;
  if (state.playbooksMeta.length < 5) return;
  const lastBackup = Number(await playbookDB.getSetting('last_backup_at', 0)) || 0;
  const lastPrompt = Number(await playbookDB.getSetting('last_backup_reminder_at', 0)) || 0;
  const now = Date.now();
  const monthMs = BACKUP_REMINDER_DAYS * 24 * 60 * 60 * 1000;

  if (now - lastBackup > monthMs && now - lastPrompt > 7 * 24 * 60 * 60 * 1000) {
    await playbookDB.setSetting('last_backup_reminder_at', now);
    showToast('Đã hơn 30 ngày bạn chưa sao lưu JSON dự phòng', 'info', {
      duration: 8000,
      actionLabel: 'Xuất ngay',
      onAction: () => handleExportBackup()
    });
  }
}

// -----------------------------------------------------------------------------
// ACTIONS
// -----------------------------------------------------------------------------
async function handleShareReadOnlyLink() {
  const u = new URL(window.location.href);
  u.hash = state.view === 'detail' && state.currentDetailId ? `#/detail/${encodeURIComponent(state.currentDetailId)}` : '';
  u.searchParams.set('view', '1');
  const shareUrl = u.toString();
  try {
    await navigator.clipboard.writeText(shareUrl);
    showToast('Đã sao chép link Chỉ xem!', 'success', { duration: 3800 });
  } catch {
    showConfirmModal({
      title: 'Link Chỉ xem',
      message: shareUrl,
      confirmText: 'Đóng',
      cancelText: 'Hủy'
    });
  }
}

async function handleDeletePlaybook(id, title) {
  if (state.readOnly) return;
  const ok = await showConfirmModal({
    title: 'Xóa mô hình?',
    message: `Bạn có chắc muốn xóa mô hình "${title || 'này'}" không? Bạn có thể nhấn Hoàn tác ngay sau khi xóa.`,
    confirmText: 'Xóa mẫu',
    cancelText: 'Hủy',
    danger: true
  });
  if (!ok) return;

  const snapshot = await playbookDB.getFullById(id);
  await playbookDB.deletePlaybook(id, { fromRemote: false, queueSync: true });
  cloudSync.notifyLocalMutation();
  broadcastTabChange('mutate', id);

  if (state.currentDetailId === id) {
    state.currentDetailId = null;
    state.currentDetail = null;
    await navigate('list', { replace: true });
  } else {
    await listView.refreshFromDB();
  }

  showToast(`Đã xóa "${title || 'mô hình'}"`, 'info', {
    duration: 6000,
    actionLabel: snapshot ? 'Hoàn tác' : '',
    onAction: snapshot ? async () => {
      await playbookDB.saveFull(snapshot, { preserveTimestamp: false, fromRemote: false, queueSync: true });
      cloudSync.notifyLocalMutation();
      broadcastTabChange('mutate', snapshot.id);
      await listView.refreshFromDB();
      showToast('Đã khôi phục mô hình!', 'success');
    } : null
  });
}

async function handleExportBackup() {
  try {
    const data = await playbookDB.exportAll();
    const jsonStr = JSON.stringify(data);
    const blob = new Blob([jsonStr], { type: 'application/json' });
    const url = URL.createObjectURL(blob);

    const a = document.createElement('a');
    a.href = url;
    a.download = `trading_playbook_backup_${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);

    await playbookDB.setSetting('last_backup_at', Date.now());
    showToast(`Đã xuất file sao lưu (${data.total} mô hình)`, 'success');
  } catch (err) {
    console.error('Lỗi xuất dữ liệu:', err);
    showToast(err?.message || 'Lỗi khi xuất file sao lưu (dữ liệu quá lớn)', 'error', { duration: 5000 });
  }
}

async function handleImportBackup(e) {
  if (state.readOnly) return;
  const file = e.target.files?.[0];
  if (!file) return;

  try {
    const text = await file.text();
    const jsonData = JSON.parse(text);
    const { count, skipped, keptNewer } = await playbookDB.importAll(jsonData, {
      overwrite: false,
      preferNewer: true
    });
    inputImportFile.value = '';

    // Serialize thumbnail generation BEFORE cloud push so thumbs aren't compressed twice concurrently
    await backfillMissingThumbs();
    await listView.refreshFromDB({ force: true });
    broadcastTabChange('import');
    await navigate('list', { replace: true });

    const parts = [`Đã nhập ${count} mô hình`];
    if (keptNewer > 0) parts.push(`giữ ${keptNewer} bản mới hơn trên máy`);
    if (skipped > 0) parts.push(`bỏ qua ${skipped} mục lỗi`);
    showToast(parts.join(' • '), 'success', { duration: 4800 });

    cloudSync.notifyLocalMutation().then((res) => {
      if (!res.ok && !res.offline && !res.readOnly) showToast(res.message, 'error');
    });
  } catch (err) {
    inputImportFile.value = '';
    console.error('Lỗi nạp file:', err);
    showToast(err?.name === 'QuotaExceededError' ? err.message : 'File sao lưu không hợp lệ hoặc bị hỏng', 'error', { duration: 5000 });
  }
}

async function handleClearAll() {
  if (state.readOnly) return;
  const ok = await showConfirmModal({
    title: 'Xóa TẤT CẢ dữ liệu?',
    message: 'Thao tác này sẽ xóa toàn bộ mô hình trên máy và trên Firebase Cloud. Hãy đảm bảo bạn đã tải file sao lưu JSON trước khi tiếp tục.',
    confirmText: 'Xóa toàn bộ',
    cancelText: 'Hủy',
    danger: true,
    requireKeyword: 'XOA',
    secondaryActionText: 'Xuất JSON trước',
    onSecondaryAction: () => handleExportBackup()
  });
  if (!ok) return;

  await playbookDB.clearAll({ fromRemote: false, queueSync: true });
  cloudSync.notifyLocalMutation();
  broadcastTabChange('clear-all');
  state.currentDetailId = null;
  state.currentDetail = null;
  await navigate('list', { replace: true });
  showToast(navigator.onLine ? 'Đã xóa tất cả dữ liệu' : 'Đã xóa trên máy (sẽ xóa Cloud khi có mạng)', 'info');
}

async function handleManualSync() {
  renderSyncStatus({ status: 'syncing', label: 'Đang đồng bộ' });
  const res = await cloudSync.syncAll({ forceFullCheck: true });
  showToast(res.message, res.ok ? 'success' : (res.offline ? 'info' : 'error'), { duration: 3500 });
  if (res.ok) {
    await listView.refreshFromDB({ force: true });
    if (state.view === 'detail') await detailView.refreshIfOpen();
  }
}

// -----------------------------------------------------------------------------
// EVENTS, SERVICE WORKER & BOOT
// -----------------------------------------------------------------------------
function bindHeaderAndShortcuts() {
  btnBrandHome.addEventListener('click', () => navigate('list'));
  btnHeaderAdd.addEventListener('click', () => navigate('editor'));
  btnEmptyAdd.addEventListener('click', () => navigate('editor'));
  btnCloudSync.addEventListener('click', handleManualSync);

  btnMoreMenu.addEventListener('click', (e) => {
    e.stopPropagation();
    setDropdownOpen(dropdownMore.classList.contains('hidden'));
  });
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.dropdown-menu-wrapper')) setDropdownOpen(false);
  });

  btnActionSyncNow.addEventListener('click', () => { setDropdownOpen(false); handleManualSync(); });
  btnActionShareView?.addEventListener('click', () => { setDropdownOpen(false); handleShareReadOnlyLink(); });
  btnActionSettings.addEventListener('click', () => {
    setDropdownOpen(false);
    if (state.readOnly) return;
    openSettingsModal({
      onExportBackup: () => handleExportBackup(),
      onAfterOptimize: async () => {
        await listView.refreshFromDB({ force: true });
        if (state.view === 'detail') await detailView.refreshIfOpen();
        broadcastTabChange('optimize');
      },
      onAfterConfigSave: async () => {
        await listView.refreshFromDB({ force: true });
        if (state.view === 'detail') await detailView.refreshIfOpen();
      }
    });
  });
  btnActionExport.addEventListener('click', () => { setDropdownOpen(false); handleExportBackup(); });
  inputImportFile.addEventListener('change', (e) => { setDropdownOpen(false); handleImportBackup(e); });
  btnActionClearAll.addEventListener('click', () => { setDropdownOpen(false); handleClearAll(); });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !dropdownMore.classList.contains('hidden')) {
      setDropdownOpen(false);
      return;
    }
    if (lightbox.isOpen() || document.querySelector('.modal-backdrop')) return;
    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;

    if (state.view === 'detail') {
      if (e.key === 'ArrowLeft') { e.preventDefault(); detailView.navigateAdjacent(-1); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); detailView.navigateAdjacent(1); }
    }
  });

  window.addEventListener('popstate', () => {
    if (ignoringNextPopstate) { ignoringNextPopstate = false; return; }
    if (suppressHashGuard) return;
    if (lightbox.isOpen()) {
      lightboxPushedHistory = false;
      lightbox.close({ fromPopstate: true });
      return;
    }
    const route = parseHashRoute();
    navigate(route.view, { id: route.id, fromHash: true });
  });

  // Cross-tab updates
  tabChannel?.addEventListener('message', async (ev) => {
    await listView.refreshFromDB();
    if (state.view === 'detail') {
      await detailView.refreshIfOpen(ev.data?.id || null);
    }
  });
}

function registerServiceWorker() {
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
    let notifiedUpdate = false;
    navigator.serviceWorker.register('./sw.js').then((reg) => {
      reg.addEventListener('updatefound', () => {
        const newWorker = reg.installing;
        if (!newWorker) return;
        newWorker.addEventListener('statechange', () => {
          if (newWorker.state === 'installed' && navigator.serviceWorker.controller && !notifiedUpdate) {
            notifiedUpdate = true;
            showToast('Đã có phiên bản mới của Playbook', 'info', {
              duration: 12000,
              actionLabel: 'Tải lại',
              onAction: () => window.location.reload()
            });
          }
        });
      });
    }).catch((err) => {
      console.warn('Service Worker đăng ký thất bại:', err);
    });
  }
}

async function boot() {
  installGlobalErrorHandlers();
  if ('scrollRestoration' in history) history.scrollRestoration = 'manual';
  bindHeaderAndShortcuts();

  playbookDB.onVersionChange = (kind) => {
    showToast(
      kind === 'blocked'
        ? 'Hãy đóng các tab Playbook cũ để hoàn tất nâng cấp dữ liệu.'
        : 'Ứng dụng vừa nâng cấp cơ sở dữ liệu — bấm Tải lại.',
      'info',
      { duration: 15000, actionLabel: 'Tải lại', onAction: () => window.location.reload() }
    );
  };

  try {
    await playbookDB.open();
    await Promise.all([listView.init(), detailView.init(), editorView.init()]);
    await listView.refreshFromDB();

    const initialRoute = parseHashRoute();
    if (initialRoute.view !== 'list') {
      await navigate(initialRoute.view, { id: initialRoute.id, replace: true, fromHash: true });
    } else {
      lastHash = window.location.hash || '#/';
    }

    setTimeout(() => {
      backfillMissingThumbs();
      playbookDB.requestPersistentStorage();
      checkBackupReminder();
    }, 300);

    cloudSync.init({
      onStatusChange: renderSyncStatus,
      onDataChange: async (evt) => {
        await listView.refreshFromDB();
        if (state.view === 'detail') {
          if (evt?.type === 'remote-update' || evt?.type === 'sync-all') {
            await detailView.refreshIfOpen(evt?.id || null);
          } else {
            detailView.updatePrevNextUi();
          }
        }
      }
    });

    registerServiceWorker();
  } catch (err) {
    console.error('Lỗi khởi tạo ứng dụng:', err);
    renderSyncStatus({ status: 'error', label: 'Lỗi DB' });
    showToast('Không thể khởi tạo cơ sở dữ liệu trình duyệt', 'error', { duration: 5000 });
  }
}

document.addEventListener('DOMContentLoaded', boot);
