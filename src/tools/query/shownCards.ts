/** The last approval card of each turn. A turn has its own signal, so no other turn or session finds it here. */
export class ShownCards<T> {
  private readonly cards = new WeakMap<AbortSignal, { call: string; shown: T }>();

  forget(turn: AbortSignal): void {
    this.cards.delete(turn);
  }

  keep(turn: AbortSignal, args: object, shown: T): void {
    this.cards.set(turn, { call: JSON.stringify(args), shown });
  }

  /** What the card of this call showed, once. Undefined after the card of another call, because that one was declined. */
  take(turn: AbortSignal, args: object): T | undefined {
    const card = this.cards.get(turn);
    this.forget(turn);
    return card?.call === JSON.stringify(args) ? card.shown : undefined;
  }
}
