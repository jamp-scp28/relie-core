import { realpathSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import React, { createElement as h, useEffect, useMemo, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import { listDir, readPreview, searchText, walkFiles } from '../../src/infra/fs-browse.mjs';
import { BORDERS, THEME } from '../theme.mjs';
import { isPaletteToggleKey } from './palette.mjs';

function resolveRoot(workspace) {
  if (typeof workspace !== 'string' || !workspace) return '';
  try {
    return realpathSync(workspace);
  } catch {
    return resolve(workspace);
  }
}

function truncateLine(str, max) {
  if (!str || max <= 0) return '';
  const single = String(str).replace(/[\r\n\t]+/g, ' ');
  if (single.length <= max) return single;
  return max > 1 ? `${single.slice(0, max - 1)}…` : single.slice(0, max);
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}K`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}M`;
}

/**
 * Case-insensitive subsequence fuzzy match; returns score >= 0 or -1 if no match.
 */
function fuzzyScore(query, target) {
  if (!query) return 0;
  const q = query.toLowerCase();
  const t = target.toLowerCase();
  let qi = 0;
  let score = 0;
  let consecutive = 0;

  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] === q[qi]) {
      consecutive += 1;
      const atBoundary = ti === 0 || t[ti - 1] === '/' || t[ti - 1] === '\\' || t[ti - 1] === '-' || t[ti - 1] === '_' || t[ti - 1] === '.';
      score += 10 + consecutive * 5 + (atBoundary ? 8 : 0);
      qi += 1;
    } else {
      consecutive = 0;
    }
  }

  if (qi < q.length) return -1;
  return score - Math.floor(t.length / 4);
}

function ListPane({ items, selectedIndex, emptyText, renderRow, focused = true, width, height }) {
  const visibleCount = Math.max(3, height - 2);
  const start = Math.max(0, Math.min(selectedIndex - Math.floor(visibleCount / 2), items.length - visibleCount));
  const slice = items.slice(start, start + visibleCount);

  return h(
    Box,
    {
      flexDirection: 'column',
      width,
      height,
      ...(focused ? BORDERS.focused : BORDERS.panel),
      paddingX: 1,
    },
    items.length === 0
      ? h(Text, { color: THEME.textDim }, emptyText)
      : slice.map((item, idx) => {
          const actualIdx = start + idx;
          return renderRow(item, actualIdx === selectedIndex, actualIdx);
        }),
  );
}

function PreviewPane({ targetPath, relPath, isDir, preview, scrollOffset, highlightLine, focused = false, width, height }) {
  const innerWidth = Math.max(10, width - 4);
  const bodyLines = Math.max(3, height - 3);

  let headerText = relPath || '(none)';
  let contentNode = null;

  if (!targetPath) {
    contentNode = h(Text, { color: THEME.textDim }, 'Select a file to preview.');
  } else if (isDir) {
    headerText = `${relPath}/`;
    contentNode = h(Text, { color: THEME.textDim }, 'Directory — press Enter to open.');
  } else if (!preview || preview.kind === 'error') {
    contentNode = h(Text, { color: THEME.error }, 'Unable to read file preview.');
  } else if (preview.kind === 'binary') {
    contentNode = h(Text, { color: THEME.warning }, 'Binary file (preview unavailable).');
  } else if (preview.kind === 'too-large') {
    contentNode = h(Text, { color: THEME.warning }, 'File too large to preview.');
  } else if (preview.lines.length === 0) {
    contentNode = h(Text, { color: THEME.textDim }, '(empty file)');
  } else {
    const total = preview.lines.length;
    const maxOffset = Math.max(0, total - bodyLines);
    const offset = Math.max(0, Math.min(scrollOffset, maxOffset));
    const slice = preview.lines.slice(offset, offset + bodyLines);
    const gutterWidth = String(total).length;
    const codeWidth = Math.max(8, innerWidth - gutterWidth - 3);

    headerText = `${relPath} (${offset + 1}-${Math.min(total, offset + slice.length)}/${total})`;
    contentNode = slice.map((line, i) => {
      const lineNum = offset + i + 1;
      const isHighlight = highlightLine === lineNum;
      const numStr = String(lineNum).padStart(gutterWidth, ' ');
      return h(
        Text,
        {
          key: lineNum,
          color: isHighlight ? THEME.activeText : THEME.text,
          backgroundColor: isHighlight ? THEME.activeFill : undefined,
          wrap: 'truncate-end',
        },
        h(Text, { color: isHighlight ? THEME.warning : THEME.textDim }, `${numStr} │ `),
        truncateLine(line, codeWidth),
      );
    });
  }

  return h(
    Box,
    {
      flexDirection: 'column',
      width,
      height,
      ...(focused ? BORDERS.focused : BORDERS.panel),
      paddingX: 1,
    },
    h(Text, { bold: true, color: THEME.accent, wrap: 'truncate-end' }, truncateLine(headerText, innerWidth)),
    contentNode,
  );
}

export function FilesView({ workspace, onInputCapture, width = 100, height = 22 }) {
  const rootDir = useMemo(() => resolveRoot(workspace), [workspace]);

  const [cwd, setCwd] = useState(rootDir);
  const [mode, setMode] = useState('browse'); // 'browse' | 'find' | 'search'
  const [focus, setFocus] = useState('list'); // 'list' | 'preview'
  const [query, setQuery] = useState('');
  const [showHidden, setShowHidden] = useState(false);
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [previewScroll, setPreviewScroll] = useState(0);
  const [highlightLine, setHighlightLine] = useState(null);
  const [pendingSelectPath, setPendingSelectPath] = useState(null);
  const [refreshTick, setRefreshTick] = useState(0);

  useEffect(() => {
    setCwd(rootDir);
    setMode('browse');
    setFocus('list');
    setQuery('');
    setSelectedIdx(0);
    setPreviewScroll(0);
    setHighlightLine(null);
  }, [rootDir]);

  const dirEntries = useMemo(() => {
    if (!rootDir || !cwd) return [];
    const listed = listDir([rootDir], cwd, { showHidden });
    if (cwd !== rootDir) {
      return [
        { name: '..', path: dirname(cwd), isDir: true, isParent: true, size: 0 },
        ...listed,
      ];
    }
    return listed;
  }, [rootDir, cwd, showHidden, refreshTick]);

  useEffect(() => {
    if (mode !== 'browse' || !pendingSelectPath) return;
    const idx = dirEntries.findIndex((e) => e.path === pendingSelectPath);
    if (idx >= 0) {
      setSelectedIdx(idx);
    }
    setPendingSelectPath(null);
  }, [mode, dirEntries, pendingSelectPath]);

  const allFiles = useMemo(() => {
    if (mode !== 'find' || !rootDir) return [];
    return walkFiles([rootDir]);
  }, [mode, rootDir, refreshTick]);

  const findResults = useMemo(() => {
    if (mode !== 'find') return [];
    const scored = [];
    for (const filePath of allFiles) {
      const rel = relative(rootDir, filePath).replace(/\\/g, '/');
      const score = fuzzyScore(query, rel);
      if (score >= 0) {
        scored.push({ path: filePath, rel, score });
      }
    }
    if (query) {
      scored.sort((a, b) => b.score - a.score || a.rel.localeCompare(b.rel));
    }
    return scored.slice(0, 200);
  }, [mode, allFiles, rootDir, query]);

  const searchResults = useMemo(() => {
    if (mode !== 'search' || !rootDir || !query) return [];
    return searchText([rootDir], query, { limit: 200 }).map((m) => ({
      ...m,
      rel: relative(rootDir, m.path).replace(/\\/g, '/'),
    }));
  }, [mode, rootDir, query, refreshTick]);

  const activeItems = mode === 'find' ? findResults : mode === 'search' ? searchResults : dirEntries;
  const clampedIdx = Math.max(0, Math.min(selectedIdx, Math.max(0, activeItems.length - 1)));
  const currentItem = activeItems[clampedIdx] ?? null;

  const previewTarget = currentItem
    ? {
        path: currentItem.path,
        isDir: Boolean(currentItem.isDir),
        rel:
          currentItem.rel ??
          (rootDir ? relative(rootDir, currentItem.path).replace(/\\/g, '/') || '.' : currentItem.name),
        line: currentItem.line ?? null,
      }
    : null;

  const preview = useMemo(() => {
    if (!previewTarget || previewTarget.isDir || !rootDir) return null;
    return readPreview(previewTarget.path, { roots: [rootDir] });
  }, [previewTarget?.path, previewTarget?.isDir, rootDir, refreshTick]);

  const bodyHeight = Math.max(6, height - 2);
  const previewBodyLines = Math.max(3, bodyHeight - 3);
  const totalPreviewLines = preview?.kind === 'text' ? preview.lines.length : 0;
  const maxPreviewScroll = Math.max(0, totalPreviewLines - previewBodyLines);

  useEffect(() => {
    if (focus === 'preview' && (!previewTarget || previewTarget.isDir)) {
      setFocus('list');
    }
  }, [focus, previewTarget?.path, previewTarget?.isDir]);

  useEffect(() => {
    const active = mode === 'find' || mode === 'search';
    onInputCapture?.(active);
    return () => onInputCapture?.(false);
  }, [mode, onInputCapture]);

  useEffect(() => {
    if (mode === 'search' && previewTarget?.line) {
      setHighlightLine(previewTarget.line);
      setPreviewScroll(Math.max(0, previewTarget.line - Math.ceil(previewBodyLines / 2)));
    } else if (mode !== 'browse') {
      setHighlightLine(null);
      setPreviewScroll(0);
    }
  }, [mode, previewTarget?.path, previewTarget?.line, previewBodyLines]);

  useInput((input, key) => {
    if (isPaletteToggleKey(input, key)) return;
    if (mode === 'find' || mode === 'search') {
      if (key.escape) {
        setMode('browse');
        setFocus('list');
        setQuery('');
        setSelectedIdx(0);
        setHighlightLine(null);
        return;
      }
      if (key.return) {
        if (currentItem) {
          const targetDir = dirname(currentItem.path);
          const targetLine = currentItem.line ?? null;
          setCwd(targetDir);
          setPendingSelectPath(currentItem.path);
          setMode('browse');
          setFocus('list');
          setQuery('');
          if (targetLine) {
            setHighlightLine(targetLine);
            setPreviewScroll(Math.max(0, targetLine - Math.ceil(previewBodyLines / 2)));
          } else {
            setHighlightLine(null);
            setPreviewScroll(0);
          }
        } else {
          setMode('browse');
          setFocus('list');
          setQuery('');
        }
        return;
      }
      if (key.downArrow || (key.ctrl && input === 'n')) {
        setSelectedIdx((i) => Math.min(Math.max(0, activeItems.length - 1), i + 1));
        return;
      }
      if (key.upArrow || (key.ctrl && input === 'p')) {
        setSelectedIdx((i) => Math.max(0, i - 1));
        return;
      }
      if (key.backspace || key.delete) {
        setQuery((q) => q.slice(0, -1));
        setSelectedIdx(0);
        return;
      }
      if (input && !key.ctrl && !key.meta && input !== '\x0b') {
        setQuery((q) => q + input);
        setSelectedIdx(0);
      }
      return;
    }
    if (key.ctrl || (key.meta && !key.escape)) return;

    // Browse mode: preview pane focused
    if (focus === 'preview') {
      if (input === 'h' || key.leftArrow || key.escape) {
        setFocus('list');
        return;
      }
      if (key.downArrow || input === 'j') {
        setPreviewScroll((s) => Math.min(maxPreviewScroll, s + 1));
        return;
      }
      if (key.upArrow || input === 'k') {
        setPreviewScroll((s) => Math.max(0, s - 1));
        return;
      }
      if (key.pageDown || input === 'd') {
        setPreviewScroll((s) => Math.min(maxPreviewScroll, s + Math.max(1, Math.floor(previewBodyLines / 2))));
        return;
      }
      if (key.pageUp || input === 'u') {
        setPreviewScroll((s) => Math.max(0, s - Math.max(1, Math.floor(previewBodyLines / 2))));
        return;
      }
      if (input === 'g') {
        setPreviewScroll(0);
        return;
      }
      if (input === 'G') {
        setPreviewScroll(maxPreviewScroll);
        return;
      }
      if (input === 'r') {
        setRefreshTick((t) => t + 1);
      }
      return;
    }

    // Browse mode: list pane focused
    if (input === '/') {
      setMode('find');
      setFocus('list');
      setQuery('');
      setSelectedIdx(0);
      return;
    }
    if (input === '?') {
      setMode('search');
      setFocus('list');
      setQuery('');
      setSelectedIdx(0);
      return;
    }
    if (input === '.') {
      setShowHidden((v) => !v);
      setSelectedIdx(0);
      return;
    }
    if (input === 'r') {
      setRefreshTick((t) => t + 1);
      return;
    }
    if (key.downArrow || input === 'j') {
      setSelectedIdx((i) => Math.min(Math.max(0, dirEntries.length - 1), i + 1));
      setPreviewScroll(0);
      setHighlightLine(null);
      return;
    }
    if (key.upArrow || input === 'k') {
      setSelectedIdx((i) => Math.max(0, i - 1));
      setPreviewScroll(0);
      setHighlightLine(null);
      return;
    }
    if (key.return || key.rightArrow || input === 'l') {
      if (currentItem?.isDir) {
        if (currentItem.isParent) {
          setPendingSelectPath(cwd);
        }
        setCwd(currentItem.path);
        setSelectedIdx(0);
        setPreviewScroll(0);
        setHighlightLine(null);
      } else if (currentItem) {
        setFocus('preview');
      }
      return;
    }
    if (key.backspace || key.leftArrow || input === 'h') {
      if (cwd && rootDir && cwd !== rootDir) {
        setPendingSelectPath(cwd);
        setCwd(dirname(cwd));
        setSelectedIdx(0);
        setPreviewScroll(0);
        setHighlightLine(null);
      }
      return;
    }
    if (key.pageDown || input === 'd') {
      setPreviewScroll((s) => Math.min(maxPreviewScroll, s + Math.max(1, Math.floor(previewBodyLines / 2))));
      return;
    }
    if (key.pageUp || input === 'u') {
      setPreviewScroll((s) => Math.max(0, s - Math.max(1, Math.floor(previewBodyLines / 2))));
    }
  });

  const leftWidth = Math.max(26, Math.floor(width * 0.3));
  const rightWidth = Math.max(1, width - leftWidth);
  const relCwd = rootDir && cwd ? relative(rootDir, cwd).replace(/\\/g, '/') || '.' : '.';

  const topBarText =
    mode === 'find'
      ? `FIND /${query}_ (${findResults.length})`
      : mode === 'search'
        ? `SEARCH ?${query}_ (${searchResults.length})`
        : `DIR: ${relCwd}${showHidden ? ' [hidden]' : ''}`;

  const emptyText =
    mode === 'find'
      ? 'No matching files.'
      : mode === 'search'
        ? query
          ? 'No content matches.'
          : 'Type to search file contents...'
        : 'Empty directory.';

  return h(
    Box,
    { flexDirection: 'column', width, height },
    h(
      Box,
      { paddingX: 1, justifyContent: 'space-between' },
      h(Text, { bold: true, color: mode === 'browse' ? THEME.accent : THEME.warning, wrap: 'truncate-end' }, truncateLine(topBarText, Math.max(20, width - 2))),
    ),
    h(
      Box,
      { flexDirection: 'row', height: bodyHeight },
      h(ListPane, {
        items: activeItems,
        selectedIndex: clampedIdx,
        focused: mode !== 'browse' || focus === 'list',
        width: leftWidth,
        height: bodyHeight,
        emptyText,
        renderRow: (item, isSelected, idx) => {
          let label;
          if (mode === 'find') {
            label = item.rel;
          } else if (mode === 'search') {
            label = `${item.rel}:${item.line} ${item.text.trim()}`;
          } else {
            const suffix = item.isDir ? '/' : item.size > 0 ? ` (${formatBytes(item.size)})` : '';
            label = `${item.name}${suffix}`;
          }
          return h(
            Text,
            {
              key: item.path ? `${item.path}:${item.line ?? idx}` : idx,
              bold: isSelected,
              color: isSelected ? THEME.activeText : item.isDir ? THEME.accent : THEME.text,
              backgroundColor: isSelected ? THEME.activeFill : undefined,
              wrap: 'truncate-end',
            },
            h(Text, { color: isSelected ? THEME.accent : THEME.textDim }, isSelected ? '▎ ' : '  '),
            truncateLine(label, leftWidth - 6),
          );
        },
      }),
      h(PreviewPane, {
        targetPath: previewTarget?.path ?? null,
        relPath: previewTarget?.rel ?? '',
        isDir: Boolean(previewTarget?.isDir),
        preview,
        scrollOffset: previewScroll,
        highlightLine,
        focused: mode === 'browse' && focus === 'preview',
        width: rightWidth,
        height: bodyHeight,
      }),
    ),
    h(
      Box,
      { paddingX: 1 },
      h(
        Text,
        { color: THEME.textDim, wrap: 'truncate-end' },
        mode === 'browse'
          ? focus === 'preview'
            ? '↑/↓ j/k: scroll · u/d: half page · g/G: top/end · h/←/Esc: back'
            : '↑/↓ j/k: move · Enter/l/→: open/preview · h/←: up · u/d: scroll · /: find · ?: search · .: hidden'
          : 'Type to filter · ↑/↓: select · Enter: open · Esc: cancel',
      ),
    ),
  );
}

export default FilesView;
