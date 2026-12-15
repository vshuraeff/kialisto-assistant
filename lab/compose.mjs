// runs docker compose for the lab with the identity of the current build: bun run lab up -d --wait
import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

const args = process.argv.slice(2);
// Preserve Compose's global flags for config, without passing it the command or its arguments.
const { tokens } = parseArgs({
  args,
  strict: false,
  tokens: true,
  options: {
    'project-name': { type: 'string', short: 'p' },
    file: { type: 'string', short: 'f' },
    'env-file': { type: 'string' },
    'project-directory': { type: 'string' },
    profile: { type: 'string' },
    ansi: { type: 'string' },
    parallel: { type: 'string' },
    progress: { type: 'string' },
  },
});
const command = tokens.find((token) => token.kind === 'positional');
if (command?.value === 'down' && args.some((arg) => /^--volumes(?:=|$)|^-[^-]*v/.test(arg))) {
  console.error('Lab data is persistent. Use the reset command only to erase this project’s volumes.');
  process.exit(1);
}
if (command?.value === 'reset') {
  args.splice(command.index, 1, 'down', '--volumes');
}
const up = command?.value === 'up' || command?.value === 'create';
const composeFiles = ['docker-compose.yaml'];
const storage = process.env.LAB_STORAGE;
const mysql = storage === 'mysql';
const postgres = storage === 'postgres' || storage === '1';
if (mysql) {
  composeFiles.push('docker-compose.storage-mysql.yaml');
} else if (postgres) {
  composeFiles.push('docker-compose.storage.yaml');
}

// LAB_DATA=1 adds prometheus, loki, tempo and postgres with synthetic data
if (process.env.LAB_DATA === '1') {
  composeFiles.push('docker-compose.data.yaml');
}

// LAB_MCP=1 adds an mcp server with two tools. it is a go module of its own, so its sdk is no part of the plugin
if (process.env.LAB_MCP === '1') {
  // The storage overlays also mount grafana.ini. Apply them last and include the MCP origin there.
  composeFiles.splice(1, 0, 'docker-compose.mcp.yaml');
  if (up) {
    const build = spawnSync('go', ['build', '-trimpath', '-o', 'lab-mcp', '.'], {
      cwd: path.join(import.meta.dirname, 'mcp'),
      stdio: 'inherit',
      env: { ...process.env, CGO_ENABLED: '0', GOOS: 'linux', GOARCH: 'amd64' },
    });
    if (build.status !== 0) {
      process.exit(build.status ?? 1);
    }
  }
}

const withModel = Boolean(process.env.LAB_MODEL);

// LAB_ONLINE=1 opens a route to the internet for grafana, for the hosted model providers. the lab stays closed without it
const online = process.env.LAB_ONLINE === '1';
if (online) {
  composeFiles.push('docker-compose.online.yaml');
}
// grafana in the closed network publishes no port, so front-door does
const profiles = withModel ? (online ? ['model'] : ['model', 'closed']) : [];

// A container keeps its own copy even when webpack cleans dist or another lab starts.
const compose = ['compose', ...composeFiles.flatMap((name) => ['-f', path.join(import.meta.dirname, name)])];
const dist = path.join(import.meta.dirname, '../dist');
const manifest = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'plugin.json'), 'utf8'));
const env = {
  ...process.env,
  ...(mysql || postgres
    ? {
        LAB_PROJECT: process.env.LAB_PROJECT || (mysql ? 'shassist-mysql' : 'shassist-storage'),
        LAB_PORT: process.env.LAB_PORT || (mysql ? '13317' : '13316'),
      }
    : {}),
  COMPOSE_PROFILES: profiles.join(','),
  LAB_MCP_ORIGIN: process.env.LAB_MCP === '1' ? 'http://mcp:8080' : '',
  LAB_INTERNAL: String(withModel),
};

// Compose resolves the project from flags, env files and the interpolated top-level name.
// The snapshot may be the only remaining build, so config must work without reading dist.
const capture = { encoding: 'utf8', stdio: 'pipe', maxBuffer: 32 * 1024 * 1024 };
let project;
try {
  const config = execFileSync('docker', [...compose, ...args.slice(0, command?.index), 'config', '--format', 'json'], {
    ...capture,
    env: { ...env, PLUGIN_ID: 'placeholder', LAB_PLUGIN_DIST: dist },
  });
  project = JSON.parse(config).name;
  if (typeof project !== 'string' || !/^[a-z0-9][a-z0-9_-]*$/.test(project)) {
    throw new Error('Invalid lab project name');
  }
} catch {
  // Both the child process error and the JSON parser can include resolved environment values.
  console.error('Could not resolve the lab project. Check the Compose files and project options.');
  process.exit(1);
}
const root = path.join(import.meta.dirname, '.snapshots', project);
// Local fixtures belong to a single project and must not affect isolated test runs.
const localData = path.join(import.meta.dirname, '.local', project + '.yaml');
if (process.env.LAB_DATA === '1' && fs.existsSync(localData)) {
  compose.push('-f', localData);
}

// A container can mount a snapshot or a file inside it without the lab label.
function prune(obsolete) {
  let sources;
  try {
    const ids = execFileSync('docker', ['ps', '-aq', '--no-trunc'], capture).split('\n').filter(Boolean);
    const rows = ids.length
      ? execFileSync('docker', ['inspect', '--type', 'container', '--format', '{{json .Mounts}}', ...ids], capture)
          .trim()
          .split('\n')
      : [];
    if (rows.length !== ids.length) {
      throw new Error('Incomplete container inspection');
    }
    sources = rows.flatMap((row) =>
      (JSON.parse(row) ?? []).filter((mount) => mount.Type === 'bind').map((mount) => path.normalize(mount.Source))
    );
  } catch {
    console.warn('Could not inspect container mounts. Keeping all lab snapshots.');
    return;
  }
  for (const name of obsolete) {
    const dir = path.join(root, name);
    if (!sources.some((source) => source === dir || source.startsWith(dir + path.sep))) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}

function snapshot() {
  if (up) {
    fs.mkdirSync(root, { recursive: true });
  }
  const previous = (fs.existsSync(root) ? fs.readdirSync(root) : [])
    .filter((name) => /^\d+-[a-zA-Z0-9]{6}$/.test(name))
    .sort()
    .reverse();
  if (!up) {
    return previous.length ? path.join(root, previous[0], 'dist') : dist;
  }
  const mounted = execFileSync(
    'docker',
    [
      'ps',
      '-a',
      '--filter',
      'label=com.docker.compose.project=' + project,
      '--filter',
      'label=com.docker.compose.service=grafana',
      '--format',
      '{{.Label "shassist.snapshot"}}',
    ],
    capture
  ).split('\n');
  const current = previous.find((name) => mounted.includes(path.join(root, name, 'dist')));
  if (current && !args.includes('--force-recreate')) {
    return path.join(root, current, 'dist');
  }
  const staging = fs.mkdtempSync(path.join(root, '.copy-'));
  const dir = path.join(root, Date.now() + '-' + staging.slice(-6));
  const copy = path.join(staging, 'dist');
  try {
    fs.cpSync(dist, copy, { recursive: true, dereference: true });
    const { executable } = manifest(copy);
    fs.accessSync(path.join(copy, 'module.js'));
    fs.accessSync(path.join(copy, executable + '_linux_amd64'), fs.constants.X_OK);
    fs.renameSync(staging, dir);
  } catch (error) {
    fs.rmSync(staging, { recursive: true, force: true });
    throw error;
  }
  if (previous.length > 1) {
    prune(previous.filter((name) => name !== (current ?? previous[0])));
  }
  return path.join(dir, 'dist');
}

const plugin = snapshot();
const { id } = manifest(plugin);
const { status } = spawnSync('docker', [...compose, ...args], {
  stdio: 'inherit',
  env: { ...env, PLUGIN_ID: id, LAB_PLUGIN_DIST: plugin },
});
process.exit(status ?? 1);
