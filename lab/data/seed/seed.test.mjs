import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test.each([22, 7])('a failed Loki push gives a disk hint and keeps curl exit %i', (status) => {
  const dir = mkdtempSync(join(tmpdir(), 'seed-'));
  try {
    writeFileSync(
      join(dir, 'curl'),
      `#!/bin/sh
case "$*" in
  */ready) exit 0 ;;
  */loki/api/v1/push) exit ${status} ;;
  *) exit 1 ;;
esac
`,
      { mode: 0o700 }
    );
    const result = spawnSync('sh', ['seed.sh'], {
      cwd: import.meta.dirname,
      env: { PATH: `${dir}:${process.env.PATH}`, TMPDIR: dir },
      encoding: 'utf8',
      timeout: 4000,
    });
    expect(result.status).toBe(status);
    expect(result.stderr).toContain('Loki push failed');
    expect(result.stderr).toContain('disk usage');
    expect(result.stderr).toContain('throttle writes');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
