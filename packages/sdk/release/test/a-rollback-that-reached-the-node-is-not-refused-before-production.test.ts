import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { finishReleaseProgress } from '../src/progress/attempt-finished.ts';
import { ReleaseProgress, withReleaseProgress } from '../src/progress/progress-stream.ts';
import { failedReleaseResult } from '../src/release/result.ts';
import { rollbackProject } from '../src/transports/rollback.ts';
import {
  createLoopbackDeployFixture,
  type LoopbackDeployFixture,
} from './fixtures/loopback-host.ts';

const tempRoot = temporaryRoots();
const target = 'b'.repeat(40);

/** The terminal event a failed rollback's stream closes with. */
async function rollbackEnding(fixture: LoopbackDeployFixture) {
  const invocationId = randomUUID();
  const progress = new ReleaseProgress(
    path.join(await tempRoot('rollback-stream-'), 'stream.ndjson'),
    invocationId,
    { write: () => {} },
  );
  const startedAt = new Date();
  const error = await withReleaseProgress(progress, () =>
    rollbackProject(fixture.config, target, fixture.executables, invocationId),
  ).then(
    () => null,
    (cause: unknown) => cause,
  );
  if (error === null) throw new Error('the rollback was expected to fail');
  const finished = finishReleaseProgress(
    progress,
    failedReleaseResult({
      command: 'rollback',
      sha: target,
      transport: 'direct',
      startedAt,
      error,
      invocationId,
    }),
  );
  progress.dispose();
  return { error, finished };
}

describe('a rollback that fails', () => {
  test('before the node runs anything is a refusal before production; after it reached the node, it is not', async () => {
    const fixture = await createLoopbackDeployFixture();
    const serving = path.join(fixture.runtimeRoot, 'releases', fixture.sha);
    await mkdir(serving, { recursive: true });
    await symlink(serving, path.join(fixture.runtimeRoot, 'current'));

    /* No runner of the target on the node: refused on the operator's side, nothing ran there. */
    const refused = await rollbackEnding(fixture);
    expect(String(refused.error)).toContain('rollback-target-runner-missing');
    expect(refused.finished).toMatchObject({
      outcome: 'refused-before-production',
      productionTouched: false,
    });

    /* A runner is there, so the node's engine is started — and fails: the node has its own account of it. */
    const runner = path.join(fixture.runtimeRoot, 'state/runtime/runners', target);
    await mkdir(runner, { recursive: true });
    await writeFile(path.join(runner, 'checksums.sha256'), '');
    const reached = await rollbackEnding(fixture);
    expect(String(reached.error)).not.toContain('rollback-target-runner-missing');
    expect(reached.finished?.outcome).not.toBe('refused-before-production');
    expect(reached.finished?.stoppedAt?.phase).toBe('node');
  }, 120_000);
});
