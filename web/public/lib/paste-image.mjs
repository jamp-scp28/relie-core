/**
 * Browser clipboard image paste helper for relie-web chat inputs.
 * Uploads raw image bytes to `POST /api/attachments?name=...` and inserts
 * Relie's `[image: <path>]` reference at the textarea caret.
 * Pure browser ESM: no Node built-ins.
 */

const MIME_TO_EXT = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/bmp': 'bmp',
  'image/svg+xml': 'svg',
};

const VALID_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg']);

/**
 * Extracts pasted image File/Blob objects from a browser `ClipboardEvent.clipboardData`.
 * Checks `clipboardData.items` first, falling back to `clipboardData.files`.
 */
export function extractPastedImages(clipboardData) {
  if (!clipboardData) return [];
  const images = [];

  const items = clipboardData.items;
  if (items && typeof items.length === 'number' && items.length > 0) {
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (!item) continue;
      const type = String(item.type ?? '').toLowerCase();
      if (item.kind === 'file' && type.startsWith('image/')) {
        const file = typeof item.getAsFile === 'function' ? item.getAsFile() : null;
        if (file) images.push(file);
      }
    }
    if (images.length > 0) return images;
  }

  const files = clipboardData.files;
  if (files && typeof files.length === 'number') {
    for (let i = 0; i < files.length; i += 1) {
      const file = files[i];
      const type = String(file?.type ?? '').toLowerCase();
      if (file && type.startsWith('image/')) {
        images.push(file);
      }
    }
  }
  return images;
}

/** Resolves a clean lowercase image file extension for a pasted File/Blob. */
export function imageExtensionFor(file) {
  const mime = String(file?.type ?? '').toLowerCase().split(';')[0].trim();
  if (MIME_TO_EXT[mime]) return MIME_TO_EXT[mime];
  const name = String(file?.name ?? '').trim();
  const dot = name.lastIndexOf('.');
  if (dot >= 0) {
    const ext = name.slice(dot + 1).toLowerCase();
    if (VALID_EXTS.has(ext)) return ext === 'jpeg' ? 'jpg' : ext;
  }
  return 'png';
}

export function formatImageRef(path) {
  return `[image: ${path}]`;
}

/**
 * Inserts `snippet` into an `<input>` or `<textarea>` at the current caret/selection
 * with clean surrounding spacing and advances the caret right after the inserted text.
 */
export function insertTextAtCaret(input, snippet) {
  if (!input) return '';
  const current = String(input.value ?? '');
  const start = typeof input.selectionStart === 'number' ? input.selectionStart : current.length;
  const end = typeof input.selectionEnd === 'number' ? input.selectionEnd : start;
  const before = current.slice(0, start);
  const after = current.slice(end);
  const needsLead = before.length > 0 && !/\s$/.test(before);
  const needsTrail = after.length === 0 || !/^\s/.test(after);
  const inserted = `${needsLead ? ' ' : ''}${snippet}${needsTrail ? ' ' : ''}`;
  const nextValue = `${before}${inserted}${after}`;
  const nextCaret = before.length + inserted.length;

  input.value = nextValue;
  input.setAttribute?.('value', nextValue);
  if (typeof input.setSelectionRange === 'function') {
    try {
      input.setSelectionRange(nextCaret, nextCaret);
    } catch {
      // Ignore on non-selectable mocks.
    }
  } else {
    input.selectionStart = nextCaret;
    input.selectionEnd = nextCaret;
  }
  return nextValue;
}

/**
 * Uploads a pasted image File/Blob to `POST /api/attachments?name=...` as raw bytes.
 * Returns `{ path, name }`.
 */
export async function uploadPastedImage(file, { fetchImpl = globalThis.fetch, now = Date.now } = {}) {
  if (!file) throw new Error('No image file provided');
  if (typeof fetchImpl !== 'function') {
    throw new Error('fetch implementation is not available');
  }
  const ext = imageExtensionFor(file);
  const name = `pasted-${now()}.${ext}`;
  const contentType = String(file.type || '').trim() || 'application/octet-stream';
  const res = await fetchImpl(`/api/attachments?name=${encodeURIComponent(name)}`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': contentType },
    body: file,
  });
  const text = typeof res.text === 'function' ? await res.text() : '';
  let json = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  if (!res.ok) {
    throw new Error(String(json?.error ?? json?.message ?? (text || res.statusText || `HTTP ${res.status}`)));
  }
  const path = String(json?.path ?? '').trim();
  if (!path) throw new Error('Attachment upload did not return a path');
  return { path, name };
}

/**
 * Handles a `paste` event on a chat input. If the clipboard contains image files,
 * prevents default paste, uploads each image, and inserts `[image: <path>]` at the caret.
 * Returns `true` if images were handled, `false` for normal text paste.
 */
export function handleImagePasteEvent(
  ev,
  {
    input,
    uploadImage = uploadPastedImage,
    onStart = null,
    onUploaded = null,
    onError = null,
    onDone = null,
  } = {},
) {
  const images = extractPastedImages(ev?.clipboardData);
  if (images.length === 0) return false;

  ev?.preventDefault?.();

  void (async () => {
    onStart?.(images.length);
    try {
      for (const file of images) {
        const result = await uploadImage(file);
        const path = typeof result === 'string' ? result : result?.path;
        if (!path) throw new Error('Attachment upload did not return a path');
        const ref = formatImageRef(path);
        const nextValue = insertTextAtCaret(input, ref);
        onUploaded?.({
          path,
          name: (typeof result === 'object' && result?.name) || file.name || path.split('/').pop() || 'image',
          ref,
          file,
          nextValue,
        });
      }
    } catch (err) {
      onError?.(err);
    } finally {
      onDone?.();
    }
  })();

  return true;
}
