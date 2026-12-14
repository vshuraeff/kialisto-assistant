import { type KeyboardEvent, type PointerEvent, useRef, useState } from 'react';

import { PLUGIN_ID } from '../constants';

const DEFAULT_WIDTH = 260;
const MIN_WIDTH = 220;
const KEY_STEP = 20;

function readWidth(key: string | undefined): number {
  try {
    const width = key ? Number(window.localStorage.getItem(key)) : 0;
    return Number.isFinite(width) && width > 0 ? Math.round(width) : DEFAULT_WIDTH;
  } catch {
    return DEFAULT_WIDTH;
  }
}

export function useConversationListWidth(workspaceWidth: number, userId: number | undefined) {
  const key = userId === undefined ? undefined : `${PLUGIN_ID}:conversation-list-width:${userId}`;
  const [preferred, setPreferred] = useState(() => readWidth(key));
  const drag = useRef<{ id: number; x: number; width: number } | null>(null);
  const maxWidth = Math.max(MIN_WIDTH, Math.floor(workspaceWidth / 2));
  const clamp = (width: number) => Math.min(maxWidth, Math.max(MIN_WIDTH, Math.round(width)));
  const width = clamp(preferred);

  const persist = (width: number) => {
    const next = clamp(width);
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
    'aria-valuemin': MIN_WIDTH,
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
        setPreferred(clamp(start.width + event.clientX - start.x));
      }
    },
    onPointerUp(event: PointerEvent<HTMLDivElement>) {
      const start = drag.current;
      if (start?.id === event.pointerId && (event.clientX !== start.x || width !== start.width)) {
        persist(start.width + event.clientX - start.x);
      }
    },
    onLostPointerCapture() {
      drag.current = null;
    },
    onDoubleClick() {
      persist(DEFAULT_WIDTH);
    },
    onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
      const steps = new Map([
        ['ArrowLeft', width - KEY_STEP],
        ['ArrowRight', width + KEY_STEP],
        ['Home', MIN_WIDTH],
        ['End', maxWidth],
        ['Enter', DEFAULT_WIDTH],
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
