import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { installClock, clock, restoreClock } from '../testClock';
import { ANCHOR_GRACE_MS, type Chrome, watchChrome } from './chrome';

const TOP_BAR =
  '<header><div><div>breadcrumbs</div><div><button>Search</button><button>Profile</button></div></div></header>';

function setup(html: string) {
  document.body.innerHTML = html;
  const host = document.createElement('div');
  host.id = 'host';
  const states: Chrome[] = [];
  const stop = watchChrome(host, (chrome) => states.push(chrome));
  return { host, stop, placement: () => states.at(-1)?.placement ?? 'hidden' };
}

/** Lets the mutation observer report, then runs the frame it asked for. */
async function settle(ms = 20) {
  await Promise.resolve();
  clock.tick(ms);
}

describe('watchChrome', () => {
  let stop: () => void;

  beforeEach(() => {
    installClock();
    global.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  });

  afterEach(() => {
    stop();
    restoreClock();
  });

  it('puts the host before the last button of the top bar', async () => {
    const shell = setup(`<div class="main-view">${TOP_BAR}</div>`);
    stop = shell.stop;
    await settle();

    expect(shell.placement()).toBe('topbar');
    expect(shell.host.previousElementSibling).toHaveTextContent('Search');
    expect(shell.host.nextElementSibling).toHaveTextContent('Profile');
  });

  it('puts the host back after core rebuilds the top bar', async () => {
    const shell = setup(`<div class="main-view">${TOP_BAR}</div>`);
    stop = shell.stop;
    await settle();

    document.querySelector('header')!.outerHTML = TOP_BAR;
    expect(shell.host.isConnected).toBe(false);
    await settle();

    expect(shell.host.isConnected).toBe(true);
    expect(shell.placement()).toBe('topbar');
  });

  it('switches to the floating button only after the grace period, and back when the top bar appears', async () => {
    const shell = setup('<div class="main-view"><header></header></div>');
    stop = shell.stop;
    await settle();
    expect(shell.placement()).toBe('hidden');

    await settle(ANCHOR_GRACE_MS + 20);
    expect(shell.placement()).toBe('floating');

    document.querySelector('header')!.outerHTML = TOP_BAR;
    await settle();
    expect(shell.placement()).toBe('topbar');
  });

  it('does not settle among the breadcrumbs when the button group is gone', async () => {
    const shell = setup(`<div class="main-view">${TOP_BAR}</div>`);
    stop = shell.stop;
    await settle();

    const bar = document.querySelector('header > div')!;
    bar.lastElementChild!.remove();
    bar.firstElementChild!.innerHTML = '<a href="/dashboards">Dashboards</a>';
    await settle();
    await settle(ANCHOR_GRACE_MS + 20);

    expect(shell.placement()).toBe('floating');
    expect(shell.host.isConnected).toBe(false);
  });

  it('uses the floating button when only the page itself has a header with buttons', async () => {
    const shell = setup(`<div class="main-view">${TOP_BAR}<main>${TOP_BAR}</main></div>`);
    stop = shell.stop;
    await settle();
    expect(shell.placement()).toBe('topbar');

    document.querySelector('.main-view > header')!.remove();
    await settle();
    await settle(ANCHOR_GRACE_MS + 20);
    expect(shell.placement()).toBe('floating');
    expect(shell.host.isConnected).toBe(false);
  });

  it('stays hidden while Grafana hides its page frame', async () => {
    const shell = setup('<div class="main-view main-view--chrome-hidden"></div>');
    stop = shell.stop;
    await settle(ANCHOR_GRACE_MS * 2);
    expect(shell.placement()).toBe('hidden');
  });
});
