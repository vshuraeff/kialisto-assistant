import type { SavedState, StoredDashboard } from './access';

/** The last save of this assistant for one dashboard. */
export interface KeptChange {
  saved: SavedState;
  /** The state before it. Undefined when the assistant created the dashboard. */
  before?: StoredDashboard;
  message: string;
  /** Milliseconds since the epoch. */
  savedAt: number;
}

const MAX_DASHBOARDS = 20;
const MAX_CHARS = 10_000_000;

/** Keeps what an undo needs, the last save of each dashboard. The oldest ones go when there are too many or too large. */
export class ChangeMemory {
  /** By the uid of the dashboard, the oldest first. */
  private readonly kept = new Map<string, { change: KeptChange; chars: number }>();

  remember(change: KeptChange): void {
    const { uid } = change.saved;
    this.kept.delete(uid);
    this.kept.set(uid, { change, chars: JSON.stringify(change).length });
    for (const oldest of [...this.kept.keys()]) {
      const total = [...this.kept.values()].reduce((sum, { chars }) => sum + chars, 0);
      if (this.kept.size <= MAX_DASHBOARDS && total <= MAX_CHARS) {
        return;
      }
      this.kept.delete(oldest);
    }
  }

  find(uid: string): KeptChange | undefined {
    return this.kept.get(uid)?.change;
  }

  forget(uid: string): void {
    this.kept.delete(uid);
  }
}

/** The one of this page, for all its conversations. A reload of the page empties it. */
export const pageChanges = new ChangeMemory();
