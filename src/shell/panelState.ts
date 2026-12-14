import { useSyncExternalStore } from 'react';

interface PanelState {
  open: boolean;
  /** The workspace page shows the same conversation, so the panel waits until the user leaves it. */
  covered: boolean;
  /** The panel takes the focus only when the user asked for it, and not when it comes back by itself. */
  takesFocus: boolean;
}

// lives outside react because extension links, which core renders, open the panel too
let state: PanelState = { open: false, covered: false, takesFocus: false };
const listeners = new Set<() => void>();

function update(change: Partial<PanelState>) {
  state = { ...state, ...change };
  listeners.forEach((listener) => listener());
}

/** Does nothing while the workspace page is open: the chat is already on screen. */
export function setPanelOpen(open: boolean) {
  if (!state.covered) {
    update({ open, takesFocus: open });
  }
}

/** For the workspace page. Returns the function that brings the panel back. */
export function coverPanel() {
  update({ covered: true, takesFocus: false });
  return () => update({ covered: false });
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function usePanelState() {
  return useSyncExternalStore(subscribe, () => state);
}
