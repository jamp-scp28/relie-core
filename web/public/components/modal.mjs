/**
 * Accessible modal dialog component modeled after Aether's node-detail and spawn modals.
 * Supports Esc close, backdrop click close, focus trapping (Tab / Shift+Tab), and live updates.
 */
import { h } from '../lib/h.mjs';

let nextModalId = 0;

function withDoc(doc, fn) {
  if (!doc || globalThis.document === doc) return fn();
  const prev = globalThis.document;
  globalThis.document = doc;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete globalThis.document;
    else globalThis.document = prev;
  }
}

function isHiddenOrDisabled(el) {
  if (!el || el.nodeType !== 1) return true;
  if (el.hidden === true || el.attributes?.hidden !== undefined) return true;
  if (el.disabled === true || el.attributes?.disabled !== undefined) return true;
  if (el.style?.display === 'none' || el.style?.visibility === 'hidden') return true;
  return false;
}

function isFocusableElement(el) {
  if (isHiddenOrDisabled(el)) return false;
  const tag = String(el.tagName ?? '').toUpperCase();
  const tabAttr = el.getAttribute?.('tabindex') ?? el.attributes?.tabindex;
  if (tabAttr === '-1') return false;
  if (tag === 'BUTTON' || tag === 'SELECT' || tag === 'TEXTAREA') return true;
  if (tag === 'INPUT') {
    const type = el.type ?? el.attributes?.type ?? 'text';
    return String(type).toLowerCase() !== 'hidden';
  }
  if (tag === 'A') {
    return (el.getAttribute?.('href') ?? el.attributes?.href) != null;
  }
  return tabAttr !== undefined && tabAttr !== null && tabAttr !== '';
}

function findFocusable(root) {
  const out = [];
  const walk = (node) => {
    for (const child of node?.childNodes ?? []) {
      if (child?.nodeType !== 1) continue;
      if (isHiddenOrDisabled(child)) continue;
      if (isFocusableElement(child)) out.push(child);
      walk(child);
    }
  };
  walk(root);
  return out;
}

function containsNode(root, target) {
  if (!root || !target) return false;
  if (typeof root.contains === 'function') return root.contains(target);
  if (root === target) return true;
  for (const child of root.childNodes ?? []) {
    if (containsNode(child, target)) return true;
  }
  return false;
}

function toDomContent(content, doc) {
  if (content == null || content === false) return [];
  if (Array.isArray(content)) return content.flatMap((item) => toDomContent(item, doc));
  if (typeof content === 'object' && typeof content.nodeType === 'number') return [content];
  return [doc.createTextNode(String(content))];
}

function buildActionNode(action) {
  if (action == null || action === false) return null;
  if (typeof action === 'object' && typeof action.nodeType === 'number') return action;
  if (typeof action === 'object') {
    const variantCls = action.variant === 'primary' ? 'btn-primary' : action.variant === 'danger' ? 'btn-danger' : '';
    return h(
      'button',
      {
        type: action.type ?? 'button',
        class: ['btn', variantCls, action.className ?? ''],
        disabled: Boolean(action.disabled),
        onClick: action.onClick,
      },
      action.label ?? '',
    );
  }
  return action;
}

/**
 * Opens a modal dialog and mounts it into `container` (defaults to `document.body`).
 *
 * @param {object} [opts]
 * @param {string} [opts.title]
 * @param {string} [opts.category]
 * @param {string} [opts.subtitle]
 * @param {any} [opts.body]
 * @param {Array<any>|any} [opts.actions]
 * @param {Function} [opts.onClose]
 * @param {'md'|'sm'} [opts.size='md']
 * @param {boolean} [opts.closeOnBackdrop=true]
 * @param {boolean} [opts.closeOnEsc=true]
 * @param {Node} [opts.container]
 * @param {boolean} [opts.inline=false] Part of the page (e.g. the Study workspace sheet): no backdrop,
 *   no page-wide key listener and no focus trap. Esc still closes it while focus is inside.
 * @param {Document} [opts.doc]
 */
export function openModal({
  title = '',
  category = '',
  subtitle = '',
  body = null,
  actions = null,
  onClose = null,
  size = 'md',
  closeOnBackdrop = true,
  closeOnEsc = true,
  container = null,
  inline = false,
  doc = globalThis.document,
} = {}) {
  if (!doc) throw new Error('openModal requires a document');

  return withDoc(doc, () => {
    const idNum = ++nextModalId;
    const titleId = `modal-title-${idNum}`;
    const previousFocus = doc.activeElement ?? null;

    const categoryEl = h('span', { class: 'modal-category' }, category ?? '');
    const titleEl = h('h3', { class: 'modal-title', id: titleId }, title ?? '');
    const subtitleEl = h('span', { class: 'modal-subtitle' }, subtitle ?? '');
    const closeButton = h(
      'button',
      {
        type: 'button',
        class: 'modal-close',
        'aria-label': 'Close',
        onClick: () => close(),
      },
      '✕',
    );
    const header = h(
      'div',
      { class: 'modal-header' },
      h('div', { class: 'modal-header-text' }, categoryEl, titleEl, subtitleEl),
      closeButton,
    );

    const bodyEl = h('div', { class: 'modal-body' });
    const actionsEl = h('div', { class: 'modal-actions' });
    const dialog = h(
      'div',
      {
        class: ['modal-dialog', size === 'sm' ? 'modal-dialog--sm' : ''],
        role: inline ? 'region' : 'dialog',
        'aria-modal': inline ? null : 'true',
        'aria-labelledby': titleId,
        tabindex: '-1',
        onClick: (ev) => ev?.stopPropagation?.(),
      },
      header,
      bodyEl,
      actionsEl,
    );

    let mouseDownTarget = null;
    const backdrop = h(
      'div',
      {
        // Inline sheets use another class: global shortcuts stay on while one is open.
        class: inline ? 'modal-inline' : 'modal-backdrop',
        role: 'presentation',
        onMousedown: (ev) => {
          mouseDownTarget = ev?.target ?? backdrop;
        },
        onClick: (ev) => {
          const target = ev?.target ?? backdrop;
          const downOk = mouseDownTarget === null || mouseDownTarget === backdrop;
          mouseDownTarget = null;
          if (!inline && closeOnBackdrop && target === backdrop && downOk) close();
        },
      },
      dialog,
    );

    const setCategory = (next) => {
      categoryEl.replaceChildren(...toDomContent(next ?? '', doc));
    };
    const setTitle = (next) => {
      titleEl.replaceChildren(...toDomContent(next ?? '', doc));
    };
    const setSubtitle = (next) => {
      subtitleEl.replaceChildren(...toDomContent(next ?? '', doc));
    };
    const setBody = (next) => {
      withDoc(doc, () => {
        bodyEl.replaceChildren(...toDomContent(next, doc));
      });
    };
    const setActions = (next) => {
      withDoc(doc, () => {
        const list = next == null ? [] : Array.isArray(next) ? next : [next];
        const nodes = list.map(buildActionNode).filter((n) => n != null);
        actionsEl.replaceChildren(...toDomContent(nodes, doc));
      });
    };

    setBody(body);
    setActions(actions);

    let closed = false;
    const handledKeys = new WeakSet();

    const onKeyDown = (ev) => {
      if (closed || !ev) return;
      if (typeof ev === 'object') {
        if (handledKeys.has(ev)) return;
        handledKeys.add(ev);
      }

      if (ev.key === 'Escape' && closeOnEsc) {
        ev.preventDefault?.();
        ev.stopPropagation?.();
        close();
        return;
      }

      if (ev.key === 'Tab' && !inline) {
        const focusables = findFocusable(dialog);
        if (focusables.length === 0) {
          ev.preventDefault?.();
          dialog.focus?.();
          return;
        }
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = doc.activeElement ?? null;
        const inside = active && containsNode(dialog, active);
        if (ev.shiftKey) {
          if (!inside || active === first) {
            ev.preventDefault?.();
            last.focus?.();
          }
        } else if (!inside || active === last) {
          ev.preventDefault?.();
          first.focus?.();
        }
      }
    };

    if (!inline) doc.addEventListener?.('keydown', onKeyDown);
    dialog.addEventListener?.('keydown', onKeyDown);

    const targetContainer = container ?? doc.body ?? null;
    targetContainer?.appendChild?.(backdrop);

    const focusables = findFocusable(dialog);
    const auto = focusables.find((el) => el.autofocus === true || el.attributes?.autofocus !== undefined);
    (auto ?? focusables[0] ?? dialog).focus?.();

    function close() {
      if (closed) return;
      closed = true;
      doc.removeEventListener?.('keydown', onKeyDown);
      dialog.removeEventListener?.('keydown', onKeyDown);
      if (typeof backdrop.remove === 'function') {
        backdrop.remove();
      } else if (backdrop.parentNode && typeof backdrop.parentNode.removeChild === 'function') {
        backdrop.parentNode.removeChild(backdrop);
      } else if (targetContainer && Array.isArray(targetContainer.childNodes)) {
        const idx = targetContainer.childNodes.indexOf(backdrop);
        if (idx >= 0) targetContainer.childNodes.splice(idx, 1);
      }
      if (previousFocus && typeof previousFocus.focus === 'function') {
        previousFocus.focus();
      }
      onClose?.();
    }

    return {
      el: backdrop,
      backdrop,
      dialog,
      header,
      bodyEl,
      actionsEl,
      closeButton,
      close,
      isClosed: () => closed,
      setCategory,
      setTitle,
      setSubtitle,
      setBody,
      setActions,
    };
  });
}

/**
 * Opens a styled confirmation dialog (replacing native `window.confirm`) with optional warning
 * callout and optional reason input. Supports async `onConfirm({ reason })` with busy/error state.
 *
 * @param {object} [opts]
 * @param {string} [opts.category='CONFIRM']
 * @param {string} [opts.title='Are you sure?']
 * @param {string} [opts.subtitle='']
 * @param {string} [opts.message='']
 * @param {string} [opts.warning='']
 * @param {string} [opts.confirmLabel='Confirm']
 * @param {string} [opts.confirmingLabel='Working…']
 * @param {string} [opts.cancelLabel='Cancel']
 * @param {'primary'|'danger'} [opts.variant='primary']
 * @param {boolean} [opts.showReason=false]
 * @param {string} [opts.reasonLabel='Reason (optional)']
 * @param {string} [opts.reasonPlaceholder='Add an optional note or reason…']
 * @param {boolean} [opts.reasonMultiline=false] textarea instead of a one-line input; Ctrl/Cmd+Enter confirms
 * @param {(ctx: { reason: string }) => any} [opts.onConfirm]
 * @param {() => void} [opts.onCancel]
 * @param {() => void} [opts.onClose]
 * @param {Node} [opts.container]
 * @param {Document} [opts.doc]
 */
export function openConfirmModal({
  category = 'CONFIRM',
  title = 'Are you sure?',
  subtitle = '',
  message = '',
  warning = '',
  confirmLabel = 'Confirm',
  confirmingLabel = 'Working…',
  cancelLabel = 'Cancel',
  variant = 'primary',
  showReason = false,
  reasonLabel = 'Reason (optional)',
  reasonPlaceholder = 'Add an optional note or reason…',
  reasonMultiline = false,
  onConfirm = null,
  onCancel = null,
  onClose = null,
  container = null,
  doc = globalThis.document,
} = {}) {
  if (!doc) throw new Error('openConfirmModal requires a document');

  return withDoc(doc, () => {
    let busy = false;
    let confirmed = false;

    const reasonInput = showReason
      ? h(reasonMultiline ? 'textarea' : 'input', {
          ...(reasonMultiline ? { rows: 4 } : { type: 'text' }),
          class: ['confirm-modal-input', reasonMultiline ? 'confirm-modal-textarea' : ''],
          name: 'reason',
          autofocus: true,
          placeholder: reasonPlaceholder,
          onKeydown: (ev) => {
            // A textarea keeps Enter for new lines; Ctrl/Cmd+Enter confirms.
            const submit = reasonMultiline ? ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey) : ev.key === 'Enter';
            if (submit && !ev.isComposing) {
              ev.preventDefault?.();
              void confirm();
            }
          },
        })
      : null;

    const errorEl = h('div', { class: 'modal-error' });

    const bodyContent = h(
      'div',
      { class: ['confirm-modal-body', variant === 'danger' ? 'confirm-modal-body--danger' : ''] },
      message ? h('p', { class: 'confirm-modal-message' }, message) : null,
      warning ? h('div', { class: 'confirm-modal-warning' }, `⚠ ${warning}`) : null,
      reasonInput
        ? h(
            'label',
            { class: 'confirm-modal-field' },
            h('span', { class: 'confirm-modal-label' }, reasonLabel),
            reasonInput,
          )
        : null,
      errorEl,
    );

    const cancelBtn = h(
      'button',
      {
        type: 'button',
        class: 'btn',
        onClick: () => {
          if (!busy) modal.close();
        },
      },
      cancelLabel,
    );

    const confirmBtn = h(
      'button',
      {
        type: 'button',
        class: ['btn', variant === 'danger' ? 'btn-danger' : 'btn-primary', 'confirm-modal-confirm'],
        ...(!showReason ? { autofocus: true } : {}),
        onClick: () => void confirm(),
      },
      confirmLabel,
    );

    const modal = openModal({
      category,
      title,
      subtitle,
      size: 'sm',
      body: bodyContent,
      actions: [cancelBtn, confirmBtn],
      container,
      doc,
      onClose: () => {
        if (!confirmed) onCancel?.();
        onClose?.();
      },
    });

    if (variant === 'danger') {
      modal.dialog.className = `${modal.dialog.className} modal-dialog--danger`.trim();
    }

    const setBusy = (next) => {
      busy = next;
      confirmBtn.disabled = next;
      cancelBtn.disabled = next;
      if (next) {
        confirmBtn.setAttribute?.('disabled', '');
        cancelBtn.setAttribute?.('disabled', '');
      } else {
        confirmBtn.removeAttribute?.('disabled');
        cancelBtn.removeAttribute?.('disabled');
      }
      confirmBtn.replaceChildren?.(doc.createTextNode(next ? confirmingLabel : confirmLabel));
    };

    const setError = (msg) => {
      errorEl.replaceChildren?.(...(msg ? [doc.createTextNode(String(msg))] : []));
    };

    const confirm = async () => {
      if (busy || modal.isClosed()) return;
      const reason = reasonInput ? String(reasonInput.value ?? '').trim() : '';
      setBusy(true);
      setError('');
      try {
        await onConfirm?.({ reason });
        confirmed = true;
        modal.close();
      } catch (err) {
        setBusy(false);
        setError(err?.message ?? String(err));
      }
    };

    return {
      ...modal,
      confirm,
      elements: {
        body: bodyContent,
        reasonInput,
        error: errorEl,
        cancelBtn,
        confirmBtn,
      },
    };
  });
}
