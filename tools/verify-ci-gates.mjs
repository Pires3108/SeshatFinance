import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Every quality gate, by the job that runs it. Moving a gate means changing
 * this list in the same review; removing it from the workflow alone fails.
 * @type {Readonly<Record<string, readonly string[]>>}
 */
export const requiredGates = {
  static: [
    'pnpm format:check',
    'pnpm build',
    'pnpm test:health',
    'pnpm test:web-process',
    'pnpm lint',
    'pnpm typecheck',
    'pnpm test:ci',
    'pnpm --filter @seshat/api openapi:generate',
    'git diff --exit-code -- apps/api/openapi.json',
    'pnpm --filter @seshat/contracts client:check',
  ],
  unit: ['pnpm test', 'pnpm --filter @seshat/domain test:mutation'],
  e2e: [
    'pnpm --filter @seshat/web exec playwright install --with-deps chromium',
    'pnpm --filter @seshat/web test:e2e --shard=${{ matrix.shard }}',
  ],
  integration: [
    'pnpm exec turbo run test:integration --concurrency=1 --filter=@seshat/database -- --shard=${{ matrix.shard }}',
  ],
  'integration-rest': [
    'pnpm test:bootstrap',
    'pnpm test:integration --filter=!@seshat/database',
  ],
};

const setupAction = './.github/actions/setup-workspace';
const setupGates = [
  'pnpm install --frozen-lockfile',
  'pnpm --filter @seshat/database db:generate',
];
/** The only step allowed to have a condition: it keeps evidence, not a gate. */
const evidenceCondition = '${{ !cancelled() }}';

/**
 * Splits the `jobs` mapping of the workflow into one text block per job. The
 * workflow is formatted by Prettier, so two spaces always introduce a job.
 * @param {string} workflow
 * @returns {Map<string, string>}
 */
export function jobBlocks(workflow) {
  const lines = withoutComments(workflow).split('\n');
  /** @type {Map<string, string>} */
  const jobs = new Map();
  let current = '';
  for (const line of lines.slice(lines.indexOf('jobs:') + 1)) {
    const name = /^ {2}([\w-]+):$/u.exec(line)?.[1];
    if (name !== undefined) current = name;
    else if (current !== '')
      jobs.set(current, `${jobs.get(current) ?? ''}${line}\n`);
  }
  return jobs;
}

/**
 * The shell script of the `quality` job, so a test can run it for real.
 * @param {string} workflow
 * @returns {string}
 */
export function qualityScript(workflow) {
  const block = jobBlocks(workflow).get('quality') ?? '';
  const script = /^ {8}run: \|\n((?: {10}.*\n)+)/mu.exec(block)?.[1] ?? '';
  return script.replaceAll(/^ {10}/gmu, '');
}

/**
 * Lists every way in which the workflow would let a gate disappear.
 * @param {string} workflow
 * @param {string} setup
 * @returns {string[]}
 */
export function inspectCiGates(workflow, setup) {
  /** @type {string[]} */
  const violations = [];
  const clean = withoutComments(workflow);
  const jobs = jobBlocks(workflow);

  if (
    !clean.includes(
      '\non:\n  pull_request:\n  push:\n    branches: [main]\n\npermissions:',
    )
  )
    violations.push('CI must run on every pull request and push to main.');

  for (const command of setupGates)
    if (!commandsOf(withoutComments(setup)).includes(command))
      violations.push(`setup-workspace does not run: ${command}`);

  for (const [job, gates] of Object.entries(requiredGates)) {
    const block = jobs.get(job);
    if (block === undefined) {
      violations.push(`Missing job: ${job}`);
      continue;
    }
    const commands = commandsOf(block);
    for (const gate of gates)
      if (!commands.includes(gate))
        violations.push(`${job} does not run: ${gate}`);
    if (!block.includes(`- uses: ${setupAction}\n`))
      violations.push(`${job} does not use ${setupAction}`);
    if (block.includes('matrix.shard')) inspectShards(job, block, violations);
  }

  for (const [job, block] of jobs) {
    if (job === 'quality') continue;
    for (const [, condition = ''] of block.matchAll(/^ +(?:- )?if: (.*)$/gmu))
      if (condition !== evidenceCondition)
        violations.push(`${job} has a condition: ${condition}`);
    if (/^ {4}needs:/mu.test(block))
      violations.push(`${job} must not wait for another job.`);
  }
  if (/continue-on-error:/u.test(clean + setup))
    violations.push('continue-on-error hides a failed gate.');

  inspectQuality(jobs, violations);
  return violations;
}

/**
 * @param {string} job
 * @param {string} block
 * @param {string[]} violations
 */
function inspectShards(job, block, violations) {
  const shards = (/^ {8}shard: \[(.*)\]$/mu.exec(block)?.[1] ?? '').split(', ');
  const complete = shards.every(
    (shard, index) => shard === `${String(index + 1)}/${String(shards.length)}`,
  );
  if (!complete) violations.push(`${job} does not run every shard.`);
  if (!/^ {6}fail-fast: false$/mu.test(block))
    violations.push(`${job} must not cancel the other shards on a failure.`);
}

/**
 * @param {Map<string, string>} jobs
 * @param {string[]} violations
 */
function inspectQuality(jobs, violations) {
  const quality = jobs.get('quality');
  if (quality === undefined) {
    violations.push('Missing job: quality');
    return;
  }
  if (/^ {4}name:/mu.test(quality))
    violations.push('quality must keep its own name as the required check.');
  if (!/^ {4}if: \$\{\{ always\(\) \}\}$/mu.test(quality))
    violations.push('quality must run with always().');
  if (/^ {6,8}(?:- )?if:/mu.test(quality))
    violations.push('quality has a conditional step.');
  if (!quality.includes("RESULTS: ${{ join(needs.*.result, ' ') }}\n"))
    violations.push('quality does not read every job result.');
  const needs = (/^ {4}needs: \[(.*)\]$/mu.exec(quality)?.[1] ?? '').split(
    ', ',
  );
  for (const job of jobs.keys())
    if (job !== 'quality' && !needs.includes(job))
      violations.push(`quality does not need: ${job}`);
}

/**
 * @param {string} text
 * @returns {string[]}
 */
function commandsOf(text) {
  return [...text.matchAll(/^ +(?:- )?run: (.*)$/gmu)].map(
    ([, command = '']) => command,
  );
}

/**
 * @param {string} text
 * @returns {string}
 */
function withoutComments(text) {
  return text.replaceAll('\r\n', '\n').replaceAll(/^ *#.*\n/gmu, '');
}

/**
 * @param {string} root
 * @returns {Promise<{ workflow: string, setup: string }>}
 */
export async function readCi(root) {
  return {
    workflow: await readFile(resolve(root, '.github/workflows/ci.yml'), 'utf8'),
    setup: await readFile(resolve(root, setupAction, 'action.yml'), 'utf8'),
  };
}

const scriptPath = fileURLToPath(import.meta.url);
if (process.argv[1] !== undefined && resolve(process.argv[1]) === scriptPath) {
  const { workflow, setup } = await readCi(resolve(dirname(scriptPath), '..'));
  const violations = inspectCiGates(workflow, setup);
  for (const violation of violations) console.error(violation);
  if (violations.length > 0) process.exitCode = 1;
  else console.log('Every CI quality gate is present.');
}
