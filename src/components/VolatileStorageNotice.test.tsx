import { expect, it, mock, vi } from 'bun:test';
import React from 'react';
import { act, render, screen } from '@testing-library/react';

import { parseStatus } from '../contracts';
import { VolatileStorageNotice } from './VolatileStorageNotice';

const get = vi.fn();
mock.module('@grafana/runtime', () => ({ getBackendSrv: () => ({ get }) }));

const base = {
  pluginVersion: '0.3.0',
  model: { ready: true, keySet: true, contextTokens: 4096 },
};

it('shows the restart warning for volatile storage without the settings-only note', async () => {
  get.mockResolvedValue({ ...base, storage: { ready: true, kind: 'memory', volatile: true } });
  render(<VolatileStorageNotice />);
  expect(await screen.findByText(/Chats, usage and billing data are kept in memory/)).toBeVisible();
  expect(screen.queryByText(/Grafana replica/)).not.toBeInTheDocument();
});

it('shows only the short restart warning in the conversation list', async () => {
  get.mockResolvedValue({ ...base, storage: { ready: true, kind: 'memory', volatile: true } });
  render(<VolatileStorageNotice page="conversations" />);
  expect(await screen.findByText('Chats are lost when Grafana restarts.')).toBeVisible();
  expect(screen.queryByText(/usage and billing data/)).not.toBeInTheDocument();
});

it.each([{ ready: true }, { ready: true, kind: 'mysql', volatile: false }])(
  'accepts old and persistent storage status responses',
  async (storage) => {
    const status = { ...base, storage };
    expect(parseStatus(status).storage).toMatchObject(storage);
    get.mockResolvedValue(status);
    await act(async () => {
      render(<VolatileStorageNotice />);
    });
    expect(screen.queryByText(/Temporary storage/)).not.toBeInTheDocument();
  }
);
