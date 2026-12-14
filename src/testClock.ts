import { install, type Clock } from '@sinonjs/fake-timers';

export let clock: Clock;
export function installClock({ now = Date.now(), dateOnly = false }: { now?: number | Date; dateOnly?: boolean } = {}) {
  restoreClock();
  clock = install({
    now,
    toFake: dateOnly
      ? ['Date']
      : [
          'Date',
          'setTimeout',
          'clearTimeout',
          'setInterval',
          'clearInterval',
          'performance',
          'setImmediate',
          'clearImmediate',
          'requestAnimationFrame',
          'cancelAnimationFrame',
        ],
  });
}
export function restoreClock() {
  clock?.uninstall();
}
