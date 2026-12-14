// Where the word card (DefinitionPanel) goes: beside the clicked word, never over its row.
import type React from 'react';

type Rect = { left: number; top: number; bottom: number; width: number };

// Centred on the word, below it (or above when there's more room there), capped so it stays inside the window.
export const placeBeside = (a: Rect | undefined, vw = window.innerWidth, vh = window.innerHeight): React.CSSProperties => {
  const gap = 8, edge = 16;
  const width = Math.min(340, vw - 2 * edge);
  if (!a) return { width, right: edge, top: 64, maxHeight: vh - 140 };
  const left = Math.min(Math.max(a.left + a.width / 2 - width / 2, edge), vw - width - edge);
  const below = vh - a.bottom - gap - edge, above = a.top - gap - edge;
  return below >= 280 || below >= above
    ? { width, left, top: a.bottom + gap, maxHeight: below }
    : { width, left, bottom: vh - a.top + gap, maxHeight: above };
};
