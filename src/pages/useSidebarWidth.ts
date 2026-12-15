import { type KeyboardEvent, type PointerEvent, useCallback, useRef, useState } from 'react';

import { PLUGIN_ID } from '../constants';

export const MIN_PANELS_WIDTH = 280;
const KEY_STEP = 20;

function readWidth(key: string | undefined, fallback: number): number {
  try {
    const width = key ? Number(window.localStorage.getItem(key)) : 0;
    return Number.isFinite(width) && width > 0 ? Math.round(width) : fallback;
  } catch {
    return fallback;
  }
}

export function useSidebarWidth(side: 'conversation-list' | 'panels', userId: number | undefined, limit: number) {
  const left = side === 'conversation-list';
  const direction = left ? 1 : -1;
  const defaultWidth = left ? 260 : 420;
  const minWidth = left ? 220 : MIN_PANELS_WIDTH;
  const key = userId === undefined ? undefined : `${PLUGIN_ID}:${side}-width:${userId}`;
  const [preferred, setPreferred] = useState(() => readWidth(key, defaultWidth));
  const drag = useRef<{ id: number; x: number; width: number } | null>(null);
  const clearDrag = useCallback(() => {
    drag.current = null;
  }, []);
  const maxWidth = Math.max(minWidth, Math.floor(limit));
  const clamp = (width: number) => Math.min(maxWidth, Math.max(minWidth, Math.round(width)));
  const width = clamp(preferred);

  const persist = (next: number) => {
    setPreferred(next);
    try {
      if (key) {
        window.localStorage.setItem(key, String(next));
      }
    } catch {
      // the width stays set until the page closes
    }
  };

  const resizeHandle = {
    // a removed divider misses lostpointercapture when the layout switches to tabs
    ref: clearDrag,
    onLostPointerCapture: clearDrag,
    role: 'separator',
    'aria-orientation': 'vertical' as const,
    tabIndex: 0,
    title: 'Drag to resize. Double-click to reset.',
    'aria-valuemin': minWidth,
    'aria-valuemax': maxWidth,
    'aria-valuenow': width,
    onPointerDown(event: PointerEvent<HTMLDivElement>) {
      if (event.button === 0 && event.isPrimary) {
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { id: event.pointerId, x: event.clientX, width };
      }
    },
    onPointerMove(event: PointerEvent<HTMLDivElement>) {
      const start = drag.current;
      if (start?.id === event.pointerId) {
        setPreferred(clamp(start.width + direction * (event.clientX - start.x)));
      }
    },
    onPointerUp(event: PointerEvent<HTMLDivElement>) {
      const start = drag.current;
      if (start?.id === event.pointerId && (event.clientX !== start.x || width !== start.width)) {
        persist(clamp(start.width + direction * (event.clientX - start.x)));
      }
    },
    onDoubleClick() {
      persist(defaultWidth);
    },
    onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
      const steps = new Map([
        ['ArrowLeft', clamp(width - direction * KEY_STEP)],
        ['ArrowRight', clamp(width + direction * KEY_STEP)],
        ['Home', minWidth],
        ['End', maxWidth],
        ['Enter', defaultWidth],
      ]);
      const next = steps.get(event.key);
      if (next !== undefined) {
        event.preventDefault();
        persist(next);
      }
    },
  };

  return { width, resizeHandle };
}
