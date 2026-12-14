import { expect, test } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';
import { parseMcpTools } from './contracts';

test('parses the mixed-schema response verified by Go discovery', () => {
  const fixture = JSON.parse(readFileSync(join(__dirname, '../pkg/mcpclient/testdata/discovery.json'), 'utf8'));
  // The registered route adds the record version to the raw discovery result.
  const response = {
    ...fixture.response,
    items: fixture.response.items.map((tool: object) => ({ ...tool, serverVersion: 2 })),
  };
  const result = parseMcpTools(response);

  expect(result).toEqual(response);
  expect(result.items.map(({ readOnlyHint, requiresApproval }) => [readOnlyHint, requiresApproval])).toEqual([
    [true, true],
    [false, false],
    [false, true],
    [false, true],
    [false, true],
    [false, true],
  ]);
});
