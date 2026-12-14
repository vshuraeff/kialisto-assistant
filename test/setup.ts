import { afterEach, expect, mock } from 'bun:test';
import './dom';
import * as matchers from '@testing-library/jest-dom/matchers';
import InlineSVG from './InlineSVG';

window.matchMedia = (query) => ({
  matches: false,
  media: query,
  onchange: null,
  addListener: mock(),
  removeListener: mock(),
  addEventListener: mock(),
  removeEventListener: mock(),
  dispatchEvent: mock(),
});
globalThis.matchMedia = window.matchMedia;

// tests that need visibility events use fakeLayout
window.IntersectionObserver = class {
  root = null;
  rootMargin = '';
  scrollMargin = '';
  thresholds = [];
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords() {
    return [];
  }
};
globalThis.IntersectionObserver = window.IntersectionObserver;

mock.module('react-inlinesvg', () => ({ default: InlineSVG }));
expect.extend(matchers);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
window.HTMLCanvasElement.prototype.getContext = () => ({ measureText: (text: string) => ({ width: text.length * 8 }) });
const { cleanup } = await import('@testing-library/react/pure');
afterEach(cleanup);
