import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const available = ['initdb', 'pg_ctl', 'psql'].every((name) => Bun.which(name)) && process.getuid?.() !== 0;

test.skipIf(!available)(
  'refreshes stale sample orders on an existing database and preserves other data',
  () => {
    const root = mkdtempSync(join(tmpdir(), 'orders-'));
    const data = join(root, 'data');
    const run = (file, args, input) =>
      execFileSync(file, args, {
        cwd: import.meta.dirname,
        env: { PATH: process.env.PATH, LC_ALL: 'C' },
        input,
        encoding: 'utf8',
        timeout: 15000,
      });
    const sql = (user, db, input) =>
      run('psql', ['-XqAt', '-v', 'ON_ERROR_STOP=1', '-h', data, '-U', user, '-d', db], input);
    try {
      run('initdb', ['-D', data, '-U', 'postgres', '-E', 'UTF8', '-A', 'trust', '--no-sync']);
      run('pg_ctl', ['-D', data, '-l', join(root, 'log'), '-o', "-h '' -k .", '-w', '-t', '10', 'start']);
      try {
        sql('postgres', 'postgres', 'CREATE DATABASE lab;');
        sql('postgres', 'lab', '\\i 01-roles.sql\n\\i 02-tables.sql\n');
        const writer = (input) => sql('lab_writer', 'lab', input);
        writer(`UPDATE orders SET created_at = now() - interval '3 days', local_time = '2000-01-01', created_epoch = 0, note = 'edited';
        INSERT INTO orders SELECT 3000, created_at, local_time, created_epoch, region, status, amount, paid, note FROM orders WHERE id = 1;`);
        writer('\\i seed/orders.sql\n\\i seed/orders.sql\n');
        expect(
          writer(`SELECT count(*) FROM orders WHERE created_at BETWEEN now() - interval '24 hours' AND now()
        AND local_time = created_at AT TIME ZONE 'UTC' AND created_epoch = extract(epoch FROM created_at)::bigint
        AND note = 'edited';`).trim()
        ).toBe('2000');
        expect(writer('SELECT created_epoch FROM orders WHERE id = 3000;').trim()).toBe('0');
      } finally {
        run('pg_ctl', ['-D', data, '-m', 'fast', '-w', 'stop']);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  30000
);
