import { afterEach, describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

async function waitFor(check: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error('condition did not become true');
    await Bun.sleep(25);
  }
}

describe('development HTTP supervisor', () => {
  test('replaces the child process when a TypeScript source changes', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cclsp-supervisor-'));
    temporaryDirectories.push(root);
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'index.ts'), '// watched\n');
    writeFileSync(join(root, 'src', 'worker.ts'), '// first\n');
    const childLog = join(root, 'children.log');
    const fakeChild = join(root, 'fake-child.mjs');
    writeFileSync(
      fakeChild,
      "import {appendFileSync} from 'node:fs';\n" +
        'appendFileSync(process.env.CCLSP_SUPERVISOR_TEST_LOG, ' +
        '`${JSON.stringify({pid: process.pid, lang: process.env.LANG, lc_all: process.env.LC_ALL})}\\n`);\n' +
        "process.on('SIGTERM', () => process.exit(0));\n" +
        'setInterval(() => {}, 1000);\n'
    );
    const supervisor = spawn(process.execPath, [resolve('scripts/dev-http-supervisor.mjs')], {
      cwd: resolve('.'),
      env: {
        ...process.env,
        LANG: '',
        LC_ALL: '',
        CCLSP_WATCH_ROOT: root,
        CCLSP_SUPERVISOR_TEST_CHILD: fakeChild,
        CCLSP_SUPERVISOR_TEST_LOG: childLog,
      },
      stdio: 'ignore',
    });
    try {
      await waitFor(
        () => existsSync(childLog) && readFileSync(childLog, 'utf8').trim().split('\n').length === 1
      );
      writeFileSync(join(root, 'src', 'worker.ts'), '// second\n');
      await waitFor(() => readFileSync(childLog, 'utf8').trim().split('\n').length === 2);
      const children = readFileSync(childLog, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { pid: number; lang: string; lc_all: string });
      expect(new Set(children.map((child) => child.pid)).size).toBe(2);
      expect(children).toEqual([
        expect.objectContaining({ lang: 'C.UTF-8', lc_all: 'C.UTF-8' }),
        expect.objectContaining({ lang: 'C.UTF-8', lc_all: 'C.UTF-8' }),
      ]);
    } finally {
      supervisor.kill('SIGTERM');
      await new Promise<void>((done) => supervisor.once('exit', () => done()));
    }
  });
});
