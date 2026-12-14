import { mockSize } from './mockSize';
import { act } from '@testing-library/react';

/** For tests: jsdom has no layout, so every element gets this width, and the test decides what is in view. */
export function fakeLayout(width: number) {
  const watched = new Map<Element, (inView: boolean) => void>();
  mockSize('clientWidth', () => width);
  global.ResizeObserver = class {
    constructor(private readonly callback: ResizeObserverCallback) {}
    observe() {
      this.callback([], this);
    }
    unobserve() {}
    disconnect() {}
  };
  global.IntersectionObserver = class {
    root = null;
    rootMargin = '';
    scrollMargin = '';
    thresholds = [];
    constructor(private readonly callback: IntersectionObserverCallback) {}
    observe(target: Element) {
      const entry = { target, time: 0, intersectionRatio: 1, rootBounds: null };
      const rect = target.getBoundingClientRect();
      watched.set(target, (isIntersecting) =>
        this.callback([{ ...entry, isIntersecting, boundingClientRect: rect, intersectionRect: rect }], this)
      );
    }
    unobserve() {}
    disconnect() {}
    takeRecords() {
      return [];
    }
  };
  return {
    /** Scrolls everything into view, or out of it. */
    setInView: (inView: boolean) => act(async () => watched.forEach((report) => report(inView))),
  };
}
