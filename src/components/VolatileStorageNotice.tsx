import React, { useEffect, useState } from 'react';
import { getBackendSrv } from '@grafana/runtime';
import { Banner } from '@grafana/ui';

import { requestOptions } from '../chat/backendStorage';
import { PLUGIN_ID } from '../constants';
import { parseStatus } from '../contracts';

export function VolatileStorageNotice({ page = 'usage' }: { page?: 'usage' | 'conversations' | 'settings' }) {
  const [volatile, setVolatile] = useState(false);
  useEffect(() => {
    let active = true;
    getBackendSrv()
      .get<unknown>(`/api/plugins/${PLUGIN_ID}/resources/v1/status`, undefined, undefined, requestOptions())
      .then(parseStatus)
      .then((status) => {
        if (active) {
          setVolatile(status.storage.volatile === true);
        }
      })
      .catch(() => {
        // only a confirmed storage status warrants a restart warning
        if (active) {
          setVolatile(false);
        }
      });
    return () => {
      active = false;
    };
  }, []);

  if (!volatile) {
    return null;
  }
  if (page === 'conversations') {
    return (
      <div>
        <Banner variant="warning" title="Temporary storage">
          Chats are lost when Grafana restarts.
        </Banner>
      </div>
    );
  }
  return (
    <Banner variant="warning" title="Temporary storage">
      Chats, usage and billing data are kept in memory. They are lost when Grafana or the plugin restarts. An
      administrator can select a database in the plugin settings.
      {page === 'settings' && ' Do not use this mode with more than one Grafana replica.'}
    </Banner>
  );
}
