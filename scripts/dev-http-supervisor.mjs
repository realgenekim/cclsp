#!/usr/bin/env node

import { spawn } from 'node:child_process';
import { existsSync, watch } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(process.env.CCLSP_WATCH_ROOT ?? process.cwd());
const bun = resolve(process.env.CCLSP_BUN ?? 'node_modules/.bin/bun');
const testChild = process.env.CCLSP_SUPERVISOR_TEST_CHILD;
const childCommand = testChild
  ? [process.execPath, resolve(testChild)]
  : [bun, 'run', 'index.ts', ...process.argv.slice(2)];
const childEnvironment = {
  ...process.env,
  LANG: process.env.LANG || process.env.LC_ALL || 'C.UTF-8',
  LC_ALL: process.env.LC_ALL || process.env.LANG || 'C.UTF-8',
};

let child;
let generation = 0;
let restartRequested = false;
let stopping = false;
let hardKillTimer;
let debounceTimer;

const watchedPaths = [resolve(root, 'index.ts'), resolve(root, 'src')].filter(existsSync);
if (watchedPaths.length === 0) {
  throw new Error(`No cclsp TypeScript sources found under ${root}`);
}

function launch() {
  restartRequested = false;
  generation += 1;
  process.stdout.write(`cclsp supervisor: starting generation ${generation}\n`);
  child = spawn(childCommand[0], childCommand.slice(1), {
    cwd: root,
    env: childEnvironment,
    stdio: 'inherit',
  });
  child.once('exit', (code, signal) => {
    clearTimeout(hardKillTimer);
    child = undefined;
    if (stopping) process.exit(code ?? 0);
    if (restartRequested) {
      launch();
      return;
    }
    process.stderr.write(
      `cclsp supervisor: generation ${generation} exited unexpectedly ` +
        `(code=${code}, signal=${signal}); restarting\n`
    );
    setTimeout(launch, 250);
  });
}

function restart(changedPath) {
  clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    if (stopping) return;
    restartRequested = true;
    process.stdout.write(`cclsp supervisor: source changed (${changedPath}); replacing process\n`);
    if (!child) {
      launch();
      return;
    }
    child.kill('SIGTERM');
    hardKillTimer = setTimeout(() => child?.kill('SIGKILL'), 2000);
  }, 75);
}

const watchers = watchedPaths.map((watchedPath) =>
  watch(watchedPath, { recursive: true }, (_event, filename) => {
    if (!filename || filename.endsWith('.ts')) restart(filename ?? watchedPath);
  })
);

function stop() {
  if (stopping) return;
  stopping = true;
  clearTimeout(debounceTimer);
  for (const watcher of watchers) watcher.close();
  if (!child) process.exit(0);
  child.kill('SIGTERM');
  hardKillTimer = setTimeout(() => child?.kill('SIGKILL'), 2000);
}

process.on('SIGINT', stop);
process.on('SIGTERM', stop);
launch();
