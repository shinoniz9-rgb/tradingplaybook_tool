/**
 * Trading Playbook v2 - Application Orchestrator (ES Module)
 * Offline-First boot: renders local IndexedDB metadata instantly, syncs Cloud in background.
 */

import { playbookDB } from './db.js';
import { generateThumbnail } from './image.js';
import { parseHashRoute, setHash, state } from './state.js';
import { cloudSync } from './sync.js';
import { FRAME_KEYS } from './ui/dom.js';
import { icons } from './ui/icons.js';
import { showConfirmModal, showToast } from './ui/modal.js';
import { openSettingsModal } from './ui/settingsModal.js';
import { createDetailView } from './views/detailView.js';
import { createEditorView } from './views/editorView.js';
import { createLightbox } from './views/lightbox.js';
import { createListView } from './views/listView.js';

const viewList = document.getElementById('view-list');
const viewDetail = document.getElementById('view-detail');
const viewEditor = document.getElementById('view-editor');

const btnBrandHome = document.getElementById('btn-brand-home');
const btnHeaderAdd = document.getElementById('btn-header-add');
const btnEmptyAdd = document.getElementById('btn-empty-add');
const btnCloudSync = document.getElementById('btn-cloud-sync');
const syncStatusLabel = document.getElementById('sync-status-label');
const syncStatusIcon = document.getElementById('sync-status-icon');
const btnMoreMenu = document.getElementById('btn-more-menu');
const dropdownMore = document.getElementById('dropdown-more');
const btnActionSyncNow = document.getElementById('btn-action-sync-now');
const btnActionSettings = document.getElementById('btn-action-settings');
const btnActionExport = document.getElementById('btn-action-export');
const inputImportFile = document.getElementById('input-import-file');
const btnActionClearAll = document.getElementById('btn-action-clear-all');

let backfillingThumbs = false;
let suppressHashGuard = false;
let lightboxPushedHistory = false;
let ignoringNextPopstate = false;
let lastHash = window.location.hash || '#/';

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
  onNavigateId: (id) => navigate('detail', { id, replace: true })
});

const editorView = createEditorView({
  onSaved: (id) => {
    listView.refreshFromDB();
    navigate('detail', { id, replace: true });
  },
  onCancel: () => {
    if (state.editingId) navigate('detail', { id: state.editingId, replace: true });
    else navigate('list', { replace: true });
  }
});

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
  // Always close fullscreen lightbox & unlock scroll when navigating views (prevents frozen modal on iOS back-swipe)
  if (lightbox.isOpen()) {
    lightboxPushedHistory = false;
    lightbox.close({ fromPopstate: true, silent: true });
  }
  document.body.style.overflow = '';

  // Close stray confirm/settings modals if navigating via browser Back/Forward
  if (fromHash) {
    document.querySelectorAll('.modal-backdrop').forEach((el) => el.remove());
  }

  // Guard unsaved editor edits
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

  // Remember library scroll position before leaving list
  if (state.view === 'list' && viewName !== 'list') {
    state.listScrollY = window.scrollY || 0;
  }

  if (viewName !== 'detail') {
    detailView.teardown();
  }

  if (viewName === 'list') {
    setActiveViewSection('list');
    const targetScrollY = state.listScrollY || 0;
    // Restore scroll synchronously AND reinforce next frame (with scrollRestoration='manual')
    window.scrollTo({ top: targetScrollY, behavior: 'auto' });
    void viewList.offsetHeight;
    if (!fromHash) setHash('list', null, replace);
    lastHash = window.location.hash || '#/';
    await listView.refreshFromDB();
    void viewList.offsetHeight;
    if (window.scrollY !== targetScrollY) {
      window.scrollTo({ top: targetScrollY, behavior: 'auto' });
    }
    requestAnimationFrame(() => {
      if (state.view === 'list' && Math.abs(window.scrollY - targetScrollY) > 2) {
        window.scrollTo({ top: targetScrollY, behavior: 'auto' });
      }
    });
  } else if (viewName === 'detail') {
    // Switch section VISIBLE FIRST so layout & scrollIntoView/scrollTo work accurately!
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
// CLOUD STATUS & BACKGROUND THUMBNAIL BACKFILL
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
        } catch {}
      }
      if (Object.keys(thumbs).length > 0) {
        await playbookDB.updateThumbsOnly(meta.id, thumbs);
        updatedAny = true;
      }
    }
    if (updatedAny && state.view === 'list') {
      await listView.refreshFromDB();
    }
  } finally {
    backfillingThumbs = false;
  }
}

// -----------------------------------------------------------------------------
// ACTIONS: DELETE (WITH UNDO), EXPORT, IMPORT, CLEAR ALL, SYNC
// -----------------------------------------------------------------------------
async function handleDeletePlaybook(id, title) {
  const ok = await showConfirmModal({
    title: 'Xóa mô hình?',
    message: `Bạn có chắc muốn xóa mô hình "${title || 'này'}" không? Bạn có thể nhấn Hoàn tác ngay sau khi xóa.`,
    confirmText: 'Xóa mẫu',
    cancelText: 'Hủy',
    danger: true
  });
  if (!ok) return;

  // Snapshot full record for Undo
  const snapshot = await playbookDB.getFullById(id);
  await playbookDB.deletePlaybook(id, { fromRemote: false, queueSync: true });
  cloudSync.notifyLocalMutation();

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
      await listView.refreshFromDB();
      showToast('Đã khôi phục mô hình!', 'success');
    } : null
  });
}

async function handleExportBackup() {
  try {
    const data = await playbookDB.exportAll();
    // Compact JSON (no pretty-print whitespace) keeps backups significantly smaller & faster
    const jsonStr = JSON.stringify(data);
    const blob = new Blob([jsonStr], { type: 'application/json' });
    const url = URL.createObjectURL(blob);

    const a = document.createElement('a');
    const dateStr = new Date().toISOString().slice(0, 10);
    a.href = url;
    a.download = `trading_playbook_backup_${dateStr}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);

    showToast(`Đã xuất file sao lưu (${data.total} mô hình)`, 'success');
  } catch (err) {
    console.error('Lỗi xuất dữ liệu:', err);
    showToast('Lỗi khi xuất file sao lưu', 'error');
  }
}

async function handleImportBackup(e) {
  const file = e.target.files?.[0];
  if (!file) return;

  try {
    const text = await file.text();
    const jsonData = JSON.parse(text);
    const { count, skipped } = await playbookDB.importAll(jsonData, false);
    inputImportFile.value = '';

    await listView.refreshFromDB();
    await navigate('list', { replace: true });

    const note = skipped > 0 ? ` (bỏ qua ${skipped} mục không hợp lệ)` : '';
    showToast(`Đã nhập ${count} mô hình${note}`, 'success', { duration: 4000 });

    // Generate missing thumbs in background, then push outbox items sequentially
    backfillMissingThumbs();
    cloudSync.notifyLocalMutation().then((res) => {
      if (!res.ok && !res.offline) showToast(res.message, 'error');
    });
  } catch (err) {
    inputImportFile.value = '';
    console.error('Lỗi nạp file:', err);
    showToast('File sao lưu không hợp lệ hoặc bị hỏng', 'error');
  }
}

async function handleClearAll() {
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
  state.currentDetailId = null;
  state.currentDetail = null;
  await navigate('list', { replace: true });
  showToast('Đã xóa tất cả dữ liệu', 'info');
}

async function handleManualSync() {
  renderSyncStatus({ status: 'syncing', label: 'Đang đồng bộ' });
  const res = await cloudSync.syncAll({ forceFullCheck: true });
  showToast(res.message, res.ok ? 'success' : (res.offline ? 'info' : 'error'), { duration: 3500 });
  if (res.ok) {
    await listView.refreshFromDB();
    if (state.view === 'detail') await detailView.refreshIfOpen();
  }
}

// -----------------------------------------------------------------------------
// GLOBAL EVENTS & BOOT
// -----------------------------------------------------------------------------
function bindHeaderAndShortcuts() {
  btnBrandHome.addEventListener('click', () => navigate('list'));
  btnHeaderAdd.addEventListener('click', () => navigate('editor'));
  btnEmptyAdd.addEventListener('click', () => navigate('editor'));
  btnCloudSync.addEventListener('click', handleManualSync);

  btnMoreMenu.addEventListener('click', (e) => {
    e.stopPropagation();
    const isHidden = dropdownMore.classList.contains('hidden');
    setDropdownOpen(isHidden);
  });

  document.addEventListener('click', (e) => {
    if (!e.target.closest('.dropdown-menu-wrapper')) {
      setDropdownOpen(false);
    }
  });

  btnActionSyncNow.addEventListener('click', () => {
    setDropdownOpen(false);
    handleManualSync();
  });

  btnActionSettings.addEventListener('click', () => {
    setDropdownOpen(false);
    openSettingsModal({
      onAfterOptimize: async () => {
        await listView.refreshFromDB();
        if (state.view === 'detail') await detailView.refreshIfOpen();
      },
      onAfterConfigSave: async () => {
        await listView.refreshFromDB();
        if (state.view === 'detail') await detailView.refreshIfOpen();
      }
    });
  });

  btnActionExport.addEventListener('click', () => {
    setDropdownOpen(false);
    handleExportBackup();
  });

  inputImportFile.addEventListener('change', (e) => {
    setDropdownOpen(false);
    handleImportBackup(e);
  });

  btnActionClearAll.addEventListener('click', () => {
    setDropdownOpen(false);
    handleClearAll();
  });

  // Global keyboard shortcuts
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !dropdownMore.classList.contains('hidden')) {
      setDropdownOpen(false);
      return;
    }

    if (lightbox.isOpen()) return;
    if (document.querySelector('.modal-backdrop')) return;
    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;

    if (state.view === 'detail') {
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        detailView.navigateAdjacent(-1);
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        detailView.navigateAdjacent(1);
      }
    }
  });

  // Hash routing (Back/Forward & iOS edge swipe)
  window.addEventListener('popstate', () => {
    if (ignoringNextPopstate) {
      ignoringNextPopstate = false;
      return;
    }
    if (suppressHashGuard) return;

    // First Back swipe while Lightbox is open closes ONLY the fullscreen image cleanly
    if (lightbox.isOpen()) {
      lightboxPushedHistory = false;
      lightbox.close({ fromPopstate: true });
      return;
    }

    const route = parseHashRoute();
    navigate(route.view, { id: route.id, fromHash: true });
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
  if ('scrollRestoration' in history) {
    history.scrollRestoration = 'manual';
  }
  bindHeaderAndShortcuts();

  try {
    await playbookDB.open();
    await Promise.all([listView.init(), detailView.init(), editorView.init()]);

    // 1. Offline-first instant render from IndexedDB metadata
    await listView.refreshFromDB();

    // Respect initial hash route on load
    const initialRoute = parseHashRoute();
    if (initialRoute.view !== 'list') {
      await navigate(initialRoute.view, { id: initialRoute.id, replace: true, fromHash: true });
    } else {
      lastHash = window.location.hash || '#/';
    }

    // 2. Backfill thumbnails for migrated v1 records without blocking UI
    setTimeout(() => backfillMissingThumbs(), 120);

    // 3. Start Cloud Sync in background (never blocks initial render!)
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

