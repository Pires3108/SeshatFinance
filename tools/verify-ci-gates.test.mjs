import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';

import {
  inspectCiGates,
  qualityScript,
  readCi,
  requiredGates,
} from './verify-ci-gates.mjs';

const ci = await readCi(resolve(fileURLToPath(import.meta.url), '../..'));
const workflow = ci.workflow.replaceAll('\r\n', '\n');
const setup = ci.setup.replaceAll('\r\n', '\n');

test('the workflow runs every quality gate', () => {
  assert.deepEqual(inspectCiGates(workflow, setup), []);
});

test('no gate can be removed or commented out unnoticed', () => {
  const gates = Object.entries(requiredGates).flatMap(([job, commands]) =>
    commands.map((command) => ({ command, job })),
  );
  assert.equal(gates.length, 17);
  for (const { command, job } of gates) {
    const line = `run: ${command}\n`;
    assert.equal(workflow.split(line).length, 2, command);
    for (const replacement of ['run: true\n', `run: ${command} || true\n`])
      assert.ok(
        inspectCiGates(
          workflow.replace(line, () => replacement),
          setup,
        ).some((violation) => violation === `${job} does not run: ${command}`),
        `${command} -> ${replacement}`,
      );
  }
  for (const command of ['pnpm install --frozen-lockfile', 'db:generate'])
    assert.notDeepEqual(
      inspectCiGates(workflow, setup.replace(command, 'true')),
      [],
    );
});

test('no gate can be bypassed by the shape of the workflow', () => {
  /** @type {readonly (readonly [string, string])[]} */
  const mutations = [
    ['  pull_request:\n', '  pull_request:\n    paths: [apps/**]\n'],
    ['      - run: pnpm lint\n', '      - run: pnpm lint\n        if: false\n'],
    ['  unit:\n', '  unit:\n    if: false\n'],
    ['  unit:\n', '  unit:\n    continue-on-error: true\n'],
    ['  unit:\n', '  unit:\n    needs: [static]\n'],
    ['  unit:\n', '  unit-tests:\n'],
    ['shard: [1/2, 2/2]', 'shard: [1/2]'],
    ['shard: [1/2, 2/2]', 'shard: [1/3, 2/3]'],
    ['fail-fast: false', 'fail-fast: true'],
    ['needs: [static, unit, ', 'needs: [static, '],
    ['    if: ${{ always() }}\n', ''],
    ['  quality:\n', '  quality:\n    name: CI quality\n'],
    ['  quality:\n', '  extra:\n    runs-on: ubuntu-24.04\n  quality:\n'],
    ["join(needs.*.result, ' ')", 'needs.unit.result'],
  ];
  for (const [before, after] of mutations) {
    const mutated = workflow.replace(before, () => after);
    assert.notEqual(mutated, workflow, before);
    assert.notDeepEqual(inspectCiGates(mutated, setup), [], after);
  }
});

test('quality is green only when every job succeeded', () => {
  const script = qualityScript(workflow);
  assert.notEqual(script, '');
  /** @type {readonly (readonly [string, number])[]} */
  const cases = [
    ['success success success', 0],
    ['success failure success', 1],
    ['success cancelled success', 1],
    ['skipped success success', 1],
    ['success success failure', 1],
    ['', 1],
  ];
  for (const [results, status] of cases) {
    // Same flags as the default shell of a GitHub Actions step.
    const run = spawnSync('bash', ['-e', '-c', script], {
      env: { ...process.env, RESULTS: results },
    });
    assert.equal(run.status, status, `results: "${results}"`);
  }
});

test('type checking rejects an incompatible public field', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'seshat-ci-types-'));
  try {
    const file = join(directory, 'contract.ts');
    await writeFile(file, 'export const amount: string = 10;\n');
    const program = ts.createProgram([file], {
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      types: [],
    });
    assert.ok(
      ts.getPreEmitDiagnostics(program).some((error) => error.code === 2322),
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('the test command returns failure for a broken assertion', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'seshat-ci-tests-'));
  try {
    const file = join(directory, 'broken.test.mjs');
    await writeFile(
      file,
      "import { test } from 'node:test';\ntest('broken', () => { throw new Error('synthetic failure'); });\n",
    );
    const result = spawnSync(process.execPath, ['--test', file], {
      encoding: 'utf8',
      env: { ...process.env, NODE_TEST_CONTEXT: undefined },
    });
    assert.equal(result.status, 1);
    assert.match(result.stdout, /synthetic failure/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('immutable installation rejects manifest drift without rewriting the lock', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'seshat-ci-lock-'));
  try {
    const pnpmPath = process.env.npm_execpath;
    assert.ok(
      pnpmPath,
      'Run through pnpm test:ci so the fixed package manager is available.',
    );
    const manifest = {
      name: 'synthetic-ci-fixture',
      private: true,
      dependencies: { typescript: '5.9.3' },
    };
    await writeFile(join(directory, 'package.json'), JSON.stringify(manifest));
    await writeFile(
      join(directory, 'pnpm-lock.yaml'),
      "lockfileVersion: '9.0'\nsettings:\n  autoInstallPeers: true\n  excludeLinksFromLockfile: false\nimporters:\n  .: {}\n",
    );
    const lockBefore = await readFile(
      join(directory, 'pnpm-lock.yaml'),
      'utf8',
    );
    const result = spawnSync(
      process.execPath,
      [
        pnpmPath,
        'install',
        '--frozen-lockfile',
        '--offline',
        '--ignore-scripts',
      ],
      {
        cwd: directory,
        encoding: 'utf8',
        timeout: 30_000,
      },
    );
    assert.notEqual(result.status, 0);
    assert.match(
      `${result.stdout}${result.stderr}`,
      /OUTDATED_LOCKFILE|frozen.lockfile/iu,
    );
    assert.equal(
      await readFile(join(directory, 'pnpm-lock.yaml'), 'utf8'),
      lockBefore,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
