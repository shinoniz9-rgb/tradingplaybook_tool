/**
 * Trading Playbook - DOM, Formatting & Security Utilities
 */

export const SCHEMA_VERSION = 2;
export const FRAME_KEYS = ['f1', 'f2', 'f3', 'f4'];

export const FRAME_ROLES = {
  f1: 'Xu Hướng',
  f2: 'Mô Hình',
  f3: 'Liền Kề',
  f4: 'Cấu Trúc'
};

export const TIMEFRAMES = ['1M', '1W', '1D', 'H4', 'H2', 'H1', 'M30', 'M15', 'M10', 'M5', 'M1'];

// Frame 1 (Xu Hướng) uses a paired timeframe string such as "1D - H4"
export const PRESETS = {
  swing: { label: 'Swing', tfs: ['1D - H4', 'H4', 'H1', 'M15'] },
  intraday: { label: 'Intraday', tfs: ['H4 - H1', 'H1', 'M15', 'M5'] },
  scalp: { label: 'Scalp', tfs: ['H1 - M30', 'M30', 'M15', 'M5'] }
};

export const DEFAULT_PAIRS = ['XAU', 'BTC', 'EURUSD', 'GBPUSD', 'USDJPY', 'ETH', 'US30', 'NAS100'];

export const SUGGESTED_TAGS = [
  '2 Đáy',
  '2 Đỉnh',
  'Vai Đầu Vai',
  'Phân kỳ thường',
  'Phân kỳ ẩn',
  'Nêm',
  'Tam giác',
  'BOS / CHoCH',
  'Retest',
  'Pinbar'
];

export function splitTimeframePair(tf) {
  const parts = String(tf || '')
    .split(/\s*[-–—\/]\s*/)
    .map((p) => p.trim())
    .filter(Boolean);
  return [parts[0] || '1D', parts[1] || ''];
}

export function joinTimeframePair(first, second) {
  const a = String(first || '').trim();
  const b = String(second || '').trim();
  if (a && b && a !== b) return `${a} - ${b}`;
  return a || b || '1D';
}

export function escapeHtml(text) {
  if (text === null || text === undefined) return '';
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

export function isSafeImageSrc(src) {
  if (!src || typeof src !== 'string') return false;
  const trimmed = src.trim();
  if (/^data:image\/(png|jpe?g|webp|gif|bmp);base64,[A-Za-z0-9+/=\s]+$/i.test(trimmed)) {
    return true;
  }
  if (/^https?:\/\//i.test(trimmed)) return true;
  if (/^blob:/i.test(trimmed)) return true;
  return false;
}

export function safeImageAttr(src) {
  return isSafeImageSrc(src) ? escapeHtml(src.trim()) : '';
}

export function sanitizeId(id) {
  if (!id || typeof id !== 'string') return '';
  return id.trim().replace(/[.#$\[\]\/\\]/g, '_');
}

export function generateId() {
  const rand = Math.random().toString(36).slice(2, 8);
  return `pb_${Date.now()}_${rand}`;
}

export function debounce(fn, delay = 150) {
  let timer = null;
  const wrapped = (...args) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      fn(...args);
    }, delay);
  };
  wrapped.cancel = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };
  return wrapped;
}

export function formatDate(timestamp) {
  if (!timestamp) return '';
  try {
    return new Date(timestamp).toLocaleDateString('vi-VN', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric'
    });
  } catch {
    return '';
  }
}

export function formatDateTime(timestamp) {
  if (!timestamp) return '';
  try {
    return new Date(timestamp).toLocaleString('vi-VN', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit'
    });
  } catch {
    return '';
  }
}

export function formatBytes(bytes) {
  const num = Number(bytes) || 0;
  if (num <= 0) return '0 B';
  if (num < 1024) return `${num} B`;
  if (num < 1024 * 1024) return `${(num / 1024).toFixed(num < 10240 ? 1 : 0)} KB`;
  return `${(num / (1024 * 1024)).toFixed(2)} MB`;
}

export function estimateDataUrlBytes(dataUrl) {
  if (!dataUrl || typeof dataUrl !== 'string') return 0;
  const idx = dataUrl.indexOf(',');
  if (idx === -1) return dataUrl.length;
  const b64Len = dataUrl.length - idx - 1;
  return Math.max(0, Math.round((b64Len * 3) / 4));
}

export function getOutcomeClass(outcome) {
  switch (outcome) {
    case 'Thắng': return 'outcome-win';
    case 'Thua': return 'outcome-loss';
    case 'Hòa': return 'outcome-be';
    case 'Quan sát': return 'outcome-obs';
    default: return 'outcome-win';
  }
}

export function getPairClass(pair) {
  const p = String(pair || '').toUpperCase();
  if (p.includes('XAU') || p === 'GOLD') return 'xau';
  if (p.includes('BTC')) return 'btc';
  if (p.includes('ETH')) return 'eth';
  return 'other';
}

export function parseTags(raw) {
  if (Array.isArray(raw)) {
    return [...new Set(raw.map((t) => String(t).trim()).filter(Boolean))].slice(0, 12);
  }
  if (typeof raw !== 'string') return [];
  return [...new Set(raw.split(',').map((t) => t.trim()).filter(Boolean))].slice(0, 12);
}

export function isQuotaError(err) {
  return Boolean(err && (err.name === 'QuotaExceededError' || err.name === 'NS_ERROR_DOM_QUOTA_REACHED' || err.code === 22));
}

export function normalizePlaybook(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const framesIn = raw.frames || {};
  const frames = {};
  for (let i = 0; i < FRAME_KEYS.length; i++) {
    const key = FRAME_KEYS[i];
    const src = framesIn[key] || {};
    const image = typeof src.image === 'string' && isSafeImageSrc(src.image) ? src.image : '';
    const thumb = typeof src.thumb === 'string' && isSafeImageSrc(src.thumb) ? src.thumb : '';
    frames[key] = {
      role: src.role || FRAME_ROLES[key],
      timeframe: src.timeframe || PRESETS.swing.tfs[i],
      note: typeof src.note === 'string' ? src.note : '',
      image,
      thumb,
      hasImage: Boolean(image || src.hasImage),
      sizeBytes: Number(src.sizeBytes) || (image ? estimateDataUrlBytes(image) : 0)
    };
  }
  const now = Date.now();
  return {
    schemaVersion: SCHEMA_VERSION,
    id: sanitizeId(raw.id) || generateId(),
    title: typeof raw.title === 'string' ? raw.title.trim() : '',
    pair: typeof raw.pair === 'string' && raw.pair.trim() ? raw.pair.trim().toUpperCase() : 'XAU',
    position: raw.position === 'SELL' ? 'SELL' : 'BUY',
    outcome: ['Thắng', 'Thua', 'Hòa', 'Quan sát'].includes(raw.outcome) ? raw.outcome : 'Quan sát',
    rr: typeof raw.rr === 'string' ? raw.rr.trim().slice(0, 24) : '',
    tags: parseTags(raw.tags),
    createdAt: Number(raw.createdAt) || now,
    updatedAt: Number(raw.updatedAt) || now,
    frames
  };
}
