import { describe, expect, it, vi, mock } from 'bun:test';
import { mocked } from '../testMocks';
import { config } from '@grafana/runtime';
import { createRoot } from 'react-dom/client';

import { mountShell } from './mountShell';

mock.module('react-dom/client', () => ({ createRoot: vi.fn() }));

describe('mountShell', () => {
  it('does nothing for a visitor who is not signed in', () => {
    config.bootData.user.isSignedIn = false;
    mountShell();
    expect(createRoot).not.toHaveBeenCalled();
  });

  it('does not let a failure reach Grafana, and does not retry', () => {
    config.bootData.user.isSignedIn = true;
    mocked(createRoot).mockImplementation(() => {
      throw new Error('no root');
    });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    expect(mountShell).not.toThrow();
    expect(mountShell).not.toThrow();
    expect(createRoot).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledTimes(1);
  });
});
