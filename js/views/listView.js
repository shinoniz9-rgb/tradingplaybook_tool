/**
 * Trading Playbook - Library List View
 * Features: fast meta-only rendering, pagination ("Hiện thêm"), lazy cloud thumbnails,
 * debounced search, dynamic pairs, sort, reset filters, mini-stats, Event Delegation,
 * and preserved DOM fingerprint on back-swipe (zero iOS Safari blank paint).
 */

import { playbookDB } from '../db.js';
import { state } from '../state.js';
import { cloudSync } from '../sync.js';
import {
  FRAME_KEYS,
  debounce,
  escapeHtml,
  formatDate,
  getOutcomeClass,
  getPairClass,
  safeImageAttr
} from '../ui/dom.js';
import { icons } from '../ui/icons.js';

const PAGE_SIZE = 30;
const OUTCOME_SORT_ORDER = { 'Thắng': 1, 'Hòa': 2, 'Quan sát': 3, 'Thua': 4 };

export function createListView({ onOpenDetail, onOpenEditor, onDelete }) {
  const container = document.getElementById('playbooks-container');
  const loadMoreWrap = document.getElementById('list-load-more-wrap');
  const btnLoadMore = document.getElementById('btn-load-more');
  const emptyState = document.getElementById('empty-state');
  const emptyTitle = document.getElementById('empty-title');
  const emptyDesc = document.getElementById('empty-desc');
  const listCountBadge = document.getElementById('list-count-badge');
  const miniStatsBar = document.getElementById('mini-stats-bar');

  const filterSearch = document.getElementById('filter-search');
  const btnClearSearch = document.getElementById('btn-clear-search');
  const filterPair = document.getElementById('filter-pair');
  const filterPosition = document.getElementById('filter-position');
  const filterOutcome = document.getElementById('filter-outcome');
  const filterSort = document.getElementById('filter-sort');
  const btnResetFilters = document.getElementById('btn-reset-filters');

  let visibleLimit = PAGE_SIZE;
  let lastMetaFingerprint = null;

  function computeMetaFingerprint(list) {
    return list.map((m) => {
      const f = m.frames || {};
      const sig = FRAME_KEYS.map((k) => `${f[k]?.timeframe || ''}:${f[k]?.hasImage ? 1 : 0}:${(f[k]?.thumb || '').length}`).join(',');
      return `${m.id}:${m.updatedAt || 0}:${m.title || ''}:${m.pair || ''}:${m.position || ''}:${m.outcome || ''}:${m.rr || ''}:${(m.tags || []).join(',')}:${sig}`;
    }).join('|');
  }

  function updatePairOptions() {
    const prev = filterPair.value || 'ALL';
    const pairSet = new Set(['XAU', 'BTC']);
    for (const item of state.playbooksMeta) {
      if (item.pair) pairSet.add(item.pair.toUpperCase());
    }
    const sorted = [...pairSet].sort((a, b) => a.localeCompare(b));
    filterPair.innerHTML = `<option value="ALL">Tất cả</option>` +
      sorted.map((p) => `<option value="${escapeHtml(p)}">${escapeHtml(p)}</option>`).join('');
    filterPair.value = pairSet.has(prev) ? prev : 'ALL';
  }

  function hasActiveFilters() {
    return Boolean(
      (filterSearch.value || '').trim() ||
      filterPair.value !== 'ALL' ||
      filterPosition.value !== 'ALL' ||
      filterOutcome.value !== 'ALL'
    );
  }

  function getFilteredAndSorted() {
    const query = (filterSearch.value || '').trim().toLowerCase();
    const pair = filterPair.value;
    const position = filterPosition.value;
    const outcome = filterOutcome.value;

    const filtered = state.playbooksMeta.filter((item) => {
      if (pair !== 'ALL' && (item.pair || '').toUpperCase() !== pair) return false;
      if (position !== 'ALL' && item.position !== position) return false;
      if (outcome !== 'ALL' && item.outcome !== outcome) return false;
      if (query) {
        const titleHit = (item.title || '').toLowerCase().includes(query);
        const pairHit = (item.pair || '').toLowerCase().includes(query);
        const tagHit = Array.isArray(item.tags) && item.tags.some((t) => t.toLowerCase().includes(query));
        const noteHit = FRAME_KEYS.some((k) => (item.frames?.[k]?.note || '').toLowerCase().includes(query));
        if (!titleHit && !pairHit && !tagHit && !noteHit) return false;
      }
      return true;
    });

    const sortMode = state.sortBy || 'newest';
    filtered.sort((a, b) => {
      switch (sortMode) {
        case 'oldest':
          return (a.updatedAt || 0) - (b.updatedAt || 0);
        case 'title':
          return (a.title || '').localeCompare(b.title || '', 'vi');
        case 'outcome': {
          const diff = (OUTCOME_SORT_ORDER[a.outcome] || 9) - (OUTCOME_SORT_ORDER[b.outcome] || 9);
          return diff !== 0 ? diff : (b.updatedAt || 0) - (a.updatedAt || 0);
        }
        case 'newest':
        default:
          return (b.updatedAt || 0) - (a.updatedAt || 0);
      }
    });

    return filtered;
  }

  function renderMiniStats(items) {
    if (!miniStatsBar) return;
    if (state.playbooksMeta.length === 0) {
      miniStatsBar.classList.add('hidden');
      return;
    }
    miniStatsBar.classList.remove('hidden');

    let win = 0;
    let loss = 0;
    let be = 0;
    let obs = 0;
    for (const item of items) {
      if (item.outcome === 'Thắng') win++;
      else if (item.outcome === 'Thua') loss++;
      else if (item.outcome === 'Hòa') be++;
      else obs++;
    }
    const decided = win + loss;
    const winrate = decided > 0 ? `${((win / decided) * 100).toFixed(0)}%` : '—';

    miniStatsBar.innerHTML = `
      <span class="stat-pill">Tổng <strong>${items.length}</strong></span>
      <span class="stat-pill stat-win">Thắng <strong>${win}</strong></span>
      <span class="stat-pill stat-loss">Thua <strong>${loss}</strong></span>
      <span class="stat-pill stat-be">Hòa <strong>${be}</strong></span>
      <span class="stat-pill stat-obs">Quan sát <strong>${obs}</strong></span>
      <span class="stat-pill stat-wr">Winrate <strong>${winrate}</strong></span>
    `;
  }

  function renderCards(items) {
    container.innerHTML = '';

    if (items.length === 0) {
      emptyState.classList.remove('hidden');
      loadMoreWrap?.classList.add('hidden');
      if (state.playbooksMeta.length === 0) {
        emptyTitle.textContent = 'Chưa có mô hình nào';
        emptyDesc.textContent = state.readOnly
          ? 'Thư viện hiện chưa có mô hình nào.'
          : 'Hãy thêm mô hình đầu tiên của bạn để bắt đầu lưu trữ và ôn tập đa khung thời gian.';
      } else {
        emptyTitle.textContent = 'Không tìm thấy mô hình phù hợp';
        emptyDesc.textContent = 'Thử đổi từ khóa tìm kiếm hoặc bấm "Đặt lại lọc" để xem toàn bộ thư viện.';
      }
      return;
    }

    emptyState.classList.add('hidden');
    const visibleItems = items.slice(0, visibleLimit);
    const remaining = items.length - visibleItems.length;
    if (loadMoreWrap && btnLoadMore) {
      loadMoreWrap.classList.toggle('hidden', remaining <= 0);
      if (remaining > 0) btnLoadMore.textContent = `Hiện thêm ${Math.min(PAGE_SIZE, remaining)} / ${remaining} mô hình`;
    }

    const frag = document.createDocumentFragment();
    const missingThumbIds = [];

    for (const item of visibleItems) {
      const card = document.createElement('article');
      card.className = 'playbook-summary-card';
      card.dataset.id = item.id;
      card.tabIndex = 0;
      card.setAttribute('role', 'button');

      const f1 = item.frames?.f1?.timeframe || '1D - H4';
      const f2 = item.frames?.f2?.timeframe || 'H4';
      const f3 = item.frames?.f3?.timeframe || 'H1';
      const f4 = item.frames?.f4?.timeframe || 'M15';
      const tfSeq = `${f1} • ${f2} • ${f3} • ${f4}`;
      const safeId = escapeHtml(item.id);
      const pairClass = getPairClass(item.pair);
      const posClass = item.position === 'SELL' ? 'sell' : 'buy';
      const outcomeClass = getOutcomeClass(item.outcome);
      const tags = Array.isArray(item.tags) ? item.tags.slice(0, 3) : [];
      const extraTagCount = Array.isArray(item.tags) && item.tags.length > 3 ? item.tags.length - 3 : 0;

      let needsRemoteThumb = false;
      const cellsHtml = FRAME_KEYS.map((key, idx) => {
        const f = item.frames?.[key];
        const thumbAttr = safeImageAttr(f?.thumb || '');
        if (thumbAttr) {
          return `<div class="mini-preview-cell"><img src="${thumbAttr}" alt="Khung ${idx + 1}" class="mini-preview-img" decoding="async"></div>`;
        }
        if (f?.hasImage) {
          needsRemoteThumb = true;
          return `<div class="mini-preview-cell"><div class="mini-preview-empty mini-preview-loading">IMG</div></div>`;
        }
        return `<div class="mini-preview-cell"><div class="mini-preview-empty">F${idx + 1}</div></div>`;
      }).join('');
      if (needsRemoteThumb) missingThumbIds.push(item.id);

      const editButtons = state.readOnly ? '' : `
        <button class="btn-card-action write-action" data-action="edit" data-id="${safeId}" type="button" title="Chỉnh sửa">
          ${icons.edit(13)}<span>Sửa</span>
        </button>
        <button class="btn-card-action danger write-action" data-action="delete" data-id="${safeId}" type="button" title="Xóa mô hình">
          ${icons.trash(13)}<span>Xóa</span>
        </button>
      `;

      card.innerHTML = `
        <div class="card-top-badges">
          <span class="badge badge-pair ${pairClass}">${escapeHtml(item.pair || 'XAU')}</span>
          <span class="badge badge-pos ${posClass}">${escapeHtml(item.position || 'BUY')}</span>
          <span class="badge badge-outcome ${outcomeClass}">${escapeHtml(item.outcome || 'Quan sát')}</span>
          ${item.rr ? `<span class="badge badge-rr">R:R ${escapeHtml(item.rr)}</span>` : ''}
        </div>

        <h3 class="card-title-text">${escapeHtml(item.title || 'Mô hình không tên')}</h3>

        <div class="card-meta-line">
          <span class="card-tf-sequence">${escapeHtml(tfSeq)}</span>
          ${tags.map((t) => `<span class="tag-chip-mini">${escapeHtml(t)}</span>`).join('')}
          ${extraTagCount > 0 ? `<span class="tag-chip-mini tag-more">+${extraTagCount}</span>` : ''}
        </div>

        <div class="card-mini-preview">${cellsHtml}</div>

        <div class="card-footer">
          <span class="card-date">${escapeHtml(formatDate(item.updatedAt))}</span>
          <div class="card-actions-row">
            <button class="btn-card-action" data-action="view" data-id="${safeId}" type="button" title="Xem chi tiết">
              ${icons.eye(13)}<span>Xem</span>
            </button>
            ${editButtons}
          </div>
        </div>
      `;

      frag.appendChild(card);
    }

    container.appendChild(frag);

    // Lazily fetch missing preview thumbnails from `thumbs/` node (keeps `meta/` text-only)
    if (missingThumbIds.length > 0) {
      cloudSync.ensureThumbnails(missingThumbIds);
    }
  }

  function render({ resetPagination = false } = {}) {
    if (resetPagination) visibleLimit = PAGE_SIZE;
    updatePairOptions();
    const filtered = getFilteredAndSorted();
    state.filteredIds = filtered.map((x) => x.id);
    listCountBadge.textContent = `${filtered.length} / ${state.playbooksMeta.length} mô hình`;
    btnResetFilters.classList.toggle('hidden', !hasActiveFilters());
    renderMiniStats(filtered);
    renderCards(filtered);
  }

  async function refreshFromDB({ force = false } = {}) {
    const nextMeta = await playbookDB.getAllMeta();
    const nextFp = computeMetaFingerprint(nextMeta);
    state.playbooksMeta = nextMeta;

    // Avoid rebuilding identical DOM on back-swipe (prevents iOS Safari blank repaint)
    if (!force && nextFp === lastMetaFingerprint && (container.children.length > 0 || nextMeta.length === 0)) {
      return;
    }
    lastMetaFingerprint = nextFp;
    render({ resetPagination: false });
  }

  function resetFilters() {
    filterSearch.value = '';
    btnClearSearch.classList.add('hidden');
    filterPair.value = 'ALL';
    filterPosition.value = 'ALL';
    filterOutcome.value = 'ALL';
    render({ resetPagination: true });
  }

  container.addEventListener('click', (e) => {
    const actionBtn = e.target.closest('.btn-card-action');
    if (actionBtn) {
      e.stopPropagation();
      const id = actionBtn.dataset.id;
      const action = actionBtn.dataset.action;
      if (action === 'view') onOpenDetail(id);
      else if (action === 'edit' && !state.readOnly) onOpenEditor(id);
      else if (action === 'delete' && !state.readOnly) {
        const meta = state.playbooksMeta.find((x) => x.id === id);
        onDelete(id, meta?.title || '');
      }
      return;
    }
    const card = e.target.closest('.playbook-summary-card');
    if (card && card.dataset.id) onOpenDetail(card.dataset.id);
  });

  container.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      const card = e.target.closest('.playbook-summary-card');
      if (card && e.target === card && card.dataset.id) {
        e.preventDefault();
        onOpenDetail(card.dataset.id);
      }
    }
  });

  btnLoadMore?.addEventListener('click', () => {
    visibleLimit += PAGE_SIZE;
    render({ resetPagination: false });
  });

  const debouncedRender = debounce(() => render({ resetPagination: true }), 150);

  filterSearch.addEventListener('input', () => {
    btnClearSearch.classList.toggle('hidden', !filterSearch.value);
    debouncedRender();
  });

  btnClearSearch.addEventListener('click', () => {
    filterSearch.value = '';
    btnClearSearch.classList.add('hidden');
    debouncedRender.cancel();
    render({ resetPagination: true });
    filterSearch.focus();
  });

  filterPair.addEventListener('change', () => render({ resetPagination: true }));
  filterPosition.addEventListener('change', () => render({ resetPagination: true }));
  filterOutcome.addEventListener('change', () => render({ resetPagination: true }));

  if (filterSort) {
    filterSort.addEventListener('change', async () => {
      state.sortBy = filterSort.value;
      await playbookDB.setSetting('sort_by', state.sortBy);
      render({ resetPagination: true });
    });
  }

  btnResetFilters.addEventListener('click', resetFilters);

  return {
    init: async () => {
      const savedSort = await playbookDB.getSetting('sort_by', 'newest');
      state.sortBy = savedSort || 'newest';
      if (filterSort) filterSort.value = state.sortBy;
    },
    render,
    refreshFromDB,
    resetFilters
  };
}
