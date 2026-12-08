import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  extractPastedImages,
  formatImageRef,
  handleImagePasteEvent,
  imageExtensionFor,
  insertTextAtCaret,
  uploadPastedImage,
} from '../web/public/lib/paste-image.mjs';

const flush = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));

function makeInput(value = '', caret = null) {
  const input = {
    value,
    selectionStart: caret == null ? value.length : caret,
    selectionEnd: caret == null ? value.length : caret,
    setAttribute() {},
    setSelectionRange(start, end) {
      input.selectionStart = start;
      input.selectionEnd = end;
    },
  };
  return input;
}

describe('web/public/lib/paste-image.mjs', () => {
  it('extracts image files from clipboardData.items, falling back to clipboardData.files', () => {
    const png = { type: 'image/png', name: 'a.png' };
    const jpg = { type: 'image/jpeg', name: 'b.jpg' };
    const txt = { type: 'text/plain', name: 'note.txt' };

    const viaItems = extractPastedImages({
      items: [
        { kind: 'string', type: 'text/plain', getAsFile: null },
        { kind: 'file', type: 'image/png', getAsFile: () => png },
        { kind: 'file', type: 'text/plain', getAsFile: () => txt },
        { kind: 'file', type: 'image/jpeg', getAsFile: () => jpg },
      ],
      files: [],
    });
    assert.deepEqual(viaItems, [png, jpg]);

    const viaFiles = extractPastedImages({ items: [], files: [txt, jpg] });
    assert.deepEqual(viaFiles, [jpg]);

    assert.deepEqual(extractPastedImages(null), []);
    assert.deepEqual(extractPastedImages({ items: [] }), []);
  });

  it('resolves image extension from mime then filename, defaulting to png', () => {
    assert.equal(imageExtensionFor({ type: 'image/png', name: '' }), 'png');
    assert.equal(imageExtensionFor({ type: 'image/jpeg', name: '' }), 'jpg');
    assert.equal(imageExtensionFor({ type: 'image/webp', name: '' }), 'webp');
    assert.equal(imageExtensionFor({ type: '', name: 'screen.GIF' }), 'gif');
    assert.equal(imageExtensionFor({ type: '', name: 'shot.jpeg' }), 'jpg');
    assert.equal(imageExtensionFor({ type: '', name: 'noext' }), 'png');
  });

  it('formats image refs and inserts snippets at the caret with surrounding spaces', () => {
    assert.equal(formatImageRef('downloads/attachments/x.png'), '[image: downloads/attachments/x.png]');

    const mid = makeInput('say hi', 6);
    assert.equal(insertTextAtCaret(mid, 'X'), 'say hi X ');
    assert.equal(mid.selectionStart, 9);

    const empty = makeInput('', 0);
    assert.equal(insertTextAtCaret(empty, 'X'), 'X ');
    assert.equal(empty.selectionStart, 2);
  });

  it('uploads raw bytes to /api/attachments and returns the path', async () => {
    const file = { type: 'image/png', name: 'shot.png' };
    let captured = null;
    const fetchImpl = async (url, init) => {
      captured = { url, init };
      return { ok: true, status: 200, text: async () => JSON.stringify({ path: 'downloads/attachments/pasted-7.png' }) };
    };
    const res = await uploadPastedImage(file, { fetchImpl, now: () => 7 });
    assert.equal(captured.url, '/api/attachments?name=pasted-7.png');
    assert.equal(captured.init.method, 'POST');
    assert.equal(captured.init.body, file);
    assert.equal(captured.init.headers['content-type'], 'image/png');
    assert.equal(res.path, 'downloads/attachments/pasted-7.png');
  });

  it('rejects uploads with the server error message', async () => {
    const fetchImpl = async () => ({
      ok: false,
      status: 400,
      statusText: 'Bad Request',
      text: async () => JSON.stringify({ error: 'Only images (png, jpg, gif, webp) or text (txt, md) can be attached' }),
    });
    await assert.rejects(
      () => uploadPastedImage({ type: 'image/png', name: 'x.png' }, { fetchImpl }),
      /Only images/,
    );
  });

  it('handles an image paste by preventing default, uploading, and inserting [image: path]', async () => {
    const input = makeInput('check this', 10);
    const uploaded = [];
    let done = 0;
    const evt = {
      clipboardData: {
        items: [{ kind: 'file', type: 'image/png', getAsFile: () => ({ type: 'image/png', name: 'a.png' }) }],
      },
      preventDefault() { evt.prevented = true; },
    };

    const handled = handleImagePasteEvent(evt, {
      input,
      uploadImage: async () => ({ path: 'downloads/attachments/a.png', name: 'a.png' }),
      onUploaded: (info) => uploaded.push(info),
      onDone: () => { done++; },
    });

    assert.equal(handled, true);
    assert.equal(evt.prevented, true);
    await flush(10);
    assert.equal(done, 1);
    assert.equal(uploaded.length, 1);
    assert.ok(input.value.includes('[image: downloads/attachments/a.png]'));
  });

  it('returns false for text pastes and surfaces upload errors via onError', async () => {
    const input = makeInput('', 0);
    const textPaste = { clipboardData: { items: [] }, preventDefault() {} };
    assert.equal(handleImagePasteEvent(textPaste, { input }), false);

    const errors = [];
    const imgPaste = {
      clipboardData: {
        items: [{ kind: 'file', type: 'image/png', getAsFile: () => ({ type: 'image/png', name: 'a.png' }) }],
      },
      preventDefault() { imgPaste.prevented = true; },
    };
    const handled = handleImagePasteEvent(imgPaste, {
      input,
      uploadImage: async () => { throw new Error('upload failed'); },
      onError: (err) => errors.push(err.message),
    });
    assert.equal(handled, true);
    await flush(10);
    assert.deepEqual(errors, ['upload failed']);
    assert.equal(input.value, '');
  });
});
