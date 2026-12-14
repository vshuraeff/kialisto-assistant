import { $ } from 'bun';

// two isolated workers measure each file in milliseconds, using a fresh file so bun cannot merge stale entries.
const output = `test/timings-${crypto.randomUUID()}.json`;
try {
  await $`bun test --parallel=2 --timings=${output} --update-timings`;
  await $`mv ${output} test/timings.json`;
} finally {
  await $`rm -f ${output}`;
}
