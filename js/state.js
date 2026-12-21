/**
 * Trading Playbook - Centralized State, Read-Only Mode & Safe Hash Router
 */

export function isReadOnlyMode() {
  try {
    const params = new URLSearchParams(window.location.search);
    const val = (params.get('view') || params.get('readonly') || params.get('mode') || '').toLowerCase();
    return val === '1' || val === 'true' || val === 'view' || val === 'readonly';
  } catch {
    return false;
  }
}

export const state = {
  readOnly: isReadOnlyMode(),
  view: 'list', // 'list' | 'detail' | 'editor'
  playbooksMeta: [],
  filteredIds: [], // Current filtered & sorted IDs (drives Prev/Next review navigation)
  currentDetailId: null,
  currentDetail: null,
  editingId: null,
  editorDirty: false,
  listScrollY: 0,
  mobileDetailMode: 'swipe', // 'swipe' | 'stack'
  activeMobileFrameIndex: 1,
  sortBy: 'newest', // 'newest' | 'oldest' | 'title' | 'outcome'
  customPairs: []
};

export function parseHashRoute() {
  const raw = window.location.hash || '';
  const clean = raw.replace(/^#\/?/, '').trim();
  if (!clean) return { view: 'list', id: null };

  const parts = clean.split('/');
  const route = parts[0];
  let id = null;
  if (parts[1]) {
    try {
      id = decodeURIComponent(parts.slice(1).join('/'));
    } catch {
      // Malformed percent-encoding in shared URL — fall back safely instead of crashing
      return { view: 'list', id: null };
    }
  }

  if (route === 'detail' && id) return { view: 'detail', id };
  if (route === 'edit' && id) return { view: 'editor', id };
  if (route === 'new') return { view: 'editor', id: null };
  return { view: 'list', id: null };
}

export function buildHash(view, id = null) {
  if (view === 'detail' && id) return `#/detail/${encodeURIComponent(id)}`;
  if (view === 'editor' && id) return `#/edit/${encodeURIComponent(id)}`;
  if (view === 'editor') return '#/new';
  return '#/';
}

export function setHash(view, id = null, replace = false) {
  const target = buildHash(view, id);
  if (window.location.hash === target) return;
  if (replace) {
    history.replaceState(null, '', target);
  } else {
    history.pushState(null, '', target);
  }
}
