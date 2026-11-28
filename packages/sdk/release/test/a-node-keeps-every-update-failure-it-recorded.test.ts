import { describe, expect, test } from 'bun:test';
import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { NodeUpdateStage } from '../src/node/update/contract.ts';
import {
  NODE_UPDATE_FAILURES_DIRECTORY,
  NODE_UPDATE_FAILURES_KEPT_PER_STAGE,
  recordNodeUpdateFailure,
} from '../src/node/update/failure-records.ts';

const tempRoot = temporaryRoots();

const OPERATION = '0f3c1a52-7d1e-4b6a-9c55-0a1b2c3d4e5f';

/** A node that files failures one minute apart, starting where the observed ones did. */
async function node() {
  const stateRoot = await tempRoot('node-update-failures-');
  const directory = path.join(stateRoot, NODE_UPDATE_FAILURES_DIRECTORY);
  let minute = 0;
  return {
    directory,
    fail(stage: NodeUpdateStage, cause: string) {
      const at = new Date(Date.UTC(2026, 10, 11, 0, 54 + minute, 9, 184));
      minute += 1;
      return recordNodeUpdateFailure(stateRoot, {
        at,
        stage,
        operationId: OPERATION,
        fromVersion: '1.0.0',
        targetVersion: stage === 'preflight' ? null : '1.0.1',
        cause,
      });
    },
    names: async () => (await readdir(directory)).sort(),
  };
}

describe('a failed update a node filed', () => {
  test('stays beside the failure filed after it, each with when, where and why', async () => {
    const failing = await node();

    const install = await failing.fail(
      'install',
      'node-update-candidate-install-failed: resident-reader-not-ready\nthe reader did not answer',
    );
    const check = await failing.fail(
      'self-verification',
      'node-update-candidate-read-failed: snapshot-read-timeout',
    );

    expect(await failing.names()).toEqual([
      '2026-11-11T00-54-09.184Z.install.0f3c1a52.log',
      '2026-11-11T00-55-09.184Z.self-verification.0f3c1a52.log',
    ]);
    expect(await readFile(install, 'utf8')).toBe(
      [
        `2026-11-11T00:54:09.184Z stage=install operation=${OPERATION} from=1.0.0 target=1.0.1`,
        'node-update-candidate-install-failed: resident-reader-not-ready',
        'the reader did not answer',
      ].join('\n'),
    );
    expect(await readFile(check, 'utf8')).toStartWith(
      `2026-11-11T00:55:09.184Z stage=self-verification operation=${OPERATION} from=1.0.0 target=1.0.1\n`,
    );
    /* The cause may carry paths and command output: the node's operator reads it, nobody else. */
    expect((await stat(install)).mode & 0o777).toBe(0o600);
    expect((await stat(failing.directory)).mode & 0o777).toBe(0o700);
  });

  test('is not removed by any number of failures of another stage', async () => {
    const failing = await node();
    await failing.fail('install', 'the install that was refused');

    for (let run = 0; run < NODE_UPDATE_FAILURES_KEPT_PER_STAGE + 9; run += 1)
      await failing.fail('self-verification', `run ${run}`);

    const names = await failing.names();
    expect(names.filter((name) => name.includes('.install.'))).toEqual([
      '2026-11-11T00-54-09.184Z.install.0f3c1a52.log',
    ]);
    const checks = names.filter((name) => name.includes('.self-verification.'));
    expect(checks).toHaveLength(NODE_UPDATE_FAILURES_KEPT_PER_STAGE);
    /* The ones kept are the newest: the first nine are gone, the last is there. */
    expect(
      await readFile(path.join(failing.directory, checks[0] ?? ''), 'utf8'),
    ).toEndWith('\nrun 9');
    expect(
      await readFile(path.join(failing.directory, checks.at(-1) ?? ''), 'utf8'),
    ).toEndWith(`\nrun ${NODE_UPDATE_FAILURES_KEPT_PER_STAGE + 8}`);
  });

  test('is not filed where the node has no state root, and creates none', async () => {
    const stateRoot = path.join(await tempRoot('node-update-failures-'), 'absent');

    await expect(
      recordNodeUpdateFailure(stateRoot, {
        at: new Date(),
        stage: 'preflight',
        operationId: OPERATION,
        fromVersion: null,
        targetVersion: null,
        cause: 'no state root',
      }),
    ).rejects.toMatchObject({ code: 'ENOENT' });

    await expect(stat(stateRoot)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  test('names a failure that had no version to move to, and leaves other files alone', async () => {
    const failing = await node();
    const first = await failing.fail('preflight', 'no runtime');
    const foreign = path.join(failing.directory, 'notes.txt');
    await writeFile(foreign, 'kept');

    for (let run = 0; run < NODE_UPDATE_FAILURES_KEPT_PER_STAGE; run += 1)
      await failing.fail('preflight', `run ${run}`);

    expect(await Bun.file(first).exists()).toBeFalse();
    expect(await readFile(foreign, 'utf8')).toBe('kept');
    const [oldest = ''] = await failing.names();
    expect(await readFile(path.join(failing.directory, oldest), 'utf8')).toStartWith(
      `2026-11-11T00:55:09.184Z stage=preflight operation=${OPERATION} from=1.0.0 target=none\n`,
    );
  });
});
