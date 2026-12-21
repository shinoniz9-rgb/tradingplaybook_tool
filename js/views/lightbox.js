/**
 * Trading Playbook - Fullscreen Chart Lightbox (Pointer Events Engine)
 * Features:
 * - Smooth 1-finger pan & mouse drag with strict pan bounds (image never flies off-screen)
 * - 2-finger pinch-to-zoom centered around pinch midpoint
 * - Mouse wheel zoom centered around cursor
 * - Double-click / double-tap zoom toggle (won't misfire after panning)
 * - Dynamic zoom percentage label on reset button
 * - Prev / Next frame navigation across all 4 charts of the setup
 */

import { debounce, isSafeImageSrc } from '../ui/dom.js';

export function createLightbox({ onOpen = null, onClose = null } = {}) {
  const modal = document.getElementById('lightbox-modal');
  const stage = document.getElementById('lightbox-stage');
  const img = document.getElementById('lightbox-img');
  const titleEl = document.getElementById('lightbox-title');
  const badgeEl = document.getElementById('lightbox-badge');
  const noteBar = document.getElementById('lightbox-note-bar');
  const counterEl = document.getElementById('lightbox-frame-counter');

  const btnZoomIn = document.getElementById('btn-zoom-in');
  const btnZoomOut = document.getElementById('btn-zoom-out');
  const btnZoomReset = document.getElementById('btn-zoom-reset');
  const btnClose = document.getElementById('btn-lightbox-close');
  const btnPrev = document.getElementById('btn-lightbox-prev');
  const btnNext = document.getElementById('btn-lightbox-next');

  let items = [];
  let currentIndex = 0;

  let scale = 1;
  let tx = 0;
  let ty = 0;
  const MIN_SCALE = 1;
  const MAX_SCALE = 5;

  const activePointers = new Map();
  let lastPinchDist = 0;
  let lastPinchMid = { x: 0, y: 0 };
  let panStart = { x: 0, y: 0, tx: 0, ty: 0 };
  let movedDistance = 0;
  let lastTapTime = 0;

  function isOpen() {
    return !modal.classList.contains('hidden');
  }

  function clampPan() {
    if (scale <= 1) {
      tx = 0;
      ty = 0;
      return;
    }
    const stageRect = stage.getBoundingClientRect();
    const baseW = img.offsetWidth || stageRect.width;
    const baseH = img.offsetHeight || stageRect.height;
    const maxX = Math.max(0, (baseW * scale - stageRect.width) / 2 + 40);
    const maxY = Math.max(0, (baseH * scale - stageRect.height) / 2 + 40);
    tx = Math.max(-maxX, Math.min(maxX, tx));
    ty = Math.max(-maxY, Math.min(maxY, ty));
  }

  function applyTransform(instant = false) {
    clampPan();
    img.style.transition = instant ? 'none' : 'transform 0.16s ease-out';
    img.style.transform = `translate3d(${tx}px, ${ty}px, 0) scale(${scale})`;
    img.classList.toggle('zoomed', scale > 1.01);
    btnZoomReset.textContent = `${Math.round(scale * 100)}%`;
  }

  function zoomTo(targetScale, originClientX = null, originClientY = null, instant = false) {
    const nextScale = Math.max(MIN_SCALE, Math.min(MAX_SCALE, targetScale));
    if (originClientX !== null && originClientY !== null && nextScale > 1) {
      const rect = stage.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      const ox = originClientX - cx;
      const oy = originClientY - cy;
      const ratio = nextScale / scale;
      tx = ox - (ox - tx) * ratio;
      ty = oy - (oy - ty) * ratio;
    } else if (nextScale === 1) {
      tx = 0;
      ty = 0;
    }
    scale = nextScale;
    applyTransform(instant);
  }

  function findValidIndex(startIdx, delta) {
    if (items.length === 0) return -1;
    let i = startIdx + delta;
    while (i >= 0 && i < items.length) {
      if (items[i]?.src) return i;
      i += delta;
    }
    return -1;
  }

  function renderCurrentFrame() {
    const item = items[currentIndex];
    if (!item || !isSafeImageSrc(item.src)) return;

    img.src = item.src;
    titleEl.textContent = item.title || 'Biểu đồ chi tiết';
    badgeEl.textContent = item.timeframe || '';
    badgeEl.classList.toggle('hidden', !item.timeframe);

    if (noteBar) {
      noteBar.textContent = item.note || '';
      noteBar.classList.toggle('hidden', !item.note);
    }

    if (counterEl) {
      counterEl.textContent = `${currentIndex + 1} / ${items.length}`;
    }

    btnPrev.disabled = findValidIndex(currentIndex, -1) === -1;
    btnNext.disabled = findValidIndex(currentIndex, 1) === -1;

    scale = 1;
    tx = 0;
    ty = 0;
    applyTransform(true);
  }

  function open(frameItems, startIndex = 0) {
    items = Array.isArray(frameItems) ? frameItems : [];
    if (!items[startIndex]?.src) return;
    currentIndex = startIndex;
    renderCurrentFrame();
    modal.classList.remove('hidden');
    document.body.style.overflow = 'hidden';
    btnClose.focus();
    if (onOpen) onOpen();
  }

  function close({ fromPopstate = false, silent = false } = {}) {
    const wasOpen = isOpen();
    modal.classList.add('hidden');
    img.removeAttribute('src');
    activePointers.clear();
    lastPinchDist = 0;
    img.classList.remove('dragging', 'zoomed');
    document.body.style.overflow = '';
    if (wasOpen && !silent && onClose) {
      onClose({ fromPopstate });
    }
  }

  function stepFrame(delta) {
    const nextIdx = findValidIndex(currentIndex, delta);
    if (nextIdx !== -1) {
      currentIndex = nextIdx;
      renderCurrentFrame();
    }
  }

  // Controls
  btnClose.addEventListener('click', close);
  btnZoomIn.addEventListener('click', () => zoomTo(scale + 0.5));
  btnZoomOut.addEventListener('click', () => zoomTo(scale - 0.5));
  btnZoomReset.addEventListener('click', () => zoomTo(1));
  btnPrev.addEventListener('click', () => stepFrame(-1));
  btnNext.addEventListener('click', () => stepFrame(1));

  // Mouse wheel zoom centered on pointer
  stage.addEventListener('wheel', (e) => {
    if (!isOpen()) return;
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.22 : 1 / 1.22;
    zoomTo(scale * factor, e.clientX, e.clientY, true);
  }, { passive: false });

  // Allow live upgrade from thumbnail to full-res image if user opened lightbox before download completed
  function updateItems(nextItems) {
    if (!isOpen() || !Array.isArray(nextItems)) return;
    items = nextItems;
    const cur = items[currentIndex];
    if (cur?.src && isSafeImageSrc(cur.src) && img.src !== cur.src) {
      img.src = cur.src;
      applyTransform(true);
    }
    btnPrev.disabled = findValidIndex(currentIndex, -1) === -1;
    btnNext.disabled = findValidIndex(currentIndex, 1) === -1;
  }

  // Pointer Events (Pan + Pinch Zoom + Double Tap)
  stage.addEventListener('pointerdown', (e) => {
    if (e.target.closest('button')) return;
    // Allow native iOS Safari left-edge back swipe when image is at 100%
    if (scale <= 1.01 && e.pointerType === 'touch' && e.clientX <= 24) return;
    try {
      stage.setPointerCapture(e.pointerId);
    } catch (err) {
      // Some synthetic or canceled pointers cannot be captured
      console.debug('setPointerCapture skipped:', err?.message || err);
    }
    activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (activePointers.size === 1) {
      panStart = { x: e.clientX, y: e.clientY, tx, ty };
      movedDistance = 0;
      img.classList.toggle('dragging', scale > 1.01);
    } else if (activePointers.size === 2) {
      const [p1, p2] = [...activePointers.values()];
      lastPinchDist = Math.hypot(p2.x - p1.x, p2.y - p1.y);
      lastPinchMid = { x: (p1.x + p2.x) / 2, y: (p1.y + p2.y) / 2 };
    }
  });

  stage.addEventListener('pointermove', (e) => {
    if (!activePointers.has(e.pointerId)) return;
    activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (activePointers.size === 2) {
      const [p1, p2] = [...activePointers.values()];
      const dist = Math.hypot(p2.x - p1.x, p2.y - p1.y);
      const mid = { x: (p1.x + p2.x) / 2, y: (p1.y + p2.y) / 2 };
      if (lastPinchDist > 0) {
        const ratio = dist / lastPinchDist;
        tx += mid.x - lastPinchMid.x;
        ty += mid.y - lastPinchMid.y;
        zoomTo(scale * ratio, mid.x, mid.y, true);
      }
      lastPinchDist = dist;
      lastPinchMid = mid;
      movedDistance = 999;
      return;
    }

    if (activePointers.size === 1) {
      const dx = e.clientX - panStart.x;
      const dy = e.clientY - panStart.y;
      movedDistance = Math.max(movedDistance, Math.hypot(dx, dy));
      if (scale > 1.01) {
        tx = panStart.tx + dx;
        ty = panStart.ty + dy;
        applyTransform(true);
      }
    }
  });

  const handlePointerEnd = (e) => {
    const wasCancel = e.type === 'pointercancel';
    const wasSingle = activePointers.size === 1;
    try {
      if (stage.hasPointerCapture && stage.hasPointerCapture(e.pointerId)) {
        stage.releasePointerCapture(e.pointerId);
      }
    } catch (err) {
      console.debug('releasePointerCapture skipped:', err?.message || err);
    }
    activePointers.delete(e.pointerId);
    if (activePointers.size < 2) lastPinchDist = 0;
    // Re-anchor panStart to remaining finger so lifting 1 of 2 pinch fingers never jumps the image
    if (activePointers.size === 1) {
      const [rem] = activePointers.values();
      panStart = { x: rem.x, y: rem.y, tx, ty };
    }
    img.classList.remove('dragging');

    if (!wasCancel && wasSingle && movedDistance < 8) {
      // Double-tap / double-click zoom toggle
      const now = Date.now();
      if (now - lastTapTime > 0 && now - lastTapTime < 300) {
        if (scale > 1.05) zoomTo(1);
        else zoomTo(2.4, e.clientX, e.clientY);
        lastTapTime = 0;
      } else {
        lastTapTime = now;
      }
    }
  };

  stage.addEventListener('pointerup', handlePointerEnd);
  stage.addEventListener('pointercancel', handlePointerEnd);

  // Close when clicking backdrop area (not the image itself when zoomed)
  stage.addEventListener('click', (e) => {
    if (e.target === stage && scale <= 1.01 && movedDistance < 8) {
      close();
    }
  });

  // Keyboard shortcuts while lightbox is open
  document.addEventListener('keydown', (e) => {
    if (!isOpen()) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      close();
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      stepFrame(-1);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      stepFrame(1);
    } else if (e.key === '+' || e.key === '=') {
      e.preventDefault();
      zoomTo(scale + 0.5);
    } else if (e.key === '-') {
      e.preventDefault();
      zoomTo(scale - 0.5);
    } else if (e.key === '0') {
      e.preventDefault();
      zoomTo(1);
    }
  });

  // Re-clamp pan bounds on orientation change / window resize
  const onDebouncedResize = debounce(() => {
    if (isOpen()) applyTransform(true);
  }, 120);
  window.addEventListener('resize', onDebouncedResize);
  window.addEventListener('orientationchange', onDebouncedResize);

  return { open, close, isOpen, updateItems };
}

