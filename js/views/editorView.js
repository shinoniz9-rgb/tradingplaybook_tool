/**
 * Trading Playbook - Editor View (Create / Edit / Duplicate)
 * Features:
 * - In-memory image store (no huge base64 strings inside <input type="hidden">)
 * - Auto WebP compression + thumbnail generation with size savings feedback
 * - Drag-and-drop swap between frames (plus mobile swap selector)
 * - Unsaved changes guard
 * - Custom pairs datalist + R:R + Tags w/ quick suggestion chips
 * - Timeframe presets showing exact sequences & highlighting active match
 * - Clear 4-sided cyan focus ring for Ctrl+V paste target
 * - Mobile quick-jump frame tabs + sticky save bar
 */

import { playbookDB } from '../db.js';
import { processChartImage } from '../image.js';
import { state } from '../state.js';
import { cloudSync } from '../sync.js';
import {
  DEFAULT_PAIRS,
  FRAME_KEYS,
  FRAME_ROLES,
  PRESETS,
  SUGGESTED_TAGS,
  escapeHtml,
  formatBytes,
  isSafeImageSrc,
  parseTags
} from '../ui/dom.js';
import { icons } from '../ui/icons.js';
import { showConfirmModal, showToast } from '../ui/modal.js';

export function createEditorView({ onSaved, onCancel }) {
  const form = document.getElementById('editor-form');
  const heading = document.getElementById('editor-heading');
  const editIdInput = document.getElementById('edit-id');
  const editTitle = document.getElementById('edit-title');
  const editPair = document.getElementById('edit-pair');
  const pairsDatalist = document.getElementById('pairs-datalist');
  const editPosition = document.getElementById('edit-position');
  const editOutcome = document.getElementById('edit-outcome');
  const editRr = document.getElementById('edit-rr');
  const editTags = document.getElementById('edit-tags');
  const tagsSuggestRow = document.getElementById('tags-suggest-row');
  const presetsGroup = document.getElementById('presets-buttons-group');
  const editorMobileTabs = document.getElementById('editor-mobile-tabs');

  const btnCancelTop = document.getElementById('btn-editor-cancel');
  const btnCancelBottom = document.getElementById('btn-editor-cancel-bottom');
  const btnSubmitTop = document.getElementById('btn-editor-submit');
  const btnSubmitBottom = document.getElementById('btn-editor-submit-bottom');

  // In-memory frame image state (replaces DOM hidden inputs)
  let frameImages = {
    f1: { image: '', thumb: '', sizeBytes: 0, ratioLabel: '', missingRemote: false, touched: false },
    f2: { image: '', thumb: '', sizeBytes: 0, ratioLabel: '', missingRemote: false, touched: false },
    f3: { image: '', thumb: '', sizeBytes: 0, ratioLabel: '', missingRemote: false, touched: false },
    f4: { image: '', thumb: '', sizeBytes: 0, ratioLabel: '', missingRemote: false, touched: false }
  };
  let dragSourceFrame = null;
  let lastFocusedFrame = 1;
  let isSaving = false;
  let activeSwapMenuFrame = null;

  function markDirty() {
    state.editorDirty = true;
  }

  function clearDirty() {
    state.editorDirty = false;
  }

  function updatePairDatalist() {
    const pairSet = new Set(DEFAULT_PAIRS);
    for (const p of state.customPairs) pairSet.add(p.toUpperCase());
    for (const m of state.playbooksMeta) {
      if (m.pair) pairSet.add(m.pair.toUpperCase());
    }
    pairsDatalist.innerHTML = [...pairSet]
      .sort((a, b) => a.localeCompare(b))
      .map((p) => `<option value="${escapeHtml(p)}"></option>`)
      .join('');
  }

  function renderPresetButtons() {
    if (!presetsGroup) return;
    presetsGroup.innerHTML = Object.entries(PRESETS).map(([key, cfg]) => `
      <button type="button" class="btn-preset" data-preset="${key}">
        <span class="preset-name">${escapeHtml(cfg.label)}</span>
        <span class="preset-tfs">${cfg.tfs.join(' / ')}</span>
      </button>
    `).join('');
  }

  function highlightMatchingPreset() {
    const current = [1, 2, 3, 4].map((i) => document.getElementById(`edit-tf-${i}`).value);
    presetsGroup?.querySelectorAll('.btn-preset').forEach((btn) => {
      const p = PRESETS[btn.dataset.preset];
      const match = p && p.tfs.every((tf, idx) => tf === current[idx]);
      btn.classList.toggle('active', Boolean(match));
    });
  }

  function renderTagChips() {
    if (!tagsSuggestRow) return;
    const activeTags = new Set(parseTags(editTags.value).map((t) => t.toLowerCase()));
    tagsSuggestRow.innerHTML = SUGGESTED_TAGS.map((tag) => {
      const isActive = activeTags.has(tag.toLowerCase());
      return `<button type="button" class="tag-suggest-btn ${isActive ? 'active' : ''}" data-tag="${escapeHtml(tag)}">${escapeHtml(tag)}</button>`;
    }).join('');
  }

  function updateFramePreviewUi(frameIndex) {
    const key = `f${frameIndex}`;
    const data = frameImages[key];
    const idleState = document.getElementById(`upload-idle-${frameIndex}`);
    const previewState = document.getElementById(`upload-preview-${frameIndex}`);
    const previewImg = document.getElementById(`preview-img-${frameIndex}`);
    const sizePill = document.getElementById(`img-size-${frameIndex}`);
    const swapBtn = document.getElementById(`btn-swap-img-${frameIndex}`);
    const dropzone = document.getElementById(`dropzone-${frameIndex}`);

    // Show unambiguous badge if full-res image wasn't loaded (offline/stale) so user knows it is protected
    let protBadge = dropzone?.querySelector('.protected-img-badge');
    if (data.missingRemote) {
      if (!protBadge && dropzone) {
        protBadge = document.createElement('div');
        protBadge.className = 'protected-img-badge';
        protBadge.textContent = 'Ảnh gốc chưa tải — sẽ giữ nguyên trên Cloud khi lưu';
        dropzone.appendChild(protBadge);
      }
    } else if (protBadge) {
      protBadge.remove();
    }

    const displaySrc = data.image || data.thumb || '';
    const hasDisplayable = Boolean((displaySrc && isSafeImageSrc(displaySrc)) || data.missingRemote);
    if (hasDisplayable) {
      if (displaySrc && isSafeImageSrc(displaySrc)) {
        previewImg.src = displaySrc;
        previewImg.classList.remove('hidden');
      } else {
        previewImg.removeAttribute('src');
        previewImg.classList.add('hidden');
      }
      idleState.classList.add('hidden');
      previewState.classList.remove('hidden');
      if (sizePill) {
        sizePill.textContent = data.missingRemote
          ? 'Đang bảo vệ ảnh cũ'
          : (data.ratioLabel || (data.sizeBytes ? formatBytes(data.sizeBytes) : ''));
        sizePill.classList.toggle('hidden', !sizePill.textContent);
      }
      if (swapBtn) swapBtn.classList.toggle('hidden', Boolean(data.missingRemote));
    } else {
      previewImg.removeAttribute('src');
      previewImg.classList.remove('hidden');
      previewState.classList.add('hidden');
      idleState.classList.remove('hidden');
      if (sizePill) {
        sizePill.textContent = '';
        sizePill.classList.add('hidden');
      }
      if (swapBtn) swapBtn.classList.add('hidden');
    }
  }

  function clearFrameImage(frameIndex) {
    frameImages[`f${frameIndex}`] = { image: '', thumb: '', sizeBytes: 0, ratioLabel: '', missingRemote: false, touched: true };
    const fileInput = document.getElementById(`file-input-${frameIndex}`);
    if (fileInput) fileInput.value = '';
    updateFramePreviewUi(frameIndex);
    markDirty();
  }

  function swapFrames(a, b) {
    if (a === b || a < 1 || a > 4 || b < 1 || b > 4) return;
    const keyA = `f${a}`;
    const keyB = `f${b}`;
    if (frameImages[keyA].missingRemote || frameImages[keyB].missingRemote) {
      showToast('Không thể đổi chỗ khung chưa tải ảnh gốc về máy', 'error');
      return;
    }
    const tmp = frameImages[keyA];
    frameImages[keyA] = { ...frameImages[keyB], touched: true };
    frameImages[keyB] = { ...tmp, touched: true };
    updateFramePreviewUi(a);
    updateFramePreviewUi(b);
    markDirty();
    showToast(`Đã đổi chỗ ảnh Khung ${a} và Khung ${b}`, 'info');
  }

  async function handleImageFile(fileOrUrl, frameIndex) {
    if (!fileOrUrl) return;
    if (typeof fileOrUrl !== 'string' && (!fileOrUrl.type || !fileOrUrl.type.startsWith('image/'))) {
      showToast('Tệp được chọn không phải là hình ảnh', 'error');
      return;
    }

    const dropzone = document.getElementById(`dropzone-${frameIndex}`);
    dropzone?.classList.add('is-processing');

    try {
      const out = await processChartImage(fileOrUrl, { skipFullIfSmaller: false });
      const savedPct = out.originalBytes > out.compressedBytes
        ? Math.round(((out.originalBytes - out.compressedBytes) / out.originalBytes) * 100)
        : 0;

      frameImages[`f${frameIndex}`] = {
        image: out.image,
        thumb: out.thumb,
        sizeBytes: out.compressedBytes,
        ratioLabel: savedPct >= 10
          ? `${formatBytes(out.compressedBytes)} (-${savedPct}%)`
          : formatBytes(out.compressedBytes),
        missingRemote: false,
        touched: true
      };

      updateFramePreviewUi(frameIndex);
      markDirty();
      showToast(
        savedPct >= 15
          ? `Khung ${frameIndex}: đã nén ${formatBytes(out.compressedBytes)} (giảm ${savedPct}%)`
          : `Đã nạp ảnh Khung ${frameIndex} (${formatBytes(out.compressedBytes)})`,
        'success'
      );
    } catch (err) {
      console.error('Lỗi xử lý ảnh:', err);
      showToast('Không thể đọc/nén hình ảnh này', 'error');
    } finally {
      dropzone?.classList.remove('is-processing');
    }
  }

  function applyPreset(presetKey, announce = true) {
    const preset = PRESETS[presetKey];
    if (!preset) return;
    for (let i = 1; i <= 4; i++) {
      const select = document.getElementById(`edit-tf-${i}`);
      if (select) select.value = preset.tfs[i - 1];
    }
    highlightMatchingPreset();
    if (announce) {
      markDirty();
      showToast(`Đã gán bộ khung ${preset.label} (${preset.tfs.join(' / ')})`, 'info');
    }
  }

  async function open({ mode = 'create', id = null, duplicateFrom = null } = {}) {
    form.reset();
    updatePairDatalist();
    renderPresetButtons();

    for (let i = 1; i <= 4; i++) {
      frameImages[`f${i}`] = { image: '', thumb: '', sizeBytes: 0, ratioLabel: '', missingRemote: false, touched: false };
      updateFramePreviewUi(i);
      document.getElementById(`edit-note-${i}`).value = '';
    }

    if (mode === 'edit' && id) {
      const item = await cloudSync.ensurePlaybookImages(id) || await playbookDB.getFullById(id);
      if (!item) {
        showToast('Không tìm thấy mô hình để chỉnh sửa', 'error');
        return false;
      }

      state.editingId = item.id;
      heading.textContent = 'Chỉnh Sửa Mô Hình';
      editIdInput.value = item.id;
      editTitle.value = item.title || '';
      editPair.value = item.pair || 'XAU';
      editPosition.value = item.position || 'BUY';
      editOutcome.value = item.outcome || 'Quan sát';
      editRr.value = item.rr || '';
      editTags.value = Array.isArray(item.tags) ? item.tags.join(', ') : '';

      let protectedCount = 0;
      for (let i = 1; i <= 4; i++) {
        const f = item.frames?.[`f${i}`] || {};
        if (f.timeframe) document.getElementById(`edit-tf-${i}`).value = f.timeframe;
        document.getElementById(`edit-note-${i}`).value = f.note || '';
        const isMissingRemote = Boolean(f.hasImage && !f.image);
        if (isMissingRemote) protectedCount++;
        frameImages[`f${i}`] = {
          image: f.image || '',
          thumb: f.thumb || '',
          sizeBytes: f.sizeBytes || 0,
          ratioLabel: f.sizeBytes ? formatBytes(f.sizeBytes) : '',
          missingRemote: isMissingRemote,
          touched: false
        };
        updateFramePreviewUi(i);
      }
      if (protectedCount > 0) {
        showToast(`Chưa tải được ${protectedCount} ảnh gốc — ảnh cũ trên Cloud sẽ được bảo vệ khi lưu`, 'info', { duration: 4800 });
      }
    } else if (mode === 'duplicate' && duplicateFrom) {
      state.editingId = null;
      heading.textContent = 'Nhân Bản Mô Hình';
      editIdInput.value = '';
      editTitle.value = `${duplicateFrom.title || 'Mô hình'} (Bản sao)`;
      editPair.value = duplicateFrom.pair || 'XAU';
      editPosition.value = duplicateFrom.position || 'BUY';
      editOutcome.value = 'Quan sát';
      editRr.value = duplicateFrom.rr || '';
      editTags.value = Array.isArray(duplicateFrom.tags) ? duplicateFrom.tags.join(', ') : '';

      for (let i = 1; i <= 4; i++) {
        const f = duplicateFrom.frames?.[`f${i}`] || {};
        if (f.timeframe) document.getElementById(`edit-tf-${i}`).value = f.timeframe;
        document.getElementById(`edit-note-${i}`).value = f.note || '';
        frameImages[`f${i}`] = {
          image: f.image || '',
          thumb: f.thumb || '',
          sizeBytes: f.sizeBytes || 0,
          ratioLabel: f.sizeBytes ? formatBytes(f.sizeBytes) : '',
          missingRemote: false,
          touched: Boolean(f.image)
        };
        updateFramePreviewUi(i);
      }
    } else {
      state.editingId = null;
      heading.textContent = 'Thêm Mới Mô Hình';
      editIdInput.value = '';
      editTitle.value = '';
      editPair.value = 'XAU';
      editPosition.value = 'BUY';
      editOutcome.value = 'Thắng';
      editRr.value = '';
      editTags.value = '';
      applyPreset('swing', false);
    }

    highlightMatchingPreset();
    renderTagChips();
    clearDirty();
    if (mode === 'duplicate') markDirty();
    lastFocusedFrame = 1;
    return true;
  }

  async function confirmDiscardIfDirty() {
    if (!state.editorDirty) return true;
    return showConfirmModal({
      title: 'Chưa lưu thay đổi',
      message: 'Bạn có thay đổi chưa lưu trong biểu mẫu. Thoát bây giờ sẽ mất các chỉnh sửa vừa rồi.',
      confirmText: 'Thoát không lưu',
      cancelText: 'Ở lại sửa tiếp',
      danger: true
    });
  }

  function setSavingState(saving) {
    isSaving = saving;
    [btnSubmitTop, btnSubmitBottom].forEach((btn) => {
      if (!btn) return;
      btn.disabled = saving;
      const span = btn.querySelector('span');
      if (span) span.textContent = saving ? 'ĐANG LƯU...' : 'LƯU MÔ HÌNH';
    });
  }

  async function handleSubmit(e) {
    e.preventDefault();
    if (isSaving) return;

    const title = editTitle.value.trim();
    if (!title) {
      showToast('Vui lòng nhập tiêu đề mẫu', 'error');
      editTitle.focus();
      return;
    }

    const pair = (editPair.value || 'XAU').trim().toUpperCase();
    if (!DEFAULT_PAIRS.includes(pair) && !state.customPairs.includes(pair)) {
      state.customPairs.push(pair);
      await playbookDB.setSetting('custom_pairs', state.customPairs);
    }

    const frames = {};
    const protectedFrames = [];
    const changedImageKeys = [];
    for (let i = 0; i < FRAME_KEYS.length; i++) {
      const key = FRAME_KEYS[i];
      const idx = i + 1;
      const imgData = frameImages[key];
      if (imgData.missingRemote) protectedFrames.push(key);
      else if (imgData.touched) changedImageKeys.push(key);

      frames[key] = {
        role: FRAME_ROLES[key],
        timeframe: document.getElementById(`edit-tf-${idx}`).value,
        image: imgData.image || '',
        thumb: imgData.thumb || '',
        hasImage: Boolean(imgData.image || imgData.missingRemote),
        sizeBytes: imgData.sizeBytes || 0,
        note: document.getElementById(`edit-note-${idx}`).value.trim()
      };
    }

    const playbook = {
      id: editIdInput.value || null,
      title,
      pair,
      position: editPosition.value,
      outcome: editOutcome.value,
      rr: editRr.value.trim(),
      tags: parseTags(editTags.value),
      frames
    };

    setSavingState(true);
    try {
      const saveResult = (playbook.id && protectedFrames.length > 0)
        ? await playbookDB.savePartialUpdate(playbook, { protectedFrames, changedImageKeys })
        : await playbookDB.saveFull(playbook, {
            preserveTimestamp: false,
            fromRemote: false,
            queueSync: true
          });
      const { full } = saveResult;
      clearDirty();

      // Push immediately in background; honest toast if offline/error
      cloudSync.notifyLocalMutation().then((res) => {
        if (!res.ok && !res.offline) {
          showToast(res.message, 'error', { duration: 4200 });
        }
      });

      showToast(
        navigator.onLine ? 'Đã lưu mô hình thành công' : 'Đã lưu trên máy (sẽ tự đồng bộ khi có mạng)',
        'success'
      );
      onSaved(full.id);
    } catch (err) {
      console.error('Lỗi khi lưu mô hình:', err);
      showToast('Lỗi khi lưu vào cơ sở dữ liệu máy', 'error');
    } finally {
      setSavingState(false);
    }
  }

  function closeSwapPopover() {
    document.querySelectorAll('.swap-popover').forEach((el) => el.remove());
    activeSwapMenuFrame = null;
  }

  function openSwapPopover(btn, frameIndex) {
    if (activeSwapMenuFrame === frameIndex) {
      closeSwapPopover();
      return;
    }
    closeSwapPopover();
    activeSwapMenuFrame = frameIndex;

    const pop = document.createElement('div');
    pop.className = 'swap-popover';
    pop.innerHTML = `<div class="swap-popover-title">Đổi ảnh sang:</div>` +
      [1, 2, 3, 4]
        .filter((i) => i !== frameIndex)
        .map((i) => `<button type="button" class="swap-popover-item" data-target="${i}">Khung ${i} (${FRAME_ROLES[`f${i}`]})</button>`)
        .join('');

    pop.addEventListener('click', (e) => {
      e.stopPropagation();
      const targetBtn = e.target.closest('.swap-popover-item');
      if (targetBtn) {
        const target = parseInt(targetBtn.dataset.target, 10);
        swapFrames(frameIndex, target);
        closeSwapPopover();
      }
    });

    btn.parentElement.appendChild(pop);
  }

  function setupDropzone(frameIndex) {
    const dropzone = document.getElementById(`dropzone-${frameIndex}`);
    const fileInput = document.getElementById(`file-input-${frameIndex}`);
    const previewImg = document.getElementById(`preview-img-${frameIndex}`);
    const swapBtn = document.getElementById(`btn-swap-img-${frameIndex}`);

    dropzone.addEventListener('focusin', () => {
      lastFocusedFrame = frameIndex;
    });

    dropzone.addEventListener('click', (e) => {
      lastFocusedFrame = frameIndex;
      if (e.target.closest('.btn-file-pick') || e.target.closest('.btn-change-img')) {
        fileInput.click();
      } else if (e.target.closest('.btn-remove-img')) {
        clearFrameImage(frameIndex);
      } else if (e.target.closest('.btn-swap-img')) {
        e.stopPropagation();
        openSwapPopover(swapBtn, frameIndex);
      } else {
        dropzone.focus();
      }
    });

    fileInput.addEventListener('change', () => {
      if (fileInput.files && fileInput.files[0]) {
        handleImageFile(fileInput.files[0], frameIndex);
      }
    });

    // Enable dragging preview image to swap frames
    if (previewImg) {
      previewImg.draggable = true;
      previewImg.addEventListener('dragstart', (e) => {
        if (!frameImages[`f${frameIndex}`].image) {
          e.preventDefault();
          return;
        }
        dragSourceFrame = frameIndex;
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/x-playbook-frame', String(frameIndex));
        dropzone.classList.add('is-dragging-source');
      });
      previewImg.addEventListener('dragend', () => {
        dragSourceFrame = null;
        document.querySelectorAll('.upload-dropzone').forEach((d) => {
          d.classList.remove('is-dragging-source', 'dragover', 'drag-swap-target');
        });
      });
    }

    dropzone.addEventListener('dragover', (e) => {
      e.preventDefault();
      if (dragSourceFrame && dragSourceFrame !== frameIndex) {
        dropzone.classList.add('drag-swap-target');
      } else {
        dropzone.classList.add('dragover');
      }
    });

    dropzone.addEventListener('dragleave', () => {
      dropzone.classList.remove('dragover', 'drag-swap-target');
    });

    dropzone.addEventListener('drop', (e) => {
      e.preventDefault();
      dropzone.classList.remove('dragover', 'drag-swap-target');

      const srcFrameAttr = e.dataTransfer?.getData('text/x-playbook-frame');
      const srcFrame = srcFrameAttr ? parseInt(srcFrameAttr, 10) : dragSourceFrame;
      if (srcFrame && srcFrame !== frameIndex) {
        swapFrames(srcFrame, frameIndex);
        dragSourceFrame = null;
        return;
      }

      if (e.dataTransfer?.files && e.dataTransfer.files[0]) {
        handleImageFile(e.dataTransfer.files[0], frameIndex);
      }
    });
  }

  // Global form events
  form.addEventListener('submit', handleSubmit);

  form.addEventListener('input', (e) => {
    if (e.target.id === 'edit-tags') renderTagChips();
    markDirty();
  });

  form.addEventListener('change', (e) => {
    if (e.target.classList.contains('tf-select')) highlightMatchingPreset();
    markDirty();
  });

  presetsGroup?.addEventListener('click', (e) => {
    const btn = e.target.closest('.btn-preset');
    if (btn) applyPreset(btn.dataset.preset, true);
  });

  tagsSuggestRow?.addEventListener('click', (e) => {
    const btn = e.target.closest('.tag-suggest-btn');
    if (!btn) return;
    const tag = btn.dataset.tag;
    const current = parseTags(editTags.value);
    const existsIdx = current.findIndex((t) => t.toLowerCase() === tag.toLowerCase());
    if (existsIdx >= 0) current.splice(existsIdx, 1);
    else current.push(tag);
    editTags.value = current.join(', ');
    renderTagChips();
    markDirty();
  });

  // Mobile quick jump tabs in Editor
  editorMobileTabs?.addEventListener('click', (e) => {
    const btn = e.target.closest('.m-tab-btn');
    if (!btn) return;
    const idx = parseInt(btn.dataset.frameIndex, 10);
    editorMobileTabs.querySelectorAll('.m-tab-btn').forEach((b) => {
      b.classList.toggle('active', b === btn);
    });
    const box = document.getElementById(`edit-box-${idx}`);
    if (box) box.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });

  const handleCancelClick = async () => {
    const ok = await confirmDiscardIfDirty();
    if (!ok) return;
    clearDirty();
    onCancel();
  };

  btnCancelTop?.addEventListener('click', handleCancelClick);
  btnCancelBottom?.addEventListener('click', handleCancelClick);

  document.addEventListener('click', () => closeSwapPopover());

  for (let i = 1; i <= 4; i++) setupDropzone(i);

  // Unified paste listener (only active in Editor view)
  document.addEventListener('paste', (e) => {
    if (state.view !== 'editor') return;
    const activeEl = document.activeElement;
    if (activeEl && (activeEl.tagName === 'TEXTAREA' || (activeEl.tagName === 'INPUT' && activeEl.type === 'text'))) {
      return;
    }

    const items = e.clipboardData?.items;
    if (!items) return;
    let imageFile = null;
    for (const item of items) {
      if (item.type && item.type.startsWith('image/')) {
        imageFile = item.getAsFile();
        break;
      }
    }
    if (!imageFile) return;

    e.preventDefault();
    let targetFrame = null;
    const focused = document.querySelector('.upload-dropzone:focus, .upload-dropzone:focus-within');
    if (focused) {
      targetFrame = parseInt(focused.id.replace('dropzone-', ''), 10);
    } else {
      for (let f = 1; f <= 4; f++) {
        if (!frameImages[`f${f}`].image) {
          targetFrame = f;
          break;
        }
      }
      if (!targetFrame) targetFrame = lastFocusedFrame || 1;
    }
    handleImageFile(imageFile, targetFrame);
  });

  // Keyboard shortcut: Ctrl+S / Cmd+S saves immediately while editing
  document.addEventListener('keydown', (e) => {
    if (state.view !== 'editor') return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      if (!isSaving && typeof form.requestSubmit === 'function') {
        form.requestSubmit();
      } else if (!isSaving) {
        handleSubmit(e);
      }
    }
  });

  // Warn before closing browser tab with unsaved edits
  window.addEventListener('beforeunload', (e) => {
    if (state.view === 'editor' && state.editorDirty) {
      e.preventDefault();
      e.returnValue = '';
    }
  });

  return {
    init: async () => {
      const savedPairs = await playbookDB.getSetting('custom_pairs', []);
      state.customPairs = Array.isArray(savedPairs) ? savedPairs : [];
      renderPresetButtons();
    },
    open,
    confirmDiscardIfDirty,
    clearDirty
  };
}

