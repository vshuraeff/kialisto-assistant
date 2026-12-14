import { JSDOM } from 'jsdom';
process.env.TZ = 'UTC';
const { window } = new JSDOM('', { url: 'http://dashboardnode:3000/', pretendToBeVisual: true });
for (const key of Object.getOwnPropertyNames(window)) {
  if (
    !(key in globalThis) ||
    [
      'Event',
      'EventTarget',
      'CustomEvent',
      'MouseEvent',
      'MessageEvent',
      'FormData',
      'AbortController',
      'AbortSignal',
      'DOMException',
      'URL',
      'URLSearchParams',
      'navigator',
    ].includes(key)
  ) {
    Object.defineProperty(globalThis, key, { value: window[key], configurable: true, writable: true });
  }
}
Object.assign(globalThis, {
  window,
  document: window.document,
  self: window,
  getComputedStyle: window.getComputedStyle.bind(window),
});
window.Element.prototype[Bun.inspect.custom] = function () {
  return this.outerHTML.slice(0, 500);
};
