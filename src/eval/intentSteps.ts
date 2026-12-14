import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import type { ChatRequest } from '../contracts';
import { readScenarioSet, reportRun, runScenario, writeMarkdown, type Recorded, type ScenarioSet } from './intent';

const {
  INTENT_EVAL_STEP: step = '',
  INTENT_EVAL_DIR: dir = '',
  INTENT_EVAL_SCENARIOS: scenariosFile = '',
  INTENT_EVAL_PROVIDER: provider = '',
  INTENT_EVAL_MODEL: model,
  INTENT_EVAL_CONTEXT: context,
} = process.env;

const readJson = <T>(file: string): T => JSON.parse(readFileSync(file, 'utf8'));
const writeJson = (name: string, value: unknown) =>
  writeFileSync(path.join(dir, name), `${JSON.stringify(value, null, 2)}\n`);
const choice = { provider, ...(model && { model }) };

async function main() {
  const scenarios = readScenarioSet(readJson<ScenarioSet>(scenariosFile));
  if (step === 'requests') {
    const only = (process.env.INTENT_EVAL_ONLY ?? '').split(',').filter(Boolean);
    const chosen = only.length > 0 ? scenarios.filter(({ id }) => only.includes(id)) : scenarios;
    const requests: Array<{ id: string; request: ChatRequest }> = [];
    for (const scenario of chosen) {
      const { request } = await runScenario(scenario, choice, Number(context));
      requests.push({ id: scenario.id, request });
    }
    writeJson('requests.json', requests);
  } else if (step === 'report') {
    const sent = readJson<Array<Recorded & { id: string }>>(path.join(dir, 'responses.json'));
    const report = await reportRun(scenarios, sent, choice, Number(context));
    const run = readJson<{ title: string; lines: string[] }>(path.join(dir, 'run.json'));
    writeJson('report.json', { run, ...report });
    writeFileSync(path.join(dir, 'report.md'), writeMarkdown(report, run));
  } else {
    throw new Error('INTENT_EVAL_STEP is requests or report.');
  }
}

await main();
