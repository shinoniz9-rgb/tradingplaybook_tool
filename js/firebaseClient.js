/**
 * Trading Playbook - Minimal Firebase RTDB REST Client
 * Handles URL construction, optional local auth token, timeout abort, and payload size guards.
 */

export const DEFAULT_FIREBASE_URL = 'https://aihoctap-4722c-default-rtdb.asia-southeast1.firebasedatabase.app';
export const MAX_RTDB_PAYLOAD_BYTES = 8 * 1024 * 1024; // Safety guard well below Firebase RTDB single-write limit

export class FirebaseClient {
  constructor(baseUrl = DEFAULT_FIREBASE_URL, authToken = '') {
    this.baseUrl = baseUrl;
    this.authToken = authToken;
  }

  configure({ baseUrl, authToken }) {
    if (baseUrl !== undefined) {
      this.baseUrl = (baseUrl && /^https:\/\//i.test(baseUrl))
        ? baseUrl.replace(/\/+$/, '')
        : DEFAULT_FIREBASE_URL;
    }
    if (authToken !== undefined) {
      this.authToken = typeof authToken === 'string' ? authToken.trim() : '';
    }
  }

  buildUrl(path, params = {}) {
    const url = new URL(`${this.baseUrl.replace(/\/+$/, '')}/${path}.json`);
    if (this.authToken) url.searchParams.set('auth', this.authToken);
    for (const [k, v] of Object.entries(params)) {
      url.searchParams.set(k, String(v));
    }
    return url.toString();
  }

  async request(path, options = {}, params = {}, timeoutMs = 15000) {
    if (typeof options.body === 'string' && options.body.length > MAX_RTDB_PAYLOAD_BYTES) {
      const err = new Error('Dữ liệu quá lớn (> 8 MB) — vui lòng nén ảnh trước khi đồng bộ.');
      err.status = 413;
      err.nonRetryable = true;
      throw err;
    }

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
        if (res.status === 413 || res.status === 400) err.nonRetryable = true;
        throw err;
      }
      if (res.status === 204) return null;
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  }

  get(path, params = {}, timeoutMs = 12000) {
    return this.request(path, { method: 'GET' }, params, timeoutMs);
  }

  put(path, data, timeoutMs = 25000) {
    return this.request(path, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data)
    }, {}, timeoutMs);
  }

  patch(path, data, timeoutMs = 25000) {
    return this.request(path, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data)
    }, {}, timeoutMs);
  }

  delete(path, timeoutMs = 12000) {
    return this.request(path, { method: 'DELETE' }, {}, timeoutMs);
  }
}
