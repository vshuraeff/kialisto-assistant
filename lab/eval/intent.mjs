// sends the scenarios of intent-scenarios.json to a running lab and reports whether the model asked or acted.
// bun run lab:intent [--only id,id] [--dry-run] [--label name]
// the requests are those of the chat: Bun builds them with its code (src/eval/intentSteps.ts), and scores the answers
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { selectRunModel } from './model.mjs';

const root = path.join(import.meta.dirname, '../..');
const { values: options } = parseArgs({
  options: {
    url: { type: 'string', default: process.env.LAB_URL ?? 'http://127.0.0.1:13310' },
    auth: { type: 'string', default: process.env.LAB_AUTH ?? 'admin:admin' },
    // always named in the request: without it the backend takes its default provider
    provider: { type: 'string', default: 'ollama-local' },
    model: { type: 'string', default: process.env.LAB_MODEL },
    only: { type: 'string' },
    label: { type: 'string' },
    'dry-run': { type: 'boolean', default: false },
  },
});

const { id: pluginId } = JSON.parse(readFileSync(path.join(root, 'src/plugin.json'), 'utf8'));
const base = `${options.url}/api/plugins/${pluginId}/resources/v1`;
const headers = {
  Authorization: `Basic ${Buffer.from(options.auth).toString('base64')}`,
  'X-Grafana-Org-Id': '1',
};

const providers = await fetch(`${base}/providers`, { headers }).then((response) => response.json());
const provider = providers.providers?.find(({ id }) => id === options.provider);
if (!provider) {
  console.error(`The provider ${options.provider} is unknown in the lab.`);
  process.exit(1);
}
const listed = await fetch(`${base}/models?provider=${encodeURIComponent(options.provider)}`, { headers }).then(
  (response) => (response.ok ? response.json() : {})
);
const selection = selectRunModel(provider, options.model, listed.items);
if (!selection) {
  console.error(`The provider ${options.provider} is not ready in the lab.`);
  process.exit(1);
}
const { model, contextTokens } = selection;

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const dir = path.join(import.meta.dirname, 'results', options.label ? `${stamp}-${options.label}` : stamp);
mkdirSync(dir, { recursive: true });

function step(name) {
  const { status } = spawnSync(process.execPath, ['--preload', './test/dom.ts', './src/eval/intentSteps.ts'], {
    cwd: root,
    stdio: 'inherit',
    env: {
      ...process.env,
      INTENT_EVAL_STEP: name,
      INTENT_EVAL_DIR: dir,
      INTENT_EVAL_SCENARIOS: path.join(import.meta.dirname, 'intent-scenarios.json'),
      INTENT_EVAL_ONLY: options.only ?? '',
      INTENT_EVAL_PROVIDER: options.provider,
      INTENT_EVAL_MODEL: model ?? '',
      INTENT_EVAL_CONTEXT: String(contextTokens),
    },
  });
  if (status !== 0) {
    process.exit(status ?? 1);
  }
}

step('requests');
const requests = JSON.parse(readFileSync(path.join(dir, 'requests.json'), 'utf8'));
if (options['dry-run']) {
  console.log(`${requests.length} requests in ${dir}`);
  process.exit(0);
}

const TOO_MANY_WAIT_MS = 5000;
const MAX_TOO_MANY = 24;
const responses = [];
// one at a time: the lab is shared, and the backend runs one chat per user
for (const { id, request } of requests) {
  const started = Date.now();
  let answer;
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetch(`${base}/chat`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
        signal: AbortSignal.timeout(300_000),
      });
      answer = { status: response.status, body: await response.text() };
    } catch (error) {
      answer = { status: 0, body: String(error) };
    }
    if (answer.status !== 429 || attempt >= MAX_TOO_MANY) {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, TOO_MANY_WAIT_MS));
  }
  responses.push({ id, ...answer, ms: Date.now() - started });
  console.log(`${id}: HTTP ${answer.status} in ${Date.now() - started} ms`);
  writeFileSync(path.join(dir, 'responses.json'), `${JSON.stringify(responses, null, 2)}\n`);
}

const run = {
  title: `Ask or act: ${options.provider} ${model ?? '(default model)'}`,
  lines: [
    `Run ${stamp}${options.label ? ` (${options.label})` : ''}`,
    `Lab ${options.url}`,
    `${requests.length} scenarios`,
  ],
};
writeFileSync(path.join(dir, 'run.json'), `${JSON.stringify(run, null, 2)}\n`);
step('report');
console.log(readFileSync(path.join(dir, 'report.md'), 'utf8'));
