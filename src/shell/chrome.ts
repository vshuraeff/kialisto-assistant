/**
 * Where the panel button goes in Grafana's page frame:
 * - hidden: the frame is intentionally absent (kiosk mode, embedded panels) or not rendered yet;
 * - topbar: the button host sits in the top bar;
 * - floating: the frame is there but the place in the top bar was not found.
 */
export interface Chrome {
  placement: 'hidden' | 'topbar' | 'floating';
  headerHeight: number;
}

export const INITIAL_CHROME: Chrome = { placement: 'hidden', headerHeight: 0 };

/** How long the top bar may stay absent before the floating button replaces it. */
export const ANCHOR_GRACE_MS = 3000;

const CHROME_HIDDEN_SELECTOR = '.main-view--chrome-hidden';

/**
 * The right-hand button group of the top bar, whose last element is the profile or sign-in button.
 * The group on its left holds the breadcrumbs. A bar with a single group is not the layout this code knows.
 */
function findButtonGroup(header: Element | null) {
  const bar = header?.firstElementChild;
  const group = bar?.lastElementChild;
  return bar && bar.childElementCount > 1 && group?.querySelector('button, a') ? group : undefined;
}

/**
 * Keeps `buttonHost` in the top bar and reports the state of the page frame.
 *
 * The host is only ever added next to core's own nodes, and no core node is moved or wrapped, so React can still
 * update the top bar. When core rebuilds the bar, the host is put back.
 */
export function watchChrome(buttonHost: HTMLElement, onChange: (chrome: Chrome) => void) {
  let current = INITIAL_CHROME;
  let observedHeader: Element | null = null;
  let frame = 0;
  let graceTimer = 0;
  let graceOver = false;

  const place = (header: Element | null): Chrome['placement'] => {
    if (document.querySelector(CHROME_HIDDEN_SELECTOR)) {
      return 'hidden';
    }
    const group = findButtonGroup(header);
    if (group) {
      window.clearTimeout(graceTimer);
      graceTimer = 0;
      graceOver = false;
      if (buttonHost.parentElement !== group) {
        group.insertBefore(buttonHost, group.lastElementChild);
      }
      return 'topbar';
    }
    if (!graceOver && !graceTimer) {
      graceTimer = window.setTimeout(() => {
        graceOver = true;
        schedule();
      }, ANCHOR_GRACE_MS);
    }
    return graceOver ? 'floating' : 'hidden';
  };

  const update = () => {
    frame = 0;
    // only core's own bar: a page can have a header with buttons too
    const header = document.querySelector('.main-view > header');
    if (header !== observedHeader) {
      resizeObserver.disconnect();
      if (header) {
        resizeObserver.observe(header);
      }
      observedHeader = header;
    }

    const chrome = { placement: place(header), headerHeight: header?.getBoundingClientRect().bottom ?? 0 };
    if (chrome.placement !== current.placement || chrome.headerHeight !== current.headerHeight) {
      current = chrome;
      onChange(chrome);
    }
  };

  const schedule = () => {
    frame ||= requestAnimationFrame(update);
  };

  const resizeObserver = new ResizeObserver(schedule);
  const mutationObserver = new MutationObserver(schedule);
  mutationObserver.observe(document.body, { childList: true, subtree: true });
  schedule();

  return () => {
    cancelAnimationFrame(frame);
    window.clearTimeout(graceTimer);
    resizeObserver.disconnect();
    mutationObserver.disconnect();
    buttonHost.remove();
  };
}
