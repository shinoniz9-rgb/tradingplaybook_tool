/**
 * Trading Playbook - Accessible Confirm Modal (Focus Trap + Restore) & Toast Notifications
 */

import { icons } from './icons.js';

let activeModalCleanup = null;

function getFocusableElements(container) {
  return [...container.querySelectorAll('button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])')];
}

export function showConfirmModal({
  title = 'Xác nhận thao tác',
  message = '',
  confirmText = 'Xác nhận',
  cancelText = 'Hủy',
  danger = false,
  requireKeyword = '',
  secondaryActionText = '',
  onSecondaryAction = null
} = {}) {
  return new Promise((resolve) => {
    if (activeModalCleanup) activeModalCleanup(false);
    const prevFocus = document.activeElement;

    const backdrop = document.createElement('div');
    backdrop.className = 'modal-backdrop';
    backdrop.setAttribute('role', 'dialog');
    backdrop.setAttribute('aria-modal', 'true');

    const dialog = document.createElement('div');
    dialog.className = 'modal-dialog';

    dialog.innerHTML = `
      <div class="modal-header">
        <div class="modal-title ${danger ? 'text-danger' : ''}">
          ${danger ? icons.warning(18) : icons.info(18)}
          <span></span>
        </div>
        <button type="button" class="icon-btn modal-close-btn" aria-label="Đóng">${icons.x(16)}</button>
      </div>
      <div class="modal-body">
        <p class="modal-message"></p>
        ${requireKeyword ? `
          <div class="modal-keyword-box">
            <label class="form-label" for="modal-keyword-input">Nhập <code>${requireKeyword}</code> để xác nhận:</label>
            <input type="text" id="modal-keyword-input" class="input-control" autocomplete="off" spellcheck="false" placeholder="${requireKeyword}">
          </div>
        ` : ''}
      </div>
      <div class="modal-footer">
        ${secondaryActionText ? `<button type="button" class="btn btn-secondary modal-secondary-btn">${icons.download(14)}<span></span></button>` : ''}
        <div class="modal-footer-right">
          <button type="button" class="btn btn-secondary modal-cancel-btn"></button>
          <button type="button" class="btn ${danger ? 'btn-danger-solid' : 'btn-primary'} modal-confirm-btn"></button>
        </div>
      </div>
    `;

    dialog.querySelector('.modal-title span').textContent = title;
    dialog.querySelector('.modal-message').textContent = message;
    dialog.querySelector('.modal-cancel-btn').textContent = cancelText;
    const confirmBtn = dialog.querySelector('.modal-confirm-btn');
    confirmBtn.textContent = confirmText;

    const secBtn = dialog.querySelector('.modal-secondary-btn');
    if (secBtn) {
      secBtn.querySelector('span').textContent = secondaryActionText;
      secBtn.addEventListener('click', () => {
        if (onSecondaryAction) onSecondaryAction();
      });
    }

    const keywordInput = dialog.querySelector('#modal-keyword-input');
    if (keywordInput && requireKeyword) {
      confirmBtn.disabled = true;
      keywordInput.addEventListener('input', () => {
        confirmBtn.disabled = keywordInput.value.trim().toUpperCase() !== requireKeyword.toUpperCase();
      });
    }

    const finish = (result) => {
      document.removeEventListener('keydown', onKeyDown);
      backdrop.remove();
      if (activeModalCleanup === finish) activeModalCleanup = null;
      if (prevFocus && typeof prevFocus.focus === 'function' && document.contains(prevFocus)) {
        prevFocus.focus();
      }
      resolve(result);
    };
    activeModalCleanup = finish;

    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        finish(false);
        return;
      }
      if (e.key === 'Tab') {
        const focusables = getFocusableElements(dialog);
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };

    dialog.querySelector('.modal-close-btn').addEventListener('click', () => finish(false));
    dialog.querySelector('.modal-cancel-btn').addEventListener('click', () => finish(false));
    confirmBtn.addEventListener('click', () => {
      if (confirmBtn.disabled) return;
      finish(true);
    });
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) finish(false);
    });

    backdrop.appendChild(dialog);
    document.body.appendChild(backdrop);
    document.addEventListener('keydown', onKeyDown);

    requestAnimationFrame(() => {
      if (keywordInput) keywordInput.focus();
      else if (danger) dialog.querySelector('.modal-cancel-btn').focus();
      else confirmBtn.focus();
    });
  });
}

export function showToast(message, type = 'info', options = {}) {
  const container = document.getElementById('toast-container');
  if (!container) return;

  const { duration = 3000, actionLabel = '', onAction = null } = options;
  const toast = document.createElement('div');
  toast.className = `toast toast-${type}`;

  const textSpan = document.createElement('span');
  textSpan.className = 'toast-text';
  textSpan.textContent = message;
  toast.appendChild(textSpan);

  let dismissed = false;
  const dismiss = () => {
    if (dismissed) return;
    dismissed = true;
    toast.classList.add('toast-leaving');
    setTimeout(() => toast.remove(), 220);
  };

  if (actionLabel && typeof onAction === 'function') {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'toast-action-btn';
    btn.textContent = actionLabel;
    btn.addEventListener('click', () => {
      onAction();
      dismiss();
    });
    toast.appendChild(btn);
  }

  container.appendChild(toast);
  while (container.children.length > 4) container.firstElementChild.remove();
  setTimeout(dismiss, duration);
}
