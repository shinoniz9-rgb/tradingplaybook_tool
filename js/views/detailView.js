/**
 * Trading Playbook - Detail View (4-Tier Top-Down Analysis)
 * Features:
 * - Instant metadata + thumbnail render followed by lazy full-image load
 * - Pure CSS scroll-snap + IntersectionObserver (zero double-snap jank on iOS)
 * - Fixed scroll reset ordering (switches view visible BEFORE scrolling)
 * - Prev / Next setup navigation + keyboard ArrowLeft/ArrowRight
 * - Duplicate setup action
 */

import { playbookDB } from '../db.js';
import { state } from '../state.js';
import { cloudSync } from '../sync.js';
import {
  FRAME_KEYS,
  FRAME_ROLES,
  debounce,
  escapeHtml,
  formatDate,
  getOutcomeClass,
  getPairClass,
  isSafeImageSrc
} from '../ui/dom.js';
import { icons } from '../ui/icons.js';

export function createDetailView({ onBack, onEdit, onDuplicate, onDelete, onOpenLightbox, onUpgradeLightbox, onNavigateId }) {
  const detailTitle = document.getElementById('detail-title');
  const detailBadgePair = document.getElementById('detail-badge-pair');
  const detailBadgePosition = document.getElementById('detail-badge-position');
  const detailBadgeOutcome = document.getElementById('detail-badge-outcome');
  const detailBadgeRr = document.getElementById('detail-badge-rr');
  const detailDate = document.getElementById('detail-date');
  const detailTagsRow = document.getElementById('detail-tags-row');

  const btnBack = document.getElementById('btn-detail-back');
  const btnEdit = document.getElementById('btn-detail-edit');
  const btnDuplicate = document.getElementById('btn-detail-duplicate');
  const btnDelete = document.getElementById('btn-detail-delete');
  const btnPrev = document.getElementById('btn-detail-prev');
  const btnNext = document.getElementById('btn-detail-next');
  const detailNavPosition = document.getElementById('detail-nav-position');

  const framesGrid = document.getElementById('detail-frames-grid');
  const mobileTabsBar = document.getElementById('mobile-tabs-bar');
  const btnModeSwipe = document.getElementById('btn-mode-swipe');
  const btnModeStack = document.getElementById('btn-mode-stack');
  const mobileSwipeHint = document.getElementById('mobile-swipe-hint');

  let frameObserver = null;
  let loadSeq = 0;

  function updatePrevNextUi(id) {
    const ids = state.filteredIds.length > 0 ? state.filteredIds : state.playbooksMeta.map((x) => x.id);
    const idx = ids.indexOf(id);
    const hasList = idx !== -1 && ids.length > 1;
    btnPrev.disabled = !hasList || idx <= 0;
    btnNext.disabled = !hasList || idx >= ids.length - 1;
    if (detailNavPosition) {
      detailNavPosition.textContent = idx !== -1 ? `${idx + 1} / ${ids.length}` : '—';
    }
  }

  function navigateAdjacent(delta) {
    if (!state.currentDetailId) return;
    const ids = state.filteredIds.length > 0 ? state.filteredIds : state.playbooksMeta.map((x) => x.id);
    const idx = ids.indexOf(state.currentDetailId);
    if (idx === -1) return;
    const nextIdx = idx + delta;
    if (nextIdx >= 0 && nextIdx < ids.length) {
      onNavigateId(ids[nextIdx]);
    }
  }

  function renderHeader(item) {
    detailTitle.textContent = item.title || 'Mô hình không tên';

    detailBadgePair.textContent = item.pair || 'XAU';
    detailBadgePair.className = `badge badge-pair ${getPairClass(item.pair)}`;

    detailBadgePosition.textContent = item.position || 'BUY';
    detailBadgePosition.className = `badge badge-pos ${item.position === 'SELL' ? 'sell' : 'buy'}`;

    detailBadgeOutcome.textContent = item.outcome || 'Quan sát';
    detailBadgeOutcome.className = `badge badge-outcome ${getOutcomeClass(item.outcome)}`;

    if (detailBadgeRr) {
      if (item.rr) {
        detailBadgeRr.textContent = `R:R ${item.rr}`;
        detailBadgeRr.classList.remove('hidden');
      } else {
        detailBadgeRr.classList.add('hidden');
      }
    }

    detailDate.textContent = formatDate(item.updatedAt);

    if (detailTagsRow) {
      const tags = Array.isArray(item.tags) ? item.tags : [];
      if (tags.length > 0) {
        detailTagsRow.innerHTML = tags
          .map((t) => `<span class="tag-chip">${icons.tag(12)}<span>${escapeHtml(t)}</span></span>`)
          .join('');
        detailTagsRow.classList.remove('hidden');
      } else {
        detailTagsRow.innerHTML = '';
        detailTagsRow.classList.add('hidden');
      }
    }

    updatePrevNextUi(item.id);
  }

  function renderFrames(item, { preferThumbFallback = true } = {}) {
    const frames = item.frames || {};
    for (let i = 0; i < FRAME_KEYS.length; i++) {
      const key = FRAME_KEYS[i];
      const idx = i + 1;
      const frame = frames[key] || {};

      const tfBadge = document.getElementById(`detail-tf-${idx}`);
      if (tfBadge) tfBadge.textContent = frame.timeframe || '-';

      const img = document.getElementById(`detail-img-${idx}`);
      const placeholder = document.querySelector(`#detail-card-${idx} .tf-img-empty-placeholder`);
      const loadingPill = document.querySelector(`#detail-card-${idx} .tf-img-loading-pill`);

      const fullSrc = frame.image && isSafeImageSrc(frame.image) ? frame.image : '';
      const thumbSrc = preferThumbFallback && frame.thumb && isSafeImageSrc(frame.thumb) ? frame.thumb : '';
      const displaySrc = fullSrc || thumbSrc;

      if (displaySrc) {
        img.src = displaySrc;
        img.classList.remove('hidden');
        img.dataset.isThumb = fullSrc ? '0' : '1';
        if (placeholder) placeholder.classList.add('hidden');
      } else {
        img.removeAttribute('src');
        img.classList.add('hidden');
        img.dataset.isThumb = '0';
        if (placeholder) {
          placeholder.textContent = frame.hasImage ? 'Đang tải ảnh từ Cloud...' : 'Không có ảnh';
          placeholder.classList.remove('hidden');
        }
      }

      if (loadingPill) {
        loadingPill.classList.toggle('hidden', !(frame.hasImage && !fullSrc));
      }

      const noteEl = document.getElementById(`detail-note-${idx}`);
      if (noteEl) {
        noteEl.textContent = frame.note || 'Không có ghi chú cho khung này.';
        noteEl.classList.toggle('is-empty', !frame.note);
      }

      // Sync mobile tab timeframe badge
      const tabTf = mobileTabsBar?.querySelector(`.m-tab-btn[data-frame-index="${idx}"] .m-tab-tf`);
      if (tabTf) tabTf.textContent = frame.timeframe || '';
    }
  }

  function setupFrameObserver() {
    if (frameObserver) {
      frameObserver.disconnect();
      frameObserver = null;
    }

    if (window.innerWidth >= 768 || typeof IntersectionObserver === 'undefined') return;

    const isStack = state.mobileDetailMode === 'stack';
    const options = isStack
      ? { root: null, rootMargin: '-140px 0px -55% 0px', threshold: 0 }
      : { root: framesGrid, threshold: 0.55 };

    frameObserver = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const idx = parseInt(entry.target.dataset.frame, 10);
        if (idx >= 1 && idx <= 4 && idx !== state.activeMobileFrameIndex) {
          updateActiveTabHighlight(idx);
        }
      }
    }, options);

    for (let i = 1; i <= 4; i++) {
      const card = document.getElementById(`detail-card-${i}`);
      if (card) frameObserver.observe(card);
    }
  }

  function updateActiveTabHighlight(index) {
    state.activeMobileFrameIndex = index;
    const btns = mobileTabsBar ? mobileTabsBar.querySelectorAll('.m-tab-btn') : [];
    btns.forEach((btn) => {
      const bi = parseInt(btn.dataset.frameIndex, 10);
      btn.classList.toggle('active', bi === index);
      btn.setAttribute('aria-selected', bi === index ? 'true' : 'false');
    });
  }

  function scrollToFrame(index, smooth = true) {
    updateActiveTabHighlight(index);
    if (window.innerWidth >= 768) return;
    const card = document.getElementById(`detail-card-${index}`);
    if (!card) return;

    if (state.mobileDetailMode === 'stack') {
      card.scrollIntoView({ behavior: smooth ? 'smooth' : 'auto', block: 'start' });
    } else {
      const left = card.offsetLeft - framesGrid.offsetLeft;
      framesGrid.scrollTo({ left, behavior: smooth ? 'smooth' : 'auto' });
    }
  }

  async function applyMode(mode, persist = true) {
    state.mobileDetailMode = mode === 'stack' ? 'stack' : 'swipe';
    const isStack = state.mobileDetailMode === 'stack';

    framesGrid.classList.toggle('stacked-mode', isStack);
    btnModeStack?.classList.toggle('active', isStack);
    btnModeSwipe?.classList.toggle('active', !isStack);

    if (mobileSwipeHint) {
      mobileSwipeHint.textContent = isStack
        ? 'Cuộn dọc cả 4 khung • Bấm tab để nhảy nhanh • Chạm ảnh để soi nến'
        : 'Vuốt ngang hoặc bấm tab đổi khung • Chạm ảnh để phóng to';
    }

    if (persist) {
      await playbookDB.setSetting('mobile_detail_mode', state.mobileDetailMode);
    }

    setupFrameObserver();
  }

  async function renderById(id, { resetFrame = true } = {}) {
    const seq = ++loadSeq;
    const localFull = await playbookDB.getFullById(id);
    if (!localFull) {
      return false;
    }

    state.currentDetailId = id;
    state.currentDetail = localFull;

    renderHeader(localFull);
    renderFrames(localFull, { preferThumbFallback: true });
    await applyMode(state.mobileDetailMode, false);

    // Wait a frame so view-detail is guaranteed visible before resetting scroll!
    requestAnimationFrame(() => {
      if (resetFrame) {
        framesGrid.scrollLeft = 0;
        updateActiveTabHighlight(1);
      }
      setupFrameObserver();
    });

    // Lazily fetch full-resolution images from Cloud if stale or missing locally
    const needsCloudImages = localFull.imagesStale || FRAME_KEYS.some((k) => localFull.frames?.[k]?.hasImage && !localFull.frames?.[k]?.image);
    if (needsCloudImages) {
      cloudSync.ensurePlaybookImages(id).then((fresh) => {
        if (seq !== loadSeq || state.currentDetailId !== id || !fresh) return;
        state.currentDetail = fresh;
        renderFrames(fresh, { preferThumbFallback: true });
        if (onUpgradeLightbox) onUpgradeLightbox(getLightboxItems());
      });
    }

    return true;
  }

  function getLightboxItems() {
    const pb = state.currentDetail;
    if (!pb) return [];
    return FRAME_KEYS.map((key, i) => {
      const f = pb.frames?.[key] || {};
      const src = f.image || f.thumb || '';
      return {
        src: isSafeImageSrc(src) ? src : '',
        title: `${i + 1}. ${FRAME_ROLES[key]} — ${pb.title || ''}`,
        timeframe: f.timeframe || '',
        note: f.note || '',
        index: i
      };
    });
  }

  // Bind UI events
  btnBack.addEventListener('click', onBack);
  btnEdit.addEventListener('click', () => {
    if (state.currentDetailId) onEdit(state.currentDetailId);
  });
  btnDuplicate.addEventListener('click', () => {
    if (state.currentDetail) onDuplicate(state.currentDetail);
  });
  btnDelete.addEventListener('click', () => {
    if (state.currentDetailId) onDelete(state.currentDetailId, state.currentDetail?.title || '');
  });

  btnPrev.addEventListener('click', () => navigateAdjacent(-1));
  btnNext.addEventListener('click', () => navigateAdjacent(1));

  btnModeSwipe?.addEventListener('click', () => applyMode('swipe', true));
  btnModeStack?.addEventListener('click', () => applyMode('stack', true));

  mobileTabsBar?.addEventListener('click', (e) => {
    const btn = e.target.closest('.m-tab-btn');
    if (!btn) return;
    const idx = parseInt(btn.dataset.frameIndex, 10);
    if (idx >= 1 && idx <= 4) scrollToFrame(idx, true);
  });

  for (let i = 1; i <= 4; i++) {
    const box = document.getElementById(`detail-img-box-${i}`);
    if (!box) continue;
    box.addEventListener('click', () => {
      const items = getLightboxItems();
      const target = items[i - 1];
      if (target && target.src) {
        onOpenLightbox(items, i - 1);
      }
    });
  }

  const onDebouncedResize = debounce(() => {
    if (state.view === 'detail') setupFrameObserver();
  }, 150);
  window.addEventListener('resize', onDebouncedResize);

  return {
    init: async () => {
      const savedMode = await playbookDB.getSetting('mobile_detail_mode', 'swipe');
      state.mobileDetailMode = savedMode === 'stack' ? 'stack' : 'swipe';
    },
    renderById,
    refreshIfOpen: async (id) => {
      if (state.view === 'detail' && state.currentDetailId && (!id || id === state.currentDetailId)) {
        const stillExists = await playbookDB.getMetaById(state.currentDetailId);
        if (!stillExists) {
          onBack();
          return;
        }
        await renderById(state.currentDetailId, { resetFrame: false });
      }
    },
    updatePrevNextUi: () => {
      if (state.view === 'detail' && state.currentDetailId) {
        updatePrevNextUi(state.currentDetailId);
      }
    },
    navigateAdjacent,
    teardown: () => {
      if (frameObserver) {
        frameObserver.disconnect();
        frameObserver = null;
      }
    }
  };
}

