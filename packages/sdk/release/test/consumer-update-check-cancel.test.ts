import { expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  acquireRunScratch,
  ConsumerUpdateControllerSchema,
  ReleaseOriginEvidenceSchema,
  SuiteVerificationResultSchema,
} from 'stitchdevkit';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { CONSUMER_BREAKING_CHANGES_FILE } from '../src/consumer-update/breaking-changes.ts';
import { startConsumerUpdateChild } from '../src/consumer-update/child.ts';
import { runConsumerUpdate } from '../src/consumer-update/run.ts';
import { declareConsumerGates } from './consumer-owner-fixture.ts';

const tempRoot = temporaryRoots();
async function temporary() {
  const root = await tempRoot('consumer-update-cancel-');
  await declareConsumerGates(root);
  return root;
}

/** A worker that starts a descendant, reports its pid, and then waits forever. */
const HANGING_WORKER = `
import { writeFileSync } from 'node:fs';
const descendant = Bun.spawn(['sleep', '60'], { stdio: ['ignore', 'ignore', 'ignore'] });
writeFileSync(process.argv[2] + '/descendant.pid', String(descendant.pid));
setInterval(() => {}, 1000);
`;

async function descendantPid(root: string): Promise<number> {
  const file = path.join(root, 'descendant.pid');
  await until(
    () => Bun.file(file).exists(),
    3_000,
    'the worker published its descendant pid',
  );
  const pid = Number((await readFile(file, 'utf8')).trim());
  expect(Number.isSafeInteger(pid) && pid > 1).toBe(true);
  return pid;
}

/** Group delivery is synchronous; a descendant's kernel exit is not, so wait a bounded time. */
async function gone(pid: number): Promise<boolean> {
  return until(async () => {
    const state = await readFile(`/proc/${pid}/stat`, 'utf8').catch(() => null);
    return state === null || state.slice(state.lastIndexOf(') ') + 2).startsWith('Z ');
  }, 3_000).then(
    () => true,
    () => false,
  );
}

test('aborting a preview worker stops the worker and what it started', async () => {
  const root = await temporary();
  const worker = path.join(root, 'worker.ts');
  await writeFile(worker, HANGING_WORKER);
  const abort = new AbortController();
  const child = await startConsumerUpdateChild({
    argv: [process.execPath, worker, root],
    cwd: root,
    signal: abort.signal,
  });
  const pid = await descendantPid(root);
  process.kill(pid, 0); // positive control: the descendant is alive before the abort
  abort.abort();
  await child.exited;
  expect(await gone(pid)).toBe(true);
});

test('an applying worker is given no signal and is not killed by the parent', async () => {
  const root = await temporary();
  const worker = path.join(root, 'worker.ts');
  await writeFile(worker, HANGING_WORKER);
  const child = await startConsumerUpdateChild({
    argv: [process.execPath, worker, root],
    cwd: root,
  });
  const pid = await descendantPid(root);
  // sleeps: a quiet window: the aborted check must still be running while its descendant is held.
  expect(await Promise.race([child.exited, Bun.sleep(300).then(() => 'running')])).toBe(
    'running',
  );
  process.kill(child.pid, 'SIGKILL');
  await child.exited;
  process.kill(pid, 'SIGKILL');
});

test('a cancelled --check run reports cancelled and leaves no worker group behind', async () => {
  const root = await temporary();
  const scratch = await acquireRunScratch({ prefix: 'consumer-update-cancel' });
  const updaterPath = path.join(scratch.root, 'worker.ts');
  await writeFile(updaterPath, HANGING_WORKER);
  await writeFile(
    path.join(scratch.root, CONSUMER_BREAKING_CHANGES_FILE),
    '# Consumer breaking changes\n\n## 1.2.2 → 1.2.3\n\nRename it.\n',
  );
  const abort = new AbortController();
  const running = runConsumerUpdate({
    request: { root, issuer: 'issuer-one', check: true },
    signal: abort.signal,
    readController: async () =>
      ConsumerUpdateControllerSchema.parse({
        schema: 'consumer-update-controller/v1',
        executable: process.execPath,
        digest: 'a'.repeat(64),
        version: '1.2.3',
        workerExecutable: process.execPath,
        workerExecutableDigest: 'a'.repeat(64),
      }),
    prepare: async () => ({
      tag: 'v1.2.3',
      manifestPath: path.join(root, 'suite.json'),
      staging: root,
      suite: SuiteVerificationResultSchema.parse({
        schemaVersion: 1,
        version: '1.2.3',
        sourceSha: 'b'.repeat(40),
        suiteDigest: 'c'.repeat(64),
        packages: [],
      }),
      origin: ReleaseOriginEvidenceSchema.parse({
        kind: 'github-release',
        repository: 'fixture/fixture',
        fallbackFromInternal: false,
      }),
      updaterPath,
      scratch,
      suiteScratch: scratch,
      consumerRoot: root,
      installedVersion: '1.2.2',
      updaterRoot: scratch.root,
      updaterDigest: 'a'.repeat(64),
      originKeyId: 'a'.repeat(64),
    }),
  });
  const pid = await descendantPid(root);
  abort.abort();
  const result = await running;
  expect(result.status).toBe('cancelled');
  /* The preview read the route from the register the verified target ships. */
  expect(result.changes).toEqual({
    installed: '1.2.2',
    target: '1.2.3',
    entries: [{ from: '1.2.2', to: '1.2.3', text: 'Rename it.' }],
  });
  expect(await gone(pid)).toBe(true);
}, 30_000);
