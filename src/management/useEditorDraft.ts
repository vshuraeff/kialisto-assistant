import { createContext, useContext, useEffect } from 'react';
import { locationService } from '@grafana/runtime';

export type EditorState = 'idle' | 'dirty' | 'busy';
export const EditorStateContext = createContext<((state: EditorState) => void) | undefined>(undefined);

export function useEditorDraft(dirty: boolean, busy: boolean) {
  const report = useContext(EditorStateContext);
  useEffect(() => {
    report?.(busy ? 'busy' : dirty ? 'dirty' : 'idle');
    return () => report?.('idle');
  }, [report, dirty, busy]);

  useEffect(() => {
    if (!dirty && !busy) {
      return;
    }
    const beforeUnload = (event: BeforeUnloadEvent) => event.preventDefault();
    const unblock = locationService
      .getHistory()
      .block(
        busy
          ? 'A save or delete is in progress. Leave this page?'
          : 'Leave this page and discard unsaved record changes?'
      );
    window.addEventListener('beforeunload', beforeUnload);
    return () => {
      unblock();
      window.removeEventListener('beforeunload', beforeUnload);
    };
  }, [dirty, busy]);
}
