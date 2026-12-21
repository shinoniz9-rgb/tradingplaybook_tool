/**
 * Trading Playbook - Client-side Image Compression & Thumbnail Pipeline
 * Converts pasted/uploaded screenshots into crisp WebP (fallback JPEG) + tiny thumbnails.
 */

import { estimateDataUrlBytes } from './ui/dom.js';

let cachedOutputMime = null;

function detectBestOutputMime() {
  if (cachedOutputMime) return cachedOutputMime;
  try {
    const c = document.createElement('canvas');
    c.width = 4;
    c.height = 4;
    const test = c.toDataURL('image/webp', 0.8);
    cachedOutputMime = test.startsWith('data:image/webp') ? 'image/webp' : 'image/jpeg';
  } catch {
    cachedOutputMime = 'image/jpeg';
  }
  return cachedOutputMime;
}

async function loadImageSource(input) {
  if (typeof createImageBitmap === 'function') {
    try {
      const blob = typeof input === 'string' ? await (await fetch(input)).blob() : input;
      const bitmap = await createImageBitmap(blob);
      return {
        source: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        cleanup: () => {
          try {
            bitmap.close();
          } catch (err) {
            // Bitmap may already be detached by browser
            console.debug('bitmap.close skipped:', err?.message || err);
          }
        }
      };
    } catch {
      // Fall through to HTMLImageElement fallback (e.g. legacy Safari)
    }
  }

  let objectUrl = null;
  let srcUrl = '';
  if (typeof input === 'string') {
    srcUrl = input;
  } else {
    objectUrl = URL.createObjectURL(input);
    srcUrl = objectUrl;
  }

  return new Promise((resolve, reject) => {
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => {
      resolve({
        source: img,
        width: img.naturalWidth || img.width,
        height: img.naturalHeight || img.height,
        cleanup: () => {
          if (objectUrl) URL.revokeObjectURL(objectUrl);
        }
      });
    };
    img.onerror = () => {
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      reject(new Error('Không thể giải mã hình ảnh'));
    };
    img.src = srcUrl;
  });
}

function renderScaledDataUrl(source, srcW, srcH, maxWidth, maxHeight, mime, quality) {
  let targetW = srcW;
  let targetH = srcH;
  const ratio = Math.min(maxWidth / srcW, maxHeight / srcH, 1);
  if (ratio < 1) {
    targetW = Math.max(1, Math.round(srcW * ratio));
    targetH = Math.max(1, Math.round(srcH * ratio));
  }

  const canvas = document.createElement('canvas');
  canvas.width = targetW;
  canvas.height = targetH;
  const ctx = canvas.getContext('2d', { alpha: false });
  // Fill dark background so transparent PNGs stay clean against dark theme
  ctx.fillStyle = '#070a0f';
  ctx.fillRect(0, 0, targetW, targetH);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(source, 0, 0, targetW, targetH);

  return {
    dataUrl: canvas.toDataURL(mime, quality),
    width: targetW,
    height: targetH
  };
}

/**
 * Compresses an image File/Blob or dataURL into:
 * - image: full chart screenshot (max 1600x1200, WebP q=0.82 / JPEG q=0.84)
 * - thumb: compact preview thumbnail (max 440x300, WebP q=0.72 / JPEG q=0.72)
 * - originalBytes / compressedBytes / savedPercent
 */
export async function processChartImage(input, options = {}) {
  const {
    maxWidth = 1600,
    maxHeight = 1200,
    quality = 0.82,
    thumbMaxWidth = 440,
    thumbMaxHeight = 280,
    thumbQuality = 0.72,
    skipFullIfSmaller = true
  } = options;

  const mime = detectBestOutputMime();
  const effectiveQuality = mime === 'image/webp' ? quality : Math.min(0.86, quality + 0.02);
  const originalBytes = typeof input === 'string' ? estimateDataUrlBytes(input) : (input?.size || 0);

  const loaded = await loadImageSource(input);
  try {
    const fullOut = renderScaledDataUrl(
      loaded.source,
      loaded.width,
      loaded.height,
      maxWidth,
      maxHeight,
      mime,
      effectiveQuality
    );

    const thumbOut = renderScaledDataUrl(
      loaded.source,
      loaded.width,
      loaded.height,
      thumbMaxWidth,
      thumbMaxHeight,
      mime,
      thumbQuality
    );

    let finalFullUrl = fullOut.dataUrl;
    let finalFullBytes = estimateDataUrlBytes(finalFullUrl);

    // Avoid expanding an already tiny JPEG/WebP when re-encoding
    if (
      skipFullIfSmaller &&
      typeof input === 'string' &&
      loaded.width <= maxWidth &&
      loaded.height <= maxHeight &&
      originalBytes > 0 &&
      finalFullBytes > originalBytes
    ) {
      finalFullUrl = input;
      finalFullBytes = originalBytes;
    }

    return {
      image: finalFullUrl,
      thumb: thumbOut.dataUrl,
      width: fullOut.width,
      height: fullOut.height,
      originalBytes,
      compressedBytes: finalFullBytes,
      thumbBytes: estimateDataUrlBytes(thumbOut.dataUrl),
      mime
    };
  } finally {
    loaded.cleanup();
  }
}

/**
 * Generates only a lightweight thumbnail from an existing full dataURL (does not alter full image).
 */
export async function generateThumbnail(dataUrl) {
  const mime = detectBestOutputMime();
  const loaded = await loadImageSource(dataUrl);
  try {
    const out = renderScaledDataUrl(loaded.source, loaded.width, loaded.height, 440, 280, mime, 0.72);
    return out.dataUrl;
  } finally {
    loaded.cleanup();
  }
}

